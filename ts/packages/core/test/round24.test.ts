/** Round 24: PlayOK's rooms (from its own client, go.js): the room list [32], moving with [20] + ["/join #200"], tables
 *  opened in a room with space, a watch list for any room; PlayOK's message box [52] as the reason. Fox: a move Fox
 *  never takes fails after a while (the board read again) instead of waiting forever. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { PlayOK, parseRooms } from "../src/playok";
import { Fox } from "../src/fox";
import { cat, fBytes, fInt } from "../src/bytes";
import { fakePlatform, fakeClient, until } from "./fake";

// the room list as the live test saw it on the site
const ROOMS = "#100 bogart (full)\n#200 chengdu (32)\n#300 hatyai (2)\n#400 nantes (0)";

test("PlayOK room list: number, name, players, full", () => {
  assert.deepEqual(parseRooms(ROOMS), [
    { token: "#100", num: 100, name: "bogart", count: null, full: true },
    { token: "#200", num: 200, name: "chengdu", count: 32, full: false },
    { token: "#300", num: 300, name: "hatyai", count: 2, full: false },
    { token: "#400", num: 400, name: "nantes", count: 0, full: false }]);
  assert.deepEqual(parseRooms("-\n#100… bogart (full)").map((r) => [r.token, r.num, r.name, r.full]), [["#100…", 100, "bogart", true]]);
});

async function signedIn() {
  const f = fakePlatform([(r) => r.url.endsWith("/en/go/") ? { text: "<script>window.ge = 1;\nwindow.ap = 2;</script>" }
    : r.url.includes("login.phtml?js=1") ? { text: '{ "ksession": "s3ss" }' } : undefined]);
  const hub = new Hub(f.platform);
  await hub.store.saveCred("playok", "aoeui1", "secret");
  const a = new PlayOK(hub);
  a.openWaitMs = 200;
  hub.adapters.set("playok", a);
  await a.start();
  await until(() => f.sockets.length === 1 && a.connected);
  const ws = f.sockets[0];
  ws.push({ i: [18, 0, 0], s: ["aoeui1", "en", "", "go"] });
  ws.push({ i: [30], s: ["set_cols", "3"] });
  ws.push({ i: [32, 0], s: [ROOMS] });                               // we're in bogart (#100), which is full
  ws.push({ i: [71, 4, 3, 111, 0, 1, 1], s: ["5+5m, 9", "park01", "lcw"] });
  await until(() => a.status().signed_in === true && a.room === 100);
  return { f, hub, a, ws };
}

/** what PlayOK does when we send "/join #200": enter the room, its room list, its tables */
function serveJoin(ws: any) {
  const sent = new Set<any>();
  return setInterval(() => {
    for (const m of ws.sent) if (!sent.has(m) && m.i[0] === 20 && /^\/join /.test(m.s?.[0] ?? "")) {
      sent.add(m);
      const tok = m.s[0].slice(6), idx = parseRooms(ROOMS).findIndex((r) => r.token === tok);
      ws.push({ i: [30], s: ["set_cols", "3"] });
      ws.push({ i: [32, idx], s: [ROOMS] });
      ws.push({ i: [71, 4, 3, 205, 0, 1, 1, 211, 0, 1, 1], s: ["10+5m, 19", "cozzy72", "tiki4tiki", "3+3m, 9", "littletree", "x"] });
    }
  }, 5);
}

test("PlayOK: our room full → ConnorGo moves to one with space (the page's own /join) and opens the table there", async () => {
  const { a, ws } = await signedIn();
  const srv = serveJoin(ws);
  const opening = a.act("create_seek", { size: 9, main_time: 420, byo_minutes: 7, rated: false });
  await until(() => ws.sent.some((m: any) => m.i[0] === 71));
  const join = ws.sent.find((m: any) => m.i[0] === 20);
  assert.deepEqual(join, { i: [20], s: ["/join #200"] }, "bogart is full: chengdu, the first room with space");
  assert.ok(ws.sent.indexOf(join) < ws.sent.findIndex((m: any) => m.i[0] === 71), "moved before opening the table");
  assert.equal(a.room, 200);
  ws.push({ i: [73, 230, 0, 0, 0], s: ["15+5m, 19", "", ""] });
  assert.deepEqual(await opening, { challenge_id: "230" });
  clearInterval(srv);
  await a.stop();
});

