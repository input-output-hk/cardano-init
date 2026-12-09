import gc from "@gamechanger-finance/gc";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

import type { GiftCardContract } from "./contract.js";
import { ACTIONS, isLovelace, isTokenName, normalizeConstants, withReturnUrl, type Action, type Intent, type Network } from "./protocol.js";
import { ROOT, readJson, safePath } from "./files.js";

// Saved gifts. Each file in data/ holds one gift, the intents it was created
// with and every wallet attempt. Wallet returns are untrusted: they are size
// bounded, correlated to the attempt that launched them and checked field by field.

export type Args = Record<string, string | undefined>;
// Wallet receipts are untrusted JSON, checked field by field where they are read.
export type Receipt = Record<string, any>;
export type Run = {
  id: string; action: Action; args: Args; createdAt: string; intentHash?: string; verified?: boolean;
  result: null | { receivedAt: string; hash: string; kind: string; exports: { giftCard: Receipt } };
};
export type Card = {
  version: 1; id: string; network: Network; createdAt: string; args: Args;
  programs: Record<Action, Intent & { args: Args; run: Record<string, any> }>;
  runs: Run[]; status: "new" | Action; identity: string | null;
};
export type HttpError = Error & { status?: number };

export const LIMITS = { encoded: 131_072, decoded: 1_048_576, record: 4_194_304 };
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const ADDRESS = /^addr(?:_test)?1[0-9a-z]{40,110}$/;
const HASH = /^[a-f0-9]{64}$/i;
const INDEX = /^(?:0|[1-9][0-9]{0,4})$/;
const HEX = /^(?:[a-f0-9]{2})+$/i;
export const fail = (message: string, status = 400): HttpError => Object.assign(new Error(message), { status });
const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function validateArgs(action: string, args: Args): void {
  if (!isTokenName(args.tokenName)) throw fail("Token name must contain 1–32 UTF-8 bytes without control characters.");
  if (!isLovelace(args.lovelace)) throw fail("Gift amount must be positive whole lovelace.");
  const references = action === "redeem" ? ["seed", "gift"] : ["seed"];
  for (const prefix of references) {
    if (!HASH.test(args[`${prefix}TxHash`] ?? "")) throw fail(`Supply a valid ${prefix} transaction hash, or finish the preceding wallet step.`);
    if (!INDEX.test(args[`${prefix}Index`] ?? "") || BigInt(args[`${prefix}Index`]!) > 65535n) throw fail(`${prefix} index must be an integer from 0 to 65535.`);
  }
  if (action === "redeem" && !HEX.test(args.datumHex ?? "")) throw fail("Supply the gift datum returned by Create.");
}

/** Reads never depend on process memory. */
export function createStore(root = ROOT) {
  const file = (id: string) => {
    if (!UUID.test(id)) throw fail("Invalid gift ID.");
    return safePath(`data/${id}.json`, root);
  };
  const read = (id: string): Card => {
    const path = file(id);
    if (!existsSync(path)) throw fail("Gift not found.", 404);
    if (statSync(path).size > LIMITS.record) throw fail("Saved gift is too large. Archive its JSON before continuing.");
    let value: Card;
    try { value = JSON.parse(readFileSync(path, "utf8")); }
    catch { throw fail(`Cannot read data/${id}.json. Preserve the file and repair its JSON.`, 500); }
    if (value.version !== 1 || value.id !== id || !["preprod", "mainnet"].includes(value.network) || !Array.isArray(value.runs)) throw fail(`Unsupported saved gift in data/${id}.json.`, 500);
    return value;
  };
  const save = (card: Card) => {
    const target = file(card.id);
    const json = JSON.stringify(card, null, 2) + "\n";
    if (Buffer.byteLength(json) > LIMITS.record) throw fail("Gift history is full. Export its JSON and create a new gift.");
    const directory = safePath("data", root);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = safePath(`data/${card.id}.${randomUUID()}.tmp`, root);
    writeFileSync(temporary, json, { flag: "wx", mode: 0o600 });
    // A crash leaves either the old complete JSON or the new complete JSON.
    safePath(`data/${card.id}.json`, root);
    renameSync(temporary, target);
  };
  return {
    read, save,
    list(): Card[] {
      const path = safePath("data", root);
      return existsSync(path) ? readdirSync(path).filter(name => UUID.test(name.replace(/\.json$/, "")) && name.endsWith(".json")).map(name => read(name.slice(0, -5))) : [];
    },
  };
}
export type Store = ReturnType<typeof createStore>;

