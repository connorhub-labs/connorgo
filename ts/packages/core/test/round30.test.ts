/** Round 30: PlayOK — a resignation before any move is a game with a result (fresh table and rematch); Rematch takes our
 *  seat again when PlayOK has freed it and says where it stands; a rematch's start is recognised even when its clock
 *  comes before PlayOK's game-on flag, so its first move can be played; the page follows into the rematch. */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { PlayOK, pokEndLine, pokTable } from "../src/playok";
import { StorageGameLog } from "../src/gamelog";
import { fakePlatform, fakeClient, until } from "./fake";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => { for (const s of stops.splice(0)) await s().catch(() => {}); });
const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");

/** our 9x9 table #113, seat #1 (black), guest_x at seat #2 */
async function atTable() {
  const f = fakePlatform([(r) => r.url.endsWith("/en/go/") ? { text: "<script>window.ge = 1;\nwindow.ap = 2;</script>" }
    : r.url.includes("login.phtml?js=1") ? { text: '{ "ksession": "s3ss" }' } : undefined]);
  const hub = new Hub(f.platform);
  hub.gamelog = await StorageGameLog.open(f.platform.storage, f.platform.log);
  await hub.store.saveCred("playok", "aoeui1", "secret");
  const a = new PlayOK(hub);
  a.openWaitMs = 300; a.startGapMs = 0; a.reinviteGapS = 0;
  hub.adapters.set("playok", a);
  const pg = fakeClient();
  hub.clients.add(pg);
  await a.start();
  stops.push(() => a.stop());
  await until(() => f.sockets.length === 1 && a.connected);
  const ws = f.sockets[0];
  ws.push({ i: [18, 0, 0], s: ["aoeui1", "en", "", "go"] });
  await until(() => a.status().signed_in === true);
  const opening = a.act("create_seek", { size: 9, main_time: 900, byo_minutes: 5, rated: false });
  await until(() => ws.sent.some((m: any) => m.i[0] === 71));
  ws.push({ i: [73, 113, 0, 0, 0], s: ["15+5m, 9, x", "", ""] });
  await opening;
  ws.push({ i: [88, 113, 4, 4, 0] });
  await until(() => a.my?.seat === 0);
  ws.push({ i: [70, 113, 0, 1, 1], s: ["15+5m, 9, x", "aoeui1", "guest_x"] });
  return { f, hub, a, ws, pg };
}
const RUNNING = (turn: number) => [90, 113, 15, turn, 8, 3, 1, 1, 1500, -1, 7, -1, -1, 6, 0, 5, 0, 0, 2, 1, 2, 0, 300, 0, 300];
const count = (ws: any, op: number) => ws.sent.filter((m: any) => m.i[0] === op && m.i[1] === 113).length;

/** game 1 with one move, won by white on points; PlayOK frees our seat afterwards if `freed` */
async function firstGame(a: PlayOK, ws: any, freed = false) {
  ws.push({ i: [88, 113, 12, 9, 0] });
  await until(() => a.my?.started === true);
  const id1 = a.normMine().id;
  ws.push({ i: [92, 113, (2 * 19 + 2) << 2] });
  ws.push({ i: [90, 113, 2, -1, 1, 0] });
  ws.push({ i: [88, 113, 4, 4, 0] });
  ws.push({ i: [95, 113], s: ["go", "(;GM[1]SZ[9]KM[5.5]RE[W+5.5];B[cc])"] });
  await until(() => a.normMine().phase === "finished" && a.normMine().outcome === "W+5.5");
  if (freed) {
    ws.push({ i: [70, 113, 0, 1, 1], s: ["15+5m, 9, x", "", "guest_x"] });     // '#1' empty
    ws.push({ i: [88, 113, 0, 4, -1] });
    await until(() => a.my?.seat === -1);
  }
  return id1;
}

