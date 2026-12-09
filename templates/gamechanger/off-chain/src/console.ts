import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { styleText } from "node:util";

import { ROOT } from "./files.js";

// Terminal output for the CLI. Every helper degrades to plain text without a
// TTY, without Unicode (the Linux console) and without clickable links.

type Color = Parameters<typeof styleText>[0];
/** A box row: plain text, colored parts, or null for a separator. */
export type Row = string | [string, Color?][] | null;
export type Terminal = { tty: boolean; unicode: boolean; links: boolean; color: boolean; columns: number };
type Options = Partial<Terminal> & { stream?: { isTTY?: boolean; columns?: number }; tone?: Color; aside?: string | undefined };
type Env = Record<string, string | undefined>;

const STEPS = ["Wallet", "Create", "Redeem"];
const titles = {
  build: ["🎁", "Build ready"],
  wallet: ["👛", "Connect your wallet", 1],
  faucet: ["💧", "Preprod faucet"],
  create: ["🔒", "Create gift", 2],
  redeem: ["🔓", "Redeem gift", 3],
  status: ["📋", "Your gifts"],
  studio: ["🧩", "GCScript Studio"],
  outputs: ["📦", "Integration examples"],
  help: ["📖", "Gift Card commands"],
  clean: ["🧹", "Clean"],
  test: ["🧪", "Tests"],
} satisfies Record<string, [string, string, number?]>;
export type Panel = keyof typeof titles;

// OSC-8 links only where the terminal is known to render them; FORCE_HYPERLINK overrides.
function hyperlinks(env: Env): boolean {
  if (env.FORCE_HYPERLINK) return env.FORCE_HYPERLINK !== "0";
  if (env.TMUX || /^screen/.test(env.TERM ?? "") || env.CI) return false;
  return ["iTerm.app", "WezTerm", "vscode", "ghostty", "Hyper", "Tabby", "rio"].includes(env.TERM_PROGRAM ?? "")
    || Boolean(env.WT_SESSION || env.KITTY_WINDOW_ID || env.KONSOLE_VERSION || env.DOMTERM)
    || Number(env.VTE_VERSION) >= 5000 || /kitty|foot|alacritty|ghostty/.test(env.TERM ?? "");
}

export function terminal(stream: { isTTY?: boolean; columns?: number } = process.stdout, env: Env = process.env): Terminal {
  const tty = Boolean(stream.isTTY && env.TERM !== "dumb");
  // The Linux virtual console has no emoji or rounded box glyphs.
  const unicode = tty && env.TERM !== "linux";
  return { tty, unicode, links: tty && hyperlinks(env), color: tty && !("NO_COLOR" in env), columns: stream.columns ?? 80 };
}

// Explicit options (tests, other streams) win; a forced tty also implies Unicode.
function settings(options: Options = {}): Terminal & Options {
  const merged = { ...terminal(options.stream), ...options };
  if ("tty" in options && !("unicode" in options)) merged.unicode = Boolean(options.tty) && process.env.TERM !== "linux";
  return merged;
}

/** Prefix an emoji only where the terminal can draw it. */
export function titled(emoji: string, text: string, { unicode }: { unicode: boolean } = terminal()): string {
  return unicode ? `${emoji} ${text}` : text;
}

export function paint(color: Color, value: string, enabled = terminal().color): string {
  return enabled ? styleText(color, value, { validateStream: false }) : value;
}

// Commands are printed relative to where the user ran just (the Justfile exports it).
export function cli(command = "", env: Env = process.env): string {
  let prefix = "just -f off-chain/Justfile";
  try {
    if (env.GC_INVOKED_FROM) {
      const path = relative(realpathSync(env.GC_INVOKED_FROM), ROOT);
      prefix = path ? `just -f ${path}/Justfile` : "just";
    }
  } catch { /* Keep the project-root form. */ }
  return [prefix, command].filter(Boolean).join(" ");
}

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const segments = (value: string) => Array.from(segmenter.segment(value), part => part.segment);
const wide = /[\p{Extended_Pictographic}ᄀ-ᅟ⺀-꓏가-힣豈-﫿！-｠]/u;
export const cells = (value: string) => segments(value).reduce((size, char) => size + (wide.test(char) ? 2 : 1), 0);
const plain = (row: Exclude<Row, null>) => Array.isArray(row) ? row.map(([text]) => text).join("") : row;

// Word wrap; only words wider than the box are split.
function wrap(text: string, width: number): string[] {
  const lines = [""];
  const last = () => lines[lines.length - 1]!;
  for (const word of text.split(" ")) {
    if (last() && cells(last() + " " + word) > width) lines.push("");
    lines[lines.length - 1] += (last() ? " " : "") + word;
    while (cells(last()) > width) {
      let head = "";
      for (const char of segments(last())) if (cells(head + char) <= width) head += char; else break;
      lines.splice(-1, 1, head, last().slice(head.length));
    }
  }
  return lines;
}

/**
 * A titled box. Rows are strings, [text, color][] parts, or null for a separator.
 * Without a Unicode terminal it degrades to a bold title and plain rows.
 */
