/** Round 38 (KGS against ShinKGS): Resign shows only what KGS confirmed (and before the first move, no result KGS
 *  doesn't keep); Resume of an adjourned game really rejoins or loads it and says what happened, or offers removal. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { KGS, Tree } from "../src/kgs";
import { fakePlatform, fakeClient } from "./fake";

const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");
const rules = { rules: "japanese", size: 19, komi: 6.5, timeSystem: "byo_yomi", mainTime: 600, byoYomiTime: 30, byoYomiPeriods: 5 };
const players = { black: { name: "chris" }, white: { name: "bob" } };

function kgs(onPost: (k: KGS, msg: any) => void = () => {}) {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" } as any;
  k.connected = true; (k as any).roomId = 3;
  k.resignWaitMs = 60; k.resumeWaitMs = 60;
  hub.adapters.set("kgs", k);
  const sent: any[] = [];
  (k as any).post = async (msg: any) => { if (msg.type !== "WAKE_UP") sent.push(msg); onPost(k, msg); };   // (KGS's idle clock: not what's tested)
  const pg = fakeClient();
  hub.clients.add(pg);
  return { k, sent, pg, f };
}
function game(k: KGS, cid: number, moves = 0) {
  const tree = new Tree();
  tree.apply([{ type: "PROP_GROUP_ADDED", nodeId: 0, props: [{ name: "RULES", ...rules }] }, { type: "ACTIVATED", nodeId: 0 }]);
  for (let i = 1; i <= moves; i++)
    tree.apply([{ type: "CHILD_ADDED", nodeId: i - 1, childNodeId: i },
                { type: "PROP_ADDED", nodeId: i, prop: { name: "MOVE", color: i % 2 ? "black" : "white", loc: { x: i, y: 3 } } },
                { type: "ACTIVATED", nodeId: i }]);
  (k as any).games.set(cid, { tree, summary: { players, gameType: "free" }, state: { clocks: {} } });
  k.rules = () => rules;
}
const gameOver = (score: string) => (k: KGS, msg: any) => {
  if (msg.type === "GAME_RESIGN") setImmediate(() => void k.onMessage({ type: "GAME_OVER", channelId: msg.channelId, score }));
};

test("KGS: resigning before the first move — KGS's 'W+RESIGN' isn't shown as a win (KGS keeps no result), and the person is told", async () => {
  const { k, sent, pg } = kgs(gameOver("W+RESIGN"));
  game(k, 41, 0);
  const r: any = await k.act("resign", { game_id: 41 });
  assert.equal(sent[0].type, "GAME_RESIGN", "the resignation goes to KGS");
  assert.match(r.note, /KGS ended the game before its first move, but keeps no result for it/);
  const n = k.norm(41);
  assert.deepEqual([n.phase, n.winner, n.outcome], ["finished", null, "Ended before the first move — no result on KGS"]);
  assert.ok(!pg.got.some((e: any) => e.ev === "game" && e.game.winner), "never a winner on the page");
});

test("KGS: resigning before the first move when KGS doesn't end it — leave the game (KGS adjourns it) and say so", async () => {
  const { k, sent } = kgs();
  game(k, 42, 0);
  const r: any = await k.act("resign", { game_id: 42 });
  assert.deepEqual(sent.map((m) => m.type), ["GAME_RESIGN", "UNJOIN_REQUEST"]);
  assert.match(r.note, /KGS didn't end the game before its first move, so you left it instead/);
  assert.equal(k.norm(42).winner, null);
});

test("KGS: a resignation during the game shows once KGS confirms it; without KGS's word it's an error, not a result", async () => {
  const ok = kgs(gameOver("W+RESIGN"));
  game(ok.k, 43, 4);
  assert.equal(await ok.k.act("resign", { game_id: 43 }), null);
  assert.deepEqual([ok.k.norm(43).winner, ok.k.norm(43).outcome], ["white", "W+Resign"]);
  const silent = kgs();
  game(silent.k, 44, 4);
  await assert.rejects(silent.k.act("resign", { game_id: 44 }), /KGS didn't confirm the resignation/);
  assert.equal(silent.k.norm(44).phase, "play", "no 'Game over' KGS didn't give");
});

test("KGS Resume: a game of ours KGS still has is joined again, and the page hears whether the opponent is back", async () => {
  const { k, sent } = kgs((k, msg) => {
    if (msg.type === "JOIN_REQUEST") setImmediate(() => void k.onMessage({ type: "GAME_JOIN", channelId: msg.channelId, adjourned: true,
      gameSummary: { players, gameType: "free" }, sgfEvents: [{ type: "PROP_GROUP_ADDED", nodeId: 0, props: [{ name: "RULES", ...rules }] }] }));
  });
  k.adjourned.set("2026-12-05T19:37:36.666Z", { timestamp: "2026-12-05T19:37:36.666Z", players, size: 19 });
  (k as any).roomGames.set(45, { players, gameType: "free" });       // KGS still has it (the room's game list)
  const r: any = await k.act("resume", { timestamp: "2026-12-05T19:37:36.666Z" });
  assert.equal(sent.at(-1).type, "JOIN_REQUEST");
  assert.deepEqual(r, { game_id: 45, waiting_for: "bob" });
});

test("KGS Resume: the game we 'resigned' before its first move here (KGS kept it unfinished) is the one joined again", async () => {
  const { k, sent } = kgs((k, msg) => {
    if (msg.type === "JOIN_REQUEST") setImmediate(() => void k.onMessage({ type: "GAME_JOIN", channelId: msg.channelId,
      gameSummary: { players, gameType: "free" }, sgfEvents: [] }));
  });
  game(k, 46, 0);
  Object.assign((k as any).games.get(46), { noResult: true }); (k as any).games.get(46).state.over = true;
  k.adjourned.set("ts46", { timestamp: "ts46", players, size: 19 });
  const r: any = await k.act("resume", { timestamp: "ts46" });
  assert.deepEqual(r, { game_id: 46 }, "joined (it was still loaded here, so no new join needed) — opponent there");
  assert.ok(!sent.some((m) => m.type === "ROOM_LOAD_GAME"), "not loaded a second time");
});

test("KGS Resume: when KGS doesn't load the game, the reason is said and the row can be removed for good", async () => {
  const { k, sent, f } = kgs();
  k.adjourned.set("2026-12-05T19:39:26.966Z", { timestamp: "2026-12-05T19:39:26.966Z", players, size: 19 });
  await assert.rejects(k.act("resume", { timestamp: "2026-12-05T19:39:26.966Z" }), /KGS didn't load the game again .* you can remove it from Home/);
  assert.equal(sent.at(-1).type, "ROOM_LOAD_GAME");
  assert.deepEqual(await k.act("forget_adjourned", { timestamp: "2026-12-05T19:39:26.966Z" }), { ok: true });
  assert.equal(k.adjourned.size, 0);
  assert.ok(k.overview.every((g: any) => !String(g.id).startsWith("adjourned:")));
  assert.deepEqual(JSON.parse(f.files.get("kgs-dismissed-adjourned.json")!), ["2026-12-05T19:39:26.966Z"], "kept");
  // the archive listing it again doesn't bring it back
  (k as any).askArchive = async () => ({ type: "ARCHIVE_JOIN", games: [{ inPlay: true, timestamp: "2026-12-05T19:39:26.966Z", players }] });
  await k.history();
  assert.equal(k.adjourned.size, 0);
});

test("the page: resign's note from the server shows; Resume says opened / waiting / failed, and offers Remove", () => {
  const p = page();
  assert.ok(p.includes('gsubmit("Resigning","resign",{},r=>{ if(r&&r.note){ toast(tr(r.note),"wait",10000); return null; } return "Resigned ✓"; })'));
  assert.ok(p.includes('r=>r&&r.waiting_for?trT("Game opened — waiting for {0} to come back",r.waiting_for):"Game loaded again ✓"'));
  assert.ok(p.includes('submit("Removing","forget_adjourned",{server:b.dataset.s,timestamp:b.dataset.adj},"Removed from Home ✓")'));
});