test("PlayOK's end lines: who won and how", () => {
  assert.deepEqual(pokEndLine("player #1 resigns\nplayer #2 wins"), { winnerSeat: 1, how: "resignation" });
  assert.deepEqual(pokEndLine("player #2 resigns"), { winnerSeat: 0, how: "resignation" });
  assert.deepEqual(pokEndLine("player #1 wins on time"), { winnerSeat: 0, how: "time" });
  assert.equal(pokEndLine("guest_x joins"), null);
});

test("PlayOK: resigning at move 0 on a fresh table is W+Resign, and it's in Completed", async () => {
  const { hub, a, ws } = await atTable();
  ws.push({ i: [88, 113, 12, 9, 0] });                              // both pressed start: the game is on
  await until(() => a.my?.started === true);
  const id = a.normMine().id;
  await a.act("resign", { game_id: id });
  assert.equal(count(ws, 93), 1);
  ws.push({ i: [81, 113], s: ["+ player #1 resigns"] });
  ws.push({ i: [81, 113], s: ["+ player #2 wins"] });
  ws.push({ i: [90, 113, 2, -1, 1, 0] });
  ws.push({ i: [88, 113, 4, 4, 0] });
  await until(() => a.normMine().phase === "finished");
  const g = a.normMine();
  assert.deepEqual([g.moves.length, g.winner, g.outcome, g.me], [0, "white", "W+Resign", "black"]);
  await (hub.gamelog as any).flush();
  const rows = (await hub.gamelog.history()).filter((r: any) => r.server === "playok");
  assert.deepEqual(rows.map((r: any) => [r.id, r.outcome, r.color, r.result]), [[id, "W+Resign", "black", "lost"]]);
});

test("PlayOK: the end line after the final state still gives the result; a table that closed with no word stays no-result", async () => {
  const { a, ws } = await atTable();
  ws.push({ i: [88, 113, 12, 9, 0] });
  await until(() => a.my?.started === true);
  ws.push({ i: [90, 113, 2, -1, 0, 0] });
  ws.push({ i: [88, 113, 4, 4, 0] });
  await until(() => a.normMine().phase === "finished");
  assert.equal(a.normMine().outcome, "The table closed before the game started");
  ws.push({ i: [81, 113], s: ["+ player #2 resigns"] });
  await until(() => a.normMine().outcome === "B+Resign");
});

test("PlayOK: resigning at move 0 in a rematch is its own game with a result, in Completed next to the first", async () => {
  const { hub, a, ws } = await atTable();
  const id1 = await firstGame(a, ws);
  await a.act("rematch", { game_id: id1 });
  ws.push({ i: [88, 113, 12, 9, 0] });
  await until(() => a.normMine().id !== id1 && a.normMine().phase === "play");
  const id2 = a.normMine().id;
  assert.equal(pokTable(id2), 113);
  ws.push({ i: [81, 113], s: ["+ player #1 resigns"] });
  ws.push({ i: [81, 113], s: ["+ player #2 wins"] });
  ws.push({ i: [90, 113, 2, -1, 1, 0] });
  ws.push({ i: [88, 113, 4, 4, 0] });
  await until(() => a.normMine().phase === "finished");
  assert.deepEqual([a.normMine().moves.length, a.normMine().outcome], [0, "W+Resign"]);
  await (hub.gamelog as any).flush();
  const rows = (await hub.gamelog.history()).filter((r: any) => r.server === "playok");
  assert.deepEqual(rows.map((r: any) => [r.id, r.outcome]).sort(), [[id1, "W+5.5"], [id2, "W+Resign"]].sort());
});

