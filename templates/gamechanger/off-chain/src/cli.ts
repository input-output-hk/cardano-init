import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { Network } from "./protocol.js";
import { box, cells, cli, countdown, next, nextLine, note, paint, panel, printLink, short, terminal, titled, type Row } from "./console.js";
import { clean, readJson, ROOT, safePath, saveSetting } from "./files.js";
import { build, ensureBuild, hasExamples, validateGift } from "./intents.js";
import { configureNetwork, loadEnvironment } from "./env.js";
import { blockfrost, confirmGift, FAUCET_PAGE, isWalletAddress, requestTestAda, selectSeed, verifyGift, type Provider, type ProviderError } from "./provider.js";
import { addGift, createStore, giftAddress, lastReport, markConfirmed, unredeemed, type Card, type Run, type Store } from "./store.js";
import { getWalletAddress, serve, walletAction } from "./wallet.js";

// The Gift Card CLI: connect a wallet, lock a gift, redeem it. Each command ends
// with the next one to run. GameChanger Wallet builds, signs and submits.

/** "2.5" ADA → "2500000" lovelace. */
export function toLovelace(ada: string): string {
  if (typeof ada !== "string" || !/^[0-9]+(?:\.[0-9]{1,6})?$/.test(ada)) throw new Error("Amount is in ADA, with up to 6 decimals. Example: create MyGift 10");
  const [whole = "0", fraction = ""] = ada.split(".");
  return (BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, "0"))).toString();
}

export function formatAda(lovelace: string, network: string): string {
  const ada = BigInt(lovelace) / 1000000n;
  const fraction = (BigInt(lovelace) % 1000000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${ada}${fraction ? "." + fraction : ""} ${network === "mainnet" ? "ADA" : "tADA"}`;
}

const networkName = (network: string) => network === "mainnet" ? "Mainnet" : "Preprod";
// Mainnet panels turn red and say so: the ADA there is real.
const giftPanel = (kind: "create" | "redeem", tokenName: string, lovelace: string, network: string) => panel(kind,
  [`${tokenName} · ${formatAda(lovelace, network)} · ${networkName(network)}`, ...(network === "mainnet" ? ["Mainnet uses real ADA."] : [])],
  { tone: network === "mainnet" ? "red" : "cyan" });

const DEFAULT_ADA = "5";
const CLI = cli();
const WALLET = `${CLI} wallet`;
const EXPLORER: Record<string, string> = { preprod: "https://preprod.cardanoscan.io/transaction/", mainnet: "https://cardanoscan.io/transaction/" };
const FAUCET = `${CLI} faucet`;
const STATUS = `${CLI} status`;
const CREATE = `${CLI} create`;
const REDEEM = `${CLI} redeem`;
const DEV = `${CLI} outputs`;

function providerSetup(network: string, env = process.env): string[] {
  if (env.BLOCKFROST_URL?.trim() || env.DEMETER_API_KEY?.trim()) return [];
  return [
    "Set your provider in off-chain/.env",
    `  Open https://console.demeter.run/ and create a Blockfrost port for ${networkName(network)}.`,
    "  DEMETER_API_KEY=<your Demeter key>",
    "  Self-hosting Dandelion Lite or another Blockfrost API? Set BLOCKFROST_URL instead.",
  ];
}

// Shortest command that repeats this gift: defaults and the saved address are left out.
function createCommand(name?: string, ada?: string, address?: string): string {
  const quote = (value: string) => /^[A-Za-z0-9_]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const custom = ada !== undefined && ada !== DEFAULT_ADA;
  const args = address && address !== process.env.WALLET_ADDRESS ? [name ?? "DemoGift", ada ?? DEFAULT_ADA, address]
    : name !== undefined || custom ? [name ?? "DemoGift", ...(custom ? [ada!] : [])] : [];
  return [CREATE, ...args.map((value, index) => index ? value : quote(value))].join(" ");
}

const connected = (network: string) => isWalletAddress(process.env.WALLET_ADDRESS, network);

