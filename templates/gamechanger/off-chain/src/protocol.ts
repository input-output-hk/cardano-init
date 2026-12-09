import gc from "@gamechanger-finance/gc";

// Gift Card protocol primitives shared by the library, the CLI and the
// examples: types, the blueprint adapter, argument checks and wallet links.
// Independent of the built intents, so it loads before the first build.

/** JSON values accepted by GCScript, without application or browser state. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Intent = { [key: string]: Json };
export type Action = "create" | "redeem";
export const ACTIONS: readonly Action[] = ["create", "redeem"];

/** GameChanger Wallet runs on these networks only. */
export type Network = "preprod" | "mainnet";
export const isNetwork = (value: unknown): value is Network => value === "preprod" || value === "mainnet";

/** An unspent output owned by the wallet. The create transaction consumes it once. */
export type SeedUtxo = { txHash: string; outputIndex: number };

/** Parameters needed again when redeeming a gift. Keep them with the wallet receipt. */
export type GiftCard = { tokenName: string; seed: SeedUtxo };

/** What redeemGiftCard accepts: a gift name plus whatever the create receipt returned. */
export type WalletGift = {
  tokenName: string;
  seed?: SeedUtxo;
  giftId?: string;
  giftTxHash?: string;
  giftIndex?: number;
  datumHex?: string;
  lovelace?: bigint;
};

// ── Blueprint ───────────────────────────────────────────────────────────────

/** The compiled validators the intents carry as constants (blueprint hex). */
export type GiftCardConstants = { giftCard: string; redeem: string; language: "plutus_v3" };

/** Only the CIP-57 fields this library reads. */
export type Blueprint = {
  preamble?: { plutusVersion?: string };
  validators: { title?: unknown; compiledCode?: unknown; parameters?: unknown }[];
};

/**
 * Read both Gift Card validators from a CIP-57 blueprint. On-chain tools prefix
 * titles with their module name, so validators are matched on the suffix.
 * A missing blueprint gives empty scripts rather than a substitute contract.
 */
export function blueprintConstants(blueprint: Blueprint | null): GiftCardConstants {
  if (blueprint === null) return { giftCard: "", redeem: "", language: "plutus_v3" };
  if (!Array.isArray(blueprint.validators)) throw new Error("Blueprint must contain a validators array.");
  const find = (suffix: string): string => {
    const matches = blueprint.validators.filter(v => typeof v.title === "string" && (v.title === suffix || v.title.endsWith(`.${suffix}`)));
    if (matches.length !== 1) throw new Error(`Blueprint must contain exactly one ${suffix} validator.`);
    const [validator] = matches as [Blueprint["validators"][number]];
    const code = validator.compiledCode;
    if (typeof code !== "string" || !/^(?:[a-fA-F0-9]{2})+$/.test(code)) throw new Error(`Invalid compiledCode for ${suffix}.`);
    if (!Array.isArray(validator.parameters) || validator.parameters.length !== 2) throw new Error(`${suffix} must have two compile-time parameters.`);
    return code;
  };
  if (blueprint.preamble?.plutusVersion !== "v3") throw new Error("Gift Card requires a Plutus V3 blueprint.");
  return { giftCard: find("gift_card.mint"), redeem: find("redeem.spend"), language: "plutus_v3" };
}

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], byte => parseInt(byte, 16));
export const toHex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

/**
 * GameChanger takes CBOR bytes(CBOR bytes(Flat UPLC)); a CIP-57 blueprint
 * normally supplies the inner byte string. Wrap to two layers and keep the
 * Flat bytes verbatim, whichever form arrives.
 */
export function normalizeScriptHex(hex: string): string {
  if (typeof hex !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(hex)) {
    throw new Error("Expected non-empty hexadecimal Plutus script bytes.");
  }
  let outer = fromHex(hex);
  let inner = outer;
  let layers = 0;
  while (inner.length && (inner[0]! >> 5) === 2) {
    const tag = inner[0]! & 31;
    const size = tag < 24 ? 0 : tag === 24 ? 1 : tag === 25 ? 2 : tag === 26 ? 4 : -1;
    if (size < 0 || inner.length <= size) throw new Error("Unsupported Plutus CBOR byte-string header.");
    let length = tag;
    if (size) { length = 0; for (let index = 1; index <= size; index++) length = length * 256 + inner[index]!; }
    if (length !== inner.length - size - 1 || !length) throw new Error("Invalid Plutus CBOR byte-string length.");
    inner = inner.subarray(size + 1);
    if (++layers > 2) throw new Error("Expected at most two Plutus CBOR byte-string layers.");
  }
  for (; layers < 2; layers++) {
    const length = outer.length;
    const header = length < 24 ? [0x40 + length]
      : length < 256 ? [0x58, length]
      : length < 65_536 ? [0x59, length >>> 8, length & 255]
      : [0x5a, length >>> 24, (length >>> 16) & 255, (length >>> 8) & 255, length & 255];
    const wrapped = new Uint8Array(header.length + outer.length);
    wrapped.set(header);
    wrapped.set(outer, header.length);
    outer = wrapped;
  }
  return toHex(outer);
}

export function normalizeConstants<T extends { giftCard: string; redeem: string }>(value: T): T {
  return { ...value, giftCard: normalizeScriptHex(value.giftCard), redeem: normalizeScriptHex(value.redeem) };
}

// ── Argument checks (shared by the library, the CLI and saved gifts) ────────

export const MAX_LOVELACE = 18446744073709551615n;

/** 1–32 UTF-8 bytes, no control or format characters (they could fake terminal output). */
export function isTokenName(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  return new TextEncoder().encode(value).length <= 32 && !/[\p{Cc}\p{Cf}]/u.test(value);
}

/** Positive whole lovelace as a decimal string, within the ledger's uint64. */
export function isLovelace(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]*$/.test(value) && BigInt(value) <= MAX_LOVELACE;
}

// ── Wallet links ────────────────────────────────────────────────────────────

/** Ask the wallet to send the intent's exports to an HTTP(S) callback. */
export function withReturnUrl(intent: Intent, returnUrl: string): Intent {
  const callback = new URL(returnUrl);
  if (!["http:", "https:"].includes(callback.protocol)) throw new Error("Callback must be an HTTP or HTTPS URL.");
  return { ...structuredClone(intent), returnURLPattern: callback.href, transport: "url", encoding: "gzip" };
}

/** Encode an intent as a GameChanger Wallet link (gzip, API v2). */
export function encodeIntent(intent: Intent, network: Network): Promise<string> {
  return gc.encode.url({ input: JSON.stringify(intent), apiVersion: "2", network, encoding: "gzip" });
}
