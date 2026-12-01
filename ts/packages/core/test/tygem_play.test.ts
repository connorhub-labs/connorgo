import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Clock, decTime, encTime, Person, PlaySession, setClock, tygemHandicapPoints, type HumanGame, type PlayOwner } from "../src/tygem_play";
import { tygemRank } from "../src/tygem";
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
    s.send = async (cmd: number, body: Uint8Array = new Uint8Array()) => { log.push([name, cmd, hex(body)]); queue.push([name, cmd, body.slice()]); };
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
  const route = async (frm: string, cmd: number, body: Uint8Array) => {
    const other = frm === "alice" ? "bob" : "alice";
    if (held.has(`${frm}:${cmd}`)) return;
    if (cmd === 54) await sides[frm].onPacket(55, pkt(55, Uint8Array.from([0, 77, 1, 0, 0, 0, 0, 0xa1])));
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
  return { log, A, B, held, settle };
}

test("a whole game between two Tygem sessions (challenge, room, settings, moves, passes, counting) sends what Python sends", async () => {
  const { log, A, B, held, settle } = await twoSessions();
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
  ga.toggleDead(6, 6);
  gb.toggleDead(6, 6);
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

test("Tygem undo: the WIT line and later moves take the next gibo numbers, and both sides keep the same board", async () => {
  const { log, A, B, settle } = await twoSessions();
  await A.challenge("bob", { size: 9, time: "blitz", color: "black", ranked: true });
  await settle();
  await B.answer("alice", true); await settle(1500);
  await B.answerOffer("alice", true); await settle();
  const ga = A.games.get(77) as HumanGame, gb = B.games.get(77) as HumanGame;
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

test("Tygem handicap points follow the Tygem client's table", () => {
  assert.deepEqual(tygemHandicapPoints(19, 2), [[3, 15], [15, 3]]);
  assert.deepEqual(tygemHandicapPoints(19, 4), [[3, 15], [15, 3], [3, 3], [15, 15]]);
  assert.deepEqual(tygemHandicapPoints(19, 5), [[3, 15], [15, 3], [3, 3], [15, 15], [9, 9]]);
  assert.deepEqual(tygemHandicapPoints(19, 7), [[3, 15], [15, 3], [3, 3], [15, 15], [3, 9], [15, 9], [9, 9]]);
  assert.equal(tygemHandicapPoints(19, 9).length, 9);
  assert.deepEqual(tygemHandicapPoints(9, 3), [[2, 6], [6, 2], [2, 2]]);
  assert.deepEqual(tygemHandicapPoints(19, 1), []);
});
