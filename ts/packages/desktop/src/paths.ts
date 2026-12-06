/** Where things are: the data folder, the port, and the installed app folder. */
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { existsSync, readdirSync, renameSync, rmdirSync, cpSync, writeFileSync, statSync } from "node:fs";

/** Settings made under the old name (CONNORGO_PORT, CONNORGO_HOSTS, ... in an older login item) still apply. */
export function legacyEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const [k, v] of Object.entries(env))
    if (k.startsWith("CONNORGO_") && !k.startsWith("CONNORGO_KEY") && v !== undefined) env["GOBANA_" + k.slice(9)] ??= v;
}
legacyEnv();

export const HOME = resolve(process.env.GOBANA_HOME || join(homedir(), ".gobana"));
export const OLD_HOME = join(homedir(), ".connorgo");
export const MOVED_NOTE = "MOVED-TO-GOBANA.txt";

/** Once: ~/.connorgo (the data folder before ConnorGo became Gobana) becomes ~/.gobana, so desktop logins, settings
 *  and game logs stay. Renamed when possible, else copied with a note left in the old folder. Only when the new folder
 *  is missing or empty and nobody chose a folder (GOBANA_HOME / CONNORGO_HOME). Same as home.py. */
export function migrateHome(home = HOME, old = OLD_HOME, env: NodeJS.ProcessEnv = process.env, tries = 10): "moved" | "copied" | null {
  if (home === HOME && env.GOBANA_HOME) return null;
  try { if (!statSync(old).isDirectory() || existsSync(join(old, MOVED_NOTE))) return null; } catch { return null; }
  if (existsSync(home) && (!statSync(home).isDirectory() || readdirSync(home).length)) return null;   // never mix the two
  if (existsSync(home)) rmdirSync(home);
  // right after an update the old copy may still be closing its log file (Windows won't rename a folder with an open
  // file): wait a little for it before copying instead
  for (let i = 0; i < tries; i++) {
    try { renameSync(old, home); return "moved"; }
    catch { if (i < tries - 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); }
  }
  cpSync(old, home, { recursive: true });
  writeFileSync(join(old, MOVED_NOTE), `Gobana (formerly ConnorGo) copied this folder to ${home} on ${new Date().toISOString().slice(0, 16).replace("T", " ")} ` +
    "and uses that one now. This old copy holds your logins too: delete this folder when you no longer need it.\n");
  return "copied";
}
export const PORT = Number(process.env.GOBANA_PORT || 8101);
export const URL_ = `http://localhost:${PORT}`;
// checks go to 127.0.0.1: the server is IPv4-only and Windows tries ::1 first for "localhost" (~2 s delay)
export const PROBE = `http://127.0.0.1:${PORT}`;
export const LABEL = "com.gobana";
export const TRAY_LABEL = "com.gobana.tray";

/** The script being run (gobana.js in an installed copy, dist/src/cli.js in a checkout). */
//  A copy installed before the rename starts connorgo.js, a stub that loads gobana.js next to it: new login items
//  point at gobana.js itself.
const started = resolve(process.argv[1] || __filename);
const renamed = join(dirname(started), "gobana.js");
export const ENTRY = /[\\/]connorgo\.js$/.test(started) && existsSync(renamed) ? renamed : started;
/** The folder of an installed copy: it has the .gobana-app marker next to gobana.js (.connorgo-app before the rename). */
export const APP_DIR = dirname(ENTRY);
export const INSTALLED = existsSync(join(APP_DIR, ".gobana-app")) || existsSync(join(APP_DIR, ".connorgo-app"));
export const NODE = process.execPath;

/** Version: embedded by the bundler; in a checkout, the repo's pyproject.toml. */
declare const __GOBANA_VERSION__: string | undefined;
export function version(): string {
  if (typeof __GOBANA_VERSION__ === "string") return __GOBANA_VERSION__;
  try {
    const t = require("node:fs").readFileSync(resolve(__dirname, "..", "..", "..", "..", "..", "pyproject.toml"), "utf8");
    return /^version\s*=\s*"([^"]+)"/m.exec(t)?.[1] ?? "0.0.0-dev";
  } catch { return "0.0.0-dev"; }
}

export function findStatic(): string {
  const cands = [process.env.GOBANA_STATIC, join(APP_DIR, "static"), resolve(__dirname, "..", "static"),
                 resolve(__dirname, "..", "..", "..", "..", "..", "gobana", "static")].filter(Boolean) as string[];
  const hit = cands.find((d) => existsSync(join(d, "index.html")));
  if (!hit) throw new Error("can't find the page (index.html); set GOBANA_STATIC");
  return hit;
}

export function findTray(): string | null {
  const cands = [join(APP_DIR, "tray"), resolve(__dirname, "..", "..", "tray"), resolve(__dirname, "..", "tray")];
  return cands.find((d) => existsSync(d)) ?? null;
}

export async function running(): Promise<boolean> {
  try { const r = await fetch(PROBE + "/api/settings", { signal: AbortSignal.timeout(3000) }); return r.status === 200; }
  catch { return false; }
}
