import { afterAll, beforeAll, describe, expect, it } from "vitest";
import gc from "@gamechanger-finance/gc";
import { existsSync, readdirSync, readFileSync, symlinkSync, unlinkSync } from "node:fs";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { serve } from "../src/wallet.ts";
import { intents } from "../src/intents.generated.ts";
import { OUT, OUTPUTS } from "./generate.ts";

// The integration examples in examples/dist/. Deleting examples/ removes these
// tests together with the examples; the core tests in src/ do not depend on them.

function field(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, key) =>
    node && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined, value);
}

const root = resolve(import.meta.dirname, "..");
const out = (name: string) => resolve(root, OUT, name);

describe("generated examples", () => {
  it("encodes a valid QR import that points to its hosted, isolated intent", async () => {
    const schema = JSON.parse(readFileSync(resolve(root, ".cache/schema.json"), "utf8"));
    for (const action of ["create", "redeem"]) {
      const url = new URL(readFileSync(out(`qr/${action}.url.txt`), "utf8").trim());
      const wrapper = await gc.encodings.msg.decoder(url.pathname.split("/").at(-1)!);
      const report = JSON.parse(gc.utils.dataURIToBuffer(await gc.validate.file({ input: JSON.stringify(wrapper), useSchema: schema })).toString("utf8"));
      expect(report.isValid).toBe(true);
      const hosted = new URL(field(wrapper, "run.gift.from.action") as string);
      expect(hosted.pathname).toBe(`/qr/${action}.gcscript.json`);
      const code = JSON.parse(readFileSync(out(`qr/${action}.gcscript.json`), "utf8"));
      expect(code.isolateCache).toBe(true);
      expect(code.exportAs).toBe("giftCard");
    }
  });
  it("generates every format beside a readable copy of the library", () => {
    for (const output of ["lib", "intents", "studio", ...OUTPUTS]) expect(existsSync(out(output))).toBe(true);
    for (const file of ["contract.ts", "contract.js", "index.js"]) expect(existsSync(out(`lib/${file}`))).toBe(true);
    // The copy is complete: every relative import inside it resolves.
    for (const file of readdirSync(out("lib"))) {
      for (const [, target] of readFileSync(out(`lib/${file}`), "utf8").matchAll(/from "\.\/([^"]+)"/g)) {
        expect(existsSync(out(`lib/${target}`)), `${file} imports ./${target}`).toBe(true);
      }
    }
    const react = readFileSync(out("react/index.html"), "utf8");
    expect(react).toContain("Create a Gift Card");
    expect(react).toContain("Redeem a Gift Card");
    expect(react).not.toContain("@gamechanger-finance/gc@latest");
    expect(react).toMatch(/version: '0\.0\.0\+[a-f0-9]{12}'/);
    for (const action of ["create", "redeem"] as const) {
      expect(readFileSync(out(`qr/${action}.png`)).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(readFileSync(out(`qr/${action}.svg`), "utf8")).toContain("<svg");
      const params = JSON.parse(readFileSync(out(`urlQueryParams/${action}.json`), "utf8"));
      const url = new URL(readFileSync(out(`url/${action}.txt`), "utf8").trim());
      expect(params).toEqual(Object.fromEntries(url.searchParams));
      expect(JSON.parse(readFileSync(out(`intents/${action}.gcscript.json`), "utf8"))).toEqual(intents[action]);
    }
  });
  it("keeps the index page focused on the examples", () => {
    const html = readFileSync(out("index.html"), "utf8");
    expect(html).toContain("Open React example");
    expect(html).toContain("Edit in Studio");
    expect(html).toContain("not generated from the intents");
    expect(html).not.toContain("/api/gifts");
    // URL routing parameters are still generated but intentionally not listed in the index.
    for (const output of ["lib", ...OUTPUTS.filter(output => output !== "urlQueryParams"), "intents"]) expect(html).toContain(`href="${output}/`);
    expect(html).not.toContain(`href="urlQueryParams/`);
  });
  it("includes both commented source intents in the Studio project link", async () => {
    const url = new URL(readFileSync(out("studio/url.txt"), "utf8").trim());
    expect(url.origin).toBe("https://gamechangerfinance.github.io");
    expect(url.pathname).toContain("/gcscript-studio/api/2/edit/");
    const project = await gc.encodings.msg.decoder(url.pathname.split("/").at(-1)!);
    expect(project.version).toBe("0.1.0");
    for (const action of ["create", "redeem"] as const) {
      expect(project.files[`src/intents/${action}.gcscript.jsonc`].text).toContain("BLUEPRINT CONSTANTS");
      expect(project.files[`src/intents/${action}.gcscript.jsonc`].text).toContain(String(field(intents[action], "args.giftId")));
    }
    expect(readFileSync(out("studio/project.zip")).subarray(0, 2).toString()).toBe("PK");
  });
  it("prints the full Studio URL on request", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", resolve(root, "src/cli.ts"), "links"], { cwd: root, encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout.split("\n")).toContain(readFileSync(out("studio/url.txt"), "utf8").trim());
    expect(result.stdout).not.toContain("\x1b");
  });
});

describe("examples server", () => {
  let server: ReturnType<typeof serve>;
  let origin: string;
  beforeAll(async () => {
    server = serve(0, { files: OUT });
    await once(server, "listening");
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  });
  it("serves the index, React and hosted QR intents", async () => {
    const react = await fetch(origin + "/react/index.html?result=untrusted");
    expect(react.status).toBe(200);
    expect(react.headers.get("content-type")).toContain("text/html");
    expect(await react.text()).toContain("Create a Gift Card");
    expect(await (await fetch(origin + "/")).text()).toContain("Gift Card - Integration Examples");
    const hosted = await fetch(origin + "/qr/create.gcscript.json");
    expect(hosted.headers.get("access-control-allow-origin")).toBe("*");
  });
  it("does not expose source files, encoded traversal or symlinks", async () => {
    for (const path of ["/../package.json", "/%2e%2e%2fpackage.json", "/%2e%2e%5cpackage.json", "/../../.env"]) {
      expect((await fetch(origin + path)).status).toBe(404);
    }
    const link = out("test-link.txt");
    symlinkSync(resolve(root, "package.json"), link);
    try { expect((await fetch(origin + "/test-link.txt")).status).toBe(404); }
    finally { unlinkSync(link); }
  });
});
