/** Round 21: one result form on every server ("W+Resign", "B+Time", "W+7.5", as KGS and IGS give it), and no
 *  "Clock paused. Either player can resume it." on correspondence games whose server has no pause (DGS), or whose
 *  server stopped the clock by itself (OGS weekends, vacations). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { resultCode } from "../src/sgf";
import { DGS, finishedRows } from "../src/dgs";
import { OGS } from "../src/ogs";
import { PlayGo } from "../src/playgo";
import { type Json } from "../src/util";
import { fakePlatform, fakeClient } from "./fake";

const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");

test("resultCode: every server's words become KGS/IGS's form; no winner or other words stay as they are", () => {
  const cases: [Json, string, string][] = [
    ["white", "resignation", "W+Resign"],      // Fox, Tygem, Little Golem before
    ["black", "R", "B+Resign"],                // DGS's code without its side
    [null, "W+R", "W+Resign"],                 // DGS's score as it comes
    [null, "B+T", "B+Time"],
    [null, "W+F", "W+Forfeit"],
    ["white", "resign", "W+Resign"],           // PlayGo's winReason
    ["black", "time", "B+Time"],
    ["black", "timeout", "B+Time"],
    ["white", "7.5 points", "W+7.5"],          // Fox, Tygem, PlayGo counts
    ["black", "12.5", "B+12.5"],
    ["white", "W+Resign", "W+Resign"],         // already in that form
    ["black", "B+12.5", "B+12.5"],
    [null, "draw (agreed)", "draw (agreed)"],  // no winner: as it was
    [null, "0", "0"],
    [null, "VOID", "VOID"],
    ["white", "by disconnection (Fox)", "by disconnection (Fox)"],
    ["black", "", ""],
  ];
  for (const [w, o, want] of cases) assert.equal(resultCode(w, o), want, `${w} ${o}`);
});

function dgsGame(score: string, status = "FINISHED") {
  const d = new DGS(new Hub(fakePlatform([]).platform));
  (d as any).games.set(5, { root: {}, moves: [], chat: [],
    info: { id: 5, status, score, move_color: "W", my_id: 1, size: 9, black_user: { id: 1, handle: "chris" }, white_user: { id: 2, handle: "aoeui1" },
            black_gameinfo: { remtime: "5d 3h" }, white_gameinfo: { remtime: "7d" } } });
  return d;
}

test("DGS: results read W+Resign / B+Time / W+12.5 (the game and the finished list), and the clock isn't 'paused'", () => {
  assert.equal(dgsGame("W+R").norm(5).outcome, "W+Resign");
  assert.equal(dgsGame("W+R").norm(5).winner, "white");
  assert.equal(dgsGame("B+T").norm(5).outcome, "B+Time");
  assert.equal(dgsGame("W+12.5").norm(5).outcome, "W+12.5");
  const rows = finishedRows([{ id: 9, score: "W+R", size: 9, black_user: { id: 1, handle: "chris" }, white_user: { id: 2, handle: "x" } }], 1);
  assert.equal(rows[0].outcome, "W+Resign");
  assert.equal(rows[0].result, "lost");
  // a game going on: DGS's time left is the clock text, and nothing says "paused"
  const c = dgsGame("", "PLAY").norm(5).clock;
  assert.equal(c.paused, false);
  assert.equal(c.pause_text, undefined);
  assert.deepEqual([c.to_move, c.black.text, c.white.text], ["white", "5d 3h", "7d"]);
});

test("OGS correspondence: a weekend or vacation stop says so (no Resume); a player's pause stays 'either player can resume'", () => {
  const o = new OGS(new Hub(fakePlatform([]).platform));
  const base = { current_player: 1, black_player_id: 1, white_player_id: 2, black_time: { thinking_time: 86400 }, white_time: { thinking_time: 86400 } };
  const weekend = o.normClock({ ...base, pause: { paused: true, pause_control: { weekend: true } } });
  assert.deepEqual([weekend.paused, weekend.pause_text], [true, "Weekend: OGS stops this game's clocks until Monday"]);
  const vac = o.normClock({ ...base, pause: { paused: true, pause_control: { "vacation-2": true } } });
  assert.equal(vac.pause_text, "On vacation: OGS has paused the clocks");
  const player = o.normClock({ ...base, pause: { paused: true, pause_control: { paused: { pausing_player_id: 2, pauses_left: 4 } } } });
  assert.deepEqual([player.paused, player.pause_text], [true, undefined]);
  const running = o.normClock({ ...base, pause: { paused: false, pause_control: {} } });
  assert.deepEqual([running.paused, running.pause_text], [false, undefined]);
});

test("the page: a server's own pause shows its reason and no Resume button; SGF RE has F for a forfeit", () => {
  const p = page();
  assert.ok(p.includes("if(caps.pause && !(g.undo&&g.undo.state===\"asked\") && !(g.clock&&g.clock.pause_text))"));
  assert.ok(p.includes("o.includes(\"forfeit\")?\"F\""));
});

test("PlayGo: our resign with a record that gives only the winner reads W+Resign (it was empty)", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const p = new PlayGo(hub);
  p.connected = true; p.user = { id: "u1", username: "test" };
  p.pause = async () => {};
  (p as any).ws = { send: () => {} };
  (p as any).rest = async (_m: string, path: string) => {
    if (path === "/games/g1") return { ok: true, game: { gameId: "g1", gameEnded: true, winnerColor: "white" } };
    throw new Error("not here");
  };
  hub.clients.add(fakeClient());
  await p.onMessage({ type: "joined", gameId: "g1", size: 9, color: 1, moves: [{ x: 4, y: 4, color: 1 }], turn: 0,
                      players: { black: { username: "test" }, white: { username: "aoeui1" } } });
  await p.act("resign", { game_id: "g1" });
  for (let i = 0; i < 200 && p.norm("g1").phase !== "finished"; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual([p.norm("g1").phase, p.norm("g1").winner, p.norm("g1").outcome], ["finished", "white", "W+Resign"]);
  // their resign (gameEnd with PlayGo's reason) and a count read the same way
  await p.onMessage({ type: "joined", gameId: "g2", size: 9, color: 2, moves: [], players: { black: { username: "aoeui1" }, white: { username: "test" } } });
  await p.onMessage({ type: "gameEnd", gameId: "g2", winnerColor: "white", winReason: "resign" });
  assert.equal(p.norm("g2").outcome, "W+Resign");
  await p.onMessage({ type: "joined", gameId: "g3", size: 9, color: 2, moves: [], players: { black: { username: "aoeui1" }, white: { username: "test" } } });
  await p.onMessage({ type: "gameEnd", gameId: "g3", winnerColor: "black", winReason: "score", score: 7.5 });
  assert.equal(p.norm("g3").outcome, "B+7.5");
});
