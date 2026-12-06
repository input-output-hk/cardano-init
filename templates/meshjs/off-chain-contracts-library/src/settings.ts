import {
  type Data,
  deserializeAddress,
  type IFetcher,
  deserializeDatum,
  mConStr0,
  mConStr1,
  networkConfig,
  type NetworkInput,
  resolveScriptHash,
  type SlotConfig,
  type UTxO,
} from "@meshsdk/core";
import {
  buildApplyTx,
  buildLaunchTx,
  buildProposeTx,
  proposalTiming,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

import {
  findSettingsUtxo,
  type GiftCardProvider,
  type GiftCardWallet,
  getWalletInfoForTx,
  newTxBuilder,
  type SettingsRef,
} from "./contract.js";

// Version note: @contracts-library/meshjs (package.json) ships the Settings
// validator that the on-chain code reads through contracts-library-aiken
// (../on-chain/aiken.toml). Bump the two together.
//
// The protocol's Settings instance, driven through @contracts-library/meshjs
// (beta). It holds one value, `{ pause_protocol: Bool }`, that the gift card's
// `redeem` validator reads. Changing it takes two transactions: `propose` writes
// the new value as pending, and `apply` makes it current once `applyDelay` ms
// have passed since the proposal's validity window closed.
//
// Like ./contract.ts, this module has no Node-only dependencies.

/**
 * How long a propose transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission; apply waits for it to end.
 */
export const PROPOSE_TTL_MS = 180_000;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

/** Networks the contracts-library builders know the slot timing of. */
export type SettingsNetwork = "preview" | "preprod" | "mainnet";

/**
 * What the contracts-library builders take for a network: a named one they
 * know, and the slot clock to build validity ranges with. A devnet is named
 * by its network id alone ("preview" for 0) and brings its own clock.
 */
function libraryNetwork(network: NetworkInput): {
  network: SettingsNetwork;
  slotConfig: SlotConfig;
} {
  const config = networkConfig(network);
  const named = ["preview", "preprod", "mainnet"].includes(config.name)
    ? (config.name as SettingsNetwork)
    : config.networkId === 1
      ? "mainnet"
      : "preview";
  return { network: named, slotConfig: config.slotConfig };
}

/**
 * Everything needed to re-derive a Settings instance: its one-shot seed UTxO,
 * the key that may propose and apply changes, and the apply delay. Persist it
 * (see `saveDeployment` in ./node.ts); gift cards are bound to it.
 */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

/** The current value and any pending proposal. */
export type SettingsState = {
  paused: boolean;
  pending: { paused: boolean; applyAfter: number } | null;
};

/** The contracts-library parameters of a deployment. */
export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/**
 * The parameterised settings script. The typed variant only accepts values
 * shaped `Constr(0, [_])`, which `ProtocolSettings` is.
 */
export function settingsScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(settingsParams(deployment));
}

