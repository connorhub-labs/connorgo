/** Round 40 (KGS against ShinKGS): an adjourned game stays under Home → Active (Resume) across an app restart even
 *  before KGS's archive lists it, goes once KGS shows it finished, and Resume loads it again. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { KGS } from "../src/kgs";
import { fakePlatform, fakeClient } from "./fake";

const rules = { rules: "japanese", size: 9, komi: 6.5, timeSystem: "byo_yomi", mainTime: 60, byoYomiTime: 10, byoYomiPeriods: 5 };
const players = { black: { name: "chris", rank: "5k" }, white: { name: "bob", rank: "6k" } };
const TS = "2026-12-06T10:15:00.000Z";
const tick = () => new Promise((r) => setImmediate(r));

function kgs(f = fakePlatform([]), archive: any[] = [], onPost: (k: KGS, msg: any) => void = () => {}) {
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  hub.adapters.set("kgs", k);
  k.resumeWaitMs = 80; k.loadWaitMs = 80; (k as any).roomId = 3;
  k.presenceQuietMs = 0;                                             // (the join has settled: round 42 waits for that)
  const sent: any[] = [];
  (k as any).post = async (msg: any) => { if (msg.type !== "WAKE_UP") sent.push(msg); onPost(k, msg); };
  (k as any).askArchive = async () => ({ type: "ARCHIVE_JOIN", games: archive });   // KGS's archive (lagging behind)
  const pg = fakeClient();
  hub.clients.add(pg);
  return { k, sent, pg, f };
}
const login = (k: KGS) => k.onMessage({ type: "LOGIN_SUCCESS", you: { name: "chris", rank: "5k" }, friends: [], rooms: [] });
const join = (k: KGS, cid: number, extra: any = {}) => k.onMessage({ type: "GAME_JOIN", channelId: cid,
  gameSummary: { players, gameType: "free", timestamp: TS }, users: [{ name: "chris" }, { name: "bob" }],
  sgfEvents: [{ type: "PROP_GROUP_ADDED", nodeId: 0, props: [{ name: "RULES", ...rules }] }, { type: "ACTIVATED", nodeId: 0 },
              { type: "CHILD_ADDED", nodeId: 0, childNodeId: 1 }, { type: "PROP_ADDED", nodeId: 1, prop: { name: "MOVE", color: "black", loc: { x: 2, y: 2 } } },
              { type: "CHILD_ADDED", nodeId: 1, childNodeId: 2 }, { type: "PROP_ADDED", nodeId: 2, prop: { name: "MOVE", color: "white", loc: { x: 6, y: 6 } } },
              { type: "ACTIVATED", nodeId: 2 }],
  clocks: { black: { time: 50 }, white: { time: 55, running: true } }, ...extra });
const adjournedRow = (k: KGS) => k.overview.find((g: any) => String(g.id).startsWith("adjourned:"));

test("KGS: a game adjourned here stays on Home → Active (Resume) after a restart, before KGS's archive lists it", async () => {
  const run1 = kgs();
  await login(run1.k);
  await join(run1.k, 77);
  await run1.k.onMessage({ type: "GAME_STATE", channelId: 77, adjourned: true, clocks: { black: { time: 50 }, white: { time: 55 } } });
  let row = adjournedRow(run1.k);
  assert.deepEqual([row?.id, row?.opponent, row?.moves, row?.phase], [`adjourned:${TS}`, "bob", 2, "adjourned"], "listed at once");
  assert.equal(JSON.parse(run1.f.files.get("kgs-adjourned.json")!)[0].timestamp, TS, "kept in storage");
  // the app restarts: a new KGS adapter on the same storage; KGS's archive doesn't have the game yet
  const run2 = kgs(run1.f, []);
  await login(run2.k);
  await tick(); await tick();
  row = adjournedRow(run2.k);
  assert.equal(row?.id, `adjourned:${TS}`, "on Home after the restart");
  await run2.k.history();
  assert.equal(adjournedRow(run2.k)?.id, `adjourned:${TS}`, "still there after the archive (which lags) was read");
  // KGS's archive shows it finished: off Home and forgotten
  const run3 = kgs(run1.f, [{ inPlay: false, timestamp: TS, players, score: "W+RESIGN" }]);
  await login(run3.k);
  await run3.k.history();
  assert.equal(adjournedRow(run3.k), undefined);
  assert.deepEqual(JSON.parse(run3.f.files.get("kgs-adjourned.json")!), []);
});

test("KGS: Resume of a remembered adjourned game loads it from KGS's archive (its timestamp) and opens it", async () => {
  const f = fakePlatform([]);
  f.files.set("kgs-adjourned.json", JSON.stringify([{ key: TS, timestamp: TS, channelId: 77, at: Date.now(), players, size: 9, gameType: "free", moveNum: 2 }]));
  const { k, sent } = kgs(f, [], (k, msg) => {
    if (msg.type === "ROOM_LOAD_GAME") setImmediate(() => void join(k, 81));     // KGS loads it again, under a new channel
  });
  await login(k);
  await tick();
  const r: any = await k.act("resume", { timestamp: TS });
  assert.deepEqual(sent.find((m) => m.type === "ROOM_LOAD_GAME"), { type: "ROOM_LOAD_GAME", channelId: 3, timestamp: TS });
  assert.deepEqual(r, { game_id: 81 });
  await tick(); await tick();
  assert.equal(adjournedRow(k), undefined, "a live game on Home now, not an adjourned row");
  assert.deepEqual(JSON.parse(f.files.get("kgs-adjourned.json")!), [], "forgotten");
});

test("KGS: a game that ends (or runs again) isn't kept as adjourned", async () => {
  const { k, f } = kgs();
  await login(k);
  await join(k, 77);
  await k.onMessage({ type: "GAME_STATE", channelId: 77, adjourned: true, clocks: {} });
  assert.ok(adjournedRow(k));
  assert.ok(!k.overview.some((g: any) => g.id === 77), "shown as the adjourned row (Resume), not as a game being played");
  await k.onMessage({ type: "GAME_OVER", channelId: 77, score: "B+TIME" });
  assert.deepEqual(JSON.parse(f.files.get("kgs-adjourned.json")!), []);
});
