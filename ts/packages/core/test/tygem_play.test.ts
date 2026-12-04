import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Clock, countAskMin, decTime, encTime, estimateDead, fmtResult, Person, PlaySession, setClock, tygemCountScore, tygemHandicapPoints, type HumanGame, type PlayOwner } from "../src/tygem_play";
import { tygemRank } from "../src/tygem";
import { Board } from "../src/tygem_ai";
import { hex, utf8 } from "../src/bytes";
import type { Json } from "../src/util";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "tygem_play.json"), "utf8"));
let T = 5000;
setClock(() => T);

const person = (nick: string, geuk: number) => new Person(utf8(nick), geuk, nick, 0);

test("Tygem clock words, clocks and player blocks match Python", () => {
  const u = fx.units;
  for (const [s, p, byo, blk, w] of u.enc) assert.equal(encTime(s, p, byo, blk), w);
  for (const [w, want] of u.dec) assert.deepEqual(decTime(w), want);
  for (const [main, per, cnt, fis, used, left, stopped, m2, p2] of u.clock) {
    const c = new Clock(main, per, cnt, fis);
    c.start = 1000;
    assert.deepEqual(c.left(1000 + used), left, `${main} ${per} ${used}`);
    T = 1000 + used;
    assert.equal(c.stop(), stopped);
    assert.deepEqual([c.main, c.periods], [m2, p2]);
  }
  T = 5000;
  assert.equal(hex(person("alice", 20).block()), u.person);
});

