import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { Fox, frame, foxName, foxRank, keyId, idKey } from "../src/fox";
import { md5, adler32, varint, hex, unhex, fBytes, fInt, cat, utf8, pd, pn } from "../src/bytes";
import { fakePlatform, fakeClient } from "./fake";
import { sleep } from "../src/util";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "fox.json"), "utf8"));
// "elapsed" depends on the clock; caps/chat/undo/draw in a game are TS-only additions (Python has no undo, draw or chat)
const TS_ONLY = new Set(["caps", "chat", "undo", "draw", "count"]);
const noElapsed = (x: any): any => Array.isArray(x) ? x.map(noElapsed)
  : x && typeof x === "object" ? Object.fromEntries(Object.entries(x)
      .filter(([k]) => k !== "elapsed" && !("can_mark" in x && TS_ONLY.has(k))).map(([k, v]) => [k, noElapsed(v)])) : x;

test("gobana-reports#31: a move in one of my Fox games sends Home's list again (whose move it is), not in others", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  const page = fakeClient();
  hub.clients.add(page);
  const mineId = "7-1-200-0", other = "7-1-201-0";
  for (const gid of [mineId, other]) {
    f.games.set(gid, f.newState(gid));
    await f.applyOp(gid, new Map<number, any>([[2, 107], [3, unhex(fx.start)]]));
  }
  f.mine.set(mineId, [30500, 12]);
  const move = (gid: string, x: number, colour: number) =>
    f.applyOp(gid, new Map<number, any>([[2, 203], [3, cat(fInt(1, x), fInt(2, 3), fInt(3, colour))]]), true);
  const lists = () => page.got.filter((e: any) => e.ev === "games");
  page.got.length = 0;
  await move(other, 3, 1);
  assert.equal(lists().length, 0, "a game I only watch: no list");
  await move(mineId, 3, 1);
  await move(mineId, 15, 2);
  const turns = lists().map((e: any) => e.games.find((g: any) => g.id === mineId)?.my_turn);
  assert.equal(turns.length, 2, "each move in my game: the list again");
  assert.notEqual(turns[0], turns[1], "my_turn follows the moves");
});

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
  assert.equal(f.norm(gid).caps.draw, true);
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
  f.ranOutWaitMs = 0;
  await f.act("draw_offer", { game_id: gid });
  assert.deepEqual(sent.at(-1), [313, 31000, hex(cat(fInt(1, 0), fBytes(2, idKey(gid)))), 61]);
  page.got.length = 0;
  await f.onMessage(318, 31000, cat(fInt(1, 0), fBytes(2, idKey(gid)), fInt(3, 4242)));
  await sleep(10);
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

