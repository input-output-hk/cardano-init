import { setTimeout as delay } from "node:timers/promises";

import type { Network } from "./protocol.js";
import type { Run } from "./store.js";

// Chain reads for the CLI through any Blockfrost-compatible API (Blockfrost,
// Demeter, Dandelion Lite). The wallet builds and submits; this only picks a
// UTxO for Create and confirms that each transaction reached the ledger.

type Asset = { unit: string; quantity: string };
type Utxo = {
  tx_hash?: string; output_index?: number; address?: string; amount?: Asset[];
  data_hash?: string | null; inline_datum?: string | null; reference_script_hash?: string | null;
  reference?: boolean; collateral?: boolean;
};
type Fetch = (url: URL, init: RequestInit) => Promise<Response>;
// Provider replies are untrusted JSON; callers check every field they use.
export type Provider = { get(path: string): Promise<any> };
export type ProviderError = Error & { retryable?: boolean; code?: string };

const hash = /^[a-f0-9]{64}$/;
const includesAsset = (utxo: Utxo, unit: string, quantity?: string) => utxo.amount?.some(asset =>
  asset.unit === unit && (quantity === undefined || asset.quantity === quantity)) ?? false;
const failure = (message: string, extra: { retryable?: boolean; code?: string }): ProviderError => Object.assign(new Error(message), extra);

const NETWORK_MAGIC: Record<Network, number> = { preprod: 1, mainnet: 764824073 };

