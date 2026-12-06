/** Round 43 (KGS against ShinKGS): finished games don't come back from KGS's lagging archive as "Adjourned"; a Refresh
 *  keeps a row's move number and order; Resume reads our archive first (gone / over said at once, the load sent while
 *  it's joined); posting after an adjournment works (KGS's refusal said, adjourned channels left, posted again); the
 *  opponent leaving on our turn is explained; the stopped game's hint shows as text; Android's triggerEvent race. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { KGS } from "../src/kgs";
import { fakePlatform, fakeClient } from "./fake";

const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");
const rules = { rules: "japanese", size: 9, komi: 6.5, timeSystem: "byo_yomi", mainTime: 60, byoYomiTime: 10, byoYomiPeriods: 5 };
const players = { black: { name: "chris" }, white: { name: "bob" } };
const tick = () => new Promise((r) => setImmediate(r));

function kgs(onPost: (k: KGS, msg: any) => void = () => {}, archive: any[] = []) {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  hub.adapters.set("kgs", k);
  k.user = { id: "chris", username: "chris", rank: "5k" } as any;
  k.connected = true; (k as any).roomId = 3;
  k.presenceQuietMs = 0; k.resumeWaitMs = 80; k.postWaitMs = 80;
  const sent: any[] = [];
  (k as any).post = async (msg: any) => { if (msg.type !== "WAKE_UP") sent.push(msg); onPost(k, msg); };
  (k as any).askArchive = async () => ({ type: "ARCHIVE_JOIN", channelId: 77, games: archive });
  hub.clients.add(fakeClient());
  return { k, sent, f };
}
const join2 = (k: KGS, cid: number, ts: string, extra: any = {}) => k.onMessage({ type: "GAME_JOIN", channelId: cid,
  gameSummary: { players, gameType: "free", timestamp: ts }, users: [{ name: "chris" }, { name: "bob" }],
  sgfEvents: [{ type: "PROP_GROUP_ADDED", nodeId: 0, props: [{ name: "RULES", ...rules }] }, { type: "ACTIVATED", nodeId: 0 },
              { type: "CHILD_ADDED", nodeId: 0, childNodeId: 1 }, { type: "PROP_ADDED", nodeId: 1, prop: { name: "MOVE", color: "black", loc: { x: 2, y: 2 } } },
              { type: "CHILD_ADDED", nodeId: 1, childNodeId: 2 }, { type: "PROP_ADDED", nodeId: 2, prop: { name: "MOVE", color: "white", loc: { x: 6, y: 6 } } },
              { type: "ACTIVATED", nodeId: 2 }],
  clocks: { black: { time: 50, running: true }, white: { time: 55 } }, ...extra });
const rows = (k: KGS) => k.overview.filter((g: any) => String(g.id).startsWith("adjourned:"));

test("KGS: a game this session saw end isn't listed as adjourned when the archive still says it's going", async () => {
  const { k } = kgs(() => {}, [{ inPlay: true, score: "UNFINISHED", timestamp: "T1", players }]);
  await join2(k, 10, "T1");
  await k.onMessage({ type: "GAME_OVER", channelId: 10, score: "W+RESIGN" });
  await k.history();                                                     // (a Refresh)
  assert.deepEqual(rows(k), []);
  (k as any).games.delete(10);                                           // (even once the game is closed here)
  await k.history();
  assert.deepEqual(rows(k), []);
});

test("KGS: a Refresh keeps a row's move number, and the rows stay newest first", async () => {
  const { k } = kgs(() => {}, [{ inPlay: true, timestamp: "2026-12-05T23:53:43.968Z", players }, { inPlay: true, timestamp: "2026-12-05T20:00:00.000Z", players }]);
  k.remembered.set("2026-12-05T23:53:43.968Z", { key: "2026-12-05T23:53:43.968Z", timestamp: "2026-12-05T23:53:43.968Z", players, size: 9, moveNum: 2, at: Date.now() });
  await k.history();
  assert.deepEqual(rows(k).map((r: any) => [r.timestamp, r.moves]), [["2026-12-05T23:53:43.968Z", 2], ["2026-12-05T20:00:00.000Z", null]]);
});

test("KGS Resume from the archive: gone or over is said at once; otherwise the load goes out while our archive is joined", async () => {
  const old = { key: "T-old", timestamp: "T-old", players, size: 9, moveNum: 2, at: Date.now() - 86400_000 };
  const gone = kgs(() => {}, []);
  gone.k.adjourned.set("T-old", old);
  await assert.rejects(gone.k.act("resume", { timestamp: "T-old" }), /KGS no longer has this game, so it can't be resumed — you can remove it from Home/);
  assert.ok(!gone.sent.some((m) => m.type === "ROOM_LOAD_GAME"));
  assert.ok(gone.sent.some((m) => m.type === "UNJOIN_REQUEST" && m.channelId === 77), "the archive left again");
  const over = kgs(() => {}, [{ inPlay: false, score: "W+RESIGN", timestamp: "T-old", players }]);
  over.k.adjourned.set("T-old", old);
  await assert.rejects(over.k.act("resume", { timestamp: "T-old" }), /This game is over on KGS/);
  assert.deepEqual(rows(over.k), []);
  const ok = kgs((k, msg) => { if (msg.type === "ROOM_LOAD_GAME") setImmediate(() => void join2(k, 90, "T-old")); },
                 [{ inPlay: true, timestamp: "T-old", players }]);
  ok.k.adjourned.set("T-old", old);
  const r: any = await ok.k.act("resume", { timestamp: "T-old" });
  assert.equal(r.game_id, 90);
  const types = ok.sent.map((m) => m.type);
  assert.ok(types.indexOf("ROOM_LOAD_GAME") >= 0 && types.lastIndexOf("UNJOIN_REQUEST") > types.indexOf("ROOM_LOAD_GAME"), "loaded while the archive was joined, left after");
});

test("KGS: posting a game after an adjournment — KGS's refusal is said, the adjourned channel left (row kept), posted again", async () => {
  let refuse = true;
  const { k, sent } = kgs((k, msg) => {
    if (msg.type === "UNJOIN_REQUEST") refuse = false;
    if (msg.type === "CHALLENGE_CREATE") setImmediate(() => void k.onMessage(refuse ? { type: "CHALLENGE_NOT_CREATED" }
      : { type: "CHALLENGE_CREATED", callbackKey: msg.callbackKey, game: { channelId: 300 } }));
  });
  await join2(k, 20, "T2");
  await k.onMessage({ type: "GAME_STATE", channelId: 20, adjourned: true, clocks: {} });
  await tick();
  const r: any = await k.act("create_seek", { size: 9, color: "automatic", main_time: 60, byo_time: 10, byo_periods: 5 });
  assert.deepEqual(r, { challenge_id: 300 });
  assert.deepEqual(sent.filter((m) => m.type === "CHALLENGE_CREATE").length, 2);
  assert.ok(sent.some((m) => m.type === "UNJOIN_REQUEST" && m.channelId === 20));
  assert.equal(rows(k)[0]?.id, "adjourned:T2", "the adjourned game stays on Home with Resume");
  // refused with nothing to leave: KGS's reason at once
  const { k: k2 } = kgs((k, msg) => { if (msg.type === "CHALLENGE_CREATE") setImmediate(() => void k.onMessage({ type: "CHALLENGE_NOT_CREATED" })); });
  await assert.rejects(k2.act("create_seek", { size: 9 }), /KGS didn't post the game \(challenge not created\)/);
});

test("KGS: the opponent leaving on our turn — our move still counts, KGS adjourns after it", async () => {
  const { k } = kgs();
  await join2(k, 30, "T3");                                              // black (chris) to move, black's clock running
  await k.onMessage({ type: "GAME_STATE", channelId: 30, clocks: { black: { time: 50, running: true }, white: { time: 55 } },
                      actions: [{ action: "MOVE", user: { name: "chris" } }] });
  await k.onMessage({ type: "USER_REMOVED", channelId: 30, user: { name: "bob" } });
  assert.equal(k.norm(30).status_note, "{0} left — your move still counts: play it, and KGS adjourns the game after it");
});

test("the page and the app: the stopped game's hint as text; the Android triggerEvent guard", () => {
  assert.ok(page().includes('esc(tr("The game is stopped: undo and extra time come back when it runs again"))'));
  const act = [3, 4].map((n) => join(__dirname, ...Array(n).fill(".."), "mobile", "android", "app", "src", "main", "java", "com", "connorgo", "app", "MainActivity.java")).find((p) => existsSync(p))!;
  const java = readFileSync(act, "utf8");
  assert.ok(java.includes("if(typeof w.Capacitor.triggerEvent!=='function')w.Capacitor.triggerEvent=function(){};"));
  assert.ok(java.includes("public void onResume() { guardTriggerEvent(); super.onResume(); }"));
});