function help(): void {
  const { unicode } = terminal();
  const row = (emoji: string, command: string, text: string): Row => [[unicode ? emoji + " " : ""], [command.padEnd(9), "cyan"], [text]];
  console.info(panel("help", [
    [["Start here", "bold"]],
    row("👛", "wallet", "Connect your GameChanger wallet"),
    row("🎁", "create", "Lock ADA in a new gift"),
    row("🎉", "redeem", "Get the ADA back"),
    row("📋", "status", "See your gifts"),
    null,
    [["Tools", "bold"]],
    row("💧", "faucet", "Free test ADA (Preprod)"),
    row("🧩", "studio", "Edit intents on an online IDE"),
    row("📦", "outputs", "Browse integration examples"),
    row("🔨", "build", "Generate intents and examples"),
    row("🧪", "test", "Build and run tests"),
    row("🧹", "clean", "Remove generated files"),
  ]));
  console.info(`\n  Run: ${paint("cyan", `${CLI} <command>`)}`);
  console.info(paint("dim", "  create [name] [ADA] [wallet-address] · redeem [name-or-address] · faucet [wallet-address]"));
  console.info(paint("dim", `  Default gift: DemoGift · ${DEFAULT_ADA} tADA`));
  next(connected(process.env.CARDANO_NETWORK || "preprod") ? CREATE : WALLET);
}

type SummaryOptions = { url?: string; command?: string; tty?: boolean; color?: boolean; columns?: number; unicode?: boolean };
export function summary(network: string, tokenName: string, amount: string, { url, command = WALLET, ...options }: SummaryOptions = {}): string {
  const mainnet = network === "mainnet";
  const lines = [panel(url ? "outputs" : "build", [`${tokenName} · ${formatAda(amount, network)} · ${networkName(network)}`, ...(mainnet ? ["Mainnet uses real ADA."] : [])], { ...options, tone: mainnet ? "red" : "cyan" }),
    "", paint("bold", url ? "Open in your browser" : "Next step", options.color), nextLine(url ?? command, options)];
  if (url) lines.push("", "Ctrl+C to stop");
  return lines.join("\n");
}

function explorerLink(network: string, txHash: string): void {
  printLink(titled("🔎", "View transaction"), EXPLORER[network] + txHash);
}

/** Wait for the provider with a countdown; false means "not seen yet", never a failure. */
async function settle(api: Provider, run: Run): Promise<boolean> {
  const { wait, clear } = countdown("Waiting for the network to confirm…");
  try { return await confirmGift(api, run, wait); }
  catch (error) {
    if ((error as ProviderError).retryable) return false;
    throw new Error(`${(error as Error).message} Receipt saved. Run ${STATUS}.`, { cause: error });
  } finally { clear(); }
}

function stillConfirming(network: string, txHash?: string): void {
  console.info(box(titled("⏳", "Still confirming"), ["Your transaction was sent. The network can take a few minutes to show it. Nothing is lost.", null, `Check again: ${STATUS}`], { tone: "yellow" }));
  if (txHash) explorerLink(network, txHash);
}

function celebrate(store: Store): void {
  if (store.list().filter(card => card.status === "redeem").length !== 1) { next(STATUS); return; }
  console.info("\n" + box(titled("🎉", "You did it!"), ["You locked and redeemed ADA with a Cardano smart contract.", null,
    "Next: edit src/intents/ or on-chain/, then just build.", `Examples: ${cli("outputs")}`], { tone: "green" }));
}

const txHashOf = (run: Run): string => (Object.values(run.result!.exports.giftCard.transactions)[0] as { txHash: string }).txHash;

// Shortest redeem command: nothing for the only gift, else its unique name, else its script address.
function redeemCommand(store: Store, card: Card): string {
  const ready = unredeemed(store);
  if (ready.length <= 1) return REDEEM;
  const { tokenName = "" } = card.args;
  const unique = ready.filter(other => other.args.tokenName === tokenName).length === 1;
  return `${REDEEM} ${unique && /^[A-Za-z0-9_-]+$/.test(tokenName) ? tokenName : giftAddress(card)}`;
}

async function runGift(action: "create" | "redeem", card: Card, api: Provider): Promise<void> {
  const creating = action === "create";
  const store = createStore();
  console.info(giftPanel(action, card.args.tokenName!, card.args.lovelace!, card.network));
  const response = await walletAction(card, action, url => {
    printLink(creating ? "Lock gift in GameChanger" : "Redeem gift in GameChanger", url);
    note("waiting", `Approve in GameChanger.  ${paint("dim", "Ctrl+C to stop")}`);
  });
  if (!response) { next(STATUS); return; }
  const { run } = response;
  if (!["submitted", "wallet-confirmed"].includes(run.result?.kind ?? "")) {
    throw new Error(`Wallet did not report a successful submission. Run ${STATUS}.`);
  }
  const txHash = txHashOf(run);
  note("success", "Sent to the network");
  if (!await settle(api, run)) { stillConfirming(card.network, txHash); return; }
  markConfirmed(card, run);
  note("success", creating ? "Gift locked on chain" : "Gift redeemed on chain");
  explorerLink(card.network, txHash);
  if (creating) next(redeemCommand(store, store.read(card.id)));
  else celebrate(store);
}

