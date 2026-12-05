/** Round 35: the diagnostics (connorgo doctor, problem reports) list every server ConnorGo knows — running ones with
 *  their state, the others as off and why — and still no usernames or tokens. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { reportStatus, serverLines, summary } from "../src/report";
import { SERVER_ORDER } from "../src/servers";
import { fakePlatform } from "./fake";

function adapter(name: string, label: string, st: Record<string, unknown>) {
  return { name, label, overview: [], status: () => ({ label, user: { username: "secretuser" }, ...st }),
           async start() {}, async stop() {}, async relogin() {}, async act() { return null; } };
}

test("doctor / reports: every server is listed — running ones with their state, the rest as off (and why)", async () => {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  hub.modes = { ogs: "play", kgs: "watch", igs: "play", dgs: "hidden", playgo: "play", fox: "play", tygem: "watch",
                playok: "hidden", littlegolem: "play", yike: "hidden" } as any;
  hub.adapters.set("ogs", adapter("ogs", "OGS", { connected: true, signed_in: true }) as any);
  hub.adapters.set("kgs", adapter("kgs", "KGS", { connected: false, signed_in: false, error: "can't reach the server" }) as any);
  hub.adapters.set("igs", adapter("igs", "IGS", { connected: true, signed_in: true }) as any);
  hub.adapters.set("playgo", adapter("playgo", "PlayGo", { connected: true, signed_in: true }) as any);
  hub.adapters.set("fox", adapter("fox", "Fox", { connected: true, signed_in: false }) as any);
  hub.adapters.set("tygem", adapter("tygem", "Tygem", { connected: true, signed_in: false }) as any);
  hub.adapters.set("littlegolem", adapter("littlegolem", "Little Golem", { connected: true, signed_in: true }) as any);
  const st = (await reportStatus(hub)).body.servers;
  assert.deepEqual(Object.keys(st), SERVER_ORDER, "every known server, in the usual order");
  const lines = serverLines(st);
  assert.deepEqual(lines, [
    "- OGS: signed in",
    "- KGS: not connected (watching only) — can't reach the server",
    "- IGS: signed in",
    "- DGS: off (turned off in Me > Servers)",
    "- PlayGo: signed in (experimental)",
    "- Fox: connected (guest) (experimental)",
    "- Tygem: connected (guest) (watching only, experimental)",
    "- PlayOK: off (experimental: off until turned on in Me > Servers)",
    "- Little Golem: signed in (experimental)",
    "- Yike: off (experimental: off until turned on in Me > Servers)",
  ]);
  const text = await summary(hub);
  for (const l of lines) assert.ok(text.includes(l), l);
  assert.ok(!text.includes("secretuser") && !JSON.stringify(st).includes("secretuser"), "no usernames");
  assert.ok(/Experimental servers on: playgo, fox, tygem, littlegolem/.test(text));
});

test("doctor on the desktop prints the same lines (from the running copy's /api/report/status)", () => {
  const cli = [4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "ts", "packages", "desktop", "src", "cli.ts")).find((p) => existsSync(p))
    ?? [3, 4].map((n) => join(__dirname, ...Array(n).fill(".."), "desktop", "src", "cli.ts")).find((p) => existsSync(p))!;
  assert.ok(readFileSync(cli, "utf8").includes('lines.push("", "### Servers", ...report.serverLines(rs.servers || {}));'));
});
