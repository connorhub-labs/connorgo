import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { Fox, frame, foxRank, keyId, idKey } from "../src/fox";
import { md5, adler32, varint, hex, unhex, fBytes, fInt, cat } from "../src/bytes";
import { fakePlatform, fakeClient } from "./fake";
import { sleep } from "../src/util";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "fox.json"), "utf8"));
// "elapsed" depends on the clock; caps/chat/undo/draw in a game are TS-only additions (Python has no undo, draw or chat)
const TS_ONLY = new Set(["caps", "chat", "undo", "draw"]);
const noElapsed = (x: any): any => Array.isArray(x) ? x.map(noElapsed)
  : x && typeof x === "object" ? Object.fromEntries(Object.entries(x)
      .filter(([k]) => k !== "elapsed" && !("can_mark" in x && TS_ONLY.has(k))).map(([k, v]) => [k, noElapsed(v)])) : x;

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
  assert.deepEqual(sent.filter((x) => x[1] !== 30021 && x[1] !== 30022), fx.sent);   // game chat (TS-only) aside
  assert.equal(f.kicked, fx.after.kicked);
  assert.equal(f.error, fx.after.error);
  assert.deepEqual(Object.fromEntries(f.mine), fx.after.mine);
  assert.deepEqual(Object.fromEntries(f.syn), fx.after.syn);
  assert.deepEqual(f.overview, fx.after.overview);
  assert.equal(f.seeking, fx.after.seeking);
  assert.deepEqual(f.botsMsg(), fx.bots);
});

test("Fox: invitations, undo, draw and game chat (TS-only)", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  f.uid = 4242; f.connected = true; f.user = { username: "me" };
  const sent: any[] = [];
  const replies: Record<string, Uint8Array> = {
    "100144,30006": fInt(1, 0), "100,30021": cat(fInt(1, 0), fBytes(3, cat(fInt(1, 30022), fInt(2, 5)))), "100,30022": fInt(1, 0),
    "104,30022": fInt(1, 0) };
  (f as any).send = async (id: number, st: number, p: Uint8Array = new Uint8Array(), sid?: number) => sent.push([id, st, hex(p), sid ?? null]);
  (f as any).request = async (id: number, st: number, p: Uint8Array = new Uint8Array(), sid?: number) => {
    sent.push([id, st, hex(p), sid ?? null]); return replies[`${id},${st}`] ?? new Uint8Array();
  };
  const page = fakeClient();
  hub.clients.add(page);
  // an invitation (GC_GAME_RULE_CONFIRM_NOTIFY) with a 64-bit session id
  const rule = cat(fInt(1, 9), fInt(2, 2), fInt(4, 375), fInt(6, 300), fInt(7, 30), fInt(8, 3));
  await f.onMessage(100143, 30006, cat(fInt(1, 77), fBytes(2, rule), fInt(3, 30), fInt(4, 1796101188000001038n), fBytes(5, fBytes(1, "xeno"))));
  const inv = page.got.find((m: any) => m.ev === "invite");
  assert.equal(inv.from, "xeno");
  assert.equal(inv.challenge_id, "1796101188000001038");
  assert.match(inv.text, /9×9, 5 min \+ 3×30s/);
  await f.act("accept_seek", { challenge_id: inv.challenge_id, direct: true });
  assert.deepEqual(sent.at(-1).slice(0, 3), [100144, 30006, hex(cat(fInt(1, 1), fInt(2, 1796101188000001038n)))]);
  await assert.rejects(f.act("accept_seek", { challenge_id: inv.challenge_id }), /isn't|not/);
  // the game starts: chat server joined
  const gid = "31000-61-562-1796101195";
  sent.length = 0;
  await f.startMyGame(gid, 31000, 61, { users: [cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 1)), cat(fInt(1, 77), fBytes(3, "xeno"), fInt(6, 2))] });
  await sleep(10);
  assert.deepEqual(Object.fromEntries(f.chatSvr), { [gid]: [30022, 5] });
  const g = f.games.get(gid);
  g.moves.push([3, 3], [4, 4]);
  assert.deepEqual(f.norm(gid).caps, { undo: true, chat: true, draw: true });
  const key = hex(idKey(gid));
  // opponent asks for an undo; we decline
  page.got.length = 0;
  await f.onMessage(209, 31000, cat(fInt(1, 77), fInt(2, 20), fBytes(3, idKey(gid))));
  assert.deepEqual(page.got.at(-1).undo, { role: "white", by: "xeno", state: "asked", timeout: 20 });
  await f.act("undo_decline", { game_id: gid });
  assert.deepEqual(sent.at(-1), [210, 31000, hex(cat(fInt(1, 0), fBytes(2, idKey(gid)))), 61]);
  // we ask for an undo; the answer notice closes it
  await f.act("undo_request", { game_id: gid });
  assert.equal(sent.at(-1)[0], 207);
  assert.equal(f.ex(gid).undo.role, "black");
  await f.onMessage(212, 31000, cat(fInt(1, 1), fBytes(2, idKey(gid))));
  assert.equal(f.ex(gid).undo, null);
  // draw: the opponent offers, we accept (requester uid goes back)
  await f.onMessage(315, 31000, cat(fInt(1, 77), fInt(2, 20), fBytes(3, idKey(gid))));
  assert.equal(f.ex(gid).draw.by, "xeno");
  await f.act("draw_accept", { game_id: gid });
  assert.deepEqual(sent.at(-1), [316, 31000, hex(cat(fInt(1, 1), fBytes(2, idKey(gid)), fInt(3, 77))), 61]);
  await f.act("draw_offer", { game_id: gid });
  assert.deepEqual(sent.at(-1), [313, 31000, hex(cat(fInt(1, 0), fBytes(2, idKey(gid)))), 61]);
  page.got.length = 0;
  await f.onMessage(318, 31000, cat(fInt(1, 0), fBytes(2, idKey(gid)), fInt(3, 4242)));
  assert.deepEqual(page.got.at(-1), { ev: "draw", server: "fox", game_id: gid, draw: null, declined: true });
  // chat out and in
  await f.act("chat", { game_id: gid, text: "hi" });
  assert.equal(sent.at(-1)[0], 104);
  assert.equal(sent.at(-1)[3], 5);
  page.got.length = 0;
  await f.onMessage(105, 30022, cat(fBytes(1, idKey(gid)), fBytes(2, cat(fInt(1, 77), fBytes(4, "xeno"), fBytes(5, "xeno"), fBytes(8, "sorry")))));
  assert.equal(page.got.at(-1).line.text, "sorry");
  assert.equal(page.got.at(-1).line.mine, false);
  // resigning a game against a person is GiveUpRequest (311)
  await f.act("resign", { game_id: gid });
  assert.deepEqual(sent.at(-1), [311, 31000, hex(cat(fInt(1, 0), fBytes(2, idKey(gid)))), 61]);
  void key;
});
