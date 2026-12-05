/** Round 39 (KGS against ShinKGS): the opponent leaving a game (disconnected, closed it) is said on the game screen,
 *  with the clocks shown stopped, and their coming back is said too; an adjourned game names who left. */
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

async function kgsGame(users = ["chris", "bob"]) {
  const hub = new Hub(fakePlatform([]).platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" } as any;
  k.connected = true;
  k.presenceQuietMs = 0;                                             // (the game has settled: round 41's join window aside)
  (k as any).post = async () => {};
  const pg = fakeClient();
  hub.clients.add(pg);
  await k.onMessage({ type: "GAME_JOIN", channelId: 9, gameSummary: { players, gameType: "free" }, users: users.map((name) => ({ name })),
    sgfEvents: [{ type: "PROP_GROUP_ADDED", nodeId: 0, props: [{ name: "RULES", ...rules }] }],
    clocks: { black: { time: 40 }, white: { time: 0, periodsLeft: 1, running: true } } });
  return { k, pg };
}

test("KGS: the opponent leaving the game is said on the game screen, the clocks shown stopped; their coming back clears it", async () => {
  const { k, pg } = await kgsGame();
  assert.equal(k.norm(9).status_note, undefined, "both there: nothing to say");
  pg.got.length = 0;
  await k.onMessage({ type: "USER_REMOVED", channelId: 9, user: { name: "bob" } });
  await k.onMessage({ type: "GAME_STATE", channelId: 9, clocks: { black: { time: 40 }, white: { time: 0, periodsLeft: 1 } } });   // KGS stops the clocks
  let n = k.norm(9);
  assert.equal(n.opp_away, "bob");
  assert.match(n.status_note, /^\{0\} left — KGS stopped the clocks\. Wait, or find the game later under Home → Active$/);   // (round 41: shorter)
  assert.deepEqual(n.status_vars, ["bob"]);
  assert.deepEqual([n.clock.paused, n.clock.last_move], [true, null], "stopped, not ticking");
  assert.ok(pg.got.some((e: any) => e.ev === "notice" && e.text === "bob left your KGS game"));
  assert.ok(pg.got.some((e: any) => e.ev === "game" && e.game.opp_away === "bob"), "the page hears at once");
  pg.got.length = 0;
  await k.onMessage({ type: "USER_ADDED", channelId: 9, user: { name: "bob" } });
  n = k.norm(9);
  assert.equal(n.status_note, undefined);
  assert.equal(n.clock.paused, false);
  assert.ok(pg.got.some((e: any) => e.ev === "notice" && e.text === "bob is back in your KGS game"));
});

test("KGS: someone watching coming and going isn't the opponent leaving; a clock still running says so", async () => {
  const { k, pg } = await kgsGame();
  pg.got.length = 0;
  await k.onMessage({ type: "USER_REMOVED", channelId: 9, user: { name: "kibitzer" } });
  assert.equal(k.norm(9).status_note, undefined);
  assert.ok(!pg.got.some((e: any) => e.ev === "notice"));
  await k.onMessage({ type: "USER_REMOVED", channelId: 9, user: { name: "bob" } });                      // white's clock still runs
  assert.match(k.norm(9).status_note, /waiting for them \(KGS adjourns the game if they don't come back\)/);
  assert.equal(k.norm(9).clock.last_move, 1);
});

test("KGS: joining a game the opponent isn't in (the users list) says so; an adjourned game names who left", async () => {
  const { k } = await kgsGame(["chris"]);
  assert.equal(k.norm(9).opp_away, "bob");
  await k.onMessage({ type: "GAME_STATE", channelId: 9, adjourned: true, clocks: { black: { time: 40 }, white: { time: 0, periodsLeft: 1 } } });
  const n = k.norm(9);
  assert.deepEqual([n.opp_away, n.status_note, n.clock.adjourned], ["bob", undefined, true], "the adjourned text says it, with the name");
});

test("the page: a status note with the opponent's name, and 'Game adjourned — <name> left' with the next step", () => {
  const p = page();
  assert.ok(p.includes("g.status_note ? `<b>${esc(Array.isArray(g.status_vars)?trT(g.status_note,...g.status_vars):tr(g.status_note))}</b>`"));
  assert.ok(p.includes('trT("Game adjourned — {0} left",g.opp_away)'));
  assert.ok(p.includes("Resume when they're back, or later from Home → Active."));
});