export function box(title: string, rows: Row[] = [], options: Options = {}): string {
  const { tty, unicode, color, columns, tone = "cyan", aside } = settings(options);
  const style = (row: Exclude<Row, null>) => Array.isArray(row) ? row.map(([text, hue]) => hue ? paint(hue, text, color) : text).join("") : row;
  if (!tty || !unicode || columns < 26) {
    const heading = paint("bold", aside ? `${title} · ${aside}` : title, color);
    return [heading, ...rows.map(row => row === null ? "" : style(row))].join("\n");
  }
  const head = aside ? cells(title + aside) + 3 <= Math.min(56, columns - 4) : false;
  const widths = [cells(title) + (head ? cells(aside!) + 3 : 0), ...rows.filter(row => row !== null).map(row => cells(plain(row)))];
  const width = Math.min(56, columns - 4, Math.max(26, ...widths));
  const edge = (value: string) => paint(tone, value, color);
  const line = (text: string, styled = text) => `${edge("│")} ${styled}${" ".repeat(Math.max(0, width - cells(text)))} ${edge("│")}`;
  const lines = [edge(`╭${"─".repeat(width + 2)}╮`)];
  if (head && aside) {
    const gap = " ".repeat(width - cells(title) - cells(aside));
    lines.push(line(title + gap + aside, paint("bold", title, color) + gap + paint("dim", aside, color)));
  } else for (const part of wrap(title, width)) lines.push(line(part, paint("bold", part, color)));
  for (const row of aside && !head ? [aside, ...rows] : rows) {
    if (row === null) { lines.push(edge(`├${"─".repeat(width + 2)}┤`)); continue; }
    // Styled rows keep their colors when they fit; otherwise they wrap as plain text.
    if (cells(plain(row)) <= width) lines.push(line(plain(row), style(row)));
    else for (const part of wrap(plain(row), width)) lines.push(line(part));
  }
  lines.push(edge(`╰${"─".repeat(width + 2)}╯`));
  return lines.join("\n");
}

function progress(step: number, { unicode }: { unicode: boolean }): Row {
  if (!unicode) return STEPS.map((name, index) => index + 1 === step ? `[${name}]` : name).join(" > ");
  const hue = (index: number): Color => index + 1 < step ? "green" : index + 1 === step ? "cyan" : "dim";
  const parts = STEPS.flatMap((_, index): [string, Color][] => [...(index ? [["──────", hue(index)] as [string, Color]] : []), [index + 1 <= step ? "●" : "○", hue(index)]]);
  return [...parts, ["   " + STEPS.join(" · "), "dim"]];
}

export function panel(kind: Panel, details: Row[] = [], options: Options = {}): string {
  const merged = settings(options);
  const [icon, title, step] = titles[kind] as [string, string, number?];
  const rows = step ? [progress(step, merged), ...details] : details;
  return box(titled(icon, title, merged), rows, { ...merged, aside: step ? `Step ${step} of ${STEPS.length}` : undefined });
}

/** A box on stderr, for notices that must not pollute stdout. */
export function notice(emoji: string, title: string, rows: Row[] = [], tone: Color = "cyan"): void {
  const stream = process.stderr;
  stream.write(box(titled(emoji, title, terminal(stream)), rows, { stream, tone }) + "\n");
}

export function nextLine(command: string, options: Options = {}): string {
  const { tty, unicode, color, columns } = settings(options);
  const prefix = cells(command) + 4 > columns ? "" : tty && unicode ? "  → " : "  > ";
  return paint("cyan", prefix + command, color);
}

export function next(command: string): void {
  console.info("\n" + paint("bold", "Next step") + "\n" + nextLine(command));
}

const NOTES = {
  success: ["green", "✓", "OK"],
  waiting: ["yellow", "◌", "Waiting"],
  info: ["cyan", "›", "Info"],
  warning: ["yellow", "!", "Warning"],
  error: ["red", "✗", "Error"],
} satisfies Record<string, [Color, string, string]>;

/** One status line. `replace` overwrites the previous line on a terminal (◌ → ✓). */
export function note(kind: keyof typeof NOTES, text: string, { replace = false } = {}): void {
  const [color, icon, word] = NOTES[kind];
  const stream = kind === "error" || kind === "warning" ? process.stderr : process.stdout;
  const { tty, unicode, color: enabled } = terminal(stream);
  stream.write(`${replace && tty ? "\x1b[1A\r\x1b[2K" : ""}  ${paint(color, tty && unicode ? icon : word + ":", enabled)} ${text}\n`);
}

/** A waiting line that counts down between checks; returns the wait function and a clear(). */
export function countdown(text: string) {
  const { tty, color } = terminal();
  const show = (value: string) => process.stdout.write(tty ? `\r\x1b[2K  ${paint("yellow", "◌", color)} ${value}` : `  Waiting: ${value}\n`);
  const wait = async (ms: number, attempt?: number, total?: number) => {
    const label = attempt && total ? `check ${attempt + 1}/${total} · ` : "";
    if (!tty) { show(`${text} Next check in ${Math.ceil(ms / 1000)}s.`); return new Promise<void>(done => setTimeout(done, ms)); }
    for (let left = Math.ceil(ms / 1000); left > 0; left--) {
      show(`${text}  ${paint("dim", `${label}next in ${left}s`, color)}`);
      await new Promise(done => setTimeout(done, Math.min(1000, ms)));
    }
    show(`${text}  ${paint("dim", `${label}checking…`, color)}`);
  };
  if (tty) show(text);
  return { wait, clear: () => { if (tty) process.stdout.write("\r\x1b[2K"); } };
}

/** Clickable label on terminals with OSC-8; otherwise the label and the raw URL on its own line. */
export function printLink(label: string, url: string): void {
  const { tty, unicode, links, color } = terminal();
  const arrow = unicode ? " ↗" : "";
  console.info(links
    ? `  \x1b]8;;${url}\x1b\\${paint("underline", paint("cyan", label + arrow, color), color)}\x1b]8;;\x1b\\`
    : `  ${tty ? paint("cyan", label, color) : label}\n${url}`);
}

/** addr_test1qqs…ftuw on a terminal; the full value when piped. */
export function short(value: string, { tty }: { tty: boolean } = terminal()): string {
  return tty && value.length > 24 ? `${value.slice(0, 14)}…${value.slice(-8)}` : value;
}
