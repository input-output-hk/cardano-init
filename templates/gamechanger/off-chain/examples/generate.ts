import gc from "@gamechanger-finance/gc";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

import { ACTIONS, type Network } from "../src/protocol.js";
import { note } from "../src/console.js";
import { readJson, safePath, write } from "../src/files.js";
import type { BuiltIntents } from "../src/intents.js";

// Integration examples generated from the same two intents: React, HTML,
// dependency-free HTML, buttons, Express, wallet links, QR codes and a
// GCScript Studio project, plus an index page. `just build` runs this when
// examples/ exists; output goes to examples/dist/. Delete examples/ and the
// core CLI and library keep working.

export const OUT = "examples/dist";
const SNIPPETS = ["react", "html", "html-zero", "button", "express"] as const;
export const OUTPUTS = [...SNIPPETS, "url", "qr", "urlQueryParams"] as const;
const STUDIO = "https://gamechangerfinance.github.io/gcscript-studio/api/2/edit/{gcscript}";
const DOCS = "https://gamechangerfinance.github.io/gamechanger.wallet/";
const GC_VERSION = "1.2.6";
const FORMATS = { lib: "Gift Card TypeScript library", react: "React app · recommended", html: "HTML + JavaScript", "html-zero": "HTML · no browser dependencies", button: "Embeddable buttons", express: "Express server examples", url: "Wallet links", qr: "QR · PNG and SVG", urlQueryParams: "URL routing parameters", intents: "Strict GCScript JSON", studio: "Editable Studio project" };
// The library is shown beside the examples; its sources stay in src/ and dist/.
const LIBRARY = [["src", "contract.ts"], ["src", "protocol.ts"], ["src", "intents.generated.ts"], ...["contract", "protocol", "intents.generated", "index"].flatMap(name => [["dist", `${name}.js`], ["dist", `${name}.d.ts`]])];

const out = (name: string) => `${OUT}/${name}`;

