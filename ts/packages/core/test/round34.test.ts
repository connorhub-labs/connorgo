/** Round 34: IGS overtime on the clock, IGS clocks kept at the end (the loser on time at 0:00), "You accepted" on the
 *  scoring screen (IGS, OGS), and IGS's reverse komi in plain words. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { IGS } from "../src/igs";
import { OGS } from "../src/ogs";
import { fakePlatform, fakeClient } from "./fake";

const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");
const ticks = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function igsGame(byoMin = 10) {
  const hub = new Hub(fakePlatform([]).platform);
  const g = new IGS(hub);
  g.user = { id: "chris", username: "chris" }; g.guest = false; g.connected = true;
  const sent: string[] = [];
  (g as any).cmd = async (text: string) => { sent.push(text); return []; };
  (g as any).info.set(12, { id: 12, size: 19, byo: byoMin, komi: -5.5, handicap: 0, brank: "12k", wrank: "7k" });
  const pg = fakeClient();
  hub.clients.add(pg);
  return { g, sent, pg };
}

test("IGS: a clock in the main time carries the overtime (10 min, 25 stones), so it doesn't sit at 0:00 when the main time runs out", async () => {
  const { g } = igsGame();
  await g.onLine("15 Game 12 I: opp (0 37 -1) vs chris (0 0 -1)");
  await g.onLine("15   0(B): Q16");
  const c = g.clock(12);
  assert.deepEqual(c.white, { main: 37, periods: 1, period_time: 600, moves_left: null, stones: 25 });
  assert.deepEqual(c.black, { main: 0, periods: 1, period_time: 600, moves_left: null, stones: 25 }, "(the page shows 10:00 (25 stones))");
  await g.onLine("15 Game 12 I: opp (0 582 23) vs chris (0 571 24)");   // in overtime: time left in it, stones left
  assert.deepEqual(g.clock(12).white, { main: 582, periods: 0, period_time: 600, moves_left: 23 });
  // the overtime unknown (no game-list line yet): as before
  const other = igsGame(0);
  await other.g.onLine("15 Game 12 I: opp (0 37 -1) vs chris (0 50 -1)");
  assert.deepEqual(other.g.clock(12).white, { main: 37, periods: 0, period_time: 0, moves_left: null });
});

test("IGS: the clocks stay as they were at the end; the loser on time shows 0:00", async () => {
  const { g } = igsGame();
  await g.onLine("15 Game 12 I: opp (0 53 -1) vs chris (0 400 -1)");
  await g.onLine("15   0(B): Q16");                                    // white (opp) to move, 53 s of main time
  await g.onLine("9 opp has run out of time.");
  await ticks();
  const n = g.norm(12);
  assert.equal(n.outcome, "B+Time");
  assert.deepEqual(n.clock.white, { main: 0, periods: 0, period_time: 600, moves_left: null, out: true });
  assert.equal(n.clock.black.main, 400);
  assert.deepEqual([n.clock.to_move, n.clock.last_move], [null, null], "nothing counts down any more");
  await g.onLine("15 Game 12 I: opp (0 53 -1) vs chris (0 400 -1)");   // (a late header doesn't change it)
  assert.equal(g.clock(12).white.out, true);
});

test("IGS: after Accept the scoring screen says so until a stone changes (then IGS wants it again)", async () => {
  const { g, sent } = igsGame();
  await g.onLine("15 Game 12 I: opp (0 300 -1) vs chris (0 300 -1)");
  await g.onLine("15   0(B): Q16");
  await g.onLine("9 You can check your score with the score command, type 'done' when finished.");
  assert.equal(g.norm(12).phase, "stone removal");
  assert.equal(g.norm(12).accepted, undefined);
  await g.act("accept_score", { game_id: 12 });
  assert.equal(sent.at(-1), "done");
  assert.equal(g.norm(12).accepted, true);
  await g.onLine("49 Game 12 opp is removing @ Q16");
  assert.equal(g.norm(12).accepted, undefined, "a stone changed: accept again");
});

test("IGS: reverse komi in plain words", async () => {
  const { g } = igsGame();
  await g.onLine("15 Game 12 I: opp (0 300 -1) vs chris (0 300 -1)");
  (g as any).noteTerms(12);
  assert.equal(g.norm(12).chat[0].text, "IGS set reverse komi: Black gets 5.5 points (12k vs 7k)");
});

test("OGS: after Accept the scoring screen says so until the marks change, or a new scoring round begins", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const o = new OGS(hub);
  o.user = { id: 1, username: "me" } as any;
  const sent: any[] = [];
  (o as any).send = async (ev: string, d: any) => { sent.push([ev, d]); };
  o.games.set(5, { game_id: 5, phase: "stone removal", removed: "aa", players: { black: { id: 1 }, white: { id: 2 } }, moves: [] });
  await o.act("accept_score", { game_id: 5 });
  assert.equal(sent[0][0], "game/removed_stones/accept");
  assert.equal(o.norm(5).accepted, true);
  o.games.get(5).removed = "aabb";
  assert.equal(o.norm(5).accepted, undefined, "the marks changed");
  o.games.get(5).removed = "aa";
  assert.equal(o.norm(5).accepted, true, "back to the marks accepted");
  o.games.get(5).phase = "play";
  assert.equal(o.norm(5).accepted, undefined, "not outside the scoring");
});

test("the page: overtime rolls in on the clock; 'Accepted ✓' and whose agreement it waits for; a changed set undoes it", () => {
  const p = page();
  assert.ok(p.includes("const roll=()=>{ main+=pt; periods--; if(t.stones) ml=t.stones; else inByo=!t.bank&&!t.moves_left; };"));
  assert.ok(p.includes("if(t.out) return [fmt(0),true];"));
  assert.ok(p.includes('${g.accepted?"Accepted ✓":"Accept score"}'));
  assert.ok(p.includes('trT("You accepted — waiting for {0}"'));
  assert.ok(p.includes("else if(S.game.accepted && JSON.stringify(m.removed)!==JSON.stringify(S.game.removed)) S.game.accepted=false;"));
});
