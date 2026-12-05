/** Round 33: a game that ended while ConnorGo wasn't running goes to Completed (every server); Little Golem's games are
 *  there right after a cold start. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub, ENDED_AWAY } from "../src/hub";
import { StorageGameLog } from "../src/gamelog";
import { LittleGolem } from "../src/littlegolem";
import { fakePlatform } from "./fake";

const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");
const HOUR_AGO = new Date(Date.now() - 3600_000), DAY_AGO = new Date(Date.now() - 86400_000);

function game(server: string, id: string, extra: Record<string, unknown> = {}) {
  return { ev: "game", server, game: { server, id, phase: "play", me: "black", black: { name: "me" }, white: { name: "opp" },
    width: 9, height: 9, moves: [[2, 2], [6, 6], [4, 4]], winner: null, outcome: "", speed: "live", ...extra } };
}
/** a log written by an earlier run (it crashed mid-game) */
async function earlierRun(f: ReturnType<typeof fakePlatform>, events: any[], at = HOUR_AGO) {
  const g = await StorageGameLog.open(f.platform.storage, f.platform.log, () => at);
  for (const e of events) g.onBroadcast(e);
  await g.flush();
}
/** the run after it: a hub with the logs and one server, signed in, with these games going */
async function nextRun(f: ReturnType<typeof fakePlatform>, server: string, overview: any[] = [], act?: (op: string, m: any) => Promise<any>) {
  const hub = new Hub(f.platform);
  hub.gamelog = await StorageGameLog.open(f.platform.storage, f.platform.log);
  const calls: [string, any][] = [];
  const a = { name: server, label: server, overview, connected: true, signed: true,
    status() { return { connected: this.connected, signed_in: this.signed }; },
    async start() {}, async stop() {}, async relogin() {},
    async act(op: string, m: any) { calls.push([op, m]); if (act) return act(op, m); throw new Error("no"); } };
  hub.adapters.set(server, a as any);
  const page = { got: [] as any[], closed: false, send(t: string) { this.got.push(JSON.parse(t)); }, close() {} };
  hub.clients.add(page);
  return { hub, a, calls, page };
}

test("PlayOK: a game cut off by a crash (the server has no such game now) is closed and goes to Completed", async () => {
  const f = fakePlatform([]);
  await earlierRun(f, [game("playok", "139-tpko30", { name: "Table #139" })]);
  const { hub, calls, page: pg } = await nextRun(f, "playok");
  assert.deepEqual((await hub.gamelog.history()).length, 0, "not in Completed before");
  assert.equal(await hub.settleUnfinished("playok"), 1);
  assert.deepEqual(calls, [], "a PlayOK table number isn't asked about: it's another game by now");
  const rows = await hub.gamelog.history();
  assert.deepEqual(rows.map((r: any) => [r.id, r.outcome, r.color, r.moves, r.result]), [["139-tpko30", ENDED_AWAY, "black", 3, ""]]);
  const p = (n: number) => String(n).padStart(2, "0"), h = HOUR_AGO;
  assert.equal(rows[0].ended, `${h.getFullYear()}-${p(h.getMonth() + 1)}-${p(h.getDate())} ${p(h.getHours())}:${p(h.getMinutes())}:${p(h.getSeconds())}`,
    "dated at its last news, not when ConnorGo found out");
  assert.ok(pg.got.some((e: any) => e.ev === "history_stale"), "the page reloads Completed");
  assert.equal(await hub.settleUnfinished("playok"), 0, "once");
});

test("nothing is settled while the server still has the game, isn't signed in, or the log has news just now", async () => {
  const f = fakePlatform([]);
  await earlierRun(f, [game("igs", "12")]);
  const { hub, a } = await nextRun(f, "igs", [{ id: 12 }]);
  assert.equal(await hub.settleUnfinished("igs"), 0, "still going there");
  a.overview = []; a.signed = false;
  assert.equal(await hub.settleUnfinished("igs"), 0, "not signed in: its list isn't known");
  a.signed = true;
  hub.unfinishedGraceS = 2 * 3600;
  assert.equal(await hub.settleUnfinished("igs"), 0, "news within the grace");
  hub.unfinishedGraceS = 120;
  assert.equal(await hub.settleUnfinished("igs"), 1);
  // a finished game is never touched; neither is a game being watched (not the person's)
  const f2 = fakePlatform([]);
  await earlierRun(f2, [game("kgs", "5", { phase: "finished", winner: "white", outcome: "W+Resign" }), game("kgs", "6", { me: null }),
    game("kgs", "7", { clock: { adjourned: true } })]);              // (adjourned: it can still be resumed)
  const n2 = await nextRun(f2, "kgs");
  assert.equal(await n2.hub.settleUnfinished("kgs"), 0);
});

test("OGS (ids are the game's own): the server is asked — its result is kept; a game it still has going is left alone", async () => {
  const f = fakePlatform([]);
  await earlierRun(f, [game("ogs", "777"), game("ogs", "778", { speed: "correspondence" }), game("ogs", "779")]);
  const { hub, calls } = await nextRun(f, "ogs", [], async (op, m) => {
    if (op === "close") return null;
    if (String(m.game_id) === "777") return { ...game("ogs", "777").game, phase: "finished", winner: "white", outcome: "W+Time" };
    if (String(m.game_id) === "778") return { ...game("ogs", "778").game, phase: "play" };
    throw new Error("OGS didn't answer");
  });
  assert.equal(await hub.settleUnfinished("ogs"), 1);
  const rows = await hub.gamelog.history();
  assert.deepEqual(rows.map((r: any) => [r.id, r.outcome, r.result]), [["777", "W+Time", "lost"]]);
  assert.ok(calls.some(([op, m]) => op === "close" && String(m.game_id) === "777"), "and closed again after asking");
  assert.equal((await (hub.gamelog as any).unfinished("ogs")).length, 2, "778 still going, 779 asked again later");
});

test("a correspondence game that ended meanwhile goes to Completed; a live one the server can't tell about is given up after hours", async () => {
  const f = fakePlatform([]);
  await earlierRun(f, [game("dgs", "42", { speed: "correspondence" })], DAY_AGO);
  await earlierRun(f, [game("fox", "f9")], DAY_AGO);
  const dgs = await nextRun(f, "dgs", [], async (op) => op === "open"
    ? { ...game("dgs", "42").game, phase: "finished", winner: "black", outcome: "B+12.5", speed: "correspondence" } : null);
  assert.equal(await dgs.hub.settleUnfinished("dgs"), 1);
  const fox = await nextRun(f, "fox");                                // (Fox can't say: a day without news is enough)
  assert.equal(await fox.hub.settleUnfinished("fox"), 1);
  const rows = await fox.hub.gamelog.history();
  assert.deepEqual(rows.map((r: any) => [r.server, r.outcome]).sort(), [["dgs", "B+12.5"], ["fox", ENDED_AWAY]]);
});

test("the page reloads Completed when games were settled", () => {
  assert.ok(page().includes('case "history_stale": markHistStale(); break;'));
});

test("Little Golem: the Active tab's request right after a cold start shares the start-up refresh (and gets its games)", async () => {
  const lg = new LittleGolem(new Hub(fakePlatform([]).platform));
  let calls = 0;
  (lg as any).doRefresh = async () => { calls++; await new Promise((r) => setTimeout(r, 30)); lg.overview = [{ id: "1", speed: "correspondence" }]; };
  const startUp = lg.refresh();
  const games = await lg.act("games", {});
  await startUp;
  assert.equal(calls, 1, "one refresh, not two");
  assert.deepEqual(games, [{ id: "1", speed: "correspondence" }]);
});
