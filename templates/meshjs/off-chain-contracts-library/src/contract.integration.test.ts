import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { GiftCardContract, hasBundledBlueprint } from "./contract.js";
import {
  createProvider,
  fundOnDevnet,
  type ProviderConfig,
  resolveNetwork,
  waitForTx,
  waitUntil,
} from "./node.js";
import type { BuiltTx } from "@meshsdk/core";

import { launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end integration test against a real local devnet (Yaci DevKit or
// Dingo): launch a Settings instance, lock a gift card, pause the protocol
// (redeeming is then rejected), unpause it, and redeem. It is gated so it runs
// ONLY when a devnet is available and the on-chain blueprint has been built:
//
//   • INDEXER_URL — written to ../.env by `just -f devnet/Justfile dev`, or
//     exported by the devnet component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
// A devnet that publishes a funding script is not Yaci DevKit.
const providerConfig: ProviderConfig = (process.env.DEVNET_FUND_SCRIPT ?? "").trim()
  ? { kind: "devnet", url: indexerUrl.replace(/\/+$/, "") }
  : { kind: "yaci", url: indexerUrl, adminUrl };
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set). See the plain MeshJS
// template's integration test for the reasoning.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("GiftCard + Settings on a local devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sign a built transaction with its payer and submit it. Returns the tx hash. */
async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

(canRun ? describe : describe.skip)("GiftCard + Settings on a local devnet", () => {
  it("redeems only while the protocol is not paused", async () => {
    const provider = createProvider(providerConfig);

    // A fresh throwaway wallet — no seed phrase needed, the devnet faucet funds
    // it. (brew() returns the mnemonic words; tolerate string or string[].)
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();

    // Fund from the faucet: a small UTxO usable as collateral + large ones to
    // spend.
    expect(await fundOnDevnet(provider, address, 10_000_000n)).toBe(true); // collateral
    expect(await fundOnDevnet(provider, address, 1_000_000_000n)).toBe(true);
    expect(await fundOnDevnet(provider, address, 1_000_000_000n)).toBe(true);
    await poll(
      () => provider.fetchAddressUTxOs(address),
      (utxos) => utxos.length >= 3,
    );

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: providerConfig,
        mnemonic: words,
      },
      provider,
    );
    const settingsInput = { provider, wallet, network };

    // Launch the Settings instance, unpaused.
    const launch = await launchSettings({ ...settingsInput, applyDelay: 0 });
    await waitForTx(provider, await signAndSubmit(launch.built));
    const settings = new ProtocolSettings({ ...settingsInput, deployment: launch.deployment });
    expect(await settings.read()).toEqual({ paused: false, pending: null });

    const contract = new GiftCardContract({
      provider,
      network,
      wallet,
      settings: settings.ref,
    });

    const setPaused = async (paused: boolean) => {
      const proposal = await settings.proposePaused(paused);
      await waitForTx(provider, await signAndSubmit(proposal.built));
      await waitUntil(provider, proposal.applyAfter);
      await waitForTx(provider, await signAndSubmit(await settings.apply()));
      expect(await settings.read()).toEqual({ paused, pending: null });
    };

    // Create: mint a unique token and lock 5 ADA at the redeem script address.
    const create = await contract.createGiftCard("IntegrationGift", {
      lovelace: 5_000_000n,
    });
    await create.sign();
    await create.submit();
    await waitForTx(provider, create.txHash);
    const giftUtxo = await contract.getGiftCardUtxo(create.txHash);
    expect(giftUtxo, "the create tx should produce a gift-card UTxO").toBeDefined();

    // Paused: the redeem validator rejects the spend (script evaluation fails).
    await setPaused(true);
    await expect(contract.redeemGiftCard(giftUtxo!)).rejects.toThrow();

    // Unpaused: redeeming works again.
    await setPaused(false);
    const redeem = await contract.redeemGiftCard(giftUtxo!);
    await redeem.sign();
    await redeem.submit();
    await waitForTx(provider, redeem.txHash);
    expect(redeem.txHash).toMatch(/^[0-9a-f]{64}$/);
  }, 600_000);
});