/** Demeter's Blockfrost-compatible API, authenticated by the key in the hostname. */
export const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0/`;

/**
 * The chain reader for the CLI. BLOCKFROST_URL, when set, is used as is (a
 * Demeter port, Dandelion Lite or any Blockfrost-compatible API, with an
 * optional BLOCKFROST_PROJECT_ID sent in BLOCKFROST_AUTH_HEADER). Otherwise
 * DEMETER_API_KEY selects Demeter's public endpoint for the network.
 */
export function blockfrost(network: Network, env: Record<string, string | undefined> = process.env, request: Fetch = fetch): Provider {
  const configured = env.BLOCKFROST_URL?.trim();
  const demeterKey = env.DEMETER_API_KEY?.trim();
  const custom = Boolean(configured);
  if (!configured && !demeterKey) throw new Error("Set DEMETER_API_KEY in off-chain/.env, or BLOCKFROST_URL for another Blockfrost-compatible API.");
  // The key becomes a hostname label, so it may only hold label characters.
  if (!custom && !/^[A-Za-z0-9_-]{1,63}$/.test(demeterKey!)) throw new Error("DEMETER_API_KEY must contain only letters, digits, hyphens or underscores.");
  const variable = custom ? "BLOCKFROST_URL" : "DEMETER_API_KEY";
  let base: URL;
  try { base = new URL(custom ? configured! : demeterUrl(network, demeterKey!)); }
  catch { throw new Error("BLOCKFROST_URL must be an absolute HTTP(S) endpoint."); }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error("BLOCKFROST_URL must be an HTTP(S) endpoint without credentials, query or fragment.");
  }
  if (base.pathname === "/" && /^cardano-(preprod|mainnet)\.blockfrost\.io$/.test(base.hostname)) base.pathname = "/api/v0/";
  else if (!base.pathname.endsWith("/")) base.pathname += "/";
  const headers = new Headers({ accept: "application/json" });
  // Demeter's public endpoint authenticates by hostname and ignores headers.
  const key = custom ? env.BLOCKFROST_PROJECT_ID : undefined;
  if (key) {
    try { headers.set(env.BLOCKFROST_AUTH_HEADER || "project_id", key); }
    catch { throw new Error("Invalid Blockfrost authentication header or value."); }
  }
  const authHint = custom ? "Check BLOCKFROST_PROJECT_ID and BLOCKFROST_AUTH_HEADER." : `Check DEMETER_API_KEY: Demeter keys are per network, and this one must be for ${network}.`;
  async function read(path: string) {
    let reply: Response;
    try {
      reply = await request(new URL(path, base), { headers, redirect: "error", signal: AbortSignal.timeout(8_000) });
    } catch {
      throw failure(`Blockfrost is unreachable. Check ${variable} and your connection.`, { retryable: true });
    }
    if (reply.status === 404) return null;
    if (!reply.ok) {
      const auth = reply.status === 401 || reply.status === 403;
      const hint = auth ? authHint : "Check the configured provider.";
      throw failure(`Blockfrost HTTP ${reply.status}. ${hint}`, { retryable: reply.status === 429 || reply.status >= 500 });
    }
    try { return await reply.json(); }
    catch { throw new Error("Blockfrost returned invalid JSON. Check the API base URL."); }
  }
  // Demeter picks the network from the key, not from the hostname: a Preprod key
  // on the Mainnet endpoint answers with Preprod data. Check once before use.
  let networkChecked: Promise<void> | undefined;
  async function checkNetwork() {
    const genesis = await read("genesis");
    if (genesis?.network_magic !== NETWORK_MAGIC[network]) {
      throw new Error(`DEMETER_API_KEY is not a ${network} key. Demeter keys are per network: create a Blockfrost port for ${network}, or switch CARDANO_NETWORK.`);
    }
  }
  return {
    async get(path: string) {
      if (!custom) {
        networkChecked ??= checkNetwork().catch(error => { networkChecked = undefined; throw error; });
        await networkChecked;
      }
      return read(path);
    },
  };
}

export function isWalletAddress(address: unknown, network: string): address is string {
  const prefix = network === "mainnet" ? "addr1" : "addr_test1";
  return typeof address === "string" && address.startsWith(prefix) && /^[a-z0-9_]{45,120}$/.test(address);
}

/** The first ADA-only UTxO at the address. The wallet can add other inputs and collateral. */
export async function selectSeed(api: Provider, address: string, network: Network) {
  if (!isWalletAddress(address, network)) throw new Error(`Expected a ${network} wallet payment address.`);
  for (let page = 1; page <= 10; page++) {
    const outputs: Utxo[] = await api.get(`addresses/${address}/utxos?count=100&page=${page}&order=asc`) ?? [];
    if (!Array.isArray(outputs)) throw new Error("Blockfrost returned an invalid UTxO list.");
    const seed = outputs.find(utxo => hash.test(utxo.tx_hash ?? "") &&
      Number.isInteger(utxo.output_index) && utxo.output_index! >= 0 && utxo.output_index! <= 65535 &&
      utxo.amount?.length === 1 && includesAsset(utxo, "lovelace") &&
      !utxo.data_hash && !utxo.inline_datum && !utxo.reference_script_hash);
    if (seed) return { seedTxHash: seed.tx_hash!, seedIndex: String(seed.output_index) };
    if (outputs.length < 100) break;
  }
  throw failure("No ADA-only UTxO found at this wallet address.", { code: "NO_ADA_UTXO" });
}

/** Did this wallet run reach the ledger with the expected inputs and outputs? */
export async function verifyGift(api: Provider, run: Run): Promise<boolean> {
  const gift = run.result!.exports.giftCard;
  const [report] = Object.values(gift.transactions) as [{ txHash: string }];
  const unit = gift.policyId + gift.assetNameHex;
  const tx = await api.get(`txs/${report.txHash}/utxos`);
  if (!tx) return false;
  const summary = await api.get(`txs/${report.txHash}`);
  if (!summary || summary.valid_contract === false) return false;
  if (!Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) throw new Error("Blockfrost returned invalid transaction outputs.");
  const inputs: Utxo[] = tx.inputs;
  const outputs: Utxo[] = tx.outputs;
  const spends = (input: Utxo, txHash: unknown, index: unknown) =>
    input.tx_hash === txHash && String(input.output_index) === String(index) && !input.reference && !input.collateral;
  if (run.action === "redeem") {
    return inputs.some(input => spends(input, run.args.giftTxHash, run.args.giftIndex) && includesAsset(input, unit, "1")) &&
      outputs.every(output => !includesAsset(output, unit));
  }
  return inputs.some(input => spends(input, run.args.seedTxHash, run.args.seedIndex)) &&
    outputs.some(output => String(output.output_index) === String(gift.giftIndex) &&
      output.address === gift.redeemAddress && output.inline_datum?.toLowerCase() === gift.datumHex.toLowerCase() &&
      includesAsset(output, unit, "1") &&
      (output.amount ?? []).some(asset => asset.unit === "lovelace" && /^[0-9]+$/.test(asset.quantity) &&
        BigInt(asset.quantity) >= BigInt(run.args.lovelace!)));
}

// Exponential backoff: indexers usually catch up within a minute or two.
export const BACKOFF = [0, 4_000, 8_000, 16_000, 32_000, 64_000];

export type Wait = (ms: number, attempt: number, total: number) => Promise<unknown>;

export async function confirmGift(api: Provider, run: Run, wait: Wait = ms => delay(ms), schedule = BACKOFF): Promise<boolean> {
  let lastError: ProviderError | undefined;
  for (const [attempt, ms] of schedule.entries()) {
    if (ms) await wait(ms, attempt, schedule.length);
    try {
      if (await verifyGift(api, run)) return true;
      lastError = undefined;
    } catch (error) {
      if (!(error as ProviderError).retryable) throw error;
      lastError = error as ProviderError;
    }
  }
  if (lastError) throw lastError;
  return false;
}

// ── Official Preprod faucet ─────────────────────────────────────────────────

export const FAUCET_PAGE = "https://docs.cardano.org/cardano-testnet/tools/faucet/";

export async function requestTestAda(address: string, key: string | undefined, request: Fetch = fetch): Promise<void> {
  if (!isWalletAddress(address, "preprod")) throw new Error("The faucet needs an addr_test1 payment address.");
  if (!key?.trim()) throw new Error("Set CARDANO_FAUCET_API_KEY in off-chain/.env.");
  const url = new URL(`https://faucet.preprod.world.dev.cardano.org/send-money/${address}`);
  url.searchParams.set("api_key", key.trim());
  let response: Response;
  try {
    response = await request(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch {
    // The request may have gone through. Avoid retries and never print the key.
    throw new Error("No response from the faucet. Check your wallet before requesting again.");
  }
  if (response.status === 429) throw new Error("The faucet rate limit was reached. Check your wallet before requesting again.");
  if (response.status === 401 || response.status === 403) throw new Error("The faucet rejected the key. Check CARDANO_FAUCET_API_KEY.");
  if (!response.ok) throw new Error(`The faucet returned HTTP ${response.status}. Check your wallet before requesting again.`);
}
