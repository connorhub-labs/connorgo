import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Board, gtpVertex, parseVertex, AIGame, gradeRank, type AIOwner } from "../src/tygem_ai";
import { hex } from "../src/bytes";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "tygem_ai.json"), "utf8"));

test("the Go board (captures, ko, suicide, counting) matches Python move for move", () => {
  for (const g of fx.boards) {
    const b = new Board(g.n);
    let x = g.seed, c = 1;
    for (let i = 0; i < g.count; i++) {
      x = Number((BigInt(x) * 1103515245n + 12345n) % (1n << 31n));
      const px = x % g.n, py = Math.floor(x / g.n) % g.n;
      const err = b.play(px, py, c);
      const want = g.log[i];
      assert.deepEqual([px, py, c, err, { "1": b.caps[1], "2": b.caps[2] }, b.ko ? [...b.ko] : null], want, `${g.n}x${g.n} move ${i}`);
      if (!err) c = 3 - c;
    }
    assert.deepEqual(b.b, g.final);
    assert.deepEqual(b.score(g.dead, 6.5), g.score);
    assert.deepEqual(b.score([], 0.5), g.score0);
  }
});

test("GTP vertices, the clock and the result report match Python", () => {
  for (const [x, y, n, s] of fx.vertex) assert.equal(gtpVertex(x, y, n), s);
  for (const [s, n, v] of fx.parse) assert.deepEqual(parseVertex(s, n), v, s);
  const owner = { name: "tygem" } as unknown as AIOwner;
  const a = new AIGame(owner, "ai1", 19, 10, "white", "10m");
  a.moves = Array.from({ length: 37 }, () => [3, 3]);
  for (const [m, p, used, want] of fx.remaining) {
    a.mainLeft = m; a.periodsLeft = p; a.turnStart = 1000;
    assert.deepEqual(a.remaining(1000 + used), want, `${m} ${p} ${used}`);
  }
  for (const [w, how, margin, , bytes] of fx.reports) assert.equal(hex(a.reportBody(w, how, margin)), bytes, how);
  for (const [k, t] of fx.time_text) assert.equal(new AIGame(owner, "x", 9, 1, "black", k).timeText(), t);
  for (const [g, r] of fx.grades) assert.equal(gradeRank(g), r);
});

import { Hub } from "../src/hub";
import { Tygem } from "../src/tygem";
import { fakePlatform, fakeClient, until } from "./fake";
import type { WebSocketConn } from "../src/platform";

test("a whole game against a fake Tygem AI server: login, moves both ways, AI passes, counting, result", async () => {
  const f = fakePlatform([]);
  f.files.set("logins/tygem.cred", "chris\npw\n");
  const gtp: string[] = [];
  let reported: Uint8Array | null = null;
  f.platform.ws = {
    async connect(url) {
      assert.equal(url, "ws://121.189.9.18:12430");
      let bin: (d: Uint8Array) => void = () => {};
      const closers: ((r: string) => void)[] = [];
      const KEY = 0x01020304;
      let key = 0;
      const reply = (cmd: number, body: Uint8Array) => {
        const p = new Uint8Array(4 + body.length);
        new DataView(p.buffer).setUint16(0, p.length); p[2] = 19; p[3] = cmd; p.set(body, 4);
        setImmediate(() => bin(p));
      };
      const gtpReply = (t: string) => {
        const b = Buffer.from(t);
        const body = new Uint8Array(2 + b.length);
        new DataView(body.buffer).setUint16(0, b.length, true); body.set(b, 2);
        reply(223, body);
      };
      let moves = 0;
      const conn: WebSocketConn = {
        send() {}, close() { for (const c of closers.splice(0)) c("closed"); },
        onMessage() {}, onClose(fn) { closers.push(fn); }, onBinary(fn) { bin = fn; },
        sendBinary(pkt) {
          const v = new DataView(pkt.buffer, pkt.byteOffset);
          const l = (v.getUint32(0, true) ^ key) >>> 0;
          const body = new Uint8Array(pkt.length - 8);
          for (let i = 0; i < body.length; i += 4) {
            const w = (v.getUint32(4 + i, true) ^ l) >>> 0;
            for (let j = 0; j < 4 && i + j < body.length; j++) body[i + j] = (w >>> (8 * j)) & 0xff;
          }
          const cmd = pkt[3];
          if (cmd === 165) { assert.equal(Buffer.from(body.slice(0, 5)).toString(), "chris"); assert.equal(body[15], 1); key = KEY;
            const r = new Uint8Array(8); r[0] = 1; new DataView(r.buffer).setUint32(4, KEY, true); reply(152, r); return; }
          if (cmd === 114) { reported = body; return; }
          const ln = new DataView(body.buffer).getUint16(0, true);
          const t = Buffer.from(body.slice(2, 2 + ln)).toString().trim();
          gtp.push(t);
          if (t.startsWith("genmove")) gtpReply(++moves < 2 ? "= G3" : "= pass");
          else gtpReply("= ");
        },
      };
      return conn;
    },
  };
  const hub = new Hub(f.platform);
  const t = new Tygem(hub);
  (t as any).cred = ["chris", "pw"];
  const page = fakeClient();
  hub.clients.add(page);
  const r = await t.act("challenge_bot", { bot_id: 10, size: 9, color: "black", time: "5m" });
  const gid = r.game_id;
  assert.match(gid, /^ai\d+$/);
  assert.deepEqual(gtp.slice(0, 2), ["boardsize 9 10", "komi 6.5"]);
  await t.act("move", { game_id: gid, x: 2, y: 6 });
  await until(() => t.aiGames.get(gid)!.moves.length === 2);
  assert.deepEqual(t.aiGames.get(gid)!.moves, [[2, 6], [6, 6]]);
  assert.deepEqual(gtp.slice(2), ["play b C3", "genmove w"]);
  await assert.rejects(t.act("move", { game_id: gid, x: 6, y: 6 }), /that point is taken/);
  await t.act("pass", { game_id: gid });
  await until(() => t.aiGames.get(gid)!.phase === "stone removal");     // the AI passed back: counting
  await t.act("mark_dead", { game_id: gid, x: 6, y: 6 });
  assert.deepEqual(page.got.filter((m) => m.ev === "removed").pop().removed, [[6, 6]]);
  const done = await t.act("accept_score", { game_id: gid });
  // black: C3 plus the whole board as territory minus... white's dead stone counts as a prisoner
  assert.equal(done.phase, "finished");
  assert.equal(done.winner, "black");
  assert.match(done.outcome, /^B\+[\d.]+$/);
  assert.ok(reported, "the result went to the AI server");
  assert.equal(reported![19], 10);                   // the AI level
  assert.equal(reported![20], 0);                    // result code 0: black won by points
  assert.deepEqual(page.got.filter((m) => m.ev === "games").pop().games, []);   // finished games leave Home
});