// ── Examples (optional: examples/ can be deleted) ───────────────────────────

/** Friendly pointer, not an error: the core CLI works without examples/. */
function examplesMissing(command: string): void {
  console.info(box(titled("📦", "Examples not included"), [
    "This project has no examples/ directory. The CLI and the library work without it.",
    null,
    "Restore it from Git or a fresh cardano-init project:",
    [["  git checkout -- off-chain/examples", "cyan"]],
  ], { tone: "cyan" }));
  console.info("\n" + paint("bold", "Then rebuild the examples") + "\n" + nextLine(cli(command)));
}

async function ensureExamples(): Promise<void> {
  await ensureBuild();
  const needed = ["examples/dist/index.html", "examples/dist/studio/url.txt"];
  if (needed.some(name => !existsSync(safePath(name)))) await build();
}

function studioLink(): void {
  printLink("Open in GCScript Studio", readFileSync(safePath("examples/dist/studio/url.txt"), "utf8").trim());
}

// ── Commands ────────────────────────────────────────────────────────────────

async function buildCommand(): Promise<void> {
  const { network, intents } = await build();
  const { tokenName, lovelace } = intents.create.args;
  console.info(summary(network, tokenName!, lovelace!, { command: connected(network) ? CREATE : WALLET }));
}

async function walletCommand(): Promise<void> {
  const network = configureNetwork();
  const preprod = network === "preprod";
  const steps = ["Open the GameChanger link below", `New here? Create a wallet and choose ${networkName(network)}`,
    ...(preprod ? ["Get free test ADA from the Preprod airdrop"] : []), "Approve sharing your address"];
  console.info(panel("wallet", [...steps.map((step, index) => `${index + 1}. ${step}`), ...(preprod ? [] : ["Mainnet uses real ADA."])], { tone: preprod ? "cyan" : "red" }));
  const address = await getWalletAddress(network, url => {
    printLink("Open GameChanger", url);
    note("waiting", `Waiting for your wallet…  ${paint("dim", "Ctrl+C to stop")}`);
  });
  if (!address) { next(WALLET); return; }
  // Saved so create, faucet and redeem need no address argument.
  saveSetting("WALLET_ADDRESS", address);
  process.env.WALLET_ADDRESS = address;
  note("success", `Connected  ${short(address)}  ${paint("dim", "saved in off-chain/.env")}`);
  const setup = providerSetup(network);
  if (setup.length) console.info(["", paint("bold", titled("🔌", setup[0]!)), ...setup.slice(1)].join("\n"));
  next(preprod && process.env.CARDANO_FAUCET_API_KEY?.trim() ? FAUCET : CREATE);
}

async function faucetCommand(walletAddress?: string): Promise<void> {
  if (configureNetwork() !== "preprod") throw new Error("The Cardano faucet command supports Preprod only.");
  const address = walletAddress ?? process.env.WALLET_ADDRESS;
  if (!isWalletAddress(address, "preprod")) throw new Error(`Connect your Preprod wallet first:\n  ${WALLET}`);
  console.info(panel("faucet", ["Free test ADA for your wallet"]));
  if (!process.env.CARDANO_FAUCET_API_KEY?.trim()) {
    printLink("Open the official Cardano faucet", FAUCET_PAGE);
    note("info", "Choose Preprod and paste your address:");
    console.info(address);
    note("info", paint("dim", "For one-command requests, set CARDANO_FAUCET_API_KEY in off-chain/.env."));
  } else {
    await requestTestAda(address, process.env.CARDANO_FAUCET_API_KEY);
    note("success", "Faucet request accepted.");
  }
  note("waiting", "The test ADA arrives in GameChanger within a few minutes.");
  next(createCommand(undefined, undefined, walletAddress));
}