function resultKind(receipt: Receipt): string {
  if (!object(receipt.transactions) && !Array.isArray(receipt.transactions)) throw fail("Wallet response has no transaction reports.");
  const reports = Object.values(receipt.transactions as Record<string, any>);
  if (reports.length !== 1 || reports.some(report => !object(report) || !HASH.test(report.txHash ?? ""))) throw fail("Wallet response contains an invalid transaction report.");
  if (reports.some(report => report.error || report.status === "error")) return "error";
  if (reports.every(report => report.status === "confirmed")) return "wallet-confirmed";
  if (reports.every(report => ["pending", "confirmed"].includes(report.status))) return "submitted";
  return "reported";
}

/** Decode with GC after bounding its configured gzip transport. Never execute exports. */
export async function decodeResult(payload: unknown): Promise<any> {
  if (typeof payload !== "string" || payload.length > LIMITS.encoded || !/^1-[A-Za-z0-9_-]+$/.test(payload)) throw fail("Expected a bounded gzip GameChanger result.");
  try {
    gunzipSync(Buffer.from(payload.slice(2), "base64url"), { maxOutputLength: LIMITS.decoded });
    return await gc.encodings.msg.decoder(payload, { encoding: "gzip" });
  } catch { throw fail("Cannot decode wallet result, or its expanded contents exceed 1 MiB."); }
}

/** Start a gift from the built intents (dist/), optionally with another name, amount or UTxO. */
export function addGift(input: Args = {}, root = ROOT): Card {
  const project = readJson<{ network: Network; tokenName: string; lovelace: string }>("dist/project.json", root);
  const programs = Object.fromEntries(ACTIONS.map(action => [action, readJson(`dist/intents/${action}.gcscript.json`, root)])) as Card["programs"];
  const args: Args = Object.assign({}, ...ACTIONS.map(action => programs[action].args), { tokenName: project.tokenName, lovelace: project.lovelace });
  for (const key of ["tokenName", "lovelace", "seedTxHash", "seedIndex"]) if (input[key] !== undefined) args[key] = input[key];
  validateArgs("create", args);
  const card: Card = { version: 1, id: randomUUID(), network: project.network, createdAt: new Date().toISOString(), args, programs, runs: [], status: "new", identity: null };
  args.giftId = card.id;
  createStore(root).save(card);
  return card;
}

/** A contract that composes from the intents this gift was created with. */
export async function giftContract(card: Card): Promise<GiftCardContract> {
  // Loaded on use: the library imports src/intents.generated.ts, which exists
  // only after the first build, and the CLI must start before that.
  const { GiftCardContract } = await import("./contract.js");
  const intents = structuredClone(card.programs);
  for (const code of Object.values(intents)) {
    // Saved gifts can predate the CBOR and dynamic signing fixes.
    code.run.constants.value = normalizeConstants(code.run.constants.value);
    code.run.sign.detailedPermissions = false;
  }
  return new GiftCardContract({ network: card.network, intents });
}

/** Create or Redeem for a saved gift, composed by the library from its checked arguments. */
function composeGift(contract: GiftCardContract, card: Card, action: Action, args: Args): Intent {
  const tokenName = args.tokenName!;
  const lovelace = BigInt(args.lovelace!);
  const seed = { txHash: args.seedTxHash!, outputIndex: Number(args.seedIndex) };
  if (action === "create") return contract.createGiftCard(tokenName, seed, lovelace, { giftId: card.id });
  return contract.redeemGiftCard({
    tokenName, seed, lovelace, giftId: card.id,
    giftTxHash: args.giftTxHash!, giftIndex: Number(args.giftIndex), datumHex: args.datumHex!,
  });
}

/** Persist the exact wallet attempt before printing its link. */
export async function launchGift(card: Card, action: string, origin: string, root = ROOT): Promise<{ url: string; runId: string }> {
  if (!(ACTIONS as string[]).includes(action)) throw fail("Choose create or redeem.");
  const args = { ...card.args, action, giftId: card.id };
  validateArgs(action, args);
  const run: Run = { id: randomBytes(24).toString("hex"), action: action as Action, args, createdAt: new Date().toISOString(), result: null };
  const contract = await giftContract(card);
  const code = withReturnUrl(composeGift(contract, card, run.action, args), `${origin}/return/${card.id}/${run.id}`);
  run.intentHash = digest(code);
  const url = await contract.toUrl(code);
  const store = createStore(root);
  const current = store.read(card.id);
  current.runs.push(run);
  store.save(current);
  return { url, runId: run.id };
}

