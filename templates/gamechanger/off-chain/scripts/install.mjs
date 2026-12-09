// Install dependencies only when node_modules is missing or package.json /
// package-lock.json changed. Runs before any dependency exists, so it uses
// plain Node and prints the same status lines as src/console.ts.
import { spawnSync } from "node:child_process";
import { existsSync, statSync, utimesSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { styleText } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const modules = resolve(root, "node_modules");
const changed = name => existsSync(resolve(root, name)) && statSync(resolve(root, name)).mtimeMs > statSync(modules).mtimeMs;
if (existsSync(modules) && !changed("package.json") && !changed("package-lock.json")) process.exit(0);

const tty = Boolean(process.stdout.isTTY && process.env.TERM !== "dumb");
const unicode = tty && process.env.TERM !== "linux";
const color = tty && !("NO_COLOR" in process.env);
const line = (hue, icon, word, text, replace = false) => process.stdout.write(
  `${replace && tty ? "\x1b[1A\r\x1b[2K" : ""}  ${color ? styleText(hue, unicode ? icon : word + ":") : unicode ? icon : word + ":"} ${text}\n`);

line("yellow", "◌", "Waiting", "Installing dependencies…");
const npm = spawnSync("npm", ["install", "--no-fund", "--no-audit", "--loglevel=error", "--ignore-scripts"], { cwd: root, encoding: "utf8", shell: process.platform === "win32" });
if (npm.status !== 0) {
  process.stderr.write((npm.stdout ?? "") + (npm.stderr ?? "") + (npm.error ? npm.error.message + "\n" : ""));
  process.exit(1);
}
// npm may rewrite package-lock.json; mark node_modules as the newest so the next run skips.
const now = new Date();
utimesSync(modules, now, now);
line("green", "✓", "OK", "Dependencies ready", true);
