/** Round 46 (KGS against ShinKGS): KGS's CANT_PLAY_TWICE answers a post at once; an archive entry "UNFINISHED" (a game
 *  KGS dropped) is neither "over" nor a Completed row; the adjourned screen and leaving it say KGS may drop the game. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { KGS } from "../src/kgs";
import { fakePlatform, fakeClient } from "./fake";

const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");
const players = { black: { name: "chris" }, white: { name: "bob" } };

function kgs(onPost: (k: KGS, msg: any) => void = () => {}, archive: any[] = []) {
  const hub = new Hub(fakePlatform([]).platform);
  const k = new KGS(hub);
  hub.adapters.set("kgs", k);
  k.user = { id: "chris", username: "chris", rank: "5k" } as any;
  k.connected = true; (k as any).roomId = 3;
  k.presenceQuietMs = 0; k.resumeWaitMs = 80; k.postWaitMs = 5000; k.loadWaitMs = 80;
  const sent: any[] = [];
  (k as any).post = async (msg: any) => { if (msg.type !== "WAKE_UP") sent.push(msg); onPost(k, msg); };
  (k as any).askArchive = async () => ({ type: "ARCHIVE_JOIN", channelId: 77, games: archive });
  hub.clients.add(fakeClient());
  return { k, sent };
}

test("KGS: CANT_PLAY_TWICE (a game of yours is open) answers a post at once with the adjourned-game message", async () => {
  const { k } = kgs((k, msg) => { if (msg.type === "CHALLENGE_CREATE") setImmediate(() => void k.onMessage({ type: "CANT_PLAY_TWICE" })); });
  const t0 = Date.now();
  await assert.rejects(k.act("create_seek", { size: 9 }), /KGS didn't take the new game while your adjourned game is still open/);
  assert.ok(Date.now() - t0 < 1000, "not after the 5-s wait");
});

test("KGS Resume: an archive entry 'UNFINISHED' is a game KGS dropped — 'no longer has this game', not 'over', no Completed row", async () => {
  const archive = [{ inPlay: false, score: "UNFINISHED", timestamp: "T12", players }];
  const { k, sent } = kgs(() => {}, archive);
  k.adjourned.set("T12", { key: "T12", timestamp: "T12", players, size: 9, moveNum: 12, at: Date.now() });
  await assert.rejects(k.act("resume", { timestamp: "T12" }), /KGS no longer has this game, so it can't be resumed — you can remove it from Home/);
  assert.ok(!sent.some((m) => m.type === "ROOM_LOAD_GAME"), "said at once");
  assert.equal(k.finishedKeys.has("T12"), false);
  const done = await k.history();
  assert.deepEqual(done, [], "not in Completed as if it ended");
  // a real result still reads as over
  const over = kgs(() => {}, [{ inPlay: false, score: "W+RESIGN", timestamp: "T13", players }]);
  over.k.adjourned.set("T13", { key: "T13", timestamp: "T13", players, size: 9, at: Date.now() });
  await assert.rejects(over.k.act("resume", { timestamp: "T13" }), /This game is over on KGS/);
});

test("the page: the adjourned screen and leaving an adjourned KGS game say KGS may drop it", () => {
  const p = page();
  assert.ok(p.includes('<div class="sub">${esc(tr("If you both leave, KGS may drop this game."))}</div>'));
  assert.ok(p.includes('toast(tr("If you both leave KGS, it may drop this adjourned game — keep ConnorGo connected to resume it"),"wait",8000)'));
  assert.ok(p.includes("if(!S.dropWarned[id]){ S.dropWarned[id]=1;"), "once per game");
});