async function twoSessions() {
  const log: Json[] = [];
  const sides: Record<string, PlaySession> = {};
  const queue: [string, number, Uint8Array][] = [];
  const held = new Set<string>();
  const owner = (): PlayOwner => ({
    hub: { gamelog: { writeActions() {} }, platform: { log: { info() {}, error() {} } },
           broadcast: async (m: Json) => { if (m.ev === "notice") log.push(["notice", m.text]); } } as any,
    name: "tygem", readCred: async () => ["x", "y"], setAccount() {}, seeksMsg: () => ({ ev: "seeks" }),
    refreshOverview: async () => {}, normHuman: () => ({}), notice: async (text) => { log.push(["notice", text]); },
  });
  const make = (name: string, geuk: number) => {
    const s = new PlaySession(owner());
    s.me = person(name, geuk);
    s.ws = {} as any;
    s.checkBothDelayMs = 100;
    s.timeEverySecond = false;      // (real-time TIME packets would land anywhere in the recorded log; tested on its own)
    s.send =async (cmd: number, body: Uint8Array = new Uint8Array()) => { log.push([name, cmd, hex(body)]); queue.push([name, cmd, body.slice()]); };
    sides[name] = s;
    return s;
  };
  const A = make("alice", 20), B = make("bob", 18);
  for (const [s, nick, geuk] of [[A, "bob", 18], [B, "alice", 20]] as [PlaySession, string, number][])
    s.users.set(nick, { nick, name: nick, geuk, rank: tygemRank(geuk), win: 3, lose: 4, pos: 0, platform: 0, person: person(nick, geuk) });

  const pkt = (cmd: number, body: Uint8Array) => {
    const p = new Uint8Array(4 + body.length);
    new DataView(p.buffer).setUint16(0, p.length); p[2] = 19; p[3] = cmd; p.set(body, 4);
    return p;
  };
  // the dead stones Tygem's server finds when asked to count (null: it never answers)
  const server: { dead: [number, number][] | null } = { dead: [] };
  const route = async (frm: string, cmd: number, body: Uint8Array) => {
    const other = frm === "alice" ? "bob" : "alice";
    if (held.has(`${frm}:${cmd}`)) return;
    if (cmd === 246) {
      if (!server.dead) return;
      const g = sides[frm].games.get((body[0] << 8) | body[1])!;
      await sides[frm].onPacket(247, pkt(247, countRsp(g.board, server.dead, body)));
    } else if (cmd === 54) await sides[frm].onPacket(55, pkt(55, Uint8Array.from([0, 77, 1, 0, 0, 0, 0, 0xa1])));
    else if (cmd === 56) {
      const j = new Uint8Array(37); j[1] = 77; j[2] = 1; j[36] = 0xb2;
      await sides[frm].onPacket(57, pkt(57, j));
      const w = new Uint8Array(8 + 15); w[1] = 77; w.set(sides[frm].me!.raw, 8);
      await sides[other].onPacket(103, pkt(103, w));
    } else if (cmd === 101 || cmd === 61 || cmd === 105) { /* nothing comes back */ }
    else if (cmd === 113) { await sides.alice.onPacket(113, pkt(113, body)); await sides.bob.onPacket(113, pkt(113, body)); }
    else await sides[other].onPacket(cmd, pkt(cmd, body));
  };
  const settle = async (ms = 300) => {
    const end = Date.now() + ms;
    for (;;) {
      while (queue.length) await route(...queue.shift()!);
      if (Date.now() > end) return;
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { log, A, B, held, settle, server };
}

/** A PK_COUNTING_RSP body as Tygem's server sends it, for these dead stones (a dead stone counts once). */
function countRsp(board: Board, dead: [number, number][], req: Uint8Array): Uint8Array {
  const s = board.score(dead, 0, false);
  const out = new Uint8Array(28 + 361);
  const v = new DataView(out.buffer);
  out.set(req.slice(0, 2), 0); out[2] = 0; out[4] = 2; out[5] = board.n;
  v.setInt16(12, s.white_terr); v.setInt16(14, s.black_terr); v.setInt16(16, s.black_pris); v.setInt16(18, s.white_pris);
  out.set(req.slice(8, 12), 24);
  for (const [x, y] of dead) out[28 + 19 * x + y] = board.b[y][x] === 1 ? 3 : 4;
  return out;
}

// The expected log came from the Python version (tools/make_fixtures.py). Its clock words and counting were then
// changed in the TypeScript version only (little-endian clock words, Tygem's server count, no clock before the first
// move): the "game" entries were
// re-recorded from this test after checking that only those bytes changed. Regenerate from Python once it has them.
test("a whole game between two Tygem sessions (challenge, room, settings, moves, passes, counting) sends what Python sends", async () => {
  const { log, A, B, held, settle, server } = await twoSessions();
  server.dead = [[6, 6]];
  const step = (w: string) => log.push(["step", w]);

  step("challenge");
  await A.challenge("bob", { size: 9, time: "blitz", color: "black", ranked: true });
  await settle();
  step("seeks bob");
  log.push(["seeks", B.seeks()]);
  await B.answer("alice", true);
  await settle(1500);
  log.push(["offers", [...B.offers.keys()].sort()]);
  step("accept settings");
  await B.answerOffer("alice", true);
  await settle();
  const ga = A.games.get(77) as HumanGame, gb = B.games.get(77) as HumanGame;
  log.push(["games", ga.me, gb.me, ga.n, gb.n, ga.host, gb.host, ga.m.time, ga.m.sec, ga.m.seccnt, ga.komi]);
  const plays: [string, number, number, number][] = [["alice", 2, 2, 3], ["bob", 6, 6, 7], ["alice", 2, 6, 12], ["bob", 6, 2, 1], ["alice", 4, 4, 4]];
  for (const [who, x, y, dt] of plays) {
    T += dt;
    await (who === "alice" ? ga : gb).play(x, y);
    await settle(100);
  }
  for (const g of [ga, gb]) log.push(["state", g.me, g.moves.map((m) => [...m]), g.board.b.map((r) => [...r]), g.clocks.black.left(), g.clocks.white.left()]);
  try { await ga.play(5, 5); } catch (e) { log.push(["err", (e as Error).message]); }
  step("passes");
  T += 2; await gb.play(-1, -1); await settle(100);
  T += 2; await ga.play(-1, -1); await settle(200);
  log.push(["phase", ga.phase, gb.phase]);
  step("count");
  // Tygem's count came with the dead stone already marked on both sides
  log.push(["marked", ga.removedSorted(), gb.removedSorted(), ga.score, gb.score]);
  await ga.acceptScore();
  await settle(100);
  held.add("bob:123"); held.add("bob:131");
  await gb.acceptScore();
  await settle(400);
  held.clear();
  await settle(200);
  for (const g of [ga, gb]) log.push(["end", g.me, g.phase, g.winner, g.outcome, g.score, g.removedSorted()]);
  ga.stopWatch(); gb.stopWatch();

  const want = fx.game;
  for (let i = 0; i < Math.max(log.length, want.length); i++) assert.deepEqual(log[i], want[i], `entry ${i}`);
});

test("Tygem undo: the WIT line and later moves take the next gibo numbers, and both sides keep the same board", async (tc) => {
  const { log, A, B, settle } = await twoSessions();
  await A.challenge("bob", { size: 9, time: "blitz", color: "black", ranked: true });
  await settle();
  await B.answer("alice", true); await settle(1500);
  await B.answerOffer("alice", true); await settle();
  const ga = A.games.get(77) as HumanGame, gb = B.games.get(77) as HumanGame;
  tc.after(() => { ga.stopWatch(); gb.stopWatch(); });
  // ConnorGo hosts with undo off ("Undo impossible"): no undo then
  await assert.rejects(gb.requestUndo(), /undo off/);
  ga.undoAllowed = gb.undoAllowed = true;     // as in a game set up with undo allowed
  for (const [g, x, y] of [[ga, 2, 2], [gb, 6, 6], [ga, 2, 6], [gb, 6, 2]] as [HumanGame, number, number][]) { await g.play(x, y); await settle(100); }
  assert.equal(ga.seq, 5); assert.equal(gb.seq, 5);
  // bob takes back his move 4 on alice's turn; alice allows it
  await gb.requestUndo(); await settle(100);
  await ga.answerUndo(true); await settle(300);
  assert.deepEqual(ga.moves.length, 3); assert.deepEqual(gb.moves.length, 3);
  const wit = log.filter((e) => e[0] === "alice" && e[1] === 104).map((e) => Buffer.from(String(e[2]).slice(24), "hex").toString().replace(/\0+$/, ""));
  assert.deepEqual(wit, ["WIT 0 6 2 \n"]);
  assert.equal(ga.seq, 6); assert.equal(gb.seq, 6);
  // bob plays again: gibo line 7, which alice takes as move 4
  await gb.play(5, 5); await settle(200);
  const last = log.filter((e) => e[0] === "bob" && e[1] === 124).pop()!;
  assert.equal(String(last[2]).slice(-8), "00030007");
  assert.deepEqual(ga.moves.map((m) => [...m]), [[2, 2], [6, 6], [2, 6], [5, 5]]);
  assert.deepEqual(gb.moves.map((m) => [...m]), ga.moves.map((m) => [...m]));
  ga.stopWatch(); gb.stopWatch();
});

/** Start a 9×9 game between alice (Black, host) and bob, then put this position on both boards. */
async function gameWith(position: string[], dead: [number, number][] | null, tc?: { after(fn: () => void): void }) {
  const t = await twoSessions();
  t.server.dead = dead;
  for (const s of [t.A, t.B]) { s.countWaitMs = 150; s.agreeWaitMs = 400; }
  await t.A.challenge("bob", { size: 9, time: "live_fast", color: "black", ranked: false });
  await t.settle();
  await t.B.answer("alice", true); await t.settle(1500);
  await t.B.answerOffer("alice", true); await t.settle();
  const ga = t.A.games.get(77) as HumanGame, gb = t.B.games.get(77) as HumanGame;
  for (const g of [ga, gb]) {
    g.board = new Board(9);
    position.forEach((row, y) => [...row].forEach((ch, x) => { g.board.b[y][x] = ch === "X" ? 1 : ch === "O" ? 2 : 0; }));
    for (let i = 0; i < 20; i++) g.moves.push([i % 9, 8]);    // enough moves for Tygem to count
  }
  tc?.after(() => { ga.stopWatch(); gb.stopWatch(); });   // even when an assertion fails
  return { ...t, ga, gb };
}
// the live test: Black wall on E, White wall on F, a lone White stone at B5 inside Black's side
const WALLS = ["....XO...", "....XO...", "....XO...", "....XO...", ".O..XO...", "....XO...", "....XO...", "....XO...", "....XO..."];
const B5: [number, number] = [1, 4];

test("Tygem counting: the server's count is shown with its dead stones marked, and it is what gets reported (B+2.5)", async (tc) => {
  const { log, ga, gb, settle } = await gameWith(WALLS, [B5], tc);
  assert.equal(ga.host, true);
  await ga.startCounting(); await gb.startCounting(); await settle(100);
  for (const g of [ga, gb]) {
    assert.deepEqual(g.removedSorted(), [B5], "B5 is marked dead before anyone taps");
    assert.equal(g.score.black, 36); assert.equal(g.score.white, 33.5);
    assert.equal(g.score.margin, 2.5);
    assert.equal(fmtResult(g.score), "B+2.5");
    assert.ok(g.agreeBy > 0);
  }
  // ConnorGo's own scoring of the same marks, Tygem's way, agrees
  assert.equal(fmtResult(ga.marksScore()), "B+2.5");
  // with B5 unmarked the count would be White's (the live test's W+33.5): ConnorGo won't accept that
  ga.toggleDead(1, 4);
  assert.equal(fmtResult(ga.marksScore()), "W+33.5");
  await assert.rejects(ga.acceptScore(), /aren't Tygem's count.*Tygem's count: B\+2\.5$/);
  assert.equal(log.some((e) => e[0] === "alice" && e[1] === 114), false);
  ga.toggleDead(1, 4);
  await gb.acceptScore(); await settle(100);
  await ga.acceptScore(); await settle(400);
  const done = log.filter((e) => e[1] === 114);
  assert.ok(done.length >= 1);
  for (const [, , h] of done) {
    const b = Buffer.from(String(h), "hex");
    assert.equal(b[20], 0, "Black wins");
    assert.equal(b.readUInt16BE(22), 25, "by 2.5");
  }
  ga.stopWatch(); gb.stopWatch();
});

test("Tygem counting: no result is ever sent without both players agreeing; not answering in time is a no", async (tc) => {
  const { log, ga, gb, settle } = await gameWith(WALLS, [B5], tc);
  await ga.startCounting(); await gb.startCounting(); await settle(100);
  await ga.acceptScore(); await settle(900);     // bob never answers; the agree time runs out
  assert.equal(log.some((e) => e[1] === 114), false, "no DONE from one side's yes");
  assert.equal(gb.phase, "play", "bob didn't answer in time: his side says no and play continues");
  const no = log.find((e) => e[0] === "bob" && e[1] === 123);
  assert.ok(no && Buffer.from(String(no[2]), "hex")[32] === 0, "bob's side answered no (CHILD_RESULT_RSP 0)");
  assert.equal(ga.phase, "play", "alice hears the no and goes back to play");
  assert.ok(log.some((e) => e[0] === "notice" && /didn't accept within 20 seconds/.test(String(e[1]))));
  ga.stopWatch(); gb.stopWatch();
});

test("Tygem counting: if the server's count doesn't come, ConnorGo marks its own guess and reports it only after Accept", async (tc) => {
  const { log, ga, gb, settle } = await gameWith(WALLS, null, tc);
  await ga.startCounting(); await gb.startCounting();
  await assert.rejects(ga.acceptScore(), /still counting/);
  await settle(300);
  assert.equal(ga.tygemCount, null);
  assert.deepEqual(ga.removedSorted(), [B5]);
  assert.ok(log.some((e) => e[0] === "notice" && /didn't send its count/.test(String(e[1]))));
  await ga.acceptScore(); await gb.acceptScore(); await settle(400);
  const done = log.filter((e) => e[1] === 114);
  assert.ok(done.length >= 1);
  assert.equal(Buffer.from(String(done[0][2]), "hex").readUInt16BE(22), 25);
  ga.stopWatch(); gb.stopWatch();
});

test("Tygem's dead-stone guess: a lone stone in the other side's area is dead, walls are alive", () => {
  const b = new Board(9);
  WALLS.forEach((row, y) => [...row].forEach((ch, x) => { b.b[y][x] = ch === "X" ? 1 : ch === "O" ? 2 : 0; }));
  assert.deepEqual(estimateDead(b), [B5]);
  assert.deepEqual(tygemCountScore(35, 27, 0, 1, { gongje: 65, dum: 0 }).margin, 2.5);
});

test("Tygem clock words go little-endian on the wire, as the Tygem client writes them", async (tc) => {
  const { log, ga, gb, settle } = await gameWith(Array(9).fill("........."), [], tc);
  // as on Tygem, no clock runs before the first move: Black's first move costs nothing
  T += 30; await ga.play(2, 2); await settle(100);
  let b = Buffer.from(String(log.filter((e) => e[0] === "alice" && e[1] === 125).pop()![2]), "hex");
  assert.deepEqual(decTime(b.readUInt32LE(4)).slice(0, 2), [300, 3], "the first move is untimed");
  T += 3; await gb.play(6, 6); await settle(100);
  T += 4; await ga.play(2, 6); await settle(100);
  b = Buffer.from(String(log.filter((e) => e[0] === "alice" && e[1] === 125).pop()![2]), "hex");
  const [s, p, , blk] = decTime(b.readUInt32LE(4));
  assert.deepEqual([s, p, blk], [296, 3, true], "alice's own word: 4:56 left, 3 periods, Black");
  // what bob shows for alice: 4:56, not "3h 0m"
  const [left] = gb.clocks.black.left();
  assert.ok(left <= 300 && left > 290, `bob sees alice's main time as ${left}`);
  // the words that ConnorGo used to show as "3h 0m": 5:00 + 3 periods for Black, little-endian
  gb.onTime(Buffer.from("03000540", "hex").readUInt32LE(0), Buffer.from("03000500", "hex").readUInt32LE(0));
  assert.equal(gb.clocks.black.main, 300);
});

test("ConnorGo never refuses a move because of its own clock (Tygem decides time losses)", async (tc) => {
  const { log, ga, gb, settle } = await gameWith(Array(9).fill("........."), [], tc);
  ga.moves.length = 0; gb.moves.length = 0;
  T += 1; await ga.play(2, 2); await settle(100);
  T += 1; await gb.play(6, 6); await settle(100);
  T += 3600;                      // ConnorGo's clock says alice's time is long gone
  await ga.play(2, 6);
  assert.equal(log.filter((e) => e[0] === "alice" && e[1] === 124).length, 2, "the move went to Tygem");
});

test("A Tygem challenge whose 7-second box ran out says so (not 'declined'), and it's over: a later yes doesn't start a game", async () => {
  const { log, A, settle } = await twoSessions();
  await A.challenge("bob", { size: 9, time: "live_fast", color: "black" });
  await settle();
  T += 7.5;
  const rsp = (r: number) => { const body = A.inviteBody(person("alice", 20), 10); body.set(person("bob", 18).block(), 28); body.set(person("alice", 20).block(), 0); body[57] = r; return body; };
  const pk = (body: Uint8Array) => { const p = new Uint8Array(4 + body.length); p[3] = 68; p.set(body, 4); return p; };
  await A.onPacket(68, pk(rsp(0)));
  assert.ok(log.some((e) => e[0] === "notice" && /didn't answer in time \(Tygem gives about 7 seconds\)/.test(String(e[1]))));
  assert.ok(!log.some((e) => e[0] === "notice" && /declined/.test(String(e[1]))));
  assert.equal(A.outgoing.size, 0);
  await A.onPacket(68, pk(rsp(1)));
  assert.ok(!log.some((e) => e[0] === "alice" && e[1] === 54), "no room for a challenge that's over");
  // a real No (quickly) still says declined
  await A.challenge("bob", { size: 9, time: "live_fast", color: "black" });
  T += 2;
  await A.onPacket(68, pk(rsp(0)));
  assert.ok(log.some((e) => e[0] === "notice" && /bob declined/.test(String(e[1]))));
});

/** GAME_WHO_EVENT_RSP for room 77: this player left (mode 1) or came in (0) */
function whoEvent(p: Person, left: boolean): Uint8Array {
  const body = new Uint8Array(9 + 15); body[1] = 77; body[8] = left ? 1 : 0; body.set(p.raw, 9);
  const d = new Uint8Array(4 + body.length); d[3] = 103; d.set(body, 4);
  return d;
}

test("Tygem halt: when the opponent's connection drops the clocks stop; when they're back and ask, the game goes on", async (tc) => {
  const { log, A, ga, gb, settle } = await gameWith(Array(9).fill("........."), [], tc);
  ga.moves.length = 0; gb.moves.length = 0;
  await ga.play(2, 2); await settle(100);
  await A.onPacket(103, whoEvent(person("bob", 18), true)); await settle(100);
  assert.equal(ga.halted, true);
  const stop = log.find((e) => e[0] === "alice" && e[1] === 129);
  assert.ok(stop && String(stop[2]).slice(4, 6) === "06", "alice tells the room the game is stopped (state 6)");
  await assert.rejects(gb.play(6, 6), /paused/);    // bob's side got the STOP too
  assert.ok(log.some((e) => e[0] === "notice" && /Tygem gives them 3 minutes/.test(String(e[1]))));
  // bob is back: his app asks to go on, alice answers with the clocks and both go on
  await A.onPacket(103, whoEvent(person("bob", 18), false));
  await gb["userInd"](240, 1); await settle(200);
  assert.equal(ga.halted, false); assert.equal(gb.halted, false);
  await gb.play(6, 6); await settle(100);
  assert.equal(ga.moves.length, 2);
});

test("Tygem halt: if the opponent doesn't come back in time, ConnorGo reports the win by disconnection", async (tc) => {
  const { log, A, ga, settle } = await gameWith(Array(9).fill("........."), [], tc);
  A.haltMs = 200;
  await A.onPacket(103, whoEvent(person("bob", 18), true)); await settle(500);
  const done = log.filter((e) => e[0] === "alice" && e[1] === 114).pop();
  assert.ok(done, "alice reported the result");
  assert.equal(Buffer.from(String(done![2]), "hex")[20], 5, "Black (alice) wins by the opponent's disconnection");
  assert.equal(ga.phase === "ending" || ga.phase === "finished", true);
});

test("Tygem rejoin: after our own drop ConnorGo goes back into the room, asks to go on, and the game continues", async (tc) => {
  const { log, A, B, ga, gb, settle } = await gameWith(Array(9).fill("........."), [], tc);
  B.restartDelayMs = 100;
  ga.moves.length = 0; gb.moves.length = 0;
  await ga.play(2, 2); await settle(100);
  // bob's connection drops: alice sees him leave, bob's game stands still
  await gb.markDropped();
  await A.onPacket(103, whoEvent(person("bob", 18), true)); await settle(100);
  assert.equal(gb.dropped, true);
  await assert.rejects(gb.play(6, 6), /Reconnecting/);
  // signed in again, the server says which room: bob goes back in (JOIN_REQ with the master-key flag)
  const info = new Uint8Array(4 + 4); info[3] = 32; info[5] = 77; info[6] = 1;
  await B.onPacket(32, info); await settle(600);
  const join = log.filter((e) => e[0] === "bob" && e[1] === 56).pop()!;
  assert.equal(String(join[2]).slice(0, 8), "004d0001", "room 77, bok 0, master key 1");
  assert.ok(log.some((e) => e[0] === "bob" && e[1] === 123 && String(e[2]).slice(66, 68) === "f0"), "bob asks to go on (CHILD_DAEKUK_RESTART)");
  assert.equal(ga.halted, false); assert.equal(gb.halted, false); assert.equal(gb.dropped, false);
  assert.ok(log.some((e) => e[0] === "notice" && /Back in your Tygem game/.test(String(e[1]))));
  await gb.play(6, 6); await settle(100);
  assert.equal(ga.moves.length, 2);
});

test("Tygem rejoin: after a drop ConnorGo keeps trying to sign in, then goes back into the room by itself", async (tc) => {
  const { log, B, gb, settle } = await gameWith(Array(9).fill("........."), [], tc);
  B.restartDelayMs = 50; B.reconnectDelayMs = 20;
  const me = B.me, ws = B.ws;
  B.ws = null; B.me = null;                 // the connection is gone
  await gb.markDropped();
  let tries = 0;
  B.ensure = async () => { if (++tries < 3) throw new Error("no network"); B.ws = ws; B.me = me; };
  await B.reconnect(); await settle(300);
  assert.equal(tries, 3);
  assert.ok(log.some((e) => e[0] === "bob" && e[1] === 56 && String(e[2]).startsWith("004d0001")), "rejoined room 77");
});

test("Tygem TIME every second through our own turn only, as the Tygem app sends it (capture 2026-12-04)", async (tc) => {
  const { log, A, B, ga, gb, settle } = await gameWith(Array(9).fill("........."), [], tc);
  A.timeEverySecond = B.timeEverySecond = true;
  ga.moves.length = 0; gb.moves.length = 0;
  const times = (who: string) => log.filter((e) => e[0] === who && e[1] === 125).length;
  // before the first move no clock runs: nothing
  await ga.clockTick(); await gb.clockTick();
  assert.equal(times("alice") + times("bob"), 0);
  T += 1; await ga.play(2, 2); await settle(100);
  const a0 = times("alice"), b0 = times("bob");
  // bob's turn: bob's TIME each tick (his own clock word first), alice sends none
  T += 1; await gb.clockTick(); T += 1; await gb.clockTick(); await ga.clockTick();
  assert.equal(times("bob") - b0, 2);
  assert.equal(times("alice"), a0);
  const last = Buffer.from(String(log.filter((e) => e[0] === "bob" && e[1] === 125).pop()![2]), "hex");
  assert.equal(last.readUInt16BE(0), 77);
  assert.equal(decTime(last.readUInt32LE(4))[3], false, "bob (White) sends his own clock first");
  await settle(100);
  const [left] = ga.clocks.white.left();
  assert.ok(left < 300 && left > 290, `alice sees bob's clock from it (${left})`);
  // a halted game: none
  gb.halted = true; await gb.clockTick(); gb.halted = false;
  assert.equal(times("bob") - b0, 2);
  // bob moves: now alice's turn, and alice ticks
  T += 1; await gb.play(6, 6); await settle(100);
  const b1 = times("bob"), a1 = times("alice");
  await gb.clockTick(); await ga.clockTick();
  assert.equal(times("bob"), b1);
  assert.equal(times("alice") - a1, 1);
});

test("Tygem joins a room as the Tygem client does: JOIN_INTEGRAL (58) to the main server, its answer on as JOIN_REQ", async () => {
  const { log, B } = await twoSessions();
  const sent = (cmd: number) => log.filter((e) => e[0] === "bob" && e[1] === cmd).map((e) => String(e[2]));
  // no working servers known: JOIN_REQ straight away (as before)
  await B.joinRoom(77, 0);
  assert.deepEqual(sent(56), ["004d0000" + "00".repeat(12)]);
  assert.deepEqual(sent(58), []);
  // working servers known: 58 first (lobby room number), then the main server's answer goes on as 56
  B.workers.set(1, "ws://10.0.0.1:12520");
  log.length = 0;
  await B.joinRoom(5077, 0);
  assert.deepEqual(sent(58), ["13d50000" + "00".repeat(12)]);
  assert.deepEqual(sent(56), [], "waits for the answer");
  const back = new Uint8Array(4 + 16); back[3] = 58; back.set(Buffer.from("13d50000" + "00".repeat(12), "hex"), 4);
  await B.onPacket(58, back);
  assert.deepEqual(sent(56), ["13d50000" + "00".repeat(12)]);
  // a rejoin goes the same way, master key 1
  log.length = 0;
  B.joinIntegralMs = 30;
  await B.joinRoom(5077, 1);
  assert.deepEqual(sent(58), ["13d50001" + "00".repeat(12)]);
  // no answer: after joinIntegralMs it joins directly, once; a late answer then adds nothing
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(sent(56), ["13d50001" + "00".repeat(12)]);
  back[7] = 1; await B.onPacket(58, back);
  assert.equal(sent(56).length, 1);
});

test("Tygem: every request to us gets an answer, and none of them is 'negotiating another game' unless it's true", async () => {
  const { log, A, B } = await twoSessions();
  // alice's request to bob, of this kind (pos)
  const invite = (pos: number) => { const b = A.inviteBody(person("bob", 18), pos); const p = new Uint8Array(4 + b.length); p[3] = 67; p.set(b, 4); return p; };
  const answers = () => log.filter((e) => e[0] === "bob" && e[1] === 68).map((e) => Buffer.from(String(e[2]), "hex")[57]);
  const notices = () => log.filter((e) => e[0] === "notice").map((e) => String(e[1]));
  // the Tygem app's "9-Line Request" is a Go Server game (pos 101): REJECT_SETUP (12), not REJECT_OTHERINVITE (11)
  await B.onPacket(67, invite(101));
  assert.deepEqual(answers(), [12]);
  assert.equal(B.requests.size, 0);
  assert.ok(notices().some((t) => /alice asked for a 9-line Go Server game, which ConnorGo can't play/.test(t)));
  await B.onPacket(67, invite(11));                  // 11×11: the same
  assert.deepEqual(answers(), [12, 12]);
  // "Watching" (not taking games): REJECT_SETUP too
  (B.o.hub as any).available = () => false;
  await B.onPacket(67, invite(10));
  assert.deepEqual(answers(), [12, 12, 12]);
  delete (B.o.hub as any).available;
  // a request nobody answers in ConnorGo: closed while the Tygem app still waits, as the Tygem client's own request
  // box closes when it runs out — INVITE_RSP 0 (no client ever sends REJECT_TIMEOUT 19)
  log.length = 0;
  B.requestWaitMs = 40;
  await B.onPacket(67, invite(10));
  assert.equal(B.requests.size, 1);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(answers(), [0]);
  assert.equal(B.requests.size, 0);
  await assert.rejects(B.answer("alice", true), /expired/);
  // answered in time: yes (1) or no (0), and the timeout answer doesn't follow
  log.length = 0;
  await B.onPacket(67, invite(10)); await B.answer("alice", false);
  await B.onPacket(67, invite(10)); await B.answer("alice", true);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(answers(), [0, 1]);
  // a yes after the Tygem app gave up on it: closed (0), not accepted
  log.length = 0; B.fixed = null;
  B.requestWaitMs = 60000;
  await B.onPacket(67, invite(12));
  T += 20;
  await assert.rejects(B.answer("alice", true), /expired/);
  assert.deepEqual(answers(), [0]);
  assert.equal(B.fixed, null);
  // signing out with a request open: it's answered first
  log.length = 0;
  await B.onPacket(67, invite(1));
  B.ws = { close() {} } as any;
  await B.close();
  assert.deepEqual(answers(), [12]);
  assert.equal(B.requests.size, 0);
});

test("Tygem: a request to us is an invitation card on the page — Accept sends 1 and joins, Decline 0, 14 s and it's gone", async () => {
  const { log, A, B } = await twoSessions();
  const evs: Json[] = [];
  const orig = B.o.hub.broadcast;
  (B.o.hub as any).broadcast = async (m: Json) => { evs.push(m); return orig(m); };
  const invite = (pos: number) => { const b = A.inviteBody(person("bob", 18), pos); const p = new Uint8Array(4 + b.length); p[3] = 67; p.set(b, 4); return p; };
  const answers = () => log.filter((e) => e[0] === "bob" && e[1] === 68).map((e) => Buffer.from(String(e[2]), "hex")[57]);
  const cards = () => evs.filter((m) => m.ev === "invite" || m.ev === "invite_gone").map((m) => `${m.ev} ${m.challenge_id}`);
  assert.equal(B.requestWaitMs, 14000, "the window is 14 s (the Tygem app keeps a request 15 s)");
  // the app's "19-Line Request" (pos 1): a card with Accept / Decline and the seconds left; the toast says 14 seconds
  await B.onPacket(67, invite(1));
  const card = evs.find((m) => m.ev === "invite")!;
  assert.deepEqual([card.server, card.from, card.challenge_id, card.secs, card.direct, card.silent], ["tygem", "alice", "req:alice", 14, true, true]);
  assert.match(card.text, /19×19/);
  assert.ok(log.some((e) => e[0] === "notice" && /alice \(3d\) wants to play you \(19×19\) — answer in the Play tab within 14 seconds/.test(String(e[1]))));
  // Accept: INVITE_RSP 1, the card goes; then alice's "join my room" takes bob into the room (JOIN_REQ)
  await B.answer("alice", true);
  assert.deepEqual(answers(), [1]);
  assert.deepEqual(cards(), ["invite req:alice", "invite_gone req:alice"]);
  const join = A.inviteBody(person("bob", 18), 2, 77); const jp = new Uint8Array(4 + join.length); jp[3] = 67; jp.set(join, 4);
  await B.onPacket(67, jp);
  assert.ok(log.some((e) => e[0] === "bob" && e[1] === 56 && String(e[2]).startsWith("004d0000")), "joins alice's room 77");
  // Decline: INVITE_RSP 0, the card goes
  log.length = 0; evs.length = 0; B.fixed = null;
  await B.onPacket(67, invite(10));
  await B.answer("alice", false);
  assert.deepEqual(answers(), [0]);
  assert.deepEqual(cards(), ["invite req:alice", "invite_gone req:alice"]);
  // nobody answers: after the window, INVITE_RSP 0 and the card goes
  log.length = 0; evs.length = 0;
  B.requestWaitMs = 40;
  await B.onPacket(67, invite(12));
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(answers(), [0]);
  assert.deepEqual(cards(), ["invite req:alice", "invite_gone req:alice"]);
  assert.equal(B.requests.size, 0);
});

test("Tygem counting: when they say no first, ConnorGo sends its own no too (their app leaves counting only with both answers)", async (tc) => {
  const { log, ga, gb, settle } = await gameWith(WALLS, [B5], tc);
  await ga.startCounting(); await gb.startCounting(); await settle(100);
  log.length = 0;
  // bob's app says no (its 20 s box ran out): STORE_INFO result 0 + USER_IND CHILD_RESULT_RSP 0
  await gb.rejectScore(); await settle(150);
  const alice = log.filter((e) => e[0] === "alice").map((e) => [e[1], String(e[2])]);
  // alice (who hadn't answered): her own no — BLACK_RESULT 0, then USER_IND result 0 — and SHOW_AUTOGEGA off
  assert.ok(alice.some(([c, h]) => c === 131 && h.slice(4, 14) === "aa01050100"), "alice's result progress: Black, 0");
  assert.ok(alice.some(([c, h]) => c === 123 && h.slice(64, 68) === "00c6"), "alice's CHILD_RESULT_RSP no");
  assert.ok(alice.some(([c, h]) => c === 131 && h.slice(4, 14) === "aa01080100"), "SHOW_AUTOGEGA 0, as the client going back to play");
  assert.equal(ga.phase, "play"); assert.equal(gb.phase, "play");
  // one notice each about it, not two
  assert.equal(log.filter((e) => e[0] === "notice" && /didn't agree/.test(String(e[1]))).length, 1);
});

test("Tygem asking to count follows the client's rules; a request with no answer runs out, and can be withdrawn", async (tc) => {
  const { log, A, ga, gb, settle } = await gameWith(Array(9).fill("........."), [], tc);
  assert.equal(countAskMin(9), 10); assert.equal(countAskMin(13), 100); assert.equal(countAskMin(19), 100);
  // 20 moves on the board: Black (alice) to move
  await assert.rejects(gb.requestCount(), /only on your own turn/);
  const saved = ga.moves.slice(); ga.moves.length = 4;
  await assert.rejects(ga.requestCount(), /only after 10 moves/);
  ga.moves.push(...saved.slice(4));
  // asked: sent once; a second ask says it's still open
  A.countAnswerMs = 40;
  await ga.requestCount();
  assert.equal(log.filter((e) => e[0] === "alice" && e[1] === 106).length, 1);
  await assert.rejects(ga.requestCount(), /already asked/);
  // their app never answers (still counting from before, say): after the wait it's over, and ConnorGo says so
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(ga.count, null);
  assert.ok(log.some((e) => e[0] === "notice" && /didn't answer the request to count \(its box gives 7 seconds\)/.test(String(e[1]))));
  // withdrawing: gone here; a yes that still comes starts counting (their app has)
  A.countAnswerMs = 60000;
  await settle(50);
  gb.count = null;
  await ga.requestCount();
  await ga.cancelCount();
  assert.equal(ga.count, null);
  await ga.onCountAnswer(true);
  assert.equal(ga.phase, "stone removal");
  assert.ok(log.some((e) => e[0] === "notice" && /bob agreed to count/.test(String(e[1]))));
});

test("Tygem: their request to count while ours is open — the host's stands (as the Tygem client)", async (tc) => {
  const { ga, gb } = await gameWith(Array(9).fill("........."), [], tc);
  assert.equal(ga.host, true);
  ga.count = { role: ga.me, by: "alice", state: "asked" };
  await ga.onCountRequest();
  assert.equal(ga.count.role, ga.me, "alice hosts: her request stands, bob's is ignored");
  gb.count = { role: gb.me, by: "bob", state: "asked" };
  await gb.onCountRequest();
  assert.equal(gb.count.role, gb.opp_color, "bob doesn't host: he drops his and answers alice's");
  await assert.rejects(gb.requestCount(), /has asked to count — answer that first/);
});

/** a host's settings (MATCH_REQ) from alice to bob for room 77: dolsel as given (1 = alice, the sender, plays White) */
function settingsFrom(A: PlaySession, dolsel: number, stones = 0): Uint8Array {
  const b = A.matchBody(77, person("alice", 20), person("bob", 18), { size: 19, time: "live", _dolsel: dolsel });
  b[38] = stones;                                    // daekukrule: handicap stones (Black's)
  const p = new Uint8Array(4 + b.length); p[3] = 69; p.set(b, 4);
  return p;
}

test("Tygem colours: dolsel 1 = the settings' sender plays White (the Tygem app hosting as White, 4 stones for the 11k)", async (tc) => {
  const { log, A, B, settle } = await twoSessions();
  // as live: the Tygem app (alice here) accepted, hosts, takes White and gives 4 handicap stones to bob (ConnorGo)
  B.fixed = "alice"; B.fixedSize = 19;
  A.pendingSettings.set(77, { person: person("bob", 18), settings: { size: 19, time: "live", _dolsel: 1 } });
  await B.onPacket(69, settingsFrom(A, 1, 4));
  const notice = log.filter((e) => e[0] === "notice").map((e) => String(e[1])).pop()!;
  assert.match(notice, /you play Black · 4 handicap stones for you/);
  // accepting: our answer is from our side (we're its sender now): 0 = we play Black
  await B.answerOffer("alice", true);
  const rsp = Buffer.from(String(log.filter((e) => e[0] === "bob" && e[1] === 70).pop()![2]), "hex");
  assert.equal(rsp[40], 0, "bob's answer says its sender (bob) plays Black");
  assert.equal(rsp[43], 1);
  assert.equal(B.agreedColour.get(77), "black");
  // the host starts the game (MATCH_IND, dolsel 1 = the host plays White): bob is Black, alice White
  await settle(300);
  const ga = A.games.get(77) as HumanGame, gb = B.games.get(77) as HumanGame;
  tc.after(() => { ga?.stopWatch(); gb?.stopWatch(); });
  assert.equal(gb.me, "black"); assert.equal(ga.me, "white");
  // ConnorGo hosting and wanting Black: its settings say 0 (the sender plays Black), the game agrees
  const st: Json = { size: 9, time: "live", color: "black" };
  const mine = Buffer.from(A.matchBody(78, person("alice", 20), person("bob", 18), st));
  assert.equal(mine[40], 0);
  // and the other way round: dolsel 0 = alice (the sender) plays Black, so bob plays White
  B.fixed = "alice";
  log.length = 0;
  await B.onPacket(69, settingsFrom(A, 0));
  assert.match(log.filter((e) => e[0] === "notice").map((e) => String(e[1])).pop()!, /you play White · komi/);
});

test("Tygem: the host's game settings are a card too — Accept, Decline (MATCH_RSP 0 and leave), and it runs out", async () => {
  const { log, A, B } = await twoSessions();
  const evs: Json[] = [];
  const orig = B.o.hub.broadcast;
  (B.o.hub as any).broadcast = async (m: Json) => { evs.push(m); return orig(m); };
  const cards = () => evs.filter((m) => m.ev === "invite" || m.ev === "invite_gone").map((m) => `${m.ev} ${m.challenge_id}`);
  const sent = (cmd: number) => log.filter((e) => e[0] === "bob" && e[1] === cmd).map((e) => Buffer.from(String(e[2]), "hex"));
  B.fixed = "alice"; B.fixedSize = 19;
  await B.onPacket(69, settingsFrom(A, 1, 4));
  const card = evs.find((m) => m.ev === "invite")!;
  assert.deepEqual([card.server, card.from, card.challenge_id, card.kind, card.secs, card.silent], ["tygem", "alice", "set:alice", "settings", 120, true]);
  assert.match(card.text, /19×19 · .* · friendly · you play Black · 4 handicap stones for you/);
  // Decline: MATCH_RSP with response 0, then we leave the room; the card goes
  await B.answerOffer("alice", false);
  assert.equal(sent(70).pop()![43], 0);
  assert.ok(sent(61).length, "left the room");
  assert.deepEqual(cards(), ["invite set:alice", "invite_gone set:alice"]);
  // Accept: MATCH_RSP 1, the card goes
  evs.length = 0; B.fixed = "alice";
  await B.onPacket(69, settingsFrom(A, 1, 4));
  await B.answerOffer("alice", true);
  assert.equal(sent(70).pop()![43], 1);
  assert.deepEqual(cards(), ["invite set:alice", "invite_gone set:alice"]);
  // not answered: when its time is up ConnorGo says no (MATCH_RSP 0, leaves), and the card goes
  evs.length = 0; log.length = 0; B.fixed = "alice";
  B.offerAnswerMs = 40;
  await B.onPacket(69, settingsFrom(A, 1, 4));
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(sent(70).pop()![43], 0);
  assert.ok(sent(61).length);
  assert.deepEqual(cards(), ["invite set:alice", "invite_gone set:alice"]);
  assert.equal(B.offers.size, 0);
  // the host withdrawing its offer (response 3) takes the card away too
  evs.length = 0; B.fixed = "alice"; B.offerAnswerMs = 60000;
  await B.onPacket(69, settingsFrom(A, 1, 4));
  const gaveUp = settingsFrom(A, 1, 4); gaveUp[4 + 43] = 3;
  await B.onPacket(69, gaveUp);
  assert.deepEqual(cards(), ["invite set:alice", "invite_gone set:alice"]);
});

test("Tygem: the server's auto-match offer (PK_GAME_IMMEDIATE_IND 220) gets the Tygem client's answer: a no, at once", async () => {
  const { log, B } = await twoSessions();
  // the server's offer: Type 0, PlayType 4 (19×19), RecvID/Nick = bob (us), SendID/Nick = sunwoolim, then stats
  const offer = new Uint8Array(200);
  offer[0] = 0; offer[1] = 4;
  offer.set(utf8("bob"), 4); offer[19] = 18; offer.set(utf8("bob"), 20);
  offer.set(utf8("sunwoolim"), 52); offer[67] = 11; offer.set(utf8("sunwoolim"), 68);
  offer[150] = 7;                                    // (somewhere in the stats: must come back as it was)
  const pk = new Uint8Array(4 + offer.length); pk[3] = 220; pk.set(offer, 4);
  await B.onPacket(220, pk);
  const out = log.filter((e) => e[0] === "bob" && e[1] === 220);
  assert.equal(out.length, 1);
  const b = Buffer.from(String(out[0][2]), "hex");
  // as the app's own answer (capture 2026-12-04): 01 04 | response 0 | auto-reject | RecvID = the partner | RecvNick = us
  assert.deepEqual([b[0], b[1], b[2], b[3]], [1, 4, 0, 1]);
  assert.equal(b.subarray(4, 19).toString("latin1").replace(/\0+$/, ""), "sunwoolim");
  assert.equal(b.subarray(20, 30).toString("latin1").replace(/\0+$/, ""), "bob");
  assert.equal(b.subarray(52, 67).toString("latin1").replace(/\0+$/, ""), "sunwoolim");
  assert.equal(b.length, 200); assert.equal(b[150], 7);
  // our own answer coming back (Type 1) isn't answered again
  const back = new Uint8Array(pk); back[4] = 1;
  await B.onPacket(220, back);
  assert.equal(log.filter((e) => e[0] === "bob" && e[1] === 220).length, 1);
});

/** JOIN_RSP for room 77 with this answer (1 = in) */
function joinRsp(bok: number): Uint8Array {
  const j = new Uint8Array(4 + 37); j[3] = 57; j[5] = 77; j[6] = bok; j[40] = 0xb2;
  return j;
}

test("Tygem rejoin within a session: the server's JOIN_INFO and ConnorGo's own fallback don't end the game (live test)", async (tc) => {
  const { log, A, B, ga, gb, settle } = await gameWith(Array(9).fill("........."), [], tc);
  B.restartDelayMs = 150; B.reconnectDelayMs = 20;
  ga.moves.length = 0; gb.moves.length = 0;
  await ga.play(2, 2); await settle(100);
  const me = B.me, ws = B.ws;
  B.ws = null; B.me = null;                 // airplane mode: the connection is gone
  await gb.markDropped();
  await A.onPacket(103, whoEvent(person("bob", 18), true)); await settle(50);
  // back online: signing in brings JOIN_INFO (which goes back in), and reconnect's own fallback runs too
  B.ensure = async () => { B.ws = ws; B.me = me; const info = new Uint8Array(8); info[3] = 32; info[5] = 77; info[6] = 1; await B.onPacket(32, info); };
  // (the room answers while reconnect's fallback is still waiting, as on the phone)
  await Promise.all([B.reconnect(), settle(600)]);
  assert.equal(log.filter((e) => e[0] === "bob" && e[1] === 56 && String(e[2]).startsWith("004d0001")).length, 1,
               "one rejoin JOIN_REQ: the fallback sees we're back in");
  // Tygem refusing an extra JOIN_REQ (crossing with the first answer) says nothing about the game
  await B.onPacket(57, joinRsp(0)); await settle(100);
  assert.notEqual(gb.phase, "finished");
  assert.ok(!log.some((e) => e[0] === "notice" && /see the Tygem app/.test(String(e[1]))), "no 'connection lost' ending");
  assert.equal(gb.halted, false, "the game went on");
  await gb.play(6, 6); await settle(100);
  assert.equal(ga.moves.length, 2);
});

test("Tygem rejoin refused: the game stays paused and ConnorGo tries again while Tygem holds it; only after that is it given up", async (tc) => {
  const { log, B, gb, held, settle } = await gameWith(Array(9).fill("........."), [], tc);
  B.rejoinRetryMs = 50;
  held.add("bob:56");                 // Tygem doesn't let us back in
  await gb.markDropped();
  B.rejoining.add(77);
  await B.onPacket(57, joinRsp(0)); await settle(150);
  assert.equal(gb.phase, "play", "not finished on a refusal while Tygem still holds the game");
  assert.ok(log.some((e) => e[0] === "notice" && /trying again/.test(String(e[1]))));
  assert.ok(log.filter((e) => e[0] === "bob" && e[1] === 56).length >= 1, "tried to go back in again");
  // past Tygem's 3 minutes from the drop: given up, saying why
  T += 200;
  B.rejoining.add(77);
  await B.onPacket(57, joinRsp(0)); await settle(50);
  assert.equal(gb.phase, "finished");
  assert.match(String(gb.outcome), /within Tygem's 3 minutes/);
});

test("Tygem: when the opponent's time runs out while the server says they're offline, the game halts (no time win)", async (tc) => {
  const { log, A, ga, gb, settle } = await gameWith(Array(9).fill("........."), [], tc);
  ga.moves.length = 0; gb.moves.length = 0;
  T += 1; await ga.play(2, 2); await settle(100);
  A.isOnline = async () => false;
  T += 3600;
  await ga.clockTick(); await settle(50);
  assert.equal(ga.halted, true);
  assert.notEqual(ga.phase, "ending");
  assert.ok(!log.some((e) => e[0] === "alice" && e[1] === 114), "no DONE on time");
  assert.equal(ga.clockMsg().paused, true);
  // the server says they're still on: the time win stands
  ga.halted = false; ga["oppGone"] = false; ga.runClock();
  A.isOnline = async () => true;
  T += 3600;
  await ga.clockTick(); await settle(50);
  assert.equal(ga.phase === "ending" || ga.phase === "finished", true);
  assert.ok(log.some((e) => e[0] === "alice" && e[1] === 114));
  if (ga.phase === "finished") assert.equal(ga.clockMsg().paused, false, "a finished game's clock isn't 'paused'");
});

test("An open challenge to us can't block our own accepted one; a room that never comes is reported and cleared", async () => {
  const { log, A, B, held, settle } = await twoSessions();
  // a stranger's challenge to bob is waiting while bob's own challenge to alice gets a yes
  B.requests.set("carol", { person: person("carol", 10), pos: 10, room: 0, t: T, name: "carol", rank: "8k" });
  await B.challenge("alice", { size: 9, time: "blitz", color: "black" });
  await settle();
  held.add("bob:54");                 // Tygem never answers the room request
  B.createWaitMs = 150;
  await A.answer("bob", true); await settle(500);
  const i68 = log.findIndex((e) => e[0] === "bob" && e[1] === 68), i54 = log.findIndex((e) => e[0] === "bob" && e[1] === 54);
  assert.ok(i68 >= 0 && i54 > i68, "bob says busy to carol before asking for the room");
  assert.equal(Buffer.from(String(log[i68][2]), "hex")[57], 11);
  assert.equal(B.requests.size, 0);
  assert.ok(log.some((e) => e[0] === "notice" && /alice accepted, but Tygem didn't open a game room/.test(String(e[1]))));
  assert.equal(B.creating, null); assert.equal(B.fixed, null); assert.equal(B.outgoing.size, 0);
});

test("When a game starts, an older room set up for the same player is dropped silently (no stale 'room closed')", async (tc) => {
  const { A, B, settle } = await twoSessions();
  A.pendingSettings.set(55, { person: person("bob", 18), settings: { size: 9 } });   // an earlier attempt
  await A.challenge("bob", { size: 9, time: "blitz", color: "black" });
  await settle();
  await B.answer("alice", true); await settle(1500);
  await B.answerOffer("alice", true); await settle();
  const ga = A.games.get(77) as HumanGame, gb = B.games.get(77) as HumanGame;
  tc.after(() => { ga.stopWatch(); gb.stopWatch(); });
  assert.ok(ga && gb);
  assert.equal(A.pendingSettings.has(55), false);
});

test("Tygem handicap points follow the Tygem client's table", () => {
  assert.deepEqual(tygemHandicapPoints(19, 2), [[3, 15], [15, 3]]);
  assert.deepEqual(tygemHandicapPoints(19, 4), [[3, 15], [15, 3], [3, 3], [15, 15]]);
  assert.deepEqual(tygemHandicapPoints(19, 5), [[3, 15], [15, 3], [3, 3], [15, 15], [9, 9]]);
  assert.deepEqual(tygemHandicapPoints(19, 7), [[3, 15], [15, 3], [3, 3], [15, 15], [3, 9], [15, 9], [9, 9]]);
  assert.equal(tygemHandicapPoints(19, 9).length, 9);
  assert.deepEqual(tygemHandicapPoints(9, 3), [[2, 6], [6, 2], [2, 2]]);
  assert.deepEqual(tygemHandicapPoints(19, 1), []);
});