export function gallery(studio: string): string {
  // Multi-intent outputs span both intent columns; per-intent outputs get one cell each.
  const link = (href: string, text: string) => `<a href="${href}">${text}</a>`;
  const joined = (emoji: string, label: string, links: string) => `<tr><th scope="row">${emoji} ${label} <span class="tag live">⚡ Interactive</span></th><td colspan="2" class="joined">${links}</td></tr>`;
  const split = (emoji: string, key: string, label: string, file: string) => `<tr><th scope="row">${emoji} ${label} <span class="tag">📄 Static</span></th>${ACTIONS.map(action => `<td>${link(`${key}/${action}.${file}`, `${action}.${file}`)}</td>`).join("")}</tr>`;
  const rows = [
    joined("⚛️", FORMATS.react, link("react/index.html", "index.html")),
    joined("🧩", FORMATS.html, link("html/index.html", "index.html")),
    joined("🛠️", FORMATS.studio, link(studio, "Open in GCScript Studio")),
    split("🪶", "html-zero", FORMATS["html-zero"], "html"),
    split("🔘", "button", FORMATS.button, "html"),
    split("🖥️", "express", FORMATS.express, "mjs"),
    split("🔗", "url", FORMATS.url, "txt"),
    split("🔳", "qr", "QR · PNG", "png"),
    split("🔳", "qr", "QR · SVG", "svg"),
    split("🧾", "intents", FORMATS.intents, "gcscript.json"),
  ];
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Gift Card - Integration Examples</title>
<style>:root{color-scheme:light dark;--background:#edf5f0;--surface:#fff;--soft:#f4faf6;--text:#152b21;--muted:#53685e;--accent:#087443;--on-accent:#fff;--chip:#dcf8e9;--warn:#fff4d6;--warn-text:#6b4e00;--line:#cee1d5;--shadow:#173e2520}
@media (prefers-color-scheme:dark){:root{--background:#101b15;--surface:#17261e;--soft:#1d3026;--text:#edf7f0;--muted:#b0c8b9;--accent:#75efad;--on-accent:#0b2016;--chip:#224837;--warn:#3a3214;--warn-text:#f3dc9a;--line:#335143;--shadow:#0004}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;padding:1.25rem;background:var(--background);color:var(--text);font:1rem/1.6 system-ui,sans-serif}
main{width:min(100%,48rem);padding:clamp(1.25rem,5vw,3rem);background:var(--surface);border:1px solid var(--line);border-radius:1.5rem;box-shadow:0 1rem 3rem var(--shadow)}
h1{margin:0;font-size:clamp(1.5rem,5vw,2.25rem);line-height:1.15}h2{margin:2rem 0 .75rem;font-size:1.15rem}p{margin:.5rem 0 0;color:var(--muted)}a{color:var(--accent);overflow-wrap:anywhere}
.quick{display:grid;grid-template-columns:repeat(auto-fit,minmax(14rem,1fr));gap:.75rem;margin-top:1rem}
.quick a{display:block;padding:1rem 1.25rem;border:1px solid var(--line);border-radius:1rem;background:var(--soft);color:var(--text);text-decoration:none;font-weight:700}
.quick a.primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}.quick small{display:block;font-weight:400;opacity:.85}
.quick a:hover,.footer a:hover{transform:translateY(-1px);box-shadow:0 .5rem 1.5rem var(--shadow)}
.table-wrap{overflow-x:auto;border:1px solid var(--line);border-radius:1rem}table{width:100%;border-collapse:collapse;font-size:.95rem}
th,td{padding:.6rem .75rem;text-align:left;border-top:1px solid var(--line);border-left:1px solid var(--line);vertical-align:top}th:first-child,td:first-child{border-left:0}thead th{border-top:0;background:var(--soft)}thead tr:first-child th{color:var(--muted);font-size:.8rem;text-transform:uppercase;letter-spacing:.05em}
tbody th{font-weight:600}td a{white-space:nowrap}td.joined{text-align:center;background:var(--soft)}.group{text-align:center}
.tag{display:inline-block;margin-left:.25rem;padding:0 .5rem;border-radius:1rem;background:var(--soft);color:var(--muted);font-size:.75rem;font-weight:600;white-space:nowrap}.tag.live{background:var(--chip);color:var(--accent)}
.note{margin-top:1rem;padding:.75rem 1rem;border-radius:1rem;background:var(--soft);font-size:.9rem}.note.warn{background:var(--warn);color:var(--warn-text);line-height:1.5}.note.warn a{color:inherit;font-weight:700}.note ol{margin:.5rem 0 0;padding-left:1.25rem}.note li{margin:.35rem 0}
.footer{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:2rem}.footer a{flex:1 1 12rem;padding:.85rem 1rem;border:2px solid var(--accent);border-radius:999px;text-align:center;font-weight:700;text-decoration:none}</style>
<main>
<h1>🎁 Gift Card - Integration Examples</h1>
<p>Every way to launch this project's GameChanger Wallet intents, generated from the same source.</p>
<h2>🚀 Quickstart</h2>
<div class="quick"><a class="primary" href="react/index.html">⚛️ Open React example<small>Interactive dapp: connect, create and redeem.</small></a><a href="${studio}">🛠️ Edit in Studio<small>Both intents as an editable GCScript project.</small></a></div>
<h2>🧰 Generated outputs</h2>
<div class="table-wrap"><table><thead><tr><th>Generated from Intents</th><th class="group" colspan="2">🎯 Intents</th></tr><tr><th scope="col">Output</th><th scope="col">🎁 Create</th><th scope="col">🎉 Redeem</th></tr></thead>
<tbody>${rows.join("")}</tbody></table></div>
<p class="note">📦 <strong>${FORMATS.lib}</strong>: custom code written for cardano-init, not generated from the intents. It wraps the built intents: ${["contract.ts", "contract.js"].map(file => link(`lib/${file}`, file)).join(" · ")}</p>
<p class="note"><span class="tag live">⚡ Interactive</span> examples take the intent arguments at runtime, so they work with any UTxO or gift. <span class="tag">📄 Static</span> outputs embed fixed example arguments.</p>
<div class="note warn"><strong>⚠️ Static outputs can fail in the wallet.</strong> They embed example arguments, so regenerate them with real parameters: an unspent wallet UTxO for Create, and the gift output for Redeem. Ways to get them:
<ol><li>💻 Run <code>just -f off-chain/Justfile create</code> or <code>redeem</code>: it picks the parameters and launches the wallet for you.</li>
<li>🔎 Pick a UTxO manually in <a href="https://wallet.gamechanger.finance/utxos">your wallet's UTxO list</a>. Choose one that is <strong>not reserved</strong> by a draft or pending transaction, or the wallet will leave it out of the transaction.</li>
<li>⚡ Use an interactive example above: it captures the required values at runtime and allows you to change parameters (check in Options/captured exports).</li></ol></div>
<nav class="footer"><a href="${DOCS}">📘 Documentation</a><a href="https://github.com/GameChangerFinance/gcscript-dsl-skill">🤖 Coding agent skill</a></nav></main></html>`;
}

/** Write every example format into examples/dist/. Returns the wallet and Studio links. */
export async function generateOutputs(intents: BuiltIntents, network: Network): Promise<Record<string, string>> {
  const project = readJson<{ name: string }>("package.json").name;
  const appId = `gift-card-${createHash("sha256").update(String(project)).digest("hex").slice(0, 12)}`;
  // Native GC pages detect version changes and offer to reset stale saved state.
  const appVersion = `0.0.0+${createHash("sha256").update(JSON.stringify([intents, network, gc.config.version])).digest("hex").slice(0, 12)}`;
  const publicUrl = new URL(process.env.GC_PUBLIC_URL || `http://localhost:${process.env.GC_PORT || 8080}/`);
  if (!["https:", "http:"].includes(publicUrl.protocol) || publicUrl.username || publicUrl.password || publicUrl.search || publicUrl.hash) {
    throw new Error("GC_PUBLIC_URL must be an HTTP(S) directory URL without credentials, query or fragment.");
  }
  if (!publicUrl.pathname.endsWith("/")) throw new Error("GC_PUBLIC_URL must end with /.");
  const definitions = Object.fromEntries(ACTIONS.map(action => [action, { label: intents[action].title, description: intents[action].description, code: intents[action] }]));
  const defaultIntents = JSON.stringify(definitions).replaceAll("<", "\\u003c");
  for (const action of ACTIONS) {
    const code = intents[action];
    const args = { input: JSON.stringify(code), network, apiVersion: "2", encoding: "gzip" };
    for (const format of SNIPPETS) {
      const combined = format === "react" || format === "html";
      if (combined && action !== "create") continue;
      const snippetArgs = {
        appId,
        appVersion,
        gcLibBrowserImports: `<script src="https://cdn.jsdelivr.net/npm/@gamechanger-finance/gc@${GC_VERSION}/dist/browser.min.js"></script>`,
        gcLibNodeJsImports: "import gc from '@gamechanger-finance/gc';",
        ...(combined ? { title: "Gift Card", defaultIntents } : {}),
      };
      const uri = await gc.snippet[format]({ ...args, snippetArgs });
      write(out(`${format}/${combined ? "index" : action}.${format === "express" ? "mjs" : "html"}`), gc.utils.dataURIToBuffer(uri));
    }
    const url = await gc.encode.url(args);
    write(out(`url/${action}.txt`), url + "\n");
    write(out(`intents/${action}.gcscript.json`), JSON.stringify(code, null, 2) + "\n");
    write(out(`urlQueryParams/${action}.json`), JSON.stringify(Object.fromEntries(new URL(url).searchParams), null, 2) + "\n");

    // Compiled validators can exceed QR capacity. Host the inspectable JSON and
    // encode a small import intent; GC_PUBLIC_URL must be reachable by the wallet.
    write(out(`qr/${action}.gcscript.json`), JSON.stringify(code, null, 2) + "\n");
    const qrIntent = {
      type: "script", title: code.title, description: "Load and review this Gift Card intent before approving it in your wallet.",
      run: { gift: { type: "importAsScript", from: { action: new URL(`qr/${action}.gcscript.json`, publicUrl).href } } },
    };
    const qrArgs = { ...args, input: JSON.stringify(qrIntent) };
    write(out(`qr/${action}.url.txt`), await gc.encode.url(qrArgs) + "\n");
    for (const qrResultType of ["png", "svg"] as const) {
      write(out(`qr/${action}.${qrResultType}`), gc.utils.dataURIToBuffer(await gc.encode.qr({ ...qrArgs, qrResultType })));
    }
  }
  const files = Object.fromEntries(ACTIONS.map(action => [`src/intents/${action}.gcscript.jsonc`, { text: readFileSync(safePath(`src/intents/${action}.gcscript.jsonc`), "utf8"), encoding: "utf8" }]));
  // Studio uses the same GC codec; this link imports source and never runs it.
  const projectData = { version: "0.1.0", id: appId, revision: 0, active: "src/intents/create.gcscript.jsonc", dirs: ["src", "src/intents"], files };
  // Preserve generated pair args alongside the commented editable source.
  for (const action of ACTIONS) {
    const file = projectData.files[`src/intents/${action}.gcscript.jsonc`]!;
    file.text = file.text.replace(/"args": \{[\s\S]*?\n  \},/, `"args": ${JSON.stringify(intents[action].args, null, 2).replaceAll("\n", "\n  ")},`);
  }
  const studioUrl = await gc.encode.url({ input: JSON.stringify(projectData), network, apiVersion: "2", encoding: "gzip", disableNetworkRouter: true, urlPattern: STUDIO });
  write(out("studio/project.json"), JSON.stringify(projectData, null, 2));
  write(out("studio/project.zip"), gc.utils.dataURIToBuffer(gc.utils.virtualFileSystemToZip(Object.fromEntries(Object.entries(projectData.files).map(([name, file]) => [name, { data: gc.utils.Buffer.from(file.text) }])))));
  write(out("studio/url.txt"), studioUrl + "\n");
  for (const [directory, name] of LIBRARY) {
    const source = safePath(`${directory}/${name}`);
    if (existsSync(source)) write(out(`lib/${name}`), readFileSync(source));
  }
  write(out("index.html"), gallery(studioUrl));
  const links = Object.fromEntries(ACTIONS.map(action => [action, readFileSync(safePath(out(`url/${action}.txt`)), "utf8").trim()]));
  return { ...links, studio: studioUrl };
}

// Keep renderer diagnostics out of the quick start while preserving them for
// inspection. Only the pinned renderer's verified canvas-probe warning is quiet.
export async function generateExamples(intents: BuiltIntents, network: Network): Promise<Record<string, string>> {
  // Workers do not always inherit tsx's loader, so register it before loading this file.
  const tsx = import.meta.resolve("tsx/esm/api");
  const boot = `import(${JSON.stringify(tsx)}).then(api => { api.register(); return import(${JSON.stringify(import.meta.url)}); })`;
  const worker = new Worker(boot, { eval: true, workerData: { operation: "gc-template-examples", intents, network }, stdout: true, stderr: true });
  let diagnostics = "";
  let result: Record<string, string> | undefined;
  worker.stdout.on("data", chunk => { diagnostics += chunk; });
  worker.stderr.on("data", chunk => { diagnostics += chunk; });
  worker.on("message", value => { result = value; });
  const log = ".cache/examples.log";
  try {
    await new Promise<void>((resolve, reject) => {
      worker.once("error", reject);
      worker.once("exit", code => code === 0 && result ? resolve() : reject(new Error(`Renderer exited with code ${code}.`)));
    });
  } catch (error) {
    write(log, diagnostics + (error as Error).message + "\n");
    throw new Error("Could not generate the examples. See off-chain/" + log + ".", { cause: error });
  }
  if (diagnostics) {
    write(log, diagnostics);
    const known = "Not implemented: HTMLCanvasElement's getContext() method: without installing the canvas npm package";
    if (diagnostics.split("\n").some(line => line && line !== known)) {
      note("warning", "Example diagnostics: off-chain/" + log + ".");
    }
  }
  return result!;
}

if (!isMainThread && workerData?.operation === "gc-template-examples") {
  generateOutputs(workerData.intents, workerData.network)
    .then(result => parentPort!.postMessage(result))
    .catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
}
