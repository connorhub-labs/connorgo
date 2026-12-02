/** Where things are: the data folder, the port, and the installed app folder. */
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { existsSync } from "node:fs";

export const HOME = resolve(process.env.CONNORGO_HOME || join(homedir(), ".connorgo"));
export const PORT = Number(process.env.CONNORGO_PORT || 8101);
export const URL_ = `http://localhost:${PORT}`;
// checks go to 127.0.0.1: the server is IPv4-only and Windows tries ::1 first for "localhost" (~2 s delay)
export const PROBE = `http://127.0.0.1:${PORT}`;
export const LABEL = "com.connorgo";
export const TRAY_LABEL = "com.connorgo.tray";

/** The script being run (connorgo.js in an installed copy, dist/src/cli.js in a checkout). */
export const ENTRY = resolve(process.argv[1] || __filename);
/** The folder of an installed copy: it has the .connorgo-app marker next to connorgo.js. */
export const APP_DIR = dirname(ENTRY);
export const INSTALLED = existsSync(join(APP_DIR, ".connorgo-app"));
export const NODE = process.execPath;

/** Version: embedded by the bundler; in a checkout, the repo's pyproject.toml. */
declare const __CONNORGO_VERSION__: string | undefined;
export function version(): string {
  if (typeof __CONNORGO_VERSION__ === "string") return __CONNORGO_VERSION__;
  try {
    const t = require("node:fs").readFileSync(resolve(__dirname, "..", "..", "..", "..", "..", "pyproject.toml"), "utf8");
    return /^version\s*=\s*"([^"]+)"/m.exec(t)?.[1] ?? "0.0.0-dev";
  } catch { return "0.0.0-dev"; }
}

export function findStatic(): string {
  const cands = [process.env.CONNORGO_STATIC, join(APP_DIR, "static"), resolve(__dirname, "..", "static"),
                 resolve(__dirname, "..", "..", "..", "..", "..", "connorgo", "static")].filter(Boolean) as string[];
  const hit = cands.find((d) => existsSync(join(d, "index.html")));
  if (!hit) throw new Error("can't find the page (index.html); set CONNORGO_STATIC");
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
