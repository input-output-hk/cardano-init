import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { blueprintConstants } from "./protocol.ts";
import { formatAda, summary, toLovelace } from "./cli.ts";
import { box, cells, cli, panel, terminal } from "./console.ts";
import { validateGift } from "./intents.ts";
import { requestTestAda } from "./provider.ts";

// The CLI: arguments, terminal output and its fallbacks, the Preview → Preprod
// switch, safe rebuilds and cleanup, and the optional examples/ directory.

const root = resolve(import.meta.dirname, "..");
const schema = () => JSON.parse(readFileSync(resolve(root, ".cache/schema.json"), "utf8"));
const blueprint = {
  preamble: { plutusVersion: "v3" },
  validators: [
    { title: "example.gift_card.mint", compiledCode: "4746010000222499", parameters: [{}, {}] },
    { title: "example.redeem.spend", compiledCode: "46010000222499", parameters: [{}, {}] },
  ],
};

/** A disposable copy of the component under .cache/, never the real sources. */
function fixture(prefix: string, base = "") {
  const path = mkdtempSync(resolve(root, `.cache/${prefix}-`));
  cpSync(resolve(root, "src"), resolve(path, base, "src"), { recursive: true, filter: source => !source.endsWith(".test.ts") });
  return {
    path, component: resolve(path, base),
    remove: () => { if (path.startsWith(resolve(root, `.cache/${prefix}-`)) && realpathSync(path) === path) rmSync(path, { recursive: true }); },
  };
}

function run(args: string[], cwd = root, env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", resolve(cwd, "src/cli.ts"), ...args], { cwd, encoding: "utf8", env: { ...process.env, GC_INVOKED_FROM: "", ...env } });
}

describe("terminal output", () => {
  it("shows one build action and keeps long wallet URLs out of onboarding", () => {
    for (const columns of [12, 26, 34, 80]) {
      const output = summary("preprod", "DemoGift", "5000000", { columns, tty: true, color: false });
      expect(output).not.toContain("\x1b");
      expect(output).toContain("5 tADA");
      expect(output).toContain("just -f off-chain/Justfile wallet");
      expect(output).not.toContain("http");
      for (const line of output.split("\n").filter(line => /^[╭│╰]/.test(line))) {
        expect(Array.from(line).length).toBeLessThanOrEqual(columns);
      }
    }
    const live = summary("mainnet", "Gift", "9007199254740993", { url: "http://127.0.0.1:8080/", tty: false });
    expect(live).toContain("9007199254.740993 ADA");
    expect(live).toContain("http://127.0.0.1:8080/");
    expect(live).not.toContain("airdrop");
    expect(live).not.toMatch(/[╭╰\x1b]/);
  });
  it("reads CLI amounts in ADA and prints commands from where just ran", () => {
    expect(toLovelace("5")).toBe("5000000");
    expect(toLovelace("2.5")).toBe("2500000");
    expect(toLovelace("0.000001")).toBe("1");
    for (const ada of ["-1", "1.1234567", "1e6", "", "5 "]) expect(() => toLovelace(ada)).toThrow("ADA");
    expect(formatAda("2500000", "preprod")).toBe("2.5 tADA");
    expect(formatAda("2000000", "mainnet")).toBe("2 ADA");
    expect(cli("status", {})).toBe("just -f off-chain/Justfile status");
    expect(cli("status", { GC_INVOKED_FROM: root })).toBe("just status");
    expect(cli("status", { GC_INVOKED_FROM: resolve(root, "..") })).toBe(`just -f ${basename(root)}/Justfile status`);
    expect(cli("status", { GC_INVOKED_FROM: "/nonexistent/path" })).toBe("just -f off-chain/Justfile status");
  });
  it("degrades boxes, emoji and links on plain terminals", () => {
    const plain = box("Title", ["row", null, [["styled", "cyan"]]], { tty: false, color: false });
    expect(plain).toBe("Title\nrow\n\nstyled");
    const linux = panel("create", ["Gift"], { tty: true, unicode: false, color: false, columns: 80 });
    expect(linux).not.toMatch(/[╭●🔒]/u);
    expect(linux).toContain("Step 2 of 3");
    const fancy = panel("create", ["Gift"], { tty: true, unicode: true, color: false, columns: 80 });
    for (const line of fancy.split("\n")) expect(cells(line)).toBe(cells(fancy.split("\n")[0]!));
    const wrapped = box("A very long title that needs more than one line to fit", ["a row"], { tty: true, unicode: true, color: false, columns: 30 });
    for (const line of wrapped.split("\n")) expect(cells(line)).toBe(26 + 4);
    expect(terminal({ isTTY: true }, { TERM: "xterm-256color" }).links).toBe(false);
    expect(terminal({ isTTY: true }, { TERM_PROGRAM: "vscode" }).links).toBe(true);
    expect(terminal({ isTTY: true }, { TERM_PROGRAM: "vscode", FORCE_HYPERLINK: "0" }).links).toBe(false);
    expect(terminal({ isTTY: true }, { TERM_PROGRAM: "vscode", TMUX: "1" }).links).toBe(false);
    expect(terminal({ isTTY: true }, { TERM: "linux" }).unicode).toBe(false);
    expect(terminal({ isTTY: true }, { NO_COLOR: "" }).color).toBe(false);
    expect(terminal({ isTTY: false }, {}).tty).toBe(false);
  });
  it("rejects invalid CLI amounts and terminal-control token names before generating", () => {
    for (const amount of ["0", "-1", "1.1", "1e6", "18446744073709551616"]) expect(() => validateGift("Gift", amount)).toThrow("lovelace");
    expect(() => validateGift("\x1b[31mGift", "5000000")).toThrow("control");
    expect(() => validateGift("é".repeat(17), "5000000")).toThrow("UTF-8");
    expect(() => validateGift("Gift", "9007199254740993")).not.toThrow();
  });
});

