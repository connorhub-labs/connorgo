/** `node main.js`: run ConnorGo's desktop server. Same settings and data folder as the Python version. */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync, readFileSync, mkdirSync, chmodSync } from "node:fs";
import { startCore } from "@connorgo/core";
import { nodePlatform, fileLogger } from "./platform-node";
import { makeServer } from "./server";

export function findStatic(): string {
  const cands = [process.env.CONNORGO_STATIC, resolve(__dirname, "..", "static"),
                 resolve(__dirname, "..", "..", "..", "..", "..", "connorgo", "static")].filter(Boolean) as string[];
  const hit = cands.find((d) => existsSync(join(d, "index.html")));
  if (!hit) throw new Error("can't find the page (index.html); set CONNORGO_STATIC");
  return hit;
}

function version(): string {
  // one version number for every platform: the repo's pyproject.toml until the Python version is retired
  try {
    const t = readFileSync(resolve(__dirname, "..", "..", "..", "..", "..", "pyproject.toml"), "utf8");
    return /^version\s*=\s*"([^"]+)"/m.exec(t)?.[1] ?? "0.0.0-dev";
  } catch { return "0.0.0-dev"; }
}

export async function main() {
  const home = resolve(process.env.CONNORGO_HOME || join(homedir(), ".connorgo"));
  for (const d of [home, join(home, "logins")]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    try { chmodSync(d, 0o700); } catch { /* Windows */ }
  }
  const host = process.env.CONNORGO_HOST || "127.0.0.1";
  const port = Number(process.env.CONNORGO_PORT || 8101);
  const log = fileLogger(home);
  const v = version();
  const hub = await startCore(nodePlatform(home, v, log));
  const server = makeServer({ hub, staticDir: findStatic(), port });
  server.listen(port, host, () => {
    process.stdout.write(`\n  ConnorGo ${v} (desktop, Node) is running: open http://localhost:${port}\n` +
      `  Your data: ${home}\n  Still in the Python version only: KGS, IGS, DGS, PlayGo, Fox, Tygem, game logs, updates, problem reports\n\n`);
  });
  return { hub, server };
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