test("Fox: counting, rematch and how an invitation ended (TS-only)", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  f.uid = 4242; f.connected = true; f.user = { username: "me" };
  const sent: any[] = [];
  (f as any).send = async (id: number, st: number, p: Uint8Array = new Uint8Array(), sid?: number) => sent.push([id, st, hex(p), sid ?? null]);
  (f as any).request = async () => { throw new Error("not in this test"); };
  (f as any).joinChat = async () => {};
  const page = fakeClient();
  hub.clients.add(page);
  const gid = "31000-61-562-1796101195", key = idKey(gid);
  await f.startMyGame(gid, 31000, 61, { users: [cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 1)), cat(fInt(1, 77), fBytes(3, "xeno"), fInt(6, 2))] });
  f.games.get(gid).chinese = true;
  // we ask to count; the opponent agrees; Fox's count comes back as a float in stones
  await f.act("count_request", { game_id: gid });
  assert.deepEqual(sent.at(-1), [301, 31000, hex(cat(fInt(1, 0), fBytes(2, key))), 61]);
  await f.onMessage(303, 31000, cat(fInt(1, 0), fInt(2, 1), fInt(7, 20), fBytes(10, key)));   // our own request echoed
  assert.equal(f.ex(gid).count.state, "asked");
  const f32 = new Uint8Array(4); new DataView(f32.buffer).setFloat32(0, 3.25, true);
  const res = cat(fInt(1, 0), fInt(2, 2), fInt(7, 20), fInt(8, 2), cat(Uint8Array.of((9 << 3) | 5), f32), fBytes(10, key));
  await f.onMessage(303, 31000, res);
  assert.equal(f.ex(gid).count.text, "Fox's count: White wins by 6.5");
  await f.act("count_accept", { game_id: gid });
  assert.deepEqual(sent.at(-1), [304, 31000, hex(cat(fInt(1, 1), fInt(2, 2), fBytes(3, key))), 61]);
  // the opponent turns down a later request: one notice, card gone
  f.ex(gid).count = { state: "asked", role: "black" };
  f.ranOutWaitMs = 0;
  page.got.length = 0;
  await f.onMessage(306, 31000, cat(fInt(1, 0), fInt(2, 1), fBytes(3, key)));
  await f.onMessage(109, 31000, cat(fInt(1, 3), fBytes(3, key)));
  await sleep(10);
  assert.equal(page.got.filter((m: any) => m.ev === "notice").length, 1);
  assert.match(page.got.find((m: any) => m.ev === "notice").text, /declined/);
  assert.equal(f.ex(gid).count, null);
  // game over by counting (points in stones, Chinese rules), then a rematch both ways
  await f.onMessage(402, 31000, cat(fInt(1, 0), fInt(2, 2), fInt(3, 325), fInt(4, 1)));
  assert.equal(f.norm(gid).outcome, "W+6.5");
  await f.act("rematch", { game_id: gid });
  assert.deepEqual(sent.at(-1), [505, 31000, hex(fBytes(1, key)), 61]);
  page.got.length = 0;
  await f.onMessage(506, 31000, fBytes(1, key));
  const inv = page.got.find((m: any) => m.ev === "invite");
  assert.equal(inv.challenge_id, "rematch:" + gid);
  await f.act("accept_seek", { challenge_id: inv.challenge_id });
  assert.deepEqual(sent.at(-1), [507, 31000, hex(cat(fInt(1, 1), fBytes(2, key))), 61]);
  await f.onMessage(507, 31000, cat(fInt(1, 0), fBytes(2, key)));
  assert.deepEqual(sent.at(-1), [105, 31000, "", 61]);       // ready in the same room
  // the new game starts in the same room (same room key): it gets its own id, the finished game stays as it ended
  const rule = cat(fInt(1, 9), fInt(4, 375), fInt(9, 1));
  const start = cat(fBytes(1, rule), fInt(6, 562), fInt(7, 1796101195), fBytes(9, cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 2))),
                    fBytes(9, cat(fInt(1, 77), fBytes(3, "xeno"), fInt(6, 1))), fInt(11, 31000), fInt(12, 61));
  await f.onMessage(107, 31000, start);
  const n = f.norm(gid + "-2");
  assert.equal(n.phase, "play"); assert.equal(n.me, "white"); assert.equal(n.width, 9); assert.equal(n.komi, 7.5); assert.equal(n.moves.length, 0);
  assert.equal(f.norm(gid).phase, "finished"); assert.equal(f.norm(gid).outcome, "W+6.5");
  // its moves, requests and chat go by the room key and reach the new game; what's sent uses the room key
  await f.onMessage(203, 31000, cat(fInt(1, 2), fInt(2, 2), fInt(3, 1)));
  assert.equal(f.norm(gid + "-2").moves.length, 1); assert.equal(f.norm(gid).moves.length, 0);
  f.moveWaitMs = 0;                                  // (what's sent is checked here; the wait for Fox's echo has its own test)
  await f.act("pass", { game_id: gid + "-2" });
  assert.equal(sent.at(-1)[0], 204); assert.ok(String(sent.at(-1)[2]).endsWith(hex(fBytes(2, key))));
  // a second rematch after that one: "-3"
  await f.onMessage(402, 31000, cat(fInt(1, 0), fInt(2, 1), fInt(3, 0), fInt(4, 1)));
  await f.onMessage(107, 31000, start);
  assert.equal(f.norm(gid + "-3").phase, "play");
  // our invitation turned down
  f.invitee = "xeno"; f.inviteAt = Date.now() / 1000 - 3; page.got.length = 0;
  await f.onMessage(100138, 30006, fInt(1, 108081));
  assert.equal(page.got.at(-1).text, "xeno declined your invitation");
  // ... and one Fox ended because it wasn't answered (the same code, ~37 s later)
  f.invitee = "xeno"; f.inviteAt = Date.now() / 1000 - 37; page.got.length = 0;
  await f.onMessage(100138, 30006, fInt(1, 108081));
  assert.equal(page.got.at(-1).text, "No answer in time — xeno didn't answer your invitation");
});

