/** Round 44: Tygem clocks after a loss on time (0:00, no periods) and periods left in byo-yomi — games against people
 *  (fixed in round 31, kept here for the blitz case that was seen) and games against the AI (fixed now). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Clock, HumanGame } from "../src/tygem_play";
import { AIGame, type AIOwner } from "../src/tygem_ai";

const nowS = () => Date.now() / 1000;

test("Tygem game against a person, blitz (1 min + 3×20 s): after a loss on time the loser shows 0:00, the winner as it stood", () => {
  const black = new Clock(60, 20, 3), white = new Clock(60, 20, 3);
  black.start = nowS() - 75;                                         // black thought past the main time: in byo-yomi
  const fake: any = { phase: "play", halted: false, clocks: { black, white }, toMove: () => "black" };
  const during = HumanGame.prototype.clockMsg.call(fake);
  assert.equal(during.black.byo, true, "in byo-yomi: the page shows the periods left");
  assert.equal(during.black.periods, 2, "3 periods, the first one running: 2 after it (the page shows ×3)");
  assert.ok(during.black.main > 4 && during.black.main <= 5.5);
  // Tygem says W+Time: the clocks are frozen, black (the loser) at 0:00 — not the 1:00 it had when the turn began
  white.freeze(); black.freeze(true);
  const after = HumanGame.prototype.clockMsg.call({ ...fake, phase: "finished" });
  assert.deepEqual(after.black, { main: 0, periods: 0, period_time: 20, out: true });
  assert.equal(after.white.main, 60);
  assert.equal(after.to_move, null);
});

function aiGame(timeKey = "5m") {
  const owner = { name: "tygem", hub: { platform: { log: { info() {} } } }, pushGame: async () => {} } as unknown as AIOwner;
  const a = new AIGame(owner, "ai1", 9, 10, "black", timeKey);
  a.phase = "play"; a.moves = [[2, 2], [6, 6]];
  (a as any).report = async () => {}; (a as any).close = async () => {};
  return a;
}

test("Tygem AI game: in byo-yomi the clock is marked so the periods left show", () => {
  const a = aiGame();
  assert.deepEqual(a.clock().black, { main: 300, periods: 3, period_time: 30 }, "main time: '5:00 +3×0:30'");
  a.mainLeft = 0; a.periodsLeft = 2;
  assert.deepEqual(a.clock().black, { main: 30, periods: 1, period_time: 30, byo: true }, "byo-yomi: '0:30 ×2'");
});

test("Tygem AI game: after a loss on time my clock shows 0:00 (it showed the main time it had when the turn began)", async () => {
  const a = aiGame();
  a.turnStart = nowS() - 400;                                         // past the main time and every period
  await a.finish(a.ai, "time");
  assert.deepEqual(a.clock().black, { main: 0, periods: 0, period_time: 30, out: true });
  assert.equal(a.clock().to_move, null);
  // resigning during my turn: the clock as it stood
  const b = aiGame();
  b.turnStart = nowS() - 100;
  await b.finish(b.ai, "resignation");
  const c = b.clock().black;
  assert.ok(c.main > 199 && c.main <= 201 && c.periods === 3 && !c.out);
});
