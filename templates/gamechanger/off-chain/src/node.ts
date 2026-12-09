import { GiftCardContract } from "./contract.js";
import { configureNetwork, loadEnvironment } from "./env.js";
import { ROOT } from "./files.js";
import type { Network } from "./protocol.js";
import { blockfrost, type Provider } from "./provider.js";

// Node-only entry ("<project>-off-chain/node"): the project .env, the network
// and a Blockfrost-compatible provider. Frontends import the package root
// instead, which has no filesystem access.

/** A contract for the network in the project .env. */
export function createGiftCardContractFromEnv(root = ROOT): GiftCardContract {
  loadEnvironment(root);
  return new GiftCardContract({ network: configureNetwork(root) });
}

/** The Blockfrost-compatible provider configured in off-chain/.env. */
export function providerFromEnv(network: Network): Provider {
  return blockfrost(network);
}

export { configureNetwork, loadEnvironment } from "./env.js";
export { blockfrost, confirmGift, isWalletAddress, requestTestAda, selectSeed, verifyGift } from "./provider.js";