test("Fox: a request of ours that runs out says 'No answer in time', not 'declined'", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  f.uid = 4242; f.connected = true; f.user = { username: "me" };
  (f as any).send = async () => {};
  (f as any).request = async () => { throw new Error("not in this test"); };
  (f as any).joinChat = async () => {};
  const page = fakeClient();
  hub.clients.add(page);
  const gid = "31000-61-562-1796101195", key = idKey(gid);
  await f.startMyGame(gid, 31000, 61, { users: [cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 1)), cat(fInt(1, 77), fBytes(3, "xeno"), fInt(6, 2))] });
  f.games.get(gid).moves.push([3, 3], [4, 4]);
  f.ranOutWaitMs = 30;
  // undo: Fox's "no" and then 109 reason 25 (the undo request timed out)
  await f.act("undo_request", { game_id: gid });
  page.got.length = 0;
  await f.onMessage(212, 31000, cat(fInt(1, 0), fBytes(2, key)));
  await f.onMessage(109, 31000, cat(fInt(1, 25), fBytes(3, key)));
  await sleep(60);
  assert.deepEqual(page.got.find((m: any) => m.ev === "undo"), { ev: "undo", server: "fox", game_id: gid, undo: null, timed_out: true });
  assert.ok(page.got.some((m: any) => m.ev === "notice" && /No answer in time/.test(m.text)));
  assert.ok(!page.got.some((m: any) => m.ev === "notice" && /declined/.test(m.text)));
  // draw: a "no" after the whole answer time (no 109) is a timeout too
  await f.act("draw_offer", { game_id: gid });
  f.askedAt.set(`${gid}:draw`, Date.now() / 1000 - 12);
  page.got.length = 0;
  await f.onMessage(318, 31000, cat(fInt(1, 0), fBytes(2, key)));
  await sleep(60);
  assert.equal(page.got.find((m: any) => m.ev === "draw").timed_out, true);
  // count: a quick "no" is a refusal
  await f.act("count_request", { game_id: gid });
  page.got.length = 0;
  await f.onMessage(306, 31000, cat(fInt(1, 0), fInt(2, 1), fBytes(3, key)));
  await sleep(60);
  assert.equal(page.got.find((m: any) => m.ev === "count").declined, true);
});

test("Fox: a draw offered from the Fox app shows, even when its field 1 is our own id", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  f.uid = 4242; f.connected = true; f.user = { username: "me" };
  const sent: any[] = [];
  (f as any).send = async (id: number, st: number, p: Uint8Array = new Uint8Array(), sid?: number) => sent.push([id, st, hex(p), sid ?? null]);
  (f as any).request = async () => { throw new Error("not in this test"); };
  (f as any).joinChat = async () => {};
  const page = fakeClient();
  hub.clients.add(page);
  const gid = "31000-61-562-1796101195", key = idKey(gid);
  await f.startMyGame(gid, 31000, 61, { users: [cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 1)), cat(fInt(1, 77), fBytes(3, "xeno"), fInt(6, 2))] });
  await f.onMessage(315, 31000, cat(fInt(1, 4242), fInt(2, 20), fBytes(3, key)));
  assert.deepEqual(f.ex(gid).draw, { role: "white", by: "xeno", state: "asked", timeout: 20 });
  await f.act("draw_decline", { game_id: gid });
  assert.deepEqual(sent.at(-1), [316, 31000, hex(cat(fInt(1, 0), fBytes(2, key), fInt(3, 77))), 61], "the offerer's id goes back");
});

test("Fox: a second request to count that Fox never answers is reported, not left hanging", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  f.uid = 4242; f.connected = true; f.user = { username: "me" };
  (f as any).send = async () => {};
  (f as any).request = async () => { throw new Error("not in this test"); };
  (f as any).joinChat = async () => {};
  const page = fakeClient();
  hub.clients.add(page);
  const gid = "31000-61-562-1796101195", key = idKey(gid);
  await f.startMyGame(gid, 31000, 61, { users: [cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 1)), cat(fInt(1, 77), fBytes(3, "xeno"), fInt(6, 2))] });
  f.countEchoMs = 30;
  // answered by Fox (301 code 0): nothing more is said
  await f.act("count_request", { game_id: gid });
  await f.onMessage(301, 31000, cat(fInt(1, 0), fBytes(2, key)));
  await sleep(60);
  assert.equal(f.ex(gid).count.state, "asked");
  assert.ok(!page.got.some((m: any) => m.ev === "gameerror"));
  // a request Fox never answers: said, and the card goes so the person can try again
  f.ex(gid).count = null;
  await f.act("count_request", { game_id: gid });
  await sleep(60);
  assert.equal(f.ex(gid).count, null);
  assert.match(page.got.filter((m: any) => m.ev === "gameerror").at(-1).error, /didn't answer the request to count/);
});

