import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parse } from "dotenv";

import { notice } from "./console.js";
import { ROOT } from "./files.js";
import type { Network } from "./protocol.js";

// The project .env and the network setting.

const KEYS = ["CARDANO_NETWORK", "GC_PUBLIC_URL", "GC_PORT", "DEMETER_API_KEY", "BLOCKFROST_URL", "BLOCKFROST_PROJECT_ID", "BLOCKFROST_AUTH_HEADER", "WALLET_ADDRESS", "CARDANO_FAUCET_API_KEY"];

/**
 * Like the other templates: the shared project ../.env, then this component's
 * .env and .env.local. Shell variables keep precedence, and empty scaffold
 * placeholders never shadow a value set in an earlier file.
 */
export function loadEnvironment(root = ROOT): void {
  const values: Record<string, string> = {};
  for (const file of [resolve(root, "../.env"), resolve(root, ".env"), resolve(root, ".env.local")]) {
    if (!existsSync(file)) continue;
    for (const [key, value] of Object.entries(parse(readFileSync(file, "utf8")))) {
      if (value || !(key in values)) values[key] = value;
    }
  }
  for (const key of KEYS) if (!(key in process.env) && key in values) process.env[key] = values[key];
}

/**
 * GameChanger runs on Preprod and Mainnet. cardano-init writes Preview to the
 * project .env, so switch it to Preprod once and say so. This exact project
 * .env is the only file written outside the component.
 */
export function configureNetwork(root = ROOT): Network {
  const configured = process.env.CARDANO_NETWORK || "preprod";
  if (!["preview", "preprod", "mainnet"].includes(configured)) throw new Error("CARDANO_NETWORK must be preprod or mainnet.");
  if (configured !== "preview") return configured as Network;
  const env = resolve(root, "../.env");
  if (["/", "/home", homedir()].includes(dirname(env))) throw new Error("Expected a project directory for the shared .env.");
  if (realpathSync(dirname(env)) !== dirname(env) || (existsSync(env) && lstatSync(env).isSymbolicLink())) throw new Error("Refusing a symlinked project .env.");
  let saved = false;
  if (existsSync(env)) {
    const source = readFileSync(env, "utf8");
    const entries = source.match(/^(?:export\s+)?CARDANO_NETWORK=.*$/gm) || [];
    if (entries.length !== 1) throw new Error("Keep exactly one CARDANO_NETWORK entry in the project .env.");
    if (parse(source).CARDANO_NETWORK === "preview") {
      writeFileSync(env, source.replace(/^(?:export\s+)?CARDANO_NETWORK=.*$/m, "CARDANO_NETWORK=preprod"));
      saved = true;
    }
  }
  process.env.CARDANO_NETWORK = "preprod";
  notice("🌐", `${saved ? "Saved Preprod in .env" : "Using Preprod"}: GameChanger has no Preview`);
  return "preprod";
}
