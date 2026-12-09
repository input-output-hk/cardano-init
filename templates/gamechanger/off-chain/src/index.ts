// Library entry point. Re-exports the browser-safe Gift Card bindings:
//
//   import { GiftCardContract } from "<project>-off-chain";
//
// Node-only helpers (the project .env, the network setting and a
// Blockfrost-compatible provider) live behind the "<project>-off-chain/node"
// subpath, so they never reach a browser bundle.
export * from "./contract.js";
