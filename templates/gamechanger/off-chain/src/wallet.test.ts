import { afterAll, beforeAll, describe, expect, it } from "vitest";
import gc from "@gamechanger-finance/gc";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { resolve } from "node:path";
import { serve, walletAction } from "./wallet.ts";
import { addGift, createStore, launchGift, type Card } from "./store.ts";
import { normalizeConstants, withReturnUrl, type Action } from "./protocol.ts";
import { blockfrost, confirmGift, selectSeed, verifyGift } from "./provider.ts";

// A disposable copy of the component's sources, without the tests.
const copySources = (from: string, to: string) =>
  cpSync(resolve(from, "src"), resolve(to, "src"), { recursive: true, filter: source => !source.endsWith(".test.ts") });

describe("CLI wallet returns", () => {
  const root = resolve(import.meta.dirname, "..");
  const seedTxHash = "ab".repeat(32);
  const giftTxHash = "cd".repeat(32);
  const redeemAddress = "addr_test1" + "q".repeat(55);
  const burnHash = "ef".repeat(32);
  let fixture: string;
  let id: string;
  beforeAll(() => {
    fixture = mkdtempSync(resolve(root, ".cache/cli-"));
    cpSync(resolve(root, "dist/intents"), resolve(fixture, "dist/intents"), { recursive: true });
    // The fixtures use Preprod addresses, whatever network the project is built for.
    const project = resolve(fixture, "dist/project.json");
    cpSync(resolve(root, "dist/project.json"), project);
    writeFileSync(project, JSON.stringify({ ...JSON.parse(readFileSync(project, "utf8")), network: "preprod" }));
    id = addGift({ seedTxHash, seedIndex: "0" }, fixture).id;
  });
  afterAll(() => {
    if (fixture.startsWith(resolve(root, ".cache/cli-")) && realpathSync(fixture) === fixture) rmSync(fixture, { recursive: true });
  });
  async function payload(action: string, txHash: string, extra = {}, status = "confirmed") {
    const giftCard = {
      action, giftId: id, tokenName: "DemoGift", seedTxHash, seedIndex: 0,
      giftTxHash, giftIndex: 1, redeemAddress, datumHex: "d87980", policyId: "12".repeat(28),
      assetNameHex: Buffer.from("DemoGift").toString("hex"),
      transactions: { gift: { txHash, status, error: "" } }, ...extra,
    };
    return gc.encodings.msg.encoder({ exports: { giftCard } }, { encoding: "gzip" });
  }

  it("waits for two correlated wallet returns and persists the redeem arguments", async () => {
    const store = createStore(fixture);
    for (const action of ["create", "redeem"]) {
      let show!: (url: string) => void;
      const link = new Promise<string>(resolve => { show = resolve; });
      const saved = store.read(id);
      delete saved.programs[action].run.sign.detailedPermissions;
      store.save(saved);
      const complete = walletAction(saved, action, show, fixture);
      const code = await gc.encodings.msg.decoder(new URL(await link).pathname.split("/").at(-1)!);
      expect(code.args.action).toBe(action);
      expect(code.args.seedTxHash).toBe(seedTxHash);
      expect(code.run.constants.value.giftCard).toMatch(/^59[0-9a-f]{4}59/);
      expect(code.run.sign.detailedPermissions).toBe(false);
      if (action === "redeem") expect(code.args).toMatchObject({ giftTxHash, giftIndex: "1", datumHex: "d87980" });
      expect((await fetch(code.returnURLPattern + "?result=" + await payload("wrong-action", burnHash))).status).toBe(400);
      const result = await fetch(code.returnURLPattern + "?result=" + await payload(action, action === "create" ? giftTxHash : burnHash));
      expect(result.status).toBe(200);
      expect(await result.text()).toContain("Return to your terminal.");
      expect((await complete).run.result.kind).toBe("wallet-confirmed");
      expect(createStore(fixture).read(id).status).toBe("new");
    }
  });

  it("launches the same wallet intents as composing the saved gift by hand", async () => {
    // The CLI composes through GiftCardContract. This is what it did before, written out,
    // except that each intent now gets only its own arguments: Create no longer
    // carries the unused redeem fields (giftTxHash, giftIndex, datumHex).
    const byHand = (card: Card, action: Action, runId: string, origin: string) => {
      const code = structuredClone(card.programs[action]);
      code.run.constants.value = normalizeConstants(code.run.constants.value);
      code.run.sign.detailedPermissions = false;
      const own = Object.fromEntries(Object.keys(code.args).map(key => [key, card.args[key] ?? code.args[key]]));
      code.args = { ...code.args, ...own, action, giftId: card.id };
      return withReturnUrl(code, `${origin}/return/${card.id}/${runId}`);
    };
    const card = createStore(fixture).read(id);
    // An older saved gift: detailed permissions on, redeem arguments from a confirmed Create.
    card.programs.create.run.sign.detailedPermissions = true;
    Object.assign(card.args, { giftTxHash, giftIndex: "1", datumHex: "d87980" });
    const origin = "http://127.0.0.1:8080";
    for (const action of ["create", "redeem"] as const) {
      const { url, runId } = await launchGift(card, action, origin, fixture);
      const launched = await gc.encodings.msg.decoder(new URL(url).pathname.split("/").at(-1)!);
      expect(launched).toEqual(byHand(card, action, runId, origin));
    }
  });

  it("preserves the first valid return and bounds gzip expansion", async () => {
    const server = serve(0, { root: fixture, onReturn() {} });
    await once(server, "listening");
    try {
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const store = createStore(fixture);
      const { runId } = await launchGift(store.read(id), "redeem", origin, fixture);
      const route = `${origin}/return/${id}/${runId}?result=`;
      expect((await fetch(route + await payload("redeem", burnHash, { oversized: "x".repeat(1_100_000) }))).status).toBe(400);
      expect((await fetch(route + await payload("redeem", burnHash, { giftIndex: 3 }))).status).toBe(400);
      expect((await fetch(route + await payload("redeem", burnHash, { policyId: "56".repeat(28) }))).status).toBe(400);
      const returned = await payload("redeem", burnHash);
      expect((await fetch(route + returned)).status).toBe(200);
      expect((await fetch(route + returned)).status).toBe(200);
      expect((await fetch(route + await payload("redeem", burnHash, {}, "pending"))).status).toBe(409);
      expect((await fetch(origin + "/")).status).toBe(404);
      expect((await fetch(origin + "/api/gifts")).status).toBe(404);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  });

  it("uses custom Blockfrost prefixes and optional authentication", async () => {
    const configs = [
      [{ BLOCKFROST_URL: "https://cardano-preprod.blockfrost.io", BLOCKFROST_PROJECT_ID: "sample" }, "/api/v0/", "project_id"],
      [{ BLOCKFROST_URL: "https://cardano-preprod.blockfrost-m1.dmtr.host", BLOCKFROST_PROJECT_ID: "sample" }, "/", "project_id"],
      [{ BLOCKFROST_URL: "https://proxy.example/blockfrost/api/v0", BLOCKFROST_PROJECT_ID: "sample", BLOCKFROST_AUTH_HEADER: "dmtr-api-key" }, "/blockfrost/api/v0/", "dmtr-api-key"],
      [{ BLOCKFROST_URL: "http://local.example/custom/" }, "/custom/", null],
    ] as const;
    for (const [env, prefix, header] of configs) {
      const api = blockfrost("preprod", env, async (url: URL, options: RequestInit) => {
        expect(url.pathname).toBe(prefix + `addresses/${redeemAddress}/utxos`);
        expect(header ? new Headers(options.headers).get(header) : new Headers(options.headers).has("project_id")).toBe(header ? "sample" : false);
        return Response.json([{ tx_hash: seedTxHash, output_index: 0, amount: [{ unit: "lovelace", quantity: "8000000" }] }]);
      });
      await expect(selectSeed(api, redeemAddress, "preprod")).resolves.toEqual({ seedTxHash, seedIndex: "0" });
    }
  });

  it("uses Demeter's endpoint for DEMETER_API_KEY unless BLOCKFROST_URL is set", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const record = async (url: URL, options: RequestInit) => {
      seen.push({ url: url.href, headers: new Headers(options.headers) });
      if (url.pathname.endsWith("/genesis")) return Response.json({ network_magic: url.hostname.includes("mainnet") ? 764824073 : 1 });
      return Response.json({});
    };
    // The key is in the hostname, one endpoint per network, and no auth header is sent.
    await blockfrost("preprod", { DEMETER_API_KEY: "dmtr_key1", BLOCKFROST_PROJECT_ID: "ignored" }, record).get("epochs/latest");
    await blockfrost("mainnet", { DEMETER_API_KEY: " dmtr_key1 " }, record).get("epochs/latest");
    // Each client checks the key's network once, through /genesis, before its first read.
    expect(seen.map(({ url }) => url)).toEqual([
      "https://dmtr_key1.cardano-preprod.blockfrost-m1.demeter.run/api/v0/genesis",
      "https://dmtr_key1.cardano-preprod.blockfrost-m1.demeter.run/api/v0/epochs/latest",
      "https://dmtr_key1.cardano-mainnet.blockfrost-m1.demeter.run/api/v0/genesis",
      "https://dmtr_key1.cardano-mainnet.blockfrost-m1.demeter.run/api/v0/epochs/latest",
    ]);
    expect(seen.every(({ headers }) => !headers.has("project_id"))).toBe(true);
    // An explicit endpoint wins, so existing BLOCKFROST_URL setups keep working.
    await blockfrost("preprod", { DEMETER_API_KEY: "dmtr_key1", BLOCKFROST_URL: "https://cardano-preprod.blockfrost-m1.dmtr.host", BLOCKFROST_PROJECT_ID: "port" }, record).get("epochs/latest");
    expect(seen.at(-1)!.url).toBe("https://cardano-preprod.blockfrost-m1.dmtr.host/epochs/latest");
    expect(seen.at(-1)!.headers.get("project_id")).toBe("port");
    // Demeter routes by key: a Preprod key on the Mainnet endpoint answers with Preprod data.
    const wrongNetwork = blockfrost("mainnet", { DEMETER_API_KEY: "dmtr_key1" }, async () => Response.json({ network_magic: 1 }));
    await expect(wrongNetwork.get("epochs/latest")).rejects.toThrow("DEMETER_API_KEY is not a mainnet key");
    expect(() => blockfrost("preprod", {})).toThrow("Set DEMETER_API_KEY");
    expect(() => blockfrost("preprod", { DEMETER_API_KEY: "evil.example/x" })).toThrow("DEMETER_API_KEY must contain only");
    const denied = blockfrost("preprod", { DEMETER_API_KEY: "dmtr_key1" }, async () => new Response("", { status: 403 }));
    await expect(denied.get("epochs/latest")).rejects.toThrow("Demeter keys are per network, and this one must be for preprod");
  });

  it("verifies both ledger transitions and caps exponential backoff at three retries", async () => {
    const { runs } = createStore(fixture).read(id);
    const [create, redeem] = runs;
    const unit = "12".repeat(28) + Buffer.from("DemoGift").toString("hex");
    const token = { unit, quantity: "1" };
    const output = { address: redeemAddress, inline_datum: "d87980", output_index: 1, amount: [token, { unit: "lovelace", quantity: "5000000" }] };
    const lock = { inputs: [{ tx_hash: seedTxHash, output_index: 0 }], outputs: [output] };
    const burn = { inputs: [{ ...output, tx_hash: giftTxHash }], outputs: [] };
    let attempts = 0;
    const waits: number[] = [];
    const wait = async (ms: number) => { waits.push(ms); };
    const api = { get: async (path: string) => {
      if (!path.endsWith("/utxos")) return { valid_contract: true };
      return ++attempts === 4 ? lock : null;
    } };
    await expect(confirmGift(api, create, wait)).resolves.toBe(true);
    expect(waits).toEqual([4000, 8000, 16000]);
    await expect(verifyGift({ get: async (p: string) => p.endsWith("/utxos") ? burn : { valid_contract: true } }, redeem)).resolves.toBe(true);
    await expect(verifyGift({ get: async (p: string) => p.endsWith("/utxos") ? { ...burn, outputs: [output] } : { valid_contract: true } }, redeem)).resolves.toBe(false);
    await expect(verifyGift({ get: async (p: string) => p.endsWith("/utxos") ? lock : { valid_contract: false } }, create)).resolves.toBe(false);
    attempts = 0;
    await expect(confirmGift({ get: async () => { attempts++; return null; } }, create, wait)).resolves.toBe(false);
    expect(attempts).toBe(6);
  });

  it("gets the wallet address, then runs create and redeem by address from the CLI", async () => {
    copySources(root, fixture);
    const unit = "34".repeat(28) + Buffer.from("DemoGift").toString("hex");
    const address = "addr_test1" + "z".repeat(55);
    const locked = { tx_hash: giftTxHash, output_index: 1, address, inline_datum: "d87980",
      amount: [{ unit, quantity: "1" }, { unit: "lovelace", quantity: "5000000" }] };
    const provider = createServer((req, res) => {
      const path = req.url?.split("?")[0];
      const routes = {
        [`/blockfrost/addresses/${redeemAddress}/utxos`]: [{ tx_hash: seedTxHash, output_index: 0, amount: [{ unit: "lovelace", quantity: "9000000" }] }],
        [`/blockfrost/txs/${giftTxHash}`]: { valid_contract: true },
        [`/blockfrost/txs/${giftTxHash}/utxos`]: { inputs: [{ tx_hash: seedTxHash, output_index: 0 }], outputs: [locked] },
        [`/blockfrost/addresses/${address}/utxos/${unit}`]: [locked],
        [`/blockfrost/txs/${burnHash}`]: { valid_contract: true },
        [`/blockfrost/txs/${burnHash}/utxos`]: { inputs: [locked], outputs: [] },
      };
      const answer = routes[path ?? ""];
      res.writeHead(answer ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer ?? {}));
    }).listen(0, "127.0.0.1");
    await once(provider, "listening");
    const addr = provider.address();
    if (!addr || typeof addr === "string") throw new Error("Mock provider did not start");
    try {
      let successPage: string | undefined;
      for (const action of ["wallet", "create", "redeem"]) {
        if (action === "create") writeFileSync(resolve(fixture, ".env"), `BLOCKFROST_URL=http://127.0.0.1:${addr.port}/blockfrost\n`);
        const args = action === "wallet" ? [] : action === "create" ? ["DemoGift", "5", redeemAddress] : [address];
        const env = { ...process.env, CARDANO_NETWORK: "preprod", WALLET_ADDRESS: "", BLOCKFROST_PROJECT_ID: "", DEMETER_API_KEY: "" };
        delete env.BLOCKFROST_URL;
        const child = spawn(process.execPath, ["--import", "tsx", resolve(fixture, "src/cli.ts"), action, ...args], { cwd: fixture, env });
        const finished = once(child, "close");
        let stderr = "";
        child.stderr.on("data", chunk => { stderr += chunk; });
        const lines = createInterface({ input: child.stdout });
        const output: string[] = [];
        try {
          for await (const line of lines) {
            output.push(line);
            // Explorer links are printed too; only wallet links carry a GCScript.
            if (!line.startsWith("https://") || line.includes("cardanoscan.io")) continue;
            const code = await gc.encodings.msg.decoder(new URL(line).pathname.split("/").at(-1)!);
            if (action === "wallet") {
              expect(code.title).toBe("👛 Share your wallet address");
              expect(code.run).toEqual({ address: { type: "getCurrentAddress" } });
              const schema = JSON.parse(readFileSync(resolve(root, ".cache/schema.json"), "utf8"));
              const validation = await gc.validate.file({ input: JSON.stringify(code), useSchema: schema });
              expect(JSON.parse(gc.utils.dataURIToBuffer(validation).toString("utf8")).isValid).toBe(true);
              const encode = (walletAddress: string) => gc.encodings.msg.encoder({ exports: { walletAddress } }, { encoding: "gzip" });
              const callback = code.returnURLPattern + "?result=";
              expect((await fetch(callback + await encode("addr1" + "q".repeat(55)))).status).toBe(400);
              const reply = await fetch(callback + await encode(redeemAddress));
              expect(reply.headers.get("cache-control")).toBe("no-store");
              successPage = await reply.text();
              expect(successPage).toContain("Return to your terminal.");
              continue;
            }
            expect(code.title).toBe(action === "create" ? "🎁 Create a Gift Card" : "🎉 Redeem a Gift Card");
            expect(code.run.build.title).toBe(action === "create" ? "🔒 Lock ADA in a Gift Card" : "🔓 Redeem and release ADA");
            expect(code.run.sign.detailedPermissions).toBe(false);
            expect(code.args.seedTxHash).toBe(seedTxHash);
            expect(code.run.constants.value.giftCard).toMatch(/^59[0-9a-f]{4}59/);
            const encoded = await payload(action, action === "create" ? giftTxHash : burnHash, {
              giftId: code.args.giftId, tokenName: "DemoGift", redeemAddress: address,
              policyId: "34".repeat(28), assetNameHex: Buffer.from("DemoGift").toString("hex"),
            });
            const reply = await fetch(code.returnURLPattern + "?result=" + encoded);
            expect(reply.headers.get("cache-control")).toBe("no-store");
            expect(await reply.text()).toBe(successPage);
          }
          const [code] = await finished;
          expect(stderr).toBe("");
          expect(code).toBe(0);
          const screen = output.join("\n");
          if (action === "wallet") {
            // The address is saved, so the next step needs no arguments.
            expect(screen).toMatch(/> just -f off-chain\/Justfile create$/m);
            expect(readFileSync(resolve(fixture, ".env"), "utf8")).toContain(`WALLET_ADDRESS=${redeemAddress}`);
            expect(screen).toContain("DEMETER_API_KEY=");
          } else if (action === "create") {
            expect(screen).toContain("Gift locked on chain");
            // Bare when it is the only gift; the fixture already holds another one.
            expect(screen).toContain(`just -f off-chain/Justfile redeem ${address}`);
            expect(screen).toContain("https://preprod.cardanoscan.io/transaction/");
          } else {
            expect(screen).toContain("Gift redeemed on chain");
            expect(screen).toContain("You did it!");
          }
        } finally { child.kill(); }
      }
    } finally {
      provider.closeAllConnections();
      await new Promise<void>(done => provider.close(() => done()));
    }
  });

  it("rejects unsafe record paths and symlinks", () => {
    const store = createStore(fixture);
    expect(() => store.read("../package")).toThrow("Invalid gift ID");
    const path = resolve(fixture, `data/${id}.json`);
    const saved = readFileSync(path, "utf8");
    unlinkSync(path);
    symlinkSync(resolve(fixture, "dist/project.json"), path);
    try { expect(() => store.read(id)).toThrow("symlink"); }
    finally { unlinkSync(path); writeFileSync(path, saved); }
  });
});
