import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";

import { encodeIntent, withReturnUrl, type Network } from "./protocol.js";
import { ROOT, safePath } from "./files.js";
import { isWalletAddress } from "./provider.js";
import { capture, decodeResult, fail, launchGift, LIMITS, type Card, type HttpError, type Run } from "./store.js";

// The wallet connection. GameChanger needs no wallet SDK or pre-connection: the
// CLI prints a wallet link (UDC), the user approves in GameChanger, and the
// wallet sends the intent's exports back to a one-shot loopback server here.

const walletResponsePage = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Wallet response saved</title>
  <style>
    :root {
      color-scheme: light dark;
      --background: #edf5f0;
      --surface: #fff;
      --text: #152b21;
      --muted: #53685e;
      --accent: #087443;
      --check-background: #dcf8e9;
      --line: #cee1d5;
      --shadow: #173e2520;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --background: #101b15;
        --surface: #17261e;
        --text: #edf7f0;
        --muted: #b0c8b9;
        --accent: #75efad;
        --check-background: #224837;
        --line: #335143;
        --shadow: #0004;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      min-height: 100svh;
      display: grid;
      place-items: center;
      padding: 1.25rem;
      background: var(--background);
      color: var(--text);
      font: 1rem/1.5 system-ui, sans-serif;
    }
    main {
      width: min(100%, 30rem);
      padding: clamp(1.5rem, 6vw, 3rem);
      text-align: center;
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 1.5rem;
      box-shadow: 0 1rem 3rem var(--shadow);
    }
    .check {
      display: grid;
      place-items: center;
      width: 6rem;
      aspect-ratio: 1;
      margin: 0 auto 1.5rem;
      border-radius: 50%;
      background: var(--check-background);
      color: var(--accent);
      font: 700 4rem/1 system-ui, sans-serif;
    }
    h1 { margin: 0; font-size: clamp(1.5rem, 5vw, 2.25rem); line-height: 1.15; }
    p { margin: .75rem 0 0; color: var(--muted); }
  </style>
</head>
<body>
  <main>
    <div class="check" aria-hidden="true">✓</div>
    <h1>Wallet response saved</h1>
    <p>Return to your terminal.</p>
  </main>
  <script>history.replaceState(null, "", location.pathname)</script>
</body>
</html>`;

function sendWalletResponse(res: Response, onFinish: () => void): void {
  res.once("finish", onFinish);
  res.set("Cache-Control", "no-store").type("html").send(walletResponsePage);
}

export type AppOptions = {
  root?: string;
  /** Saved-gift wallet returns: /return/:id/:run. */
  onReturn?: (card: Card, run: Run) => void;
  /** The address-sharing return. */
  wallet?: { network: Network; path: string; finish: (address: string) => void };
  /** A generated directory to serve read-only, e.g. "examples/dist". */
  files?: string;
};

export function createApp({ root = ROOT, onReturn, wallet, files }: AppOptions = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.set("query parser", "simple");
  app.use((req, res, next) => {
    const port = req.socket.localPort;
    if (!["127.0.0.1", "localhost"].some(host => req.get("host") === `${host}:${port}`)) return next(fail("Use the local address printed in the terminal.", 403));
    res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "frame-ancestors 'none'" });
    next();
  });

  if (onReturn) app.get("/return/:id/:run", async (req, res) => {
    const id = String(req.params.id);
    const runId = String(req.params.run);
    const card = await capture(id, runId, req.query.result, root);
    const run = card.runs.find(item => item.id === runId)!;
    sendWalletResponse(res, () => onReturn(card, run));
  });
  if (wallet) app.get(wallet.path, async (req, res) => {
    const { exports } = await decodeResult(req.query.result);
    const address = exports?.walletAddress;
    if (!isWalletAddress(address, wallet.network)) throw fail("GameChanger did not return a payment address on the selected network.");
    sendWalletResponse(res, () => wallet.finish(address));
  });
  if (files) app.use((req, res, next) => {
    try {
      const path = decodeURIComponent(req.path === "/" ? "/index.html" : req.path);
      safePath(`${files}${path}`, root);
      if (path.endsWith(".gcscript.json")) res.set("Access-Control-Allow-Origin", "*");
      next();
    } catch { res.status(404).send("Not found"); }
  }, express.static(safePath(files, root), { index: "index.html", dotfiles: "deny", redirect: false }));
  app.use((_req: Request, res: Response) => res.status(404).send("Not found"));
  app.use((error: HttpError, _req: Request, res: Response, _next: NextFunction) => res.status(error.status ?? 500).json({ error: error.status ? error.message : "Could not complete this operation. Preserve data/ and inspect the saved gift JSON." }));
  return app;
}

export function serve(port = 8080, options: AppOptions = {}): Server {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw fail("GC_PORT must be an integer from 1 to 65535.");
  const server = createServer({ maxHeaderSize: LIMITS.encoded }, createApp(options));
  server.listen(port, "127.0.0.1");
  return server;
}

/** One loopback listener per request. Close it after the wallet returns or Ctrl+C. */
async function waitForWallet<T>(options: (finish: (value: T | null) => void) => AppOptions, print: (url: string) => void, buildUrl: (origin: string) => Promise<string>): Promise<T | null> {
  let finish!: (value: T | null) => void;
  const received = new Promise<T | null>(resolve => { finish = resolve; });
  const server = serve(0, options(finish));
  const cancel = () => finish(null);
  process.once("SIGINT", cancel);
  try {
    await once(server, "listening");
    print(await buildUrl(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    return await received;
  } finally {
    process.removeListener("SIGINT", cancel);
    server.close();
  }
}

/** Launch Create or Redeem for a saved gift and wait for its wallet return. */
export function walletAction(card: Card, action: string, print: (url: string) => void, root = ROOT) {
  let attempt: { url: string; runId: string } | undefined;
  return waitForWallet<{ card: Card; run: Run }>(finish => ({
    root,
    onReturn: (saved, run) => {
      if (saved.id === card.id && run.id === attempt?.runId) finish({ card: saved, run });
    },
  }), print, async origin => {
    attempt = await launchGift(card, action, origin, root);
    return attempt.url;
  });
}

/** Ask the wallet for its public payment address. */
export function getWalletAddress(network: Network, print: (url: string) => void) {
  const path = "/wallet/" + randomBytes(24).toString("hex");
  return waitForWallet<string>(finish => ({ wallet: { network, path, finish } }), print, origin => encodeIntent(withReturnUrl({
    type: "script", title: "👛 Share your wallet address",
    description: "Share your public payment address with the local Gift Card CLI.",
    return: { mode: "last" }, exportAs: "walletAddress",
    run: { address: { type: "getCurrentAddress" } },
  }, origin + path), network));
}
