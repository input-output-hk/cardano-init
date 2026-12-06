import {
  applyParamsToScript,
  builtinByteString,
  BuiltinByteString,
  BuiltTx,
  deserializeDatum,
  Integer,
  IFetcher,
  ISubmitter,
  List,
  mConStr0,
  mConStr1,
  mint,
  NetworkInput,
  output,
  outputReference,
  resolveScriptHash,
  spend,
  stringToHex,
  TxBuilder,
  TxWallet,
  UTxO,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the GiftCard contract. This module has
// no Node-only dependencies (no `fs`), so it is safe to import in a browser
// frontend as well as a backend. The on-chain blueprint is bundled in at build
// time from ../blueprint/plutus.json (see scripts/bundle-blueprint.mjs), so the
// contract always knows its validators — consumers never supply them.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The two compiled validators the GiftCard flow needs. */
export type GiftCardValidators = {
  /** Compiled code of the `gift_card` minting policy. */
  giftCard: string;
  /** Compiled code of the `redeem` spending validator. */
  redeem: string;
};

/** A reference to the seed UTxO that parameterises a gift card. */
export type SeedUtxo = {
  txHash: string;
  outputIndex: number;
};

/**
 * The parameterised scripts and derived identifiers for a single gift card.
 * Useful on a frontend to display the policy id / script address without
 * building a transaction.
 */
export type GiftCardScripts = {
  giftCardScript: string;
  policyId: string;
  redeemScript: string;
  redeemAddress: string;
  /** The full asset unit (policy id + hex token name) of the gift-card token. */
  unit: string;
};

// Aiken prefixes validator titles with their module name, e.g.
// "giftcard.gift_card.mint". We match on the "<validator>.<purpose>" suffix so
// the lookup is independent of the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** Pull the gift_card (mint) and redeem (spend) validators out of a blueprint. */
export function getGiftCardValidators(blueprint: Blueprint): GiftCardValidators {
  return {
    giftCard: findValidator(blueprint, "gift_card.mint"),
    redeem: findValidator(blueprint, "redeem.spend"),
  };
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The GiftCard validators bundled at build time. Throws if none was bundled —
 * build the on-chain component and run the off-chain `just build`, or pass
 * `validators` to the contract explicitly.
 */
export function getBundledValidators(): GiftCardValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`; or pass `validators` to GiftCardContract.",
    );
  }
  return getGiftCardValidators(bundledBlueprint);
}

/**
 * Where the contract reads the chain and sends transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both.
 */
export type GiftCardProvider = IFetcher & ISubmitter;

/**
 * The lovelace and assets to lock in a gift card, by unit (policy id + hex
 * asset name); amounts are bigint, e.g. `{ lovelace: 5_000_000n }`.
 */
export type GiftValue = { lovelace?: bigint } & Record<string, bigint>;

export type GiftCardContractInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give a MeshWallet the same provider object: its UTxO reads are cached for
   * 10 s, and a submit through this provider clears that cache.
   */
  provider: GiftCardProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /**
   * The wallet that pays, gets the change, and signs: a MeshWallet (backend)
   * or a CIP-30 wallet API (frontend).
   */
  wallet: TxWallet;
};

export class GiftCardContract {
  private readonly provider: GiftCardProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  private readonly giftCardCompiledCode: string;
  private readonly redeemCompiledCode: string;

  constructor(input: GiftCardContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    // One builder builds every transaction. It reads protocol parameters and
    // cost models from the provider, and works out the scripts' execution
    // units with Mesh's local evaluator: no provider evaluation endpoint needed.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const validators = getBundledValidators();
    this.giftCardCompiledCode = validators.giftCard;
    this.redeemCompiledCode = validators.redeem;
  }

  /** Apply the (token name, seed UTxO) parameters to the one-shot mint policy. */
  private giftCardCbor(
    tokenNameHex: string,
    utxoTxHash: string,
    utxoTxId: number,
  ): string {
    return applyParamsToScript(
      this.giftCardCompiledCode,
      [builtinByteString(tokenNameHex), outputReference(utxoTxHash, utxoTxId)],
      "JSON",
    );
  }

  /** Apply the (token name, policy id) parameters to the redeem spend script. */
  private redeemCbor(tokenNameHex: string, policyId: string): string {
    return applyParamsToScript(this.redeemCompiledCode, [tokenNameHex, policyId]);
  }

  /**
   * Derive the parameterised scripts, policy id, and redeem address for a gift
   * card seeded by `seedUtxo`. Pure: no wallet or network access, so it is safe
   * to call from a frontend to preview an address.
   */
  getScripts(tokenName: string, seedUtxo: SeedUtxo): GiftCardScripts {
    const tokenNameHex = stringToHex(tokenName);
    const giftCardScript = this.giftCardCbor(
      tokenNameHex,
      seedUtxo.txHash,
      seedUtxo.outputIndex,
    );
    const policyId = resolveScriptHash(giftCardScript, LANGUAGE_VERSION);
    const redeemScript = this.redeemCbor(tokenNameHex, policyId);
    return {
      giftCardScript,
      policyId,
      redeemScript,
      redeemAddress: this.builder.scriptAddress({
        code: redeemScript,
        version: LANGUAGE_VERSION,
      }),
      unit: policyId + tokenNameHex,
    };
  }

  /**
   * Build a transaction that mints a unique gift-card token and locks
   * `giftValue` at the redeem script address. Returns the built, UNSIGNED
   * transaction: `await built.sign()` then `await built.submit()` (the wallet
   * signs), or hand `built.tx` to your own signer.
   */
  createGiftCard = async (
    tokenName: string,
    giftValue: GiftValue,
  ): Promise<BuiltTx> => {
    // The one-shot policy is parameterised by a UTxO the transaction spends,
    // so the token can never be minted again: take one of the wallet's.
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const tokenNameHex = stringToHex(tokenName);
    const { giftCardScript, redeemAddress, unit } = this.getScripts(tokenName, seed);

    return this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: { code: giftCardScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([]) },
          assets: { [tokenNameHex]: 1n },
        }),
        output({
          address: redeemAddress,
          value: { ...giftValue, [unit]: 1n },
          // The redeem side re-derives the scripts from this datum.
          datum: {
            type: "inline",
            data: [seed.txHash, seed.outputIndex, tokenNameHex],
          },
          label: "giftCard",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Build a transaction that burns a gift-card token and releases the locked
   * assets to the wallet. `giftCardUtxo` is the UTxO sitting at the redeem
   * script address (see `getGiftCardUtxo`). Returns the built, UNSIGNED
   * transaction, as `createGiftCard` does.
   */
  redeemGiftCard = async (giftCardUtxo: UTxO): Promise<BuiltTx> => {
    const inlineDatum = deserializeDatum<List>(
      giftCardUtxo.output.plutusData!,
    ).list;
    const paramTxHash = (inlineDatum[0] as BuiltinByteString).bytes;
    const paramTxId = Number((inlineDatum[1] as Integer).int);
    const tokenNameHex = (inlineDatum[2] as BuiltinByteString).bytes;

    const giftCardScript = this.giftCardCbor(tokenNameHex, paramTxHash, paramTxId);
    const policyId = resolveScriptHash(giftCardScript, LANGUAGE_VERSION);
    const redeemScript = this.redeemCbor(tokenNameHex, policyId);

    return this.builder.build(
      [
        spend.plutus({
          utxo: giftCardUtxo,
          script: { code: redeemScript, version: LANGUAGE_VERSION },
          redeemer: { data: "" },
          label: "giftCard",
        }),
        mint.plutus({
          script: { code: giftCardScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) },
          assets: { [tokenNameHex]: -1n },
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Find the gift-card UTxO produced by a `createGiftCard` transaction: the
   * output carrying an inline datum (the one locked at the redeem address).
   */
  getGiftCardUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find((u) => u.output.plutusData !== undefined);
  };
}
