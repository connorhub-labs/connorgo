/** Round 41 (KGS against ShinKGS): no "<A> is back" at the start of a game (KGS's player list while we join is no
 *  news); a stopped game's Ask for undo / Give 1 min are off and its clocks shown stopped; shorter adjourned text. */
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

function kgs() {
  const hub = new Hub(fakePlatform([]).platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" } as any;
  k.connected = true;
  (k as any).post = async () => {};
  const pg = fakeClient();
  hub.clients.add(pg);
  return { k, pg };
}
/** joining a new game: KGS's users list has only us so far (the opponent's entry comes a moment later) */
const joinNew = (k: KGS, extra: any = {}) => k.onMessage({ type: "GAME_JOIN", channelId: 9, gameSummary: { players, gameType: "free" },
  users: [{ name: "chris" }], sgfEvents: [{ type: "PROP_GROUP_ADDED", nodeId: 0, props: [{ name: "RULES", ...rules }] }],
  clocks: { black: { time: 60, running: true }, white: { time: 60 } }, ...extra });

test("KGS: the players arriving while we join a new game aren't announced — no 'is back' at the start", async () => {
  const { k, pg } = kgs();
  await joinNew(k, { paused: true });                                 // (KGS: "adjourned or paused" for a moment)
  assert.equal(k.norm(9).opp_away, undefined, "no 'left' note while joining");
  await k.onMessage({ type: "USER_ADDED", channelId: 9, user: { name: "bob" } });
  await k.onMessage({ type: "GAME_STATE", channelId: 9, clocks: { black: { time: 60, running: true }, white: { time: 60 } } });
  assert.ok(!pg.got.some((e: any) => e.ev === "notice" && /is back|left your KGS game/.test(e.text)), "no toast");
});

test("KGS: once the game has settled, a real leave and return are announced (and 'is back' only after 'left')", async () => {
  const { k, pg } = kgs();
  k.presenceQuietMs = 30;
  await joinNew(k);
  await k.onMessage({ type: "USER_ADDED", channelId: 9, user: { name: "bob" } });
  await new Promise((r) => setTimeout(r, 50));
  await k.onMessage({ type: "USER_REMOVED", channelId: 9, user: { name: "bob" } });
  await k.onMessage({ type: "USER_ADDED", channelId: 9, user: { name: "bob" } });
  const notes = pg.got.filter((e: any) => e.ev === "notice").map((e: any) => e.text);
  assert.deepEqual(notes, ["bob left your KGS game", "bob is back in your KGS game"]);
});

test("KGS: an opponent still missing once the join has settled is shown as away then", async () => {
  const { k, pg } = kgs();
  k.presenceQuietMs = 30;
  await joinNew(k);
  assert.equal(k.norm(9).opp_away, undefined);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(k.norm(9).opp_away, "bob");
  assert.ok(pg.got.some((e: any) => e.ev === "game" && e.game.opp_away === "bob"), "the page hears without another message from KGS");
});

test("the page: a stopped game's Ask for undo / Give 1 min are disabled, its clocks dimmed and marked 'paused', the text short", () => {
  const p = page();
  assert.ok(p.includes('const halted=!!(g.clock&&(g.clock.adjourned||(g.server==="kgs"&&g.clock.paused)));'));
  assert.ok(p.includes('h+=`<button class="b" id="a-undo"${off}>Ask for undo</button>`'));
  assert.ok(p.includes('h+=`<button class="b" id="a-time"${off}>Give 1 min</button>`'));
  assert.ok(p.includes('el.classList.toggle("active", g.phase==="play" && cl && cl.to_move===color && !stopped);'));
  assert.ok(p.includes('c.textContent=txt+(stopped?" · "+tr("paused"):"")'));
  assert.ok(p.includes(".pl.stopped .c{opacity:.55}"));
  assert.ok(p.includes("<b>Adjourned — a player left.</b> Resume when both are back, or later from Home → Active."));
});