test("PlayOK: every room full → said plainly, nothing sent", async () => {
  const { a, ws } = await signedIn();
  ws.push({ i: [32, 0], s: ["#100 bogart (full)\n#200 chengdu (full)"] });
  await assert.rejects(a.act("create_seek", { size: 9 }), /Every PlayOK room is full right now/);
  assert.ok(!ws.sent.some((m: any) => m.i[0] === 71 || m.i[0] === 20));
  await a.stop();
});

test("PlayOK: PlayOK's message box ([52]) while opening is the reason shown", async () => {
  const { a, ws } = await signedIn();
  ws.push({ i: [32, 1], s: [ROOMS] });                               // (in chengdu: no move needed)
  const opening = a.act("create_seek", { size: 9 });
  await until(() => ws.sent.some((m: any) => m.i[0] === 71));
  ws.push({ i: [52], s: ["You can open only one table at a time."] });
  await assert.rejects(opening, /PlayOK didn't open the table: You can open only one table at a time\./);
  await a.stop();
});

test("PlayOK watch list: the rooms with their players come along; picking one moves there and lists its tables", async () => {
  const { a, ws } = await signedIn();
  const srv = serveJoin(ws);
  let w = await a.act("watchlist", { size: "all" });
  assert.deepEqual(w.games.map((g: any) => g.id), ["111"]);
  assert.deepEqual(w.rooms.map((r: any) => [r.id, r.name, r.count, r.full, r.current]),
    [["#100", "bogart", null, true, true], ["#200", "chengdu", 32, false, false], ["#300", "hatyai", 2, false, false], ["#400", "nantes", 0, false, false]]);
  w = await a.act("watchlist", { size: "all", room: "#200" });
  assert.deepEqual(ws.sent.filter((m: any) => m.i[0] === 20), [{ i: [20], s: ["/join #200"] }]);
  assert.deepEqual(w.games.map((g: any) => g.id).sort(), ["205", "211"], "chengdu's tables, not bogart's");
  assert.equal(w.rooms.find((r: any) => r.current).id, "#200");
  await assert.rejects(a.act("watchlist", { room: "#900" }), /doesn't list that room/);
  clearInterval(srv);
  await a.stop();
});

test("the page: PlayOK's watch list has a room menu that sends the room picked", () => {
  const p = readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((x) => existsSync(x))!, "utf8");
  assert.ok(p.includes('...(k==="playok"&&W.room?{room:W.room}:{})'));
  assert.ok(p.includes('$("#wroom").onchange=e=>{W.room=e.target.value; W.from=0; loadWatch(true)};'));
});

function fox() {
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  f.uid = 4242; f.connected = true; f.user = { username: "me" };
  const sent: any[] = [];
  (f as any).send = async (id: number) => { sent.push(id); };
  (f as any).request = async () => { throw new Error("not in this test"); };
  (f as any).joinChat = async () => {};
  hub.clients.add(fakeClient());
  return { f, sent };
}
const USERS = { users: [cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 1)), cat(fInt(1, 77), fBytes(3, "xeno"), fInt(6, 2))] };

test("Fox: a move Fox never shows back fails after the wait ('try again'), and the game is read again from Fox", async () => {
  const { f, sent } = fox();
  const gid = "31000-61-562-1796101195";
  await f.startMyGame(gid, 31000, 61, USERS);
  let resynced = 0;
  (f as any).resync = async () => { resynced++; };
  f.moveWaitMs = 60;
  await assert.rejects(f.act("move", { game_id: gid, x: 4, y: 4 }), /Fox didn't take the move — try again/);
  assert.equal(sent.filter((id) => id === 201).length, 1, "the move went out once");
  assert.equal(resynced, 1);
  assert.equal(f.norm(gid).moves.length, 0);
});

test("Fox: a move Fox shows back within the wait is fine", async () => {
  const { f } = fox();
  const gid = "31000-61-563-1796101196";
  await f.startMyGame(gid, 31000, 61, USERS);
  f.moveWaitMs = 3000;
  const col = f.norm(gid).me === "black" ? 1 : 2;
  const playing = f.act("move", { game_id: gid, x: 4, y: 4 });
  await new Promise((r) => setTimeout(r, 20));
  await f.onMessage(203, 31000, cat(fInt(1, 4), fInt(2, 4), fInt(3, col)));   // Fox's echo of the move
  assert.equal(await playing, null);
  assert.equal(f.norm(gid).moves.length, 1);
});
