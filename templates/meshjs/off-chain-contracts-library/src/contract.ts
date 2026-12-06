import {
  applyParamsToScript,
  builtinByteString,
  BuiltinByteString,
  BuiltTx,
  deserializeDatum,
  IEvaluator,
  IFetcher,
  Integer,
  ISubmitter,
  List,
  mConStr0,
  mConStr1,
  MeshTxBuilder,
  mint,
  NetworkInput,
  output,
  outputReference,
  referenceInput,
  resolveScriptHash,
  spend,
  stringToHex,
  TxBuilder,
  UTxO,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the GiftCard contract, gated by the
// contracts-library Settings protocol (beta). This module has no Node-only
// dependencies (no `fs`), so it is safe to import in a browser frontend as well
// as a backend. The on-chain blueprint is bundled in at build time from
// ../blueprint/plutus.json (see scripts/bundle-blueprint.mjs), so the contract
// always knows its validators — consumers never supply them.
//
// The `redeem` validator reads the Settings UTxO (a reference input) and
// refuses to release a gift card while `pause_protocol` is true. Which Settings
// instance it reads is fixed by its parameters (`SettingsRef`).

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
 * The Settings instance the gift cards are gated by: the settings NFT
 * (policy id + hex token name) and the address of the UTxO holding it. See
 * `settingsRefFor` in ./settings.ts.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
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
 * build the on-chain component and run the off-chain `just build`.
 */
export function getBundledValidators(): GiftCardValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return getGiftCardValidators(bundledBlueprint);
}

/**
 * Minimal wallet surface the contracts need. MeshWallet (backend) satisfies
 * it, so the library is not tied to a particular wallet implementation. The
 * Settings builders of @contracts-library/meshjs take its UTxOs, collateral
 * and change address as Mesh `UTxO`s.
 */
export interface GiftCardWallet {
  getUtxos(): Promise<UTxO[]>;
  getCollateral(): Promise<UTxO[]>;
  getChangeAddress(): Promise<string>;
  signTx(unsignedTx: string, partialSign?: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
}

/**
 * Where the contracts read the chain, send transactions and, for the Settings
 * transactions, evaluate scripts. Every Mesh provider (BlockfrostProvider,
 * YaciProvider, ...) is all three. Give a MeshWallet the same provider object:
 * its UTxO reads are cached for 10 s, and a submit clears that cache.
 */
export type GiftCardProvider = IFetcher & ISubmitter & IEvaluator;

/**
 * A MeshTxBuilder for the @contracts-library/meshjs builders, which take one.
 * MeshTxBuilder is deprecated in Mesh 2 and still supported: it builds through
 * TxBuilder. Its scripts are evaluated by the provider, which knows the chain's
 * slot clock: its `network` option cannot name a devnet's, which the local
 * evaluator would need for the Settings transactions' validity ranges.
 */
export function newTxBuilder(provider: GiftCardProvider): MeshTxBuilder {
  return new MeshTxBuilder({
    fetcher: provider,
    submitter: provider,
    evaluator: provider,
  });
}

/** The wallet's spendable UTxOs, change address and a collateral UTxO. */
export async function getWalletInfoForTx(wallet: GiftCardWallet): Promise<{
  utxos: UTxO[];
  walletAddress: string;
  collateral: UTxO;
}> {
  const utxos = await wallet.getUtxos();
  const collateral = (await wallet.getCollateral())[0];
  const walletAddress = await wallet.getChangeAddress();
  if (utxos.length === 0) throw new Error("No UTxOs found in wallet");
  if (collateral === undefined)
    throw new Error("No collateral UTxO found in wallet");
  return { utxos, walletAddress, collateral };
}

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

/**
 * The lovelace and assets to lock in a gift card, by unit (policy id + hex
 * asset name); amounts are bigint, e.g. `{ lovelace: 5_000_000n }`.
 */
export type GiftValue = { lovelace?: bigint } & Record<string, bigint>;

export type GiftCardContractInput = {
  /** Reads chain state (UTxOs, protocol parameters, cost models) and submits. */
  provider: GiftCardProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /** The wallet that pays, gets the change, and signs. */
  wallet: GiftCardWallet;
  /** The Settings instance that can pause redemptions. */
  settings: SettingsRef;
};

export class GiftCardContract {
  private readonly provider: GiftCardProvider;
  private readonly wallet: GiftCardWallet;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly giftCardCompiledCode: string;
  private readonly redeemCompiledCode: string;

  constructor(input: GiftCardContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    // One builder builds every gift-card transaction. It reads protocol
    // parameters and cost models from the provider, and works out the scripts'
    // execution units with Mesh's local evaluator.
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

  /**
   * Apply the (token name, policy id, settings policy, settings token name)
   * parameters to the redeem spend script.
   */
  private redeemCbor(tokenNameHex: string, policyId: string): string {
    return applyParamsToScript(this.redeemCompiledCode, [
      tokenNameHex,
      policyId,
      this.settings.policyId,
      this.settings.tokenName,
    ]);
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
   * `giftValue` at the redeem script address. Creating works while the
   * protocol is paused; only redeeming is gated. Returns the built, UNSIGNED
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
   * assets to the wallet. The Settings UTxO is attached as a reference input;
   * the build fails script evaluation while the protocol is paused.
   * `giftCardUtxo` is the UTxO sitting at the redeem script address (see
   * `getGiftCardUtxo`). Returns the built, UNSIGNED transaction, as
   * `createGiftCard` does.
   */
  redeemGiftCard = async (giftCardUtxo: UTxO): Promise<BuiltTx> => {
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (settingsUtxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. ` +
          "Launch the Settings instance first (`just settings-init`).",
      );
    }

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
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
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
