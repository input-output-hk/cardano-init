import { describe, expect, it } from "vitest";

import {
  getBundledValidators,
  GiftCardContract,
  hasBundledBlueprint,
  type SettingsRef,
} from "./contract.js";
import { settingsRefFor } from "./settings.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so these run only once the on-chain component
// has been built. They need no wallet or network — script parameterisation and
// address derivation are pure.
const bundled = hasBundledBlueprint();

// A throwaway seed UTxO — script derivation is pure, so any well-formed
// reference works for an offline test.
const SEED_UTXO = {
  txHash: "0000000000000000000000000000000000000000000000000000000000000000",
  outputIndex: 0,
};

function settingsRef(outputIndex: number): SettingsRef {
  return settingsRefFor(
    {
      seedUtxo: { ...SEED_UTXO, outputIndex },
      authKeyHash: "00000000000000000000000000000000000000000000000000000000",
      applyDelay: 0,
    },
    0,
  );
}

function offlineContract(settings: SettingsRef): GiftCardContract {
  return new GiftCardContract({
    // Pure derivation does not touch these; cast for the offline test.
    fetcher: undefined as never,
    submitter: undefined as never,
    wallet: undefined as never,
    networkId: 0,
    settings,
  });
}

describe("GiftCard off-chain", () => {
  it.runIf(bundled)("bundles both validators from the blueprint", () => {
    const { giftCard, redeem } = getBundledValidators();
    expect(giftCard.length).toBeGreaterThan(0);
    expect(redeem.length).toBeGreaterThan(0);
  });

  it.runIf(bundled)(
    "derives a policy id and redeem address from the bundled blueprint",
    () => {
      const scripts = offlineContract(settingsRef(0)).getScripts("hello world", SEED_UTXO);

      // Policy id is a 28-byte blake2b-224 hash → 56 hex chars.
      expect(scripts.policyId).toMatch(/^[0-9a-f]{56}$/);
      // Preview/preprod script addresses are bech32 with the `addr_test` HRP.
      expect(scripts.redeemAddress.startsWith("addr_test")).toBe(true);
      // The asset unit is policy id + hex token name ("hello world").
      expect(scripts.unit).toBe(scripts.policyId + "68656c6c6f20776f726c64");
    },
  );

  it.runIf(bundled)("binds the redeem address to the Settings instance", () => {
    const a = offlineContract(settingsRef(0)).getScripts("hello world", SEED_UTXO);
    const b = offlineContract(settingsRef(1)).getScripts("hello world", SEED_UTXO);
    // Same mint policy, different redeem script: the settings are a parameter.
    expect(b.policyId).toBe(a.policyId);
    expect(b.redeemAddress).not.toBe(a.redeemAddress);
  });
});
