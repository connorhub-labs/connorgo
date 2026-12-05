/** Round 22: KGS, OGS and PlayOK give results in the same form as the other servers ("W+Resign", "B+Time", "W+12.5");
 *  a cancelled OGS game keeps its word and has no winner. (Little Golem's vacation and resign button: round20.test.ts.) */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { OGS } from "../src/ogs";
import { pokResult } from "../src/playok";
import { fakePlatform, fakeClient } from "./fake";

function ogs() {
  const hub = new Hub(fakePlatform([]).platform);
  const o = new OGS(hub);
  o.user = { id: 7, username: "chris", ranking: 25 };
  (o as any).send = async () => null;
  hub.clients.add(fakeClient());
  return o;
}
const GD = { game_id: 9, phase: "finished", width: 9, height: 9, removed: "", time_control: {}, moves: [[2, 2, 100]],
             players: { black: { id: 42, username: "web" }, white: { id: 7, username: "chris" } } };

test("OGS: results read W+Resign / B+Time / W+12.5; a cancelled game stays 'Cancellation' with no winner", async () => {
  const o = ogs();
  for (const [outcome, winner, want] of [["Resignation", 7, "W+Resign"], ["Timeout", 42, "B+Time"], ["12.5 points", 7, "W+12.5"],
                                         ["Cancellation", 7, "Cancellation"]] as const) {
    await o.onMessage(["game/9/gamedata", { ...GD, outcome, winner }]);
    assert.equal(o.norm(9).outcome, want, outcome);
  }
  assert.equal(o.norm(9).winner, null, "cancelled: no winner");
  // a game still going has no result yet
  await o.onMessage(["game/9/gamedata", { ...GD, phase: "play", outcome: "" }]);
  assert.equal(o.norm(9).outcome, "");
});

test("OGS Completed list: the same form, from our colour and whether we lost", async () => {
  const o = ogs();
  (o as any).rest = async () => ({ results: [
    { id: 1, players: { black: { id: 7, username: "chris" }, white: { id: 3, username: "x" } }, black_lost: true, white_lost: false, outcome: "Resignation", width: 9, height: 9 },
    { id: 2, players: { black: { id: 3, username: "x" }, white: { id: 7, username: "chris" } }, black_lost: true, white_lost: false, outcome: "3.5 points", width: 9, height: 9 },
    { id: 3, players: { black: { id: 7, username: "chris" }, white: { id: 3, username: "x" } }, black_lost: false, white_lost: true, outcome: "Cancellation", width: 9, height: 9 },
  ] });
  const h = await o.history();
  assert.deepEqual(h.map((r: any) => r.outcome), ["W+Resign", "W+3.5", "Cancellation"]);
});

test("PlayOK: its RE codes come out in the same form", () => {
  assert.deepEqual(pokResult("B+Forfeit"), { winner: "black", outcome: "B+Forfeit" });
  assert.deepEqual(pokResult("W+R"), { winner: "white", outcome: "W+Resign" });
});