test("Fox: the captured end reasons (402 field 4: 2 = time, 7 = disconnection) and the in-game keepalive", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  f.uid = 4242; f.connected = true; f.user = { username: "me" };
  const sent: any[] = [];
  (f as any).send = async (id: number, st: number, p: Uint8Array = new Uint8Array(), sid?: number) => sent.push([id, st, hex(p), sid ?? null]);
  (f as any).request = async () => { throw new Error("not in this test"); };
  (f as any).joinChat = async () => {};
  const users = [cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 1)), cat(fInt(1, 77), fBytes(3, "xenial"), fInt(6, 2))];
  const gid = "31000-43-4-1796401489", key = idKey(gid);
  await f.startMyGame(gid, 31000, 43, { users });
  // the keepalive while the game is in play: 200 every second (time in ms), 305/3 every 5 s, 110 every 10 s
  sent.length = 0;
  const t0 = Date.now();
  for (let n = 1; n <= 10; n++) await f.gameBeat(n);
  const ids = sent.map((s) => `${s[0]}/${s[1]}`);
  assert.equal(ids.filter((x) => x === "200/31000").length, 10);
  assert.equal(ids.filter((x) => x === "305/20045").length, 2);
  assert.equal(ids.filter((x) => x === "3/30042").length, 2);
  assert.equal(ids.filter((x) => x === "110/31000").length, 1);
  const beat = sent.find((s) => s[0] === 200);
  assert.equal(beat[3], 43, "to the game server");
  const ms = Number(BigInt(pn(pd(unhex(beat[2])), 1)));
  assert.ok(ms >= t0 && ms <= Date.now() + 5, `client time in ms (${ms})`);
  assert.ok(beat[2].endsWith(hex(fBytes(3, key))));
  assert.deepEqual(sent.find((s) => s[0] === 305), [305, 20045, hex(fBytes(1, key)), null]);
  assert.deepEqual(sent.find((s) => s[0] === 110), [110, 31000, hex(fBytes(1, key)), 43]);
  // Gobana (Black) let its clock run out: Fox's 402 said reason 7 — a loss by disconnection
  await f.onMessage(402, 31000, cat(fInt(1, 0), fInt(2, 2), fInt(3, (1n << 64n) - 1n), fInt(4, 7)));
  assert.equal(f.norm(gid).winner, "white");
  assert.equal(f.norm(gid).outcome, "by disconnection (Fox)");
  // the game is over: the keepalive stops
  sent.length = 0;
  for (let n = 1; n <= 10; n++) await f.gameBeat(n);
  assert.equal(sent.length, 0);
  // the official app's own time-out: reason 2
  const g2 = "31000-43-4-1796401999";
  await f.startMyGame(g2, 31000, 43, { users });
  await f.onMessage(402, 31000, cat(fInt(1, 0), fInt(2, 1), fInt(3, (1n << 64n) - 1n), fInt(4, 2)));
  assert.equal(f.norm(g2).winner, "black");
  assert.equal(f.norm(g2).outcome, "B+Time");
});

test("Fox: a player's name skips a placeholder label; closing a finished game keeps its room for a rematch", async () => {
  assert.equal(foxName(new Map<number, any>([[3, utf8("<Afox>")], [19, utf8("xenial")]]), [3, 19]), "xenial");
  assert.equal(foxName(new Map<number, any>([[3, utf8("xenial")], [19, utf8("<Afox>")]]), [3, 19]), "xenial");
  assert.equal(foxName(new Map<number, any>([[3, utf8("<Afox>")]]), [3, 19]), "Afox");
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  f.uid = 4242; f.connected = true; f.user = { username: "me" };
  const sent: any[] = [];
  (f as any).send = async (id: number) => sent.push(id);
  (f as any).request = async () => { throw new Error("not in this test"); };
  (f as any).joinChat = async () => {};
  const gid = "31000-61-562-1796101195";
  await f.startMyGame(gid, 31000, 61, { users: [cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 1)), cat(fInt(1, 77), fBytes(3, "<Afox>"), fBytes(19, "xenial"), fInt(6, 2))] });
  assert.equal(f.norm(gid).white.name, "xenial");
  await f.onMessage(402, 31000, cat(fInt(1, 0), fInt(2, 2), fInt(4, 1)));
  f.bsvr.set(gid, [30017, 3]);
  sent.length = 0;
  await f.act("close", { game_id: gid });
  assert.ok(!sent.includes(101), "no leave");
  assert.ok(f.games.has(gid));
});

