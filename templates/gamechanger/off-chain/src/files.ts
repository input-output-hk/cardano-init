import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The off-chain component directory. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Generated directories that `just clean` removes. data/ (saved gifts) is never one of them. */
export const GENERATED = ["dist", ".cache", "examples/dist"];

// All writes stay inside this component. Refuse symlinks before writing or cleaning.
export function safePath(name: string, root = ROOT): string {
  const target = resolve(root, name);
  if (!name || target === root || !target.startsWith(root + sep) || realpathSync(root) !== root) {
    throw new Error("Expected a path inside the off-chain component.");
  }
  let current = root;
  for (const part of relative(root, target).split(sep)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error(`Refusing symlink: ${name}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return target;
}

export function write(name: string, data: string | Uint8Array, root = ROOT): void {
  const target = safePath(name, root);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, data);
}

export function readJson<T = unknown>(name: string, root = ROOT): T {
  return JSON.parse(readFileSync(safePath(name, root), "utf8")) as T;
}

/** Set one KEY=value in this component's .env, keeping every other line. */
export function saveSetting(key: string, value: string, root = ROOT): void {
  if (!/^[A-Z_]+$/.test(key) || /[\r\n]/.test(value)) throw new Error("Invalid setting.");
  const target = safePath(".env", root);
  const source = existsSync(target) ? readFileSync(target, "utf8") : "";
  const entry = new RegExp(`^(?:export\\s+)?${key}=.*$`, "m");
  write(".env", entry.test(source) ? source.replace(entry, `${key}=${value}`) : `${source}${source && !source.endsWith("\n") ? "\n" : ""}${key}=${value}\n`, root);
}

function rejectSymlinks(path: string): void {
  if (lstatSync(path).isSymbolicLink()) throw new Error("Remove symlinks from generated outputs before cleaning.");
  if (lstatSync(path).isDirectory()) for (const entry of readdirSync(path)) rejectSymlinks(join(path, entry));
}

export function clean(root = ROOT): void {
  for (const name of GENERATED) {
    const target = safePath(name, root);
    if (existsSync(target)) {
      rejectSymlinks(target);
      rmSync(target, { recursive: true });
    }
  }
}