async function createGift(name?: string, amount?: string, walletAddress?: string): Promise<void> {
  const lovelace = amount === undefined ? undefined : toLovelace(amount);
  if (name !== undefined) validateGift(name, lovelace ?? toLovelace(DEFAULT_ADA));
  const network = configureNetwork();
  const address = walletAddress ?? process.env.WALLET_ADDRESS;
  if (!isWalletAddress(address, network)) throw new Error(`Connect your ${networkName(network)} wallet first:\n  ${WALLET}`);
  const retry = createCommand(name, amount, walletAddress);
  const setup = providerSetup(network);
  if (setup.length) throw new Error([...setup, "", "Then run", `  ${retry}`].join("\n"));
  await ensureBuild();
  const project = readJson<{ network: Network }>("dist/project.json");
  if (network !== project.network) throw new Error(`Network changed. Run just build, then:\n  ${retry}`);
  const api = blockfrost(project.network);
  let seed;
  try { seed = await selectSeed(api, address, project.network); }
  catch (error) {
    if (network === "preprod" && (error as ProviderError).code === "NO_ADA_UTXO") {
      throw new Error(`${(error as Error).message}\nGet test ADA with:\n  ${FAUCET}${walletAddress ? " " + walletAddress : ""}`, { cause: error });
    }
    throw new Error(`${(error as Error).message}\nRetry with\n  ${retry}`, { cause: error });
  }
  await runGift("create", addGift({ tokenName: name, lovelace, ...seed }), api);
}

// A gift can be picked by its script address, its ID, or its name when that is unique.
function findGiftToRedeem(store: Store, name?: string): Card {
  const available = unredeemed(store);
  const matching = name ? available.filter(card => [card.id, card.args.tokenName, giftAddress(card)].includes(name)) : available;
  if (matching.length > 1) throw new Error(`Several gifts match. Run ${STATUS} and pass a gift address.`);
  const [card] = matching;
  if (!card) throw new Error(`No gift ready to redeem. Run ${CREATE} first.`);
  return card;
}

async function redeemGift(name?: string): Promise<void> {
  const store = createStore();
  const card = findGiftToRedeem(store, name);
  if (configureNetwork() !== card.network) throw new Error(`Switch CARDANO_NETWORK to ${card.network} before redeeming this gift.`);
  const api = blockfrost(card.network);
  const locked = lastReport(card, "create")!;
  if (!locked.verified) {
    if (!await settle(api, locked)) { stillConfirming(card.network, txHashOf(locked)); return; }
    markConfirmed(card, locked);
  }
  // An earlier redeem was sent but not yet seen on chain: confirm it instead of sending another.
  const pending = lastReport(card, "redeem");
  if (pending) {
    const redeemTx = txHashOf(pending);
    console.info(giftPanel("redeem", card.args.tokenName!, card.args.lovelace!, card.network));
    if (!await settle(api, pending)) { stillConfirming(card.network, redeemTx); return; }
    markConfirmed(card, pending);
    note("success", "Gift redeemed on chain");
    explorerLink(card.network, redeemTx);
    celebrate(store);
    return;
  }
  const receipt = locked.result!.exports.giftCard;
  const utxos = await api.get(`addresses/${receipt.redeemAddress}/utxos/${receipt.policyId}${receipt.assetNameHex}`);
  if (!Array.isArray(utxos) || !utxos.some(utxo => utxo.tx_hash === card.args.giftTxHash &&
      String(utxo.output_index) === card.args.giftIndex)) throw new Error("The gift output is no longer unspent at its script address.");
  await runGift("redeem", card, api);
}

