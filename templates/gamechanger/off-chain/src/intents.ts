import gc from "@gamechanger-finance/gc";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { ACTIONS, blueprintConstants, isLovelace, isTokenName, normalizeConstants, type Action, type GiftCardConstants, type Intent, type Network } from "./protocol.js";
import { note } from "./console.js";
import { ROOT, safePath, write } from "./files.js";
import { configureNetwork } from "./env.js";

// `just build`: compile the editable intents in src/intents/*.gcscript.jsonc
// into strict JSON, validated against the official wallet schema.
//
//   src/intents/*.gcscript.jsonc  →  dist/intents/*.gcscript.json
//                                 →  src/intents.generated.ts → dist/ (library)
//
// The on-chain validators come from ../blueprint/plutus.json and are written
// between the BLUEPRINT CONSTANTS markers, so the sources stay readable.

const SCHEMA_URL = "https://wallet.gamechanger.finance/schema/api/v2/index.json.full";
const MARKERS = /    \/\/ BEGIN BLUEPRINT CONSTANTS[^\n]*\n[\s\S]*?    \/\/ END BLUEPRINT CONSTANTS/;
/** Optional extras. Deleting examples/ leaves the core CLI and library intact. */
export const EXAMPLES = "examples/generate.ts";

export type Schema = Record<string, unknown>;
export type BuiltIntents = Record<Action, Intent & { args: Record<string, string>; run: Record<string, any> }>;

const text = (dataUri: string) => gc.utils.dataURIToBuffer(dataUri).toString("utf8");

export function validateGift(tokenName: unknown, amount: unknown): void {
  if (!isTokenName(tokenName)) throw new Error("Token name must contain 1–32 UTF-8 bytes without control characters.");
  if (!isLovelace(amount)) throw new Error("Amount must be more than 0 and fit the ledger (positive whole lovelace). Example: create DemoGift 5");
}

/** The official wallet schema, cached in .cache/ after the first download. */
export async function schema(root = ROOT): Promise<Schema> {
  const cache = safePath(".cache/schema.json", root);
  if (existsSync(cache)) {
    try {
      const cached = JSON.parse(readFileSync(cache, "utf8"));
      if (cached["api.json"] && cached["lang.json"]) return cached;
    } catch {
      // Preserve the cache for inspection and give a precise repair command.
    }
    throw new Error("Invalid schema cache. Delete .cache/schema.json, then run just build again.");
  }
  note("waiting", "Downloading the wallet schema…");
  const response = await fetch(SCHEMA_URL, { signal: AbortSignal.timeout(30000) }).catch((error: Error) => {
    throw new Error(`Cannot download the official wallet schema: ${error.message}. Check your internet connection, then retry just build.`);
  });
  if (!response.ok) throw new Error(`Schema download failed: HTTP ${response.status}. Retry just build.`);
  const value = await response.json();
  if (!value["api.json"] || !value["lang.json"]) throw new Error("Schema download is missing api.json or lang.json.");
  write(".cache/schema.json", JSON.stringify(value), root);
  note("success", "Wallet schema ready", { replace: true });
  return value;
}

/** Refresh the marked constants in each source, then build and validate it. */
export async function buildIntents(constants: GiftCardConstants, useSchema: Schema, root = ROOT): Promise<BuiltIntents> {
  const normalized = normalizeConstants(constants);
  const result = {} as BuiltIntents;
  for (const action of ACTIONS) {
    const name = `src/intents/${action}.gcscript.jsonc`;
    const source = readFileSync(safePath(name, root), "utf8");
    if (!MARKERS.test(source)) throw new Error(`Keep the BLUEPRINT CONSTANTS markers in ${name}.`);
    const block = `    // BEGIN BLUEPRINT CONSTANTS — refreshed by just build; edit the on-chain source.\n    "constants": ${JSON.stringify({ type: "data", value: normalized }, null, 2).replaceAll("\n", "\n    ")},\n    // END BLUEPRINT CONSTANTS`;
    const updated = source.replace(MARKERS, () => block);
    const built = text(await gc.build.file({ input: updated, fileUri: `app:///intents/${action}.gcscript.jsonc`, useSchema, compactOutput: true }));
    const report = JSON.parse(text(await gc.validate.file({ input: built, useSchema })));
    if (!report.isValid) throw new Error(`${action} validation failed: ${JSON.stringify(report.errors)}`);
    write(`.cache/${action}.validation.json`, JSON.stringify(report, null, 2), root);
    write(name, updated, root);
    result[action] = JSON.parse(built);
  }
  return result;
}

/**
 * Build everything: intents, the library in dist/, and the examples when
 * examples/ is present. The default gift is DemoGift with 5 ADA.
 */
export async function build(tokenName = "DemoGift", amount = "5000000"): Promise<{ network: Network; intents: BuiltIntents }> {
  validateGift(tokenName, amount);
  const network = configureNetwork();
  const useSchema = await schema();
  const blueprint = resolve(ROOT, "../blueprint/plutus.json");
  // Standalone projects start with the bundled standard Aiken example. A selected
  // on-chain producer always takes precedence through the shared blueprint.
  const reference = JSON.parse(text(await gc.build.file({ input: readFileSync(safePath("src/intents/create.gcscript.jsonc"), "utf8"), fileUri: "app:///intents/create.gcscript.jsonc", useSchema })));
  const constants = existsSync(blueprint) ? blueprintConstants(JSON.parse(readFileSync(blueprint, "utf8"))) : reference.run.constants.value;
  const intents = await buildIntents(constants, useSchema);
  const giftId = `gift-card-${randomUUID()}`;
  for (const action of ACTIONS) Object.assign(intents[action].args, { tokenName, giftId, lovelace: amount });
  write("src/intents.generated.ts", `// Generated from src/intents/*.gcscript.jsonc by just build. Do not edit.\nimport type { GiftCardConstants, Intent } from "./protocol.js";\nexport const constants: GiftCardConstants = ${JSON.stringify(intents.create.run.constants.value)};\nexport const intents: Record<"create" | "redeem", Intent> = ${JSON.stringify(intents, null, 2)};\n`);
  compileLibrary();
  for (const action of ACTIONS) write(`dist/intents/${action}.gcscript.json`, JSON.stringify(intents[action], null, 2) + "\n");
  write("dist/project.json", JSON.stringify({ network, tokenName, lovelace: amount }));
  if (hasExamples()) await (await import(pathToFileURL(resolve(ROOT, EXAMPLES)).href)).generateExamples(intents, network);
  return { network, intents };
}

export const hasExamples = (root = ROOT) => existsSync(resolve(root, EXAMPLES));

/** tsc → dist/: the importable library (JS + declarations). */
function compileLibrary(): void {
  const compiler = createRequire(resolve(ROOT, "package.json")).resolve("typescript/bin/tsc");
  const compiled = spawnSync(process.execPath, [compiler, "-p", safePath("tsconfig.json")], { cwd: ROOT, stdio: "inherit" });
  if (compiled.error) throw compiled.error;
  if (compiled.status !== 0) throw new Error("TypeScript compilation failed.");
}

/** Build only when the built intents are missing. */
export async function ensureBuild(): Promise<void> {
  const needed = ["dist/project.json", ...ACTIONS.map(action => `dist/intents/${action}.gcscript.json`)];
  if (needed.some(name => !existsSync(safePath(name)))) await build();
}
