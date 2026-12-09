import { describe, expect, it } from "vitest";
import gc from "@gamechanger-finance/gc";
import { build } from "esbuild";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { blueprintConstants, GiftCardContract, hasBundledBlueprint, isLovelace, isTokenName, normalizeScriptHex, withReturnUrl } from "./contract.ts";
import { intents } from "./intents.generated.ts";

// The library: blueprint adapter, script encoding, intent composition and
// wallet links. These inspect declarative wallet instructions; nothing here signs.

function field(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, key) =>
    node && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined, value);
}

const root = resolve(import.meta.dirname, "..");
const schema = () => JSON.parse(readFileSync(resolve(root, ".cache/schema.json"), "utf8"));
const seed = { txHash: "ab".repeat(32), outputIndex: 0 };
const blueprint = {
  preamble: { plutusVersion: "v3" },
  validators: [
    { title: "example.gift_card.mint", compiledCode: "4746010000222499", parameters: [{}, {}] },
    { title: "example.redeem.spend", compiledCode: "46010000222499", parameters: [{}, {}] },
  ],
};

describe("blueprint adapter", () => {
  it("uses suffixes and preserves compiled code and parameter order", () => {
    expect(blueprintConstants(blueprint)).toEqual({ giftCard: "4746010000222499", redeem: "46010000222499", language: "plutus_v3" });
    const changed = structuredClone(blueprint);
    changed.validators[0]!.compiledCode = "aabb";
    expect(blueprintConstants(changed).giftCard).toBe("aabb");
  });
  it("handles absent blueprints without substituting a private contract", () => {
    expect(blueprintConstants(null)).toEqual({ giftCard: "", redeem: "", language: "plutus_v3" });
  });
  it("rejects ambiguous, missing, malformed and incompatible validators", () => {
    expect(() => blueprintConstants({ ...blueprint, validators: [] })).toThrow("exactly one");
    expect(() => blueprintConstants({ ...blueprint, validators: [...blueprint.validators, blueprint.validators[0]!] })).toThrow("exactly one");
    expect(() => blueprintConstants({ ...blueprint, preamble: { plutusVersion: "v2" } })).toThrow("V3");
    const malformed = structuredClone(blueprint);
    malformed.validators[0]!.compiledCode = "not hex";
    expect(() => blueprintConstants(malformed)).toThrow("compiledCode");
    malformed.validators[0]!.compiledCode = "aabb";
    malformed.validators[0]!.parameters = [];
    expect(() => blueprintConstants(malformed)).toThrow("two compile-time parameters");
  });
});

describe("GameChanger script encoding", () => {
  it("preserves Flat bytes and accepts raw, single and double CBOR forms", () => {
    expect(normalizeScriptHex("010000222499")).toBe("4746010000222499");
    expect(normalizeScriptHex("46010000222499")).toBe("4746010000222499");
    expect(normalizeScriptHex("4746010000222499")).toBe("4746010000222499");
    expect(normalizeScriptHex("4746010000222499".toUpperCase())).toBe("4746010000222499");
    expect(() => normalizeScriptHex("484746010000222499")).toThrow("at most two");
    expect(() => normalizeScriptHex("59010001")).toThrow("byte-string length");
    expect(() => normalizeScriptHex("")).toThrow("hexadecimal");
    for (const intent of Object.values(intents)) {
      const script = field(intent, "run.constants.value.giftCard") as string;
      // This validator exceeds 255 bytes, so both headers are 16-bit.
      expect(script).toMatch(/^59[0-9a-f]{4}59/);
      expect(normalizeScriptHex(script)).toBe(script);
      expect(normalizeScriptHex(script.slice(12))).toBe(script);
    }
  });
});

describe("argument checks", () => {
  it("accepts 1–32 UTF-8 byte names and ledger-sized whole lovelace", () => {
    expect(isTokenName("Gift")).toBe(true);
    expect(isTokenName("é".repeat(16))).toBe(true);
    for (const name of ["", "é".repeat(17), "\x1b[31mGift", "a​b", 7]) expect(isTokenName(name)).toBe(false);
    expect(isLovelace("18446744073709551615")).toBe(true);
    for (const amount of ["0", "-1", "1.5", "01", "18446744073709551616", 5]) expect(isLovelace(amount)).toBe(false);
  });
});