/** Save a wallet return against the attempt that launched it. */
export async function capture(id: string, runId: string, payload: unknown, root = ROOT): Promise<Card> {
  const store = createStore(root);
  const decoded = await decodeResult(payload);
  const card = store.read(id);
  const run = card.runs.find(item => item.id === runId);
  if (!run) throw fail("Unknown wallet return. Launch the action from its gift first.");
  const receipt = decoded?.exports?.giftCard;
  if (!object(receipt) || receipt.action !== run.action || receipt.giftId !== card.id || receipt.tokenName !== run.args.tokenName) throw fail("Wallet result does not match this action and gift.");
  const hash = digest(decoded);
  if (run.result) {
    if (run.result.hash !== hash) throw fail("This attempt already has a different response. Its original JSON was preserved.", 409);
    return card;
  }
  const kind = resultKind(receipt);
  const usable = ["submitted", "wallet-confirmed"].includes(kind);
  if (usable) {
    if (run.action === "create" && !Object.values(receipt.transactions as Record<string, any>).some(tx => tx.txHash === receipt.giftTxHash)) {
      throw fail("Returned output does not belong to a reported transaction.");
    }
    if ((run.action === "redeem" || run.args.seedTxHash) &&
        (receipt.seedTxHash !== run.args.seedTxHash || String(receipt.seedIndex) !== run.args.seedIndex)) {
      throw fail("Returned UTxO differs from the launched arguments.");
    }
    if (run.action === "redeem") {
      if (receipt.giftTxHash !== run.args.giftTxHash || String(receipt.giftIndex) !== run.args.giftIndex) {
        throw fail("Returned gift output differs from the launched arguments.");
      }
      const locked = card.runs.findLast(item => item.action === "create" && ["submitted", "wallet-confirmed"].includes(item.result?.kind ?? ""));
      const expected = locked?.result?.exports.giftCard;
      if (!expected || receipt.policyId !== expected.policyId || receipt.assetNameHex !== expected.assetNameHex) {
        throw fail("Returned gift token differs from the creation receipt.");
      }
    }
    if (run.action === "create") {
      if (typeof receipt.redeemAddress !== "string" || !ADDRESS.test(receipt.redeemAddress)) throw fail("Returned script address is invalid.");
      const next = { ...card.args, seedTxHash: receipt.seedTxHash, seedIndex: String(receipt.seedIndex),
        giftTxHash: receipt.giftTxHash, giftIndex: String(receipt.giftIndex), datumHex: receipt.datumHex };
      validateArgs("redeem", next);
      if (!/^[a-f0-9]{56}$/i.test(receipt.policyId ?? "") || receipt.assetNameHex !== Buffer.from(run.args.tokenName!).toString("hex")) throw fail("Returned gift identity is invalid.");
      card.args = next;
      card.identity = `${card.network}:${receipt.policyId.toLowerCase()}.${receipt.assetNameHex}`;
      if (store.list().some(other => other.id !== card.id && other.identity === card.identity)) throw fail("This on-chain gift is already tracked by another record.", 409);
    }
  }
  run.result = { receivedAt: new Date().toISOString(), hash, kind, exports: decoded.exports };
  store.save(card);
  return card;
}

// ── Gift queries used by the CLI ────────────────────────────────────────────

/** The latest Create or Redeem attempt the wallet reported as sent. */
export function lastReport(card: Card, action: Action): Run | undefined {
  return card.runs.findLast(run => run.action === action &&
    ["submitted", "wallet-confirmed"].includes(run.result?.kind ?? ""));
}

/** Record that the provider saw this attempt on chain. */
export function markConfirmed(card: Card, run: Run, root = ROOT): void {
  const store = createStore(root);
  const current = store.read(card.id);
  current.runs.find(item => item.id === run.id)!.verified = true;
  if (current.status !== "redeem") current.status = run.action;
  store.save(current);
}

/** Gifts submitted by Create and not redeemed yet, in the order they were made. */
export const unredeemed = (store: Store) => store.list().filter(card => lastReport(card, "create") && card.status !== "redeem");
export const giftAddress = (card: Card): string | undefined => lastReport(card, "create")?.result?.exports.giftCard.redeemAddress;
