/** Round 45 (KGS against ShinKGS): posting with an adjourned game open never leaves that game (leaving ended it on KGS),
 *  the post goes to the room, KGS's replies during it are logged; everything sent for 30 s after signing in is logged
 *  (password hidden); Resume decides by a load (the archive lacks short/recent games), with one plain answer. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { KGS } from "../src/kgs";
import { fakePlatform, fakeClient } from "./fake";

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
  k.presenceQuietMs = 0; k.resumeWaitMs = 80; k.postWaitMs = 80; k.loadWaitMs = 80;
  const sent: any[] = [];
  (k as any).post = async (msg: any) => { if (msg.type !== "WAKE_UP") sent.push(msg); onPost(k, msg); };
  (k as any).askArchive = async () => ({ type: "ARCHIVE_JOIN", channelId: 77, games: archive });
  hub.clients.add(fakeClient());
  return { k, sent, f };
}
const join2 = (k: KGS, cid: number, ts: string) => k.onMessage({ type: "GAME_JOIN", channelId: cid,
  gameSummary: { players, gameType: "free", timestamp: ts }, users: [{ name: "chris" }, { name: "bob" }],
  sgfEvents: [{ type: "PROP_GROUP_ADDED", nodeId: 0, props: [{ name: "RULES", ...rules }] }],
  clocks: { black: { time: 50, running: true }, white: { time: 55 } } });

test("KGS: no answer to a post while an adjourned game is open — said plainly, the game left alone (it would end on KGS)", async () => {
  const { k, sent, f } = kgs((k, msg) => {
    if (msg.type === "CHALLENGE_CREATE") setImmediate(() => void k.onMessage({ type: "ROOM_CHANNEL_INFO", channelId: 3 }));   // (KGS: something, not an answer)
  });
  await join2(k, 20, "T2");
  await k.onMessage({ type: "GAME_STATE", channelId: 20, adjourned: true, clocks: {} });
  await tick();
  await assert.rejects(k.act("create_seek", { size: 9, color: "automatic", main_time: 60, byo_time: 10, byo_periods: 5 }),
    /KGS didn't take the new game while your adjourned game is still open\. Resume or finish that game first/);
  const creates = sent.filter((m) => m.type === "CHALLENGE_CREATE");
  assert.equal(creates.length, 1, "one try");
  assert.equal(creates[0].channelId, 3, "to the room, not the game");
  assert.ok(!sent.some((m) => m.type === "UNJOIN_REQUEST"), "the adjourned game's channel isn't left");
  assert.ok((k as any).games.has(20));
  assert.ok(f.logs.some((l) => l.startsWith("KGS trace in: ROOM_CHANNEL_INFO")), "what KGS sent meanwhile is logged");
});

test("KGS: everything sent for 30 s after signing in is logged, the password hidden", async () => {
  const f = fakePlatform([(r) => r.method === "POST" ? { text: "" } : undefined]);
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  (k as any).session = { request: async () => ({ status: 200, text: "" }) };
  (k as any).outTraceUntil = Date.now() + 30000;
  await k.post({ type: "LOGIN", name: "chris", password: "secret", locale: "en_US" });
  await k.post({ type: "JOIN_REQUEST", channelId: 110008320 });
  const lines = f.logs.filter((l) => l.startsWith("KGS out: "));
  assert.equal(lines.length, 2);
  assert.ok(!lines.join("\n").includes("secret") && lines[0].includes('"password":"[hidden]"'));
  assert.ok(lines[1].includes('"channelId":110008320'));
});

test("KGS Resume: a game the archive doesn't list is still tried (the archive lacks short games); no answer — one plain message", async () => {
  const row = { key: "T9", timestamp: "T9", players, size: 9, moveNum: 2, at: Date.now() };
  const none = kgs(() => {}, []);
  none.k.adjourned.set("T9", row);
  await assert.rejects(none.k.act("resume", { timestamp: "T9" }), /KGS no longer has this game, so it can't be resumed — you can remove it from Home/);
  assert.ok(none.sent.some((m) => m.type === "ROOM_LOAD_GAME" && m.timestamp === "T9"), "the load was tried");
  const ok = kgs((k, msg) => { if (msg.type === "ROOM_LOAD_GAME") setImmediate(() => void join2(k, 91, "T9")); }, []);
  ok.k.adjourned.set("T9", row);
  assert.equal(((await ok.k.act("resume", { timestamp: "T9" })) as any).game_id, 91, "loadable although the archive doesn't list it");
});
