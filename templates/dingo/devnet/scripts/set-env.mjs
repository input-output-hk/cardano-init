// Publishes (or clears) the Dingo devnet connection details in the project's
// shared ../.env, so off-chain consumers find them at the standard keys of the
// cardano-init interface contract.
//
//   node scripts/set-env.mjs            # write the devnet connection details
//   node scripts/set-env.mjs --clear    # blank them out again (used by `clean`)
//
// Existing keys are replaced in place; every other line is kept.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const devnetDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = resolve(devnetDir, "..", ".env");
const clear = process.argv.includes("--clear");

const SET = {
  INDEXER_URL: "http://127.0.0.1:3000/api/v0/",
  INDEXER_PORT: "3000",
  NODE_SOCKET_PATH: resolve(devnetDir, ".dingo-devnet", "state", "dingo.socket"),
  DEVNET_FUND_SCRIPT: resolve(devnetDir, "scripts", "fund.mjs"),
};
const updates = Object.fromEntries(Object.keys(SET).map((key) => [key, clear ? "" : SET[key]]));

const original = existsSync(envPath) ? readFileSync(envPath, "utf-8") : "";
const pending = new Set(Object.keys(updates));
const out = [];
for (const line of original.length > 0 ? original.split("\n") : []) {
  const key = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1];
  if (key && pending.has(key)) {
    out.push(`${key}=${updates[key]}`);
    pending.delete(key);
  } else {
    out.push(line);
  }
}
for (const key of pending) out.push(`${key}=${updates[key]}`);

let text = out.join("\n").replace(/\n+$/, "");
if (text.length > 0) text += "\n";
writeFileSync(envPath, text);

if (clear) {
  console.log(`Cleared the Dingo devnet connection details from ${envPath}`);
} else {
  console.log(`Wrote the Dingo devnet connection details to ${envPath}:`);
  for (const [key, value] of Object.entries(SET)) console.log(`  ${key}=${value}`);
}
