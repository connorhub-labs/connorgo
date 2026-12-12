import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { PlayOK, decodeMoves, parseDesc } from "../src/playok";
import { Yike, yikeHeaders } from "../src/yike";
import { md5 } from "../src/bytes";
import { fakePlatform, until } from "./fake";

// PlayOK frames as the real server sends them (recorded 2026-11-30), trimmed
const TABLES = { i: [71, 4, 3, 131, 0, 1, 1, 177, 0, 0, 0, 150, 0, 1, 1], s: ["10+2m, 19", "alice", "bob", "", "", "", "5+5m, 9", "carol", "dave"] };
const USERS = { i: [27, 3, 0, 16, 131, 1650, 16, 131, 1480, 16, 150, 1210], s: ["alice", "bob", "carol"] };

test("PlayOK moves: colour, captures taken off, passes, handicap stones", () => {
  // black D16-ish (3,15), white (15,3), a capture removal (bit 1 set), white pass
  const v = (col: number, x: number, y: number, off = 0) => (((y * 19 + x) << 2) | (off << 1) | col);
  const pass = (col: number) => (400 << 2) | col;
  const d = decodeMoves([v(0, 3, 15), v(1, 15, 3), v(0, 4, 4), v(1, 4, 4, 1), pass(1)], 19);
  assert.deepEqual(d.moves, [[3, 15], [15, 3], [4, 4], [-1, -1]]);
  assert.equal(d.first, "black");
  assert.deepEqual(d.initial, { black: [], white: [] });
  const h = decodeMoves([v(0, 3, 3), v(0, 15, 15), v(1, 15, 3)], 19);
  assert.deepEqual(h.initial.black, [[3, 3], [15, 15]]);
  assert.equal(h.first, "white");
  assert.deepEqual(h.moves, [[15, 3]]);
  assert.deepEqual(decodeMoves([1152, 289], 19).moves, [[3, 15], [15, 3]]);   // real opening from a recorded game
  assert.deepEqual(parseDesc("1+1m, 19, x"), { time: "1+1m", size: 19 });
});

test("PlayOK: connects as a guest, lists tables with two players, watches one live", async () => {
  const f = fakePlatform([(r) => r.url.endsWith("/en/go/")
    ? { text: "<script>window.ge = 15297314;\nwindow.ap = 2643783810;</script>", setCookies: ["kt=cckn; path=/; domain=.playok.com"] } : undefined]);
  const hub = new Hub(f.platform);
  const a = new PlayOK(hub);
  hub.adapters.set("playok", a);
  await a.start();
  await until(() => f.sockets.length === 1 && a.connected);
  const ws = f.sockets[0];
  assert.equal(ws.url, "wss://x.playok.com:17003/ws/");
  assert.match(ws.headers.Cookie, /kt=cckn/);
  assert.equal(ws.headers.Origin, "https://www.playok.com");
  assert.deepEqual((ws.sent[0] as any).i, [1721]);
  assert.equal((ws.sent[0] as any).s[0], "+|2643783810|15297314");
  ws.push(TABLES); ws.push(USERS);
  const wl = await a.act("watchlist", { size: "all" });
  assert.deepEqual(wl.games.map((g: any) => [g.id, g.size, g.black.name, g.black.rank, g.white.name]),
    [["131", "19x19", "alice", "1650", "bob"], ["150", "9x9", "carol", "1210", "dave"]]);
  assert.equal((await a.act("watchlist", { size: "9x9" })).games.length, 1);

  const opening = a.act("open", { game_id: "131" });
  await until(() => ws.sent.some((m: any) => m.i[0] === 72));
  assert.deepEqual(ws.sent.at(-1), { i: [72, 131] });
  ws.push({ i: [89, 131, 0, 0, 1, 5, 15, 1, 19, 1], s: ["op:x", "ttype", "gtype", "tm", "tg", "ud", "bs", "tch"] });
  ws.push({ i: [91, 131, 1152, 289] });
  const g = await opening;
  assert.equal(g.width, 19);
  assert.deepEqual(g.moves, [[3, 15], [15, 3]]);
  assert.equal(g.black.name, "alice");
  const fakePage = { got: [] as any[], closed: false, send(t: string) { this.got.push(JSON.parse(t)); }, close() {} };
  hub.clients.add(fakePage as any);
  ws.push({ i: [92, 131, ((3 * 19 + 15) << 2)] });
  await until(() => a.norm(131).moves.length === 3);
  await until(() => fakePage.got.some((e) => e.ev === "move"));
  assert.deepEqual(fakePage.got.find((e) => e.ev === "move"), { ev: "move", server: "playok", game_id: "131", x: 15, y: 3 });
  hub.clients.delete(fakePage as any);
  // opening another table leaves this one: PlayOK only follows one table per connection
  const second = a.act("open", { game_id: "150" });
  await until(() => ws.sent.some((m: any) => m.i[0] === 72 && m.i[1] === 150));
  assert.ok(ws.sent.some((m: any) => m.i[0] === 73 && m.i[1] === 131));
  ws.push({ i: [91, 150, 1152] });
  await second;
  assert.deepEqual([...a.watching.keys()], [150]);
  await a.act("close", { game_id: "150" });
  assert.deepEqual(ws.sent.at(-1), { i: [73, 150] });
  await assert.rejects(a.act("move", { game_id: "131", x: 1, y: 1 }), /Save a PlayOK login/);
  await a.stop();
});

