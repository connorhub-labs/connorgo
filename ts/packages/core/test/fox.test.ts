import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { Fox, frame, foxRank, keyId, idKey } from "../src/fox";
import { md5, adler32, varint, hex, unhex, fBytes, fInt, cat } from "../src/bytes";
import { fakePlatform, fakeClient } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "fox.json"), "utf8"));
const noElapsed = (x: any): any => Array.isArray(x) ? x.map(noElapsed)
  : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== "elapsed").map(([k, v]) => [k, noElapsed(v)])) : x;

test("Fox bytes on the wire match Python: MD5, Adler-32, varints, frames, gateway packets", () => {
  for (const [s, h] of fx.md5) assert.equal(md5(s), h);
  for (const [h, a] of fx.adler) assert.equal(adler32(unhex(h)), a);
  for (const [n, h] of fx.varint) assert.equal(hex(varint(n)), h, String(n));
  for (const [t, raw, out] of fx.frame) assert.equal(hex(frame(t, unhex(raw))), out);
  const big = frame(5, new Uint8Array(40000).fill(7));
  assert.equal(big.length, fx.big_frame_len);
  assert.equal(hex(big.slice(0, 12)), fx.big_frame_head);
  assert.equal(hex(big.slice(-4)), fx.big_frame_tail);
  const f = new Fox(new Hub(fakePlatform([]).platform));
  f.dev = md5("connorgo-testhost");
  assert.equal(f.dev, fx.dev);
  f.uid = 4242;
  assert.equal(hex(f.fgwPacket(1, 20001, cat(fBytes(1, Uint8Array.from([1, 2, ...Buffer.from("tok")])), fInt(2, 1)))), fx.packets[0]);
  assert.equal(hex(f.fgwPacket(122, 30016, fBytes(1, idKey("7-1-100-5")))), fx.packets[1]);
  assert.equal(hex(f.fgwPacket(203, 30500, fInt(1, 3), 12)), fx.packets[2]);
  for (const [g, r] of fx.rank) assert.equal(foxRank(g), r, String(g));
  assert.equal(keyId(idKey("7-1-100-5")), fx.key[0]);
  assert.equal(hex(idKey("7-1-100-5")), fx.key[1]);
});

test("Fox: the same Fox messages give the page exactly what the Python version gives", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  f.dev = md5("connorgo-testhost");
  f.uid = 4242;
  const sent: any[] = [];
  (f as any).send = async (id: number, st: number, payload: Uint8Array = new Uint8Array(), sid?: number) =>
    sent.push([id, st, id !== 200 ? hex(payload) : "time", sid ?? null]);
  (f as any).request = async (id: number, st: number, payload: Uint8Array = new Uint8Array(), sid?: number) => {
    sent.push([id, st, hex(payload), sid ?? null]);
    if (id === 110) return homePage();
    if (id === 111) return gamePage();
    throw new Error("not in this test");
  };
  // the room-list replies, as the Python fixture encoded them
  const homePage = () => unhex(fx.home_p1);
  const gamePage = () => unhex(fx.game_p1);
  assert.deepEqual(await f.watchlist({}), fx.watchlist[0]);
  assert.deepEqual(await f.watchlist({ size: "9x9" }), fx.watchlist[1]);
  assert.deepEqual(await f.watchlist({ size: "other" }), fx.watchlist[2]);
  const page = fakeClient();
  hub.clients.add(page);
  const gid = "7-1-100-5";
  f.games.set(gid, f.newState(gid));
  for (let i = 0; i < fx.ops.length; i++) {
    page.got.length = 0;
    await f.applyOp(gid, new Map<number, any>([[2, fx.ops[i][0]], [3, unhex(fx.ops[i][1])]]), true);
    assert.deepEqual(noElapsed(page.got), fx.per_op[i], `after op ${fx.ops[i][0]}`);
  }
  const gid2 = "7-1-101-0";
  f.games.set(gid2, f.newState(gid2));
  await f.applyOp(gid2, new Map<number, any>([[2, 107], [3, unhex(fx.start)]]));
  await f.applyOp(gid2, new Map<number, any>([[2, 402], [3, unhex(fx.end_resign)]]));
  assert.deepEqual(noElapsed(f.norm(gid2)), fx.norm2);
  for (let i = 0; i < fx.msgs.length; i++) {
    page.got.length = 0;
    const [mid, svr, pay] = fx.msgs[i];
    await f.onMessage(mid, svr, unhex(pay));
    assert.deepEqual(noElapsed(page.got), fx.per_msg[i], `after message ${mid}`);
  }
  assert.deepEqual(noElapsed(f.norm(gid)), fx.norm);
  assert.deepEqual(sent, fx.sent);
  assert.equal(f.kicked, fx.after.kicked);
  assert.equal(f.error, fx.after.error);
  assert.deepEqual(Object.fromEntries(f.mine), fx.after.mine);
  assert.deepEqual(Object.fromEntries(f.syn), fx.after.syn);
  assert.deepEqual(f.overview, fx.after.overview);
  assert.equal(f.seeking, fx.after.seeking);
  assert.deepEqual(f.botsMsg(), fx.bots);
});