describe("Gift Card intents", () => {
  it("uses the standard parameter ABI and Mint/Burn redeemers", () => {
    expect(intents.create.isolateCache).toBe(true);
    expect(intents.redeem.isolateCache).toBe(true);
    expect(field(intents.create, "run.parameters.run.1")).toEqual({ constructor: 0, fields: [{ bytes: "{get('cache.seed.txHash')}" }, { int: "{get('cache.seed.index')}" }] });
    expect(field(intents.create, "run.build.tx.witnesses.plutus.consumers.0.redeemer.dataHex")).toBe("d87980");
    expect(field(intents.redeem, "run.build.tx.witnesses.plutus.consumers.0.redeemer.dataHex")).toBe("d87a80");
    expect(field(intents.create, "run.build.tx.mints.token.assets.0.quantity")).toBe("1");
    expect(field(intents.redeem, "run.build.tx.mints.token.assets.0.quantity")).toBe("-1");
    expect(field(intents.redeem, "run.gift")).toBeUndefined();
    expect(field(intents.redeem, "run.build.tx.inputs.gift.txHash")).toBe("{get('args.giftTxHash')}");
    expect(field(intents.create, "run.receipt.run.transactions")).toBe("{get('cache.submit.txsExtended')}");
  });
  it("has valid built JSON according to the official schema", () => {
    for (const action of ["create", "redeem"] as const) {
      expect(field(intents[action], "run.sign.detailedPermissions")).toBe(false);
      expect(field(intents[action], "run.sign.extraPermissions")).toBeUndefined();
      const report = JSON.parse(readFileSync(resolve(root, `.cache/${action}.validation.json`), "utf8"));
      expect(report.isValid).toBe(true);
      expect(report.errors).toEqual([]);
      expect(report.warnings).toEqual([]);
      // The CLI launches the strict JSON in dist/, which matches the bundled intents.
      expect(JSON.parse(readFileSync(resolve(root, `dist/intents/${action}.gcscript.json`), "utf8"))).toEqual(intents[action]);
    }
  });
  it("uses the supplied UTxO and signs only the gift transaction", () => {
    expect(hasBundledBlueprint()).toBe(true);
    expect(field(intents.create, "run.funding")).toBeUndefined();
    expect(field(intents.create, "run.seed.run.txHash")).toBe("{get('args.seedTxHash')}");
    expect(field(intents.create, "run.validate.run.seed")).toContain("assert(");
    expect(field(intents.create, "run.sign.txs.gift")).toBe("{get('cache.build.txHex')}");
    expect(field(intents.create, "run.receipt.run.seedTxHash")).toBe("{get('cache.seed.txHash')}");
    for (const intent of Object.values(intents)) expect(JSON.stringify(intent)).not.toContain('"type":"query"');
  });
});

describe("GiftCardContract", () => {
  it("rejects unsupported networks", () => {
    expect(() => new GiftCardContract({ network: "preview" as never })).toThrow("preprod and mainnet");
  });
  it("explains how to build a missing blueprint", () => {
    const withoutScripts = structuredClone(intents);
    (withoutScripts.create.run as { constants: { value: { giftCard: string } } }).constants.value.giftCard = "";
    expect(() => new GiftCardContract({ intents: withoutScripts }).createGiftCard("gift", seed, 1n)).toThrow("No blueprint bundled");
  });
  it("preserves BigInt amounts and isolates per-call arguments", () => {
    const contract = new GiftCardContract();
    const amount = 9007199254740993n;
    const first = contract.createGiftCard("gift", seed, amount);
    const second = contract.createGiftCard("other", seed, 1n);
    expect(first.args).toMatchObject({ tokenName: "gift", giftId: `gift-card-${seed.txHash}-0`, seedTxHash: seed.txHash, seedIndex: "0", lovelace: amount.toString() });
    expect(second.args).not.toEqual(first.args);
    expect(intents.create.args).not.toEqual(first.args);
    expect(contract.redeemGiftCard({ tokenName: "gift", seed }).args).toMatchObject({ tokenName: "gift", giftId: `gift-card-${seed.txHash}-0`, seedTxHash: seed.txHash, seedIndex: "0" });
    expect(() => contract.createGiftCard("é".repeat(17), seed, 1n)).toThrow("UTF-8");
    expect(() => contract.createGiftCard("gift", { ...seed, outputIndex: -1 }, 1n)).toThrow("output index");
    expect(() => contract.createGiftCard("gift", { ...seed, txHash: "bad" }, 1n)).toThrow("64 hexadecimal");
    expect(() => contract.createGiftCard("gift", seed, 0n)).toThrow("positive");
  });
  it("redeems a known output directly and finds an unknown one by its token", () => {
    const contract = new GiftCardContract();
    const known = contract.redeemGiftCard({ tokenName: "gift", seed, giftTxHash: "cd".repeat(32), giftIndex: 1, datumHex: "d87980" });
    expect(known.args).toMatchObject({ giftTxHash: "cd".repeat(32), giftIndex: "1", datumHex: "d87980" });
    expect(field(known, "run.gift")).toBeUndefined();
    const queried = contract.redeemGiftCard({ tokenName: "gift", seed });
    const steps = Object.keys(queried.run as object);
    expect(steps[steps.indexOf("address") + 1]).toBe("gift");
    expect(field(queried, "run.gift.get.kind")).toBe("BeaconToken");
    expect(field(queried, "run.build.tx.inputs.gift.txHash")).toBe("{get('cache.gift.txHash')}");
    expect(field(intents.redeem, "run.build.tx.inputs.gift.txHash")).toBe("{get('args.giftTxHash')}");
  });
  it("composes valid intents for the simple and the explicit-UTxO API", async () => {
    const contract = new GiftCardContract();
    const create = contract.createGiftCard("FirstGift", 9007199254740993n);
    const redeem = contract.redeemGiftCard({ tokenName: "FirstGift" });
    expect(field(create, "args.giftId")).toBe(field(redeem, "args.giftId"));
    expect(field(create, "args.lovelace")).toBe("9007199254740993");
    expect(field(create, "run.seed.type")).toBe("macro");
    for (const intent of [create, redeem, contract.createGiftCard("Explicit", seed, 1n), contract.redeemGiftCard({ tokenName: "Explicit", seed })]) {
      const report = JSON.parse(gc.utils.dataURIToBuffer(await gc.validate.file({ input: JSON.stringify(intent), useSchema: schema() })).toString("utf8"));
      expect(report.errors).toEqual([]);
      expect(report.isValid).toBe(true);
    }
  });
  it("round-trips links and validates callback protocols", async () => {
    const contract = new GiftCardContract({ network: "mainnet" });
    const url = new URL(await contract.toUrl(intents.create, "https://example.com/sub/return.html"));
    expect(url.searchParams.get("networkTag")).toBe("mainnet");
    const decoded = await gc.encodings.msg.decoder(url.pathname.split("/").at(-1)!);
    expect(decoded.returnURLPattern).toBe("https://example.com/sub/return.html");
    expect(decoded).toMatchObject({ transport: "url", encoding: "gzip" });
    expect(intents.create.returnURLPattern).toBeUndefined();
    expect(() => withReturnUrl(intents.create, "javascript:alert(1)")).toThrow("HTTP");
    await expect(contract.toUrl(intents.create, "javascript:alert(1)")).rejects.toThrow("HTTP");
    const plain = await gc.encodings.msg.decoder(new URL(await contract.toUrl(intents.create)).pathname.split("/").at(-1)!);
    expect(plain.returnURLPattern).toBeUndefined();
    const receipt = { transactions: { gift: { status: "error", error: "Rejected" } } };
    const payload = await gc.encodings.msg.encoder({ exports: { giftCard: receipt } }, { encoding: "gzip" });
    expect(await contract.decodeResult(payload)).toEqual({ giftCard: receipt });
    const invalid = await gc.encodings.msg.encoder({ exports: {} }, { encoding: "gzip" });
    await expect(contract.decodeResult(invalid)).rejects.toThrow("receipt");
  });
});