test("Yike: signs requests like its web page, lists broadcasts, opens one from its SGF and follows it", async () => {
  const h = await yikeHeaders(1796066796621, 4242);
  assert.equal(h.accesstoken, md5("@1%e$5*f@3" + md5("1796066796621") + "web"));
  assert.equal(h.CheckSum.length, 40);
  assert.equal(h.usertoken, "");
  let sgf = "(;GM[1]FF[4]SZ[19]KM[6.5]PB[Shin Jinseo]PW[Ke Jie];B[qd];W[dp])";
  const f = fakePlatform([(r) => {
    if (r.url.includes("/v2/golive/list")) {
      assert.ok(r.headers?.CheckSum && r.headers?.AppKey);
      return { text: JSON.stringify({ Status: 1200, Result: { since: 5, list: /p=1/.test(r.url) ? [
        { Id: 7, GameName: "Cup final", BlackName: "Shin Jinseo", WhiteName: "Ke Jie", Status: 2, HandsCount: 2, BlackCounty: "KR", WhiteCounty: "CN" },
        { Id: 8, GameName: "Tomorrow", BlackName: "A", WhiteName: "B", Status: 1, HandsCount: 0 },
        { Id: 6, GameName: "Semi", BlackName: "C", WhiteName: "D", Status: 3, HandsCount: 211, GameResult: "B+R" },
      ] : [] } }) };
    }
    if (r.url.includes("/v2/golive/dtl/"))
      return { text: JSON.stringify({ Status: 1200, Result: { live: { Content: sgf, Status: "2", GameName: "Cup final" }, cmt: [] } }) };
    return undefined;
  }]);
  const hub = new Hub(f.platform);
  const a = new Yike(hub);
  hub.adapters.set("yike", a);
  await a.start();
  assert.ok(a.connected);
  const wl = await a.act("watchlist", { size: "all" });
  assert.deepEqual(wl.games.map((g: any) => [g.id, g.moves, g.finished]), [["7", 2, false]]);
  assert.deepEqual(wl.recent.map((g: any) => [g.id, g.moves, g.finished]), [["6", 211, true]]);   // apart (gobana-reports#22)
  assert.equal((await a.act("watchlist", { size: "9x9" })).games.length, 0);
  const g = await a.act("open", { game_id: "7" });
  assert.deepEqual(g.moves, [[16, 3], [3, 15]]);
  assert.equal(g.black.name, "Shin Jinseo");
  assert.equal(g.phase, "play");
  sgf = sgf.replace(")", ";B[pq])");
  const d = await a.detail("7");                // what the 10-second check sees
  assert.equal(d.moves, 3);
  await a.act("close", { game_id: "7" });
  assert.equal(a.watching.size, 0);
  await assert.rejects(a.act("resign", { game_id: "7" }), /only watches/);
  await a.stop();
});

test("PlayOK: another device at home takes the guest name; this one waits quietly (no 'in use' card) until it watches again", async () => {
  const f = fakePlatform([(r) => r.url.endsWith("/en/go/") ? { text: "window.ge = 1;\nwindow.ap = 2;", setCookies: ["kt=x"] } : undefined]);
  const hub = new Hub(f.platform);
  const a = new PlayOK(hub);
  hub.adapters.set("playok", a);
  await a.start();
  try {
    await until(() => f.sockets.length === 1 && a.connected);
    f.sockets[0].push({ i: [-1], s: ["login-1"] });
    await until(() => a.parked);
    const st = hub.status().servers.playok;
    assert.ok(!st.elsewhere, "a guest has nothing in use elsewhere: no card");
    assert.match(st.note, /another device at home/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(f.sockets.length, 1, "doesn't fight the other device");
    // watching here again: connects again on its own
    const opening = a.act("open", { game_id: "1" }).catch(() => null);
    await until(() => f.sockets.length === 2 && a.connected);
    assert.ok(!a.parked && !a.elsewhere);
    await opening;
  } finally {
    await a.stop();
  }
});

test("Watch mode reads as a choice, not a missing login", async () => {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  hub.modes = { ogs: "watch" };
  hub.adapters.set("ogs", { status: () => ({ connected: true, signed_in: false, error: "not signed in (no OGS login saved yet)" }) } as any);
  const st = hub.status().servers.ogs;
  assert.equal(st.note, "watching as a guest");
  assert.equal(st.error, null);
});