/** One status line per gift; the chain is checked for gifts not yet confirmed. */
async function statusCommand(): Promise<void> {
  const network = configureNetwork();
  const store = createStore();
  const cards = store.list();
  if (!cards.length) {
    console.info(panel("status", ["No gifts yet."]));
    next(connected(network) ? CREATE : WALLET);
    return;
  }
  const { unicode } = terminal();
  const mark = (symbol: string, text: string) => unicode ? `${symbol} ${text}` : text;
  const width = Math.max(...cards.map(card => cells(card.args.tokenName!)));
  const rows: Row[] = [];
  let ready: Card | undefined;
  let confirming = false;
  for (const card of cards) {
    const redeem = lastReport(card, "redeem");
    const create = lastReport(card, "create");
    const run = redeem ?? create;
    const verified = run?.verified || (run && await verifyGift(blockfrost(card.network), run));
    if (verified && !run.verified) markConfirmed(card, run);
    const [state, hue] = verified ? redeem ? [mark("✓", "Redeemed"), "green"] as const : [mark("●", "Ready to redeem"), "green"] as const
      : run ? [mark("◌", "Confirming…"), "yellow"] as const : card.runs.at(-1)?.result ? [mark("✗", "Not sent"), "red"] as const : [mark("◌", "Waiting for wallet"), "yellow"] as const;
    if (verified && !redeem) ready ??= card;
    if (run && !verified) confirming = true;
    const tokenName = card.args.tokenName!;
    rows.push([[titled("🎁", tokenName + " ".repeat(width - cells(tokenName)), { unicode }) + "  "],
      [formatAda(card.args.lovelace!, card.network).padStart(10) + "  ", "dim"], [state, hue],
      ...(card.network === network ? [] : [[` · ${networkName(card.network)}`, "dim"] as [string, "dim"]])]);
  }
  console.info(panel("status", rows));
  next(ready ? redeemCommand(store, ready) : confirming ? STATUS : connected(network) ? CREATE : WALLET);
}

async function checkCommand(): Promise<void> {
  console.info(panel("test"));
  await build();
}

async function testCommand(): Promise<void> {
  console.info(panel("test"));
  await build();
  // Commands inside the tests print in their default, project-root form.
  const vitest = createRequire(resolve(ROOT, "package.json")).resolve("vitest/vitest.mjs");
  const tests = spawnSync(process.execPath, [vitest, "run"], { cwd: ROOT, stdio: "inherit", env: { ...process.env, GC_INVOKED_FROM: "" } });
  if (tests.status !== 0) { process.exitCode = tests.status ?? 1; return; }
  note("success", "GameChanger tests passed");
  next(cli("wallet"));
}

async function studioCommand(command: string): Promise<void> {
  if (!hasExamples()) { examplesMissing(command); return; }
  await ensureExamples();
  console.info(panel("studio", ["Edit intents on an online IDE"]));
  studioLink();
  console.info(paint("dim", "  Also saved in off-chain/examples/dist/studio/url.txt"));
}

async function outputsCommand(): Promise<void> {
  if (!hasExamples()) { examplesMissing("outputs"); return; }
  await ensureExamples();
  const port = Number(process.env.GC_PORT || 8080);
  const server = serve(port, { files: "examples/dist" });
  try { await once(server, "listening"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") throw new Error("This port is in use. Try GC_PORT=8081 " + DEV);
    throw error;
  }
  process.once("SIGINT", () => server.close());
  console.info(panel("outputs", ["React, HTML, QR codes, Studio and more"]));
  printLink("Open examples", `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  console.info(paint("dim", "  Ctrl+C to stop"));
}

async function cleanCommand(): Promise<void> {
  clean();
  console.info(panel("clean"));
  note("success", "Generated files removed");
  next("just build");
}

/** Each command and the most arguments it accepts. `dev` and `links` are older names. */
const COMMANDS: Record<string, { maxArgs: number; run: (args: string[]) => Promise<void> }> = {
  build: { maxArgs: 0, run: buildCommand },
  check: { maxArgs: 0, run: checkCommand },
  test: { maxArgs: 0, run: testCommand },
  wallet: { maxArgs: 0, run: walletCommand },
  faucet: { maxArgs: 1, run: ([address]) => faucetCommand(address) },
  create: { maxArgs: 3, run: ([name, ada, address]) => createGift(name, ada, address) },
  redeem: { maxArgs: 1, run: ([name]) => redeemGift(name) },
  status: { maxArgs: 0, run: statusCommand },
  studio: { maxArgs: 0, run: () => studioCommand("studio") },
  links: { maxArgs: 0, run: () => studioCommand("links") },
  outputs: { maxArgs: 0, run: outputsCommand },
  dev: { maxArgs: 0, run: outputsCommand },
  clean: { maxArgs: 0, run: cleanCommand },
};

export async function main(args = process.argv.slice(2)): Promise<void> {
  const [command = "help", ...rest] = args;
  if (!args.length || ["help", "--help", "-h"].includes(command)) { loadEnvironment(); help(); return; }
  const entry = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!entry || rest.length > entry.maxArgs) throw new Error(`Invalid command or arguments. Run ${CLI} help.`);
  loadEnvironment();
  await entry.run(rest);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: Error) => {
    note("error", error.message);
    process.exitCode = 1;
  });
}
