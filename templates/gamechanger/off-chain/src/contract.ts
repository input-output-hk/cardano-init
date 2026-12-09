import gc from "@gamechanger-finance/gc";

import { constants, intents as bundledIntents } from "./intents.generated.js";
import { encodeIntent, isNetwork, isTokenName, MAX_LOVELACE, toHex, withReturnUrl, type Action, type Intent, type Json, type Network, type SeedUtxo, type WalletGift } from "./protocol.js";

export * from "./protocol.js";

// Gift Card bindings for GameChanger Wallet. This is custom code written for
// cardano-init; it is not generated from the intents. It wraps the intents that
// `just build` compiles from src/intents/*.gcscript.jsonc.
//
// The wallet builds, signs and submits. This module only composes intents and
// encodes wallet links, so it holds no keys and has no Node-only imports: a
// browser frontend and a Node backend can both import it.

/** Does the bundled on-chain blueprint contain both Gift Card validators? */
export function hasBundledBlueprint(): boolean {
  return constants.giftCard.length > 0 && constants.redeem.length > 0;
}

// ── Contract ────────────────────────────────────────────────────────────────

/** The create and redeem intents a contract composes from. */
export type GiftCardIntents = Record<Action, Intent>;

/**
 * Compose wallet-executed Gift Card intents. Only `args` change per call; the
 * transaction program stays the inspectable one from src/intents/.
 *
 * By default it uses the intents bundled by `just build`. Pass `intents` to
 * compose from others, for example the ones a saved gift was created with.
 */
export class GiftCardContract {
  readonly network: Network;
  private readonly intents: GiftCardIntents;

  constructor({ network = "preprod", intents = bundledIntents }: { network?: Network; intents?: GiftCardIntents } = {}) {
    if (!isNetwork(network)) {
      throw new Error("GameChanger supports preprod and mainnet. Set CARDANO_NETWORK=preprod in the project .env.");
    }
    this.network = network;
    this.intents = intents;
  }

  /** Compose an editable intent. Supply seedTxHash and seedIndex before opening it. */
  createGiftCard(tokenName: string, lovelace: bigint): Intent;
  /** Mint one token and lock ADA using an existing wallet UTxO. `giftId` defaults to one derived from the UTxO. */
  createGiftCard(tokenName: string, seed: SeedUtxo, lovelace: bigint, options?: { giftId?: string }): Intent;
  createGiftCard(tokenName: string, seedOrAmount: SeedUtxo | bigint, amount?: bigint, { giftId }: { giftId?: string } = {}): Intent {
    const seed = typeof seedOrAmount === "bigint" ? undefined : seedOrAmount;
    const lovelace = typeof seedOrAmount === "bigint" ? seedOrAmount : amount;
    return this.compose("create", { tokenName, ...(seed ? { seed } : {}), ...(giftId ? { giftId } : {}) }, { lovelace: quantity(lovelace) });
  }

  /** Spend a known gift output; without its reference, query the unique native token. */
  redeemGiftCard(gift: WalletGift): Intent {
    const code = this.compose("redeem", gift, { lovelace: quantity(gift.lovelace ?? 5_000_000n) });
    if (!gift.giftTxHash && gift.seed) code.run = withGiftQuery(code.run as Record<string, Json>);
    return code;
  }

  /** Encode an intent as a wallet link. Pass a served callback URL to receive exports. */
  async toUrl(intent: Intent, returnUrl?: string): Promise<string> {
    return encodeIntent(returnUrl === undefined ? intent : withReturnUrl(intent, returnUrl), this.network);
  }

  /** Decode a wallet callback. A receipt is submission evidence, not independent chain verification. */
  async decodeResult(payload: string): Promise<{ giftCard: Json }> {
    const decoded: unknown = await gc.encodings.msg.decoder(payload);
    if (!decoded || typeof decoded !== "object" || !("exports" in decoded)) throw new Error("Wallet response is missing exports.");
    const exports = decoded.exports;
    if (!exports || typeof exports !== "object" || !("giftCard" in exports)) throw new Error("Wallet response is missing the Gift Card receipt.");
    // Keep the receipt whole rather than flattening transaction statuses.
    return { giftCard: exports.giftCard as Json };
  }

  private compose(action: Action, gift: WalletGift, extra: Record<string, string>): Intent {
    const { tokenName, seed } = gift;
    if (!hasScripts(this.intents[action])) throw new Error("No blueprint bundled. Build the on-chain component, then run just build again.");
    if (!isTokenName(tokenName)) throw new Error("Token name must contain 1–32 UTF-8 bytes without control characters.");
    if (seed && !/^[a-fA-F0-9]{64}$/.test(seed.txHash)) throw new Error("UTxO transaction hash must be 64 hexadecimal characters.");
    if (seed && (!Number.isSafeInteger(seed.outputIndex) || seed.outputIndex < 0 || seed.outputIndex > 65535)) throw new Error("UTxO output index must be an integer from 0 to 65535.");
    const id = gift.giftId ?? (seed ? `gift-card-${seed.txHash.toLowerCase()}-${seed.outputIndex}` : `gift-card-${toHex(new TextEncoder().encode(tokenName))}`);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("Gift ID must contain 1–128 letters, digits, hyphens or underscores.");
    const code: Intent = structuredClone(this.intents[action]);
    code.args = {
      ...(code.args as Record<string, Json>), action, tokenName, giftId: id, ...extra,
      ...(seed ? { seedTxHash: seed.txHash.toLowerCase(), seedIndex: String(seed.outputIndex) } : {}),
      ...(gift.giftTxHash ? { giftTxHash: gift.giftTxHash, giftIndex: String(gift.giftIndex ?? 0), datumHex: gift.datumHex ?? "" } : {}),
    };
    return code;
  }
}

/** Both compiled validators are present in the intent's blueprint constants. */
function hasScripts(intent: Intent): boolean {
  const scripts = (intent.run as { constants?: { value?: { giftCard?: string; redeem?: string } } } | undefined)?.constants?.value;
  return Boolean(scripts?.giftCard && scripts.redeem);
}

function quantity(value: bigint | undefined): string {
  if (typeof value !== "bigint" || value <= 0n || value > MAX_LOVELACE) throw new Error("Gift value must be positive whole lovelace within the ledger uint64 range.");
  return value.toString();
}

// Redeem by UTxO only: find the gift output with GC's native-token query, right
// after the script address is known, and read the gift reference from it.
function withGiftQuery(run: Record<string, Json>): Record<string, Json> {
  const ordered: Record<string, Json> = {};
  for (const [name, node] of Object.entries(run)) {
    ordered[name] = node;
    if (name === "address") ordered.gift = { type: "query", get: { kind: "BeaconToken", address: "{get('cache.address')}", asset: { policyId: "{get('cache.policy.scriptHashHex')}", assetName: "{get('args.tokenName')}" } } };
  }
  delete (ordered.validate as { run: Record<string, Json> }).run.gift;
  const tx = (ordered.build as { tx: { inputs: { gift: Record<string, Json> } } }).tx;
  tx.inputs.gift.txHash = "{get('cache.gift.txHash')}";
  tx.inputs.gift.index = "{get('cache.gift.index')}";
  const receipt = (ordered.receipt as { run: Record<string, Json> }).run;
  receipt.giftTxHash = "{get('cache.gift.txHash')}";
  receipt.giftIndex = "{get('cache.gift.index')}";
  receipt.datumHex = "{get('cache.gift.datum.dataHex')}";
  return ordered;
}