describe("package entry points", () => {
  it("builds a browser-safe root export and a separate Node subpath", () => {
    for (const file of ["index.js", "contract.js", "protocol.js", "intents.generated.js"]) {
      expect(readFileSync(resolve(root, "dist", file), "utf8")).not.toMatch(/node:|from ["'](?:fs|path|http|dotenv)["']/);
    }
    for (const file of ["index.d.ts", "node.js", "node.d.ts"]) expect(existsSync(resolve(root, "dist", file))).toBe(true);
    const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
    expect(pkg.exports["."].import).toBe("./dist/index.js");
    expect(pkg.exports["./node"].import).toBe("./dist/node.js");
  });
  it("bundles the root export for a browser with GameChanger's browser build and no Node code", async () => {
    // What a frontend bundler does with `import { GiftCardContract } from "<project>-off-chain"`.
    const result = await build({
      entryPoints: [resolve(root, "dist/index.js")], bundle: true, platform: "browser", format: "esm",
      write: false, metafile: true, logLevel: "silent", absWorkingDir: root,
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs).toContain("node_modules/@gamechanger-finance/gc/dist/browser.js");
    expect(inputs.filter(input => /^node:|gc\/dist\/nodejs|\/jsdom\/|dotenv|express/.test(input))).toEqual([]);
    expect(inputs.filter(input => input.startsWith("dist/")).sort()).toEqual(["dist/contract.js", "dist/index.js", "dist/intents.generated.js", "dist/protocol.js"]);
  });
  it("type-checks and runs the exported library without special TypeScript import flags", () => {
    const fixture = mkdtempSync(resolve(root, ".cache/consumer-"));
    try {
      const file = resolve(fixture, "index.ts");
      writeFileSync(file, `import { GiftCardContract, type GiftCard } from "../../dist/index.js";
const receipt: GiftCard = { tokenName: "TypedGift", seed: { txHash: "ab".repeat(32), outputIndex: 0 } };
const hash: string = receipt.seed.txHash;
const contract = new GiftCardContract();
const url = await contract.toUrl(contract.createGiftCard("TypedGift", 5000000n));
if (hash.length !== 64 || !url.includes("networkTag=preprod")) throw new Error("Unexpected consumer result");
`);
      const tsc = resolve(root, "node_modules/typescript/bin/tsc");
      const typed = spawnSync(process.execPath, [tsc, "--noEmit", "--strict", "--skipLibCheck", "--target", "ES2022", "--module", "NodeNext", "--moduleResolution", "NodeNext", file], { cwd: root, encoding: "utf8" });
      expect(typed.stdout + typed.stderr).toBe("");
      expect(typed.status).toBe(0);
      const executed = spawnSync(process.execPath, ["--import", "tsx", file], { cwd: root, encoding: "utf8" });
      expect(executed.stderr).toBe("");
      expect(executed.status).toBe(0);
    } finally {
      if (fixture.startsWith(resolve(root, ".cache/consumer-")) && realpathSync(fixture) === fixture) rmSync(fixture, { recursive: true });
    }
  });
});