/** The settings NFT and address the gift card's `redeem` validator reads. */
export function settingsRefFor(
  deployment: SettingsDeployment,
  networkId: number,
): SettingsRef {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

/**
 * `ProtocolSettings { pause_protocol }` as Plutus data: `Constr 0 [Bool]`,
 * where `False` is `Constr 0 []` and `True` is `Constr 1 []`.
 */
export function protocolSettingsData(paused: boolean): Data {
  return mConStr0([paused ? mConStr1([]) : mConStr0([])]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
};

/**
 * A Plutus constructor index, or null for any other value. Every JS object
 * inherits a `constructor` property, so check its type, not its presence.
 */
function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function decodePaused(value: PlutusJson | undefined): boolean {
  const flag = constrIndex(value?.fields?.[0]);
  if (constrIndex(value) !== 0 || (flag !== 0 && flag !== 1)) {
    throw new Error("Settings value is not a ProtocolSettings record");
  }
  return flag === 1;
}

/** Plutus `Option`: `Constr 0 [x]` is Some(x), `Constr 1 []` is None. */
function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

/** Decode the Settings UTxO's inline datum. */
export function decodeSettings(datumCbor: string): {
  state: SettingsState;
  datum: SettingsDatum;
} {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const paused = decodePaused(current);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const pending =
    nextValue && nextApplyValue?.int !== undefined
      ? { paused: decodePaused(nextValue), applyAfter: Number(nextApplyValue.int) }
      : null;
  return {
    state: { paused, pending },
    datum: {
      current: protocolSettingsData(paused),
      next: pending ? protocolSettingsData(pending.paused) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

/** The payment key hash behind a wallet's change address. */
async function walletKeyHash(wallet: GiftCardWallet): Promise<string> {
  const { pubKeyHash } = deserializeAddress(await wallet.getChangeAddress());
  if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
  return pubKeyHash;
}

export type SettingsInput = {
  /** Reads chain state, evaluates scripts, and submits. */
  provider: GiftCardProvider;
  /** The wallet that pays, signs, and holds the key that may change Settings. */
  wallet: GiftCardWallet;
  /**
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)` (see
   * `resolveNetwork` in ./node.ts), whose slot clock the propose/apply
   * validity ranges are built with.
   */
  network: NetworkInput;
};

/**
 * Sign with the wallet and submit through it. A MeshWallet's submit clears
 * the cache its UTxO reads go through, so the next transaction does not
 * spend what this one spent. Returns the tx hash.
 */
export async function signAndSubmit(
  wallet: GiftCardWallet,
  unsignedTx: string,
): Promise<string> {
  return wallet.submitTx(await wallet.signTx(unsignedTx));
}

/**
 * Build the transaction that launches a new Settings instance owned by the
 * wallet's key: it spends a wallet UTxO as the one-shot seed, mints the settings
 * NFT and locks it with `{ pause_protocol: paused }`. Returns the UNSIGNED
 * transaction and the deployment to persist once it is submitted.
 */
export async function launchSettings(
  input: SettingsInput & { applyDelay?: number; paused?: boolean },
): Promise<{ unsignedTx: string; deployment: SettingsDeployment }> {
  const { utxos, walletAddress, collateral } = await getWalletInfoForTx(input.wallet);
  // May also be the collateral, which is only consumed if a script fails.
  const seed = utxos[0];

  const authKeyHash = await walletKeyHash(input.wallet);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };

  const unsignedTx = await buildLaunchTx({
    txBuilder: newTxBuilder(input.provider),
    script: settingsScriptFor(deployment),
    seedUtxo: seed,
    datum: {
      current: protocolSettingsData(input.paused ?? false),
      next: null,
      nextApply: null,
    },
    outputIndex: 0,
    utxos: utxos.filter((u) => u !== seed),
    changeAddress: walletAddress,
    collateralUtxo: collateral,
    applyAuth: { kind: "key", hash: authKeyHash },
    network: libraryNetwork(input.network).network,
  });
  return { unsignedTx, deployment };
}

/** A launched Settings instance: read it, propose a change, apply it. */
export class ProtocolSettings {
  readonly ref: SettingsRef;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;

  constructor(input: SettingsInput & { deployment: SettingsDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.ref = settingsRefFor(input.deployment, networkConfig(input.network).networkId);
  }

  /** The Settings UTxO and its decoded datum. */
  async fetch(): Promise<{ utxo: UTxO; state: SettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.ref.address}. ` +
          "Launch it first (`just settings-init`).",
      );
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!) };
  }

  /** The current value and any pending proposal. */
  async read(): Promise<SettingsState> {
    return (await this.fetch()).state;
  }

  /**
   * Build the transaction that proposes `{ pause_protocol: paused }`. Returns
   * the UNSIGNED transaction and the earliest time (POSIX ms) it can be applied.
   */
  async proposePaused(
    paused: boolean,
    now?: number,
  ): Promise<{ unsignedTx: string; applyAfter: number }> {
    now ??= await chainTime(this.input.provider);
    const { utxo, datum } = await this.fetch();
    const { utxos, walletAddress, collateral } = await getWalletInfoForTx(this.input.wallet);
    const { network, slotConfig } = libraryNetwork(this.input.network);
    const unsignedTx = await buildProposeTx({
      txBuilder: newTxBuilder(this.input.provider),
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: protocolSettingsData(paused),
      now,
      outputIndex: 0,
      utxos,
      changeAddress: walletAddress,
      collateralUtxo: collateral,
      proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
      applyDelay: this.deployment.applyDelay,
      ttlMs: PROPOSE_TTL_MS,
      network,
      customSlotConfig: slotConfig,
    });
    const { nextApply } = proposalTiming({
      now,
      applyDelay: this.deployment.applyDelay,
      slotConfig,
      ttlMs: PROPOSE_TTL_MS,
    });
    return { unsignedTx, applyAfter: nextApply };
  }

  /**
   * Build the transaction that makes the pending proposal current. Fails if
   * there is none, or if the chain has not reached its `applyAfter` time.
   */
  async apply(now?: number): Promise<string> {
    now ??= await chainTime(this.input.provider);
    const { utxo, datum } = await this.fetch();
    const { utxos, walletAddress, collateral } = await getWalletInfoForTx(this.input.wallet);
    const { network, slotConfig } = libraryNetwork(this.input.network);
    return buildApplyTx({
      txBuilder: newTxBuilder(this.input.provider),
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      now,
      outputIndex: 0,
      utxos,
      changeAddress: walletAddress,
      collateralUtxo: collateral,
      applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
      network,
      customSlotConfig: slotConfig,
    });
  }

  /** Sign an unsigned transaction with the wallet and submit it. Returns the tx hash. */
  signAndSubmit = (unsignedTx: string): Promise<string> =>
    signAndSubmit(this.input.wallet, unsignedTx);
}