test("PlayOK: Rematch after PlayOK freed our seat sits down again, presses start, says so, and the new game starts", async () => {
  const { a, ws, pg } = await atTable();
  const id1 = await firstGame(a, ws, true);
  assert.match(a.normMine().finish_note, /PlayOK freed your seat/, "the finished game says the seat is gone");
  assert.equal(a.normMine().caps.rematch, true);
  const sits = count(ws, 83);
  const r: any = await a.act("rematch", { game_id: id1 });
  assert.match(r.note, /presses start too, within its countdown/);
  assert.equal(count(ws, 83), sits + 1, "it sits down again");
  assert.deepEqual((ws.sent.filter((m: any) => m.i[0] === 83).at(-1) as any).i, [83, 113, 0], "in our seat");
  assert.equal(a.normMine().rematch, "seating");
  assert.match(a.normMine().finish_note, /taking your seat again/);
  assert.equal(a.normMine().caps.rematch, false, "no second Rematch while this one is on its way");
  assert.ok(pg.got.some((e: any) => e.ev === "game" && e.game.rematch === "seating"), "the page hears at once");
  ws.push({ i: [70, 113, 0, 1, 1], s: ["15+5m, 9, x", "aoeui1", "guest_x"] });
  const starts = count(ws, 85);
  ws.push({ i: [88, 113, 4, 8, 0] });                                // seated; the table waits for start
  await until(() => count(ws, 85) === starts + 1);
  assert.equal(a.normMine().rematch, "waiting");
  assert.match(a.normMine().finish_note, /Your opponent must press start too/);
  ws.push({ i: [88, 113, 12, 9, 0] });
  await until(() => a.normMine().id !== id1 && a.normMine().phase === "play");
  assert.equal(a.normMine().rematch, null);
  assert.equal(a.normMine().rematch_of, id1, "the page follows from the finished game to this one");
});

test("PlayOK: a Rematch that doesn't start says why (opponent's seat empty, then the wait runs out)", async () => {
  const { a, ws, pg } = await atTable();
  a.rematchWaitMs = 150;
  const id1 = await firstGame(a, ws);
  ws.push({ i: [70, 113, 0, 1, 1], s: ["15+5m, 9, x", "aoeui1", ""] });       // they left
  await until(() => /opponent's seat is empty/.test(a.normMine().finish_note ?? ""));
  await a.act("rematch", { game_id: id1 });
  assert.match(a.normMine().finish_note, /Waiting for your opponent to sit down again/);
  await until(() => a.normMine().rematch === "failed");
  assert.match(a.normMine().finish_note, /your opponent didn't press start in time/);
  assert.equal(a.normMine().caps.rematch, true, "Rematch can be pressed again");
  assert.ok(pg.got.some((e: any) => e.ev === "notice" && /Rematch didn't start/.test(e.text)));
});

test("PlayOK: a rematch whose clock comes before the game-on flag is recognised, and its first move can be played", async () => {
  const { a, ws, pg } = await atTable();
  const id1 = await firstGame(a, ws);
  await a.act("rematch", { game_id: id1 });
  ws.push({ i: RUNNING(0) });                                        // the new game's clock first (black to play)…
  await until(() => a.normMine().id !== id1);
  const id2 = a.normMine().id;
  let g = a.normMine();
  assert.deepEqual([g.phase, g.me, g.clock.to_move, g.moves.length, g.chat.length], ["play", "black", "black", 0, 0]);
  ws.push({ i: [88, 113, 12, 9, 0] });                               // …then the flag: the same game, its state kept
  await new Promise((r) => setTimeout(r, 30));
  g = a.normMine();
  assert.deepEqual([g.id, g.phase, g.clock.to_move], [id2, "play", "black"]);
  await a.act("move", { game_id: id2, x: 4, y: 4 });
  assert.deepEqual((ws.sent.at(-1) as any).i.slice(0, 4), [92, 113, 0, 4 + 19 * 4]);
  ws.push({ i: [92, 113, (4 * 19 + 4) << 2] });
  await until(() => a.normMine().moves.length === 1);
  assert.deepEqual(a.normMine().moves, [[4, 4]]);
  assert.ok(pg.got.some((e: any) => e.ev === "move" && e.game_id === id2));
});

test("the page: follows into the rematch, and shows the finished game's note", () => {
  const p = page();
  assert.ok(p.includes('m.game.rematch_of!=null && S.game && !S.game.archived && S.game.server===m.server && S.game.id==m.game.rematch_of'));
  assert.ok(p.includes('(g.finish_note&&!g.archived?`<div class="sub">${esc(tr(g.finish_note))}</div>`:"")'));
});
