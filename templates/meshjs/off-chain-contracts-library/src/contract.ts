import {
  builtinByteString,
  BuiltinByteString,
  Integer,
  List,
  mConStr0,
  mConStr1,
  outputReference,
  stringToHex,
} from "@meshsdk/common";
import {
  Asset,
  deserializeDatum,
  IEvaluator,
  IFetcher,
  ISubmitter,
  MeshTxBuilder,
  resolveScriptHash,
  serializePlutusScript,
  UTxO,
} from "@meshsdk/core";
import { applyParamsToScript } from "@meshsdk/core-cst";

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
 * Minimal wallet surface the contracts need. Both MeshWallet (backend) and
 * BrowserWallet (frontend) satisfy this structurally, so the library is not
 * tied to a particular wallet implementation.
 */
export interface GiftCardWallet {
  getUtxos(): Promise<UTxO[]>;
  getCollateral(): Promise<UTxO[]>;
  getChangeAddress(): Promise<string>;
  signTx(unsignedTx: string, partialSign?: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
}

/** The chain access every transaction builder in this package needs. */
export type ChainAccess = {
  /** Reads chain state (UTxOs). A provider such as BlockfrostProvider works. */
  fetcher: IFetcher;
  /** Submits signed transactions. A provider such as BlockfrostProvider works. */
  submitter: ISubmitter;
  /**
   * Computes Plutus script execution units for the transaction. Defaults to
   * the `submitter` when it also implements `IEvaluator` (BlockfrostProvider
   * and YaciProvider both do).
   */
  evaluator?: IEvaluator;
};

/** The explicit evaluator, else the submitter when it can evaluate. */
export function resolveEvaluator(access: ChainAccess): IEvaluator | undefined {
  if (access.evaluator) return access.evaluator;
  const submitter = access.submitter as { evaluateTx?: unknown } | undefined;
  return submitter != null && typeof submitter.evaluateTx === "function"
    ? (access.submitter as unknown as IEvaluator)
    : undefined;
}

/** A fresh transaction builder. One builder builds one transaction. */
export async function newTxBuilder(access: ChainAccess): Promise<MeshTxBuilder> {
  // The script-integrity hash must use this chain's current cost models.
  // Fetch explicitly so a provider failure cannot silently fall back to
  // SDK constants that may disagree with the active protocol parameters.
  const costModels = await access.fetcher.fetchCostModels();
  const builder = new MeshTxBuilder({
    fetcher: access.fetcher,
    submitter: access.submitter,
    evaluator: resolveEvaluator(access),
  });
  builder.setCostModels(costModels);
  return builder;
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

export type GiftCardContractInput = ChainAccess & {
  /** The wallet that funds, signs, and submits. */
  wallet: GiftCardWallet;
  /** 0 for testnets (preview/preprod), 1 for mainnet. */
  networkId: number;
  /** The Settings instance that can pause redemptions. */
  settings: SettingsRef;
};

export class GiftCardContract {
  private readonly access: ChainAccess;
  private readonly wallet: GiftCardWallet;
  private readonly networkId: number;
  private readonly settings: SettingsRef;
  private readonly giftCardCompiledCode: string;
  private readonly redeemCompiledCode: string;

  constructor(input: GiftCardContractInput) {
    this.access = {
      fetcher: input.fetcher,
      submitter: input.submitter,
      evaluator: input.evaluator,
    };
    this.wallet = input.wallet;
    this.networkId = input.networkId;
    this.settings = input.settings;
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

  private getScriptAddress(scriptCbor: string): string {
    return serializePlutusScript(
      { code: scriptCbor, version: LANGUAGE_VERSION },
      undefined,
      this.networkId,
    ).address;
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
      redeemAddress: this.getScriptAddress(redeemScript),
      unit: policyId + tokenNameHex,
    };
  }

  /**
   * Build a transaction that mints a unique gift-card token and locks
   * `giftValue` at the redeem script address. Creating works while the
   * protocol is paused; only redeeming is gated. Returns the UNSIGNED
   * transaction hex — sign and submit it with `signAndSubmit`, a browser
   * wallet, or your own signer.
   */
  createGiftCard = async (
    tokenName: string,
    giftValue: Asset[],
  ): Promise<string> => {
    const { utxos, walletAddress, collateral } = await getWalletInfoForTx(this.wallet);
    const tokenNameHex = stringToHex(tokenName);
    const firstUtxo = utxos[0];
    if (firstUtxo === undefined) throw new Error("No UTxOs available");
    const remainingUtxos = utxos.slice(1);

    const { giftCardScript, policyId, redeemAddress, unit } = this.getScripts(
      tokenName,
      firstUtxo.input,
    );

    const builder = await newTxBuilder(this.access);
    const tx = await builder
      .txIn(
        firstUtxo.input.txHash,
        firstUtxo.input.outputIndex,
        firstUtxo.output.amount,
        firstUtxo.output.address,
      )
      .mintPlutusScript(LANGUAGE_VERSION)
      .mint("1", policyId, tokenNameHex)
      .mintingScript(giftCardScript)
      .mintRedeemerValue(mConStr0([]))
      .txOut(redeemAddress, [...giftValue, { unit, quantity: "1" }])
      .txOutInlineDatumValue([
        firstUtxo.input.txHash,
        firstUtxo.input.outputIndex,
        tokenNameHex,
      ])
      .changeAddress(walletAddress)
      .txInCollateral(
        collateral.input.txHash,
        collateral.input.outputIndex,
        collateral.output.amount,
        collateral.output.address,
      )
      .selectUtxosFrom(remainingUtxos)
      .complete();

    return tx;
  };

  /**
   * Build a transaction that burns a gift-card token and releases the locked
   * assets to the redeemer. The Settings UTxO is attached as a reference input;
   * the transaction fails script evaluation while the protocol is paused.
   * `giftCardUtxo` is the UTxO sitting at the redeem script address (see
   * `getGiftCardUtxo`). Returns the UNSIGNED transaction hex.
   */
  redeemGiftCard = async (giftCardUtxo: UTxO): Promise<string> => {
    const { utxos, walletAddress, collateral } = await getWalletInfoForTx(this.wallet);
    const settingsUtxo = await findSettingsUtxo(this.access.fetcher, this.settings);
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
    const paramTxId = (inlineDatum[1] as Integer).int as number;
    const tokenNameHex = (inlineDatum[2] as BuiltinByteString).bytes;

    const giftCardScript = this.giftCardCbor(tokenNameHex, paramTxHash, paramTxId);
    const policyId = resolveScriptHash(giftCardScript, LANGUAGE_VERSION);
    const redeemScript = this.redeemCbor(tokenNameHex, policyId);

    const builder = await newTxBuilder(this.access);
    const tx = await builder
      .spendingPlutusScript(LANGUAGE_VERSION)
      .txIn(
        giftCardUtxo.input.txHash,
        giftCardUtxo.input.outputIndex,
        giftCardUtxo.output.amount,
        giftCardUtxo.output.address,
      )
      .spendingReferenceTxInInlineDatumPresent()
      .spendingReferenceTxInRedeemerValue("")
      .txInScript(redeemScript)
      .mintPlutusScript(LANGUAGE_VERSION)
      .mint("-1", policyId, tokenNameHex)
      .mintingScript(giftCardScript)
      .mintRedeemerValue(mConStr1([]))
      .readOnlyTxInReference(
        settingsUtxo.input.txHash,
        settingsUtxo.input.outputIndex,
      )
      .changeAddress(walletAddress)
      .txInCollateral(
        collateral.input.txHash,
        collateral.input.outputIndex,
        collateral.output.amount,
        collateral.output.address,
      )
      .selectUtxosFrom(utxos)
      .complete();

    return tx;
  };

  /**
   * Find the gift-card UTxO produced by a `createGiftCard` transaction: the
   * output carrying an inline datum (the one locked at the redeem address).
   */
  getGiftCardUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.access.fetcher.fetchUTxOs(txHash);
    return utxos.find((u) => u.output.plutusData !== undefined);
  };

  /** Sign an unsigned transaction with the wallet and submit it. Returns the tx hash. */
  signAndSubmit = async (unsignedTx: string): Promise<string> => {
    const signedTx = await this.wallet.signTx(unsignedTx);
    return this.access.submitter.submitTx(signedTx);
  };
}