test("Fox: a rematch's start also matches with the room key in fields 14/13 (openfoxwq's layout)", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  f.uid = 4242; f.connected = true; f.user = { username: "me" };
  (f as any).send = async () => {};
  (f as any).request = async () => { throw new Error("not in this test"); };
  (f as any).joinChat = async () => {};
  const page = fakeClient();
  hub.clients.add(page);
  const gid = "31000-61-562-1796101195";
  await f.startMyGame(gid, 31000, 61, { users: [cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 1)), cat(fInt(1, 77), fBytes(3, "xeno"), fInt(6, 2))] });
  await f.onMessage(402, 31000, cat(fInt(1, 0), fInt(2, 2), fInt(3, 325), fInt(4, 1)));
  assert.equal(f.norm(gid).phase, "finished");
  const rule = cat(fInt(1, 9), fInt(4, 375), fInt(9, 1));
  // 6/7 hold something else (openfoxwq: unknown_field_6, unix_ts); 14/13 are the room key's last parts
  await f.onMessage(107, 31000, cat(fBytes(1, rule), fInt(6, 3), fInt(7, 1796200000), fBytes(9, cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 2))),
                                    fBytes(9, cat(fInt(1, 77), fBytes(3, "xeno"), fInt(6, 1))), fInt(11, 31000), fInt(12, 61), fInt(13, 1796101195), fInt(14, 562)));
  const n = f.norm(gid + "-2");
  assert.equal(n.phase, "play"); assert.equal(n.me, "white"); assert.equal(n.moves.length, 0);
});

test("Fox: player card and opening a recent game from Fox's public records", async () => {
  const pub = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "fox_public.json"), "utf8"));
  const p = fakePlatform([(r) => {
    if (r.url.includes("/cgi/QueryUserInfoPanel")) return { text: r.url.includes(encodeURIComponent("绝艺")) ? pub.panel : '{"result":1,"uid":"0"}' };
    if (r.url.includes("/YHWQFetchChessList?") && r.url.includes("dstuid=8772065")) return { text: pub.list };
    if (r.url.endsWith("/YHWQFetchChess?chessid=1566701541010001283")) return { text: pub.chess };
    return { status: 404, text: "" };
  }]);
  const f = new Fox(new Hub(p.platform));            // not connected: these are public web pages
  const card = await f.act("player_info", { name: "绝艺" });
  assert.deepEqual([card.name, card.id, card.rank, card.wins, card.losses, card.draws, card.about],
                   ["绝艺", "8772065", "10d", 491, 139, 0, "绝艺如君天下少，闲人似我世间无。"]);
  assert.deepEqual(card.recent, [
    { opponent: "星阵围棋", opponent_rank: "10d", color: "W", result: "won", utc: false, game_id: "1566713791010001299", size: 19, ended: "2019-08-25 14:16:31" },
    { opponent: "星阵围棋", opponent_rank: "10d", color: "B", result: "lost", utc: false, game_id: "1566701541010001283", size: 19, ended: "2019-08-25 10:52:21" }]);
  await assert.rejects(f.act("player_info", { name: "nobody" }), /No Fox player called nobody/);
  const g = await f.act("open", { game_id: "1566701541010001283" });
  assert.deepEqual([g.id, g.black.name, g.white.name, g.winner, g.komi, g.moves.length, g.phase], ["1566701541010001283", "绝艺", "星阵围棋", "white", 7.5, 3, "finished"]);
  assert.equal(await f.act("close", { game_id: "1566701541010001283" }), null);
  await assert.rejects(f.act("open", { game_id: "1566701541010009999" }), /doesn't have that game record/);
});