describe("commands", () => {
  it("shows every command and the advanced arguments in help", () => {
    const result = run(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("create [name] [ADA] [wallet-address]");
    expect(result.stdout).toContain("redeem [name-or-address]");
    expect(result.stdout).toContain("Edit intents on an online IDE");
    for (const command of ["wallet", "create", "redeem", "status", "faucet", "studio", "outputs", "build", "test", "clean"]) expect(result.stdout).toContain(command);
    expect(result.stdout).not.toContain("\x1b");
  });
  it("keeps CLI failures actionable without replacing built intents", () => {
    const before = readFileSync(resolve(root, "dist/intents/create.gcscript.json"), "utf8");
    for (const args of [["unknown"], ["create", "Gift", "0"], ["status", "extra"]]) {
      const result = run(args);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/Invalid command or arguments|positive whole lovelace/);
    }
    for (const args of [["create", "Gift", "1.2345678"], ["create", "Gift", "1e6"]]) {
      const result = run(args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Amount is in ADA");
    }
    expect(readFileSync(resolve(root, "dist/intents/create.gcscript.json"), "utf8")).toBe(before);
  });
  it("asks for a wallet, then for a provider, before creating", () => {
    const env = { CARDANO_NETWORK: "preprod", WALLET_ADDRESS: "", BLOCKFROST_URL: "", DEMETER_API_KEY: "" };
    const noWallet = run(["create"], root, env);
    expect(noWallet.status).toBe(1);
    expect(noWallet.stderr).toContain("Connect your Preprod wallet first");
    expect(noWallet.stderr).toContain("just -f off-chain/Justfile wallet");
    const address = "addr_test1" + "q".repeat(55);
    const noProvider = run(["create", "MyGift", "2.5", address], root, env);
    expect(noProvider.status).toBe(1);
    expect(noProvider.stderr).toContain("create a Blockfrost port for Preprod");
    expect(noProvider.stderr).toContain("DEMETER_API_KEY=<your Demeter key>");
    expect(noProvider.stderr).toContain(`just -f off-chain/Justfile create MyGift 2.5 ${address}`);
  });
  it("prints the official faucet form and the address to paste without a key", () => {
    const address = "addr_test1" + "q".repeat(55);
    const result = run(["faucet", address], root, { CARDANO_NETWORK: "preprod", CARDANO_FAUCET_API_KEY: "" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("https://docs.cardano.org/cardano-testnet/tools/faucet/");
    expect(result.stdout.split("\n")).toContain(address);
  });
});

it("posts once to the official faucet without leaking the key in errors", async () => {
  const address = "addr_test1" + "q".repeat(55);
  let calls = 0;
  const request = async (url: URL, options: RequestInit) => {
    calls++;
    expect(url.origin).toBe("https://faucet.preprod.world.dev.cardano.org");
    expect(url.pathname).toBe(`/send-money/${address}`);
    expect(url.searchParams.get("api_key")).toBe("fake+key");
    expect(options).toMatchObject({ method: "POST", redirect: "error" });
    return new Response(null, { status: calls === 1 ? 200 : 429 });
  };
  await expect(requestTestAda(address, "fake+key", request)).resolves.toBeUndefined();
  await expect(requestTestAda(address, "fake+key", request)).rejects.toThrow("rate limit");
  await expect(requestTestAda(address.replace("addr_test1", "addr1"), "fake+key", request)).rejects.toThrow("addr_test1");
  expect(calls).toBe(2);
  await expect(requestTestAda(address, "fake+key", async () => {
    throw new Error("fake+key");
  })).rejects.toMatchObject({ message: "No response from the faucet. Check your wallet before requesting again." });
});

describe("rebuild and cleanup safety", () => {
  let copy: ReturnType<typeof fixture>;
  let intents: typeof import("./intents.ts");
  let files: typeof import("./files.ts");
  beforeAll(async () => {
    copy = fixture("cleanup");
    intents = await import(/* @vite-ignore */ pathToFileURL(resolve(copy.path, "src/intents.ts")).href);
    files = await import(/* @vite-ignore */ pathToFileURL(resolve(copy.path, "src/files.ts")).href);
  });
  afterAll(() => copy?.remove());
  it("refreshes stale constants, preserves comments and repeats deterministically", async () => {
    const source = resolve(copy.path, "src/intents/create.gcscript.jsonc");
    writeFileSync(source, "// Keep this application comment.\n" + readFileSync(source, "utf8"));
    const constants = blueprintConstants(blueprint);
    await intents.buildIntents(constants, schema());
    const first = readFileSync(source, "utf8");
    expect(first).toContain("// Keep this application comment.");
    const next = { ...constants, giftCard: "aabbcc" };
    const built = await intents.buildIntents(next, schema());
    expect(built.create.run.constants.value.giftCard).toBe("4443aabbcc");
    expect(readFileSync(source, "utf8")).not.toBe(first);
    const updated = readFileSync(source, "utf8");
    await intents.buildIntents(next, schema());
    expect(readFileSync(source, "utf8")).toBe(updated);
  });
  it("refuses an intent without the blueprint markers", async () => {
    const source = resolve(copy.path, "src/intents/redeem.gcscript.jsonc");
    const saved = readFileSync(source, "utf8");
    writeFileSync(source, saved.replace("// BEGIN BLUEPRINT CONSTANTS", "// constants"));
    try { await expect(intents.buildIntents(blueprintConstants(blueprint), schema())).rejects.toThrow("BLUEPRINT CONSTANTS markers"); }
    finally { writeFileSync(source, saved); }
  });
  it("refuses cleanup symlinks, then cleans only generated directories", () => {
    for (const name of ["dist", "examples/dist", "data"]) mkdirSync(resolve(copy.path, name), { recursive: true });
    writeFileSync(resolve(copy.path, "data/keep.json"), "{}\n");
    writeFileSync(resolve(copy.path, "examples/generate.ts"), "// kept\n");
    const original = readFileSync(resolve(copy.path, "src/intents/create.gcscript.jsonc"), "utf8");
    const link = resolve(copy.path, "dist/source-link");
    symlinkSync(resolve(copy.path, "src"), link);
    expect(() => files.clean()).toThrow("symlinks");
    expect(existsSync(resolve(copy.path, "dist"))).toBe(true);
    unlinkSync(link);
    files.clean();
    for (const name of ["dist", "examples/dist", ".cache"]) expect(existsSync(resolve(copy.path, name))).toBe(false);
    expect(readFileSync(resolve(copy.path, "data/keep.json"), "utf8")).toBe("{}\n");
    expect(readFileSync(resolve(copy.path, "examples/generate.ts"), "utf8")).toBe("// kept\n");
    expect(readFileSync(resolve(copy.path, "src/intents/create.gcscript.jsonc"), "utf8")).toBe(original);
  });
  it("refuses to write through a broken symlink", async () => {
    const source = resolve(copy.path, "src/intents/create.gcscript.jsonc");
    const saved = readFileSync(source, "utf8");
    unlinkSync(source);
    symlinkSync(resolve(copy.path, "missing.jsonc"), source);
    try {
      await expect(intents.buildIntents(blueprintConstants(blueprint), schema())).rejects.toThrow("symlink");
      expect(existsSync(resolve(copy.path, "missing.jsonc"))).toBe(false);
    } finally {
      unlinkSync(source);
      writeFileSync(source, saved);
    }
  });
  it("saves the wallet address in .env without touching other settings", () => {
    writeFileSync(resolve(copy.path, ".env"), "# keep\nBLOCKFROST_URL=https://example\nexport WALLET_ADDRESS=old");
    files.saveSetting("WALLET_ADDRESS", "addr_test1new", copy.path);
    expect(readFileSync(resolve(copy.path, ".env"), "utf8")).toBe("# keep\nBLOCKFROST_URL=https://example\nWALLET_ADDRESS=addr_test1new");
    expect(() => files.saveSetting("WALLET_ADDRESS", "a\nB=c", copy.path)).toThrow("Invalid");
  });
});

describe("network migration", () => {
  let copy: ReturnType<typeof fixture>;
  let node: typeof import("./env.ts");
  const previous = process.env.CARDANO_NETWORK;
  beforeAll(async () => {
    copy = fixture("network", "off-chain");
    node = await import(/* @vite-ignore */ pathToFileURL(resolve(copy.component, "src/env.ts")).href);
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.CARDANO_NETWORK;
    else process.env.CARDANO_NETWORK = previous;
    copy?.remove();
  });
  it("migrates only Preview and preserves unrelated configuration", () => {
    const file = resolve(copy.path, ".env");
    writeFileSync(file, "# Shared configuration\nCARDANO_NETWORK=preview\nEXAMPLE_SETTING=keep\n");
    process.env.CARDANO_NETWORK = "preview";
    expect(node.configureNetwork()).toBe("preprod");
    expect(readFileSync(file, "utf8")).toBe("# Shared configuration\nCARDANO_NETWORK=preprod\nEXAMPLE_SETTING=keep\n");
    expect(process.env.CARDANO_NETWORK).toBe("preprod");
    expect(node.configureNetwork()).toBe("preprod");
    process.env.CARDANO_NETWORK = "mainnet";
    expect(node.configureNetwork()).toBe("mainnet");
    expect(readFileSync(file, "utf8")).toContain("CARDANO_NETWORK=preprod");
    process.env.CARDANO_NETWORK = "unknown";
    expect(() => node.configureNetwork()).toThrow("CARDANO_NETWORK");
  });
  it("refuses symlinked configuration without touching its target", () => {
    const file = resolve(copy.path, ".env");
    const target = resolve(copy.path, "fixture.env");
    writeFileSync(target, "CARDANO_NETWORK=preview\n");
    unlinkSync(file);
    symlinkSync(target, file);
    process.env.CARDANO_NETWORK = "preview";
    expect(() => node.configureNetwork()).toThrow("symlink");
    expect(readFileSync(target, "utf8")).toBe("CARDANO_NETWORK=preview\n");
    unlinkSync(file);
  });
  it("reads the project .env, then local overrides, and keeps shell variables first", () => {
    const keys = ["BLOCKFROST_URL", "BLOCKFROST_PROJECT_ID", "DEMETER_API_KEY", "GC_PORT"] as const;
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    process.env.GC_PORT = "9999";
    writeFileSync(resolve(copy.path, ".env"), "BLOCKFROST_URL=https://shared\nBLOCKFROST_PROJECT_ID=shared\nDEMETER_API_KEY=project-key\nGC_PORT=1\n");
    writeFileSync(resolve(copy.component, ".env"), "BLOCKFROST_URL=\nBLOCKFROST_PROJECT_ID=local\n");
    try {
      node.loadEnvironment(copy.component);
      expect(process.env.BLOCKFROST_URL).toBe("https://shared");
      expect(process.env.BLOCKFROST_PROJECT_ID).toBe("local");
      // The cardano-init README tells users to put the Demeter key in the project .env.
      expect(process.env.DEMETER_API_KEY).toBe("project-key");
      expect(process.env.GC_PORT).toBe("9999");
    } finally {
      for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    }
  });
});

describe("optional examples", () => {
  it("prints a friendly rebuild hint, not an error, when examples/ is deleted", () => {
    const copy = fixture("no-examples");
    try {
      for (const command of ["studio", "outputs"]) {
        const result = run([command], copy.path, { CARDANO_NETWORK: "preprod" });
        expect(result.status).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toContain("Examples not included");
        expect(result.stdout).toContain("git checkout -- off-chain/examples");
        expect(result.stdout).toContain(`just -f off-chain/Justfile ${command}`);
        expect(result.stdout).not.toMatch(/Error|✗/);
      }
    } finally { copy.remove(); }
  });
});
