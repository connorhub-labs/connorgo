import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { PlayOK, parse90, pokResult } from "../src/playok";
import { fakePlatform, until } from "./fake";

// frames recorded from PlayOK on 2026-12-01 (two test accounts, table 164)
test("PlayOK [90]: whose move, the counting phase, dead stones, colours and seat times", () => {
  const p = parse90([90, 164, 15, 1, 8, 3, 0, 1, 1500, -1, 7, -1, -1, 6, 0, 5, 0, 0, 2, 1, 2, 0, 294, 0, 300], 9)!;
  assert.deepEqual([p.turn, p.result, p.phase, p.swapped, p.undoOff, p.seats], [1, 8, 0, false, false, { 0: [0, 294], 1: [0, 300] }]);
  const c = parse90([90, 164, 33, 0, 8, 3, 0, 1, 1426, -1, 7, -1, -1, 6, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 64, 0, 0, 0, 0, 0,
                     5, 1, 0, 2, 1, 2, 1, 285, 1, 296], 9)!;
  assert.deepEqual([c.phase, c.dead, c.seats[1]], [1, [[6, 6]], [1, 296]]);
  assert.equal(parse90([90, 164, 15, 0, 8, 3, 3, 1, 1500, -1, 7, -1, -1, 6, 0, 5, 0, 0, 2, 1, 2, 0, 300, 0, 300], 9)!.swapped, true);
  assert.deepEqual(parse90([90, 164, 15, 0, 8, 3, 0, 1, 300, -1, 7, 25, -1, 6, 0, 5, 0, 0, 2, 1, 2, 0, 60, 0, 59], 9)!.stones, [25, -1]);
  assert.equal(parse90([90, 1, 40], 9), null);
  assert.deepEqual(pokResult("B+Resign"), { winner: "black", outcome: "B+Resign" });
  assert.deepEqual(pokResult("W+75.5"), { winner: "white", outcome: "W+75.5" });
  assert.deepEqual(pokResult("B+Time"), { winner: "black", outcome: "B+Time" });
  assert.deepEqual(pokResult("W+Time"), { winner: "white", outcome: "W+Time" });
  assert.deepEqual(pokResult("Draw"), { winner: null, outcome: "draw" });
});

test("PlayOK play: sign in, open a table and invite, start, moves, undo, counting, result", async () => {
  const f = fakePlatform([(r) => r.url.endsWith("/en/go/") ? { text: "<script>window.ge = 1;\nwindow.ap = 2;</script>" }
    : r.url.includes("login.phtml?js=1") ? { text: r.body?.includes("pw=secret") ? '{ "ksession": "s3ss" }' : "<html>" } : undefined]);
  const hub = new Hub(f.platform);
  await hub.store.saveCred("playok", "aoeui1", "secret");
  const a = new PlayOK(hub);
  hub.adapters.set("playok", a);
  const page = { got: [] as any[], closed: false, send(t: string) { this.got.push(JSON.parse(t)); }, close() {} };
  hub.clients.add(page as any);
  await a.start();
  await until(() => f.sockets.length === 1 && a.connected);
  const ws = f.sockets[0];
  assert.equal((ws.sent[0] as any).s[0], "s3ss");                  // the hello carries the account's session
  ws.push({ i: [18, 0, 0], s: ["aoeui1", "en", "", "go"] });
  ws.push({ i: [33, 1200] });
  await until(() => a.status().signed_in === true);
  assert.deepEqual(a.status().user, { username: "aoeui1", rank: "1200" });

  // open a private table for xenograph: 9x9, 5 min + 25 stones in 1 min, not rated
  const opening = a.act("create_seek", { size: 9, main_time: 300, byo_minutes: 1, rated: false, opponent: "xenograph" });
  await until(() => ws.sent.some((m: any) => m.i[0] === 71));
  ws.push({ i: [73, 164, 0, 0, 0], s: ["15+5m, 19", "", ""] });
  assert.deepEqual(await opening, { challenge_id: "164" });
  const sent = () => ws.sent.slice(1).map((m: any) => (m.s ? [m.i, m.s] : m.i));
  assert.deepEqual(sent(), [[71], [[82, 164, 2], ["ttype"]], [[82, 164, 0], ["gtype"]], [[82, 164, 9], ["bs"]], [[82, 164, 5], ["tg"]],
                            [[82, 164, 1], ["tm"]], [83, 164, 0], [[95, 164, 0], ["xenograph"]]]);
  assert.deepEqual(a.seeksMsg().seeks.map((s: any) => [s.id, s.user, s.mine, s.size]), [["164", "waiting for xenograph", true, "9x9"]]);
  ws.push({ i: [89, 164, 2, 0, 1, 5, 0, 9, 1], s: ["ttype", "gtype", "tm", "tg", "ud", "bs", "tch"] });
  ws.push({ i: [88, 164, 71, 6, 0] });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(!page.got.some((e) => e.ev === "game"), "a table still waiting isn't a game yet");
  // xenograph sits: we press start
  ws.push({ i: [70, 164, 2, 1, 1], s: ["5+1m, 9, x", "aoeui1", "xenograph"] });
  ws.push({ i: [88, 164, 71, 10, 0] });
  await until(() => ws.sent.some((m: any) => m.i[0] === 85));
  assert.deepEqual(ws.sent.at(-1), { i: [85, 164] });
  ws.push({ i: [91, 164] });
  ws.push({ i: [90, 164, 15, 0, 8, 3, 1, 1, 1500, -1, 7, -1, -1, 6, 0, 5, 0, 0, 2, 1, 2, 0, 300, 0, 300] });
  ws.push({ i: [88, 164, 79, 3, 0] });
  await until(() => page.got.some((e) => e.ev === "game"));
  let g = a.normMine();
  assert.deepEqual([g.me, g.black.name, g.white.name, g.phase, g.clock.to_move, g.clock.black.main, g.ranked, g.width],
                   ["black", "aoeui1", "xenograph", "play", "black", 300, false, 9]);
  const gid = g.id;                                                  // table + start time (round 29: table numbers come back)
  assert.match(gid, /^164-[0-9a-z]+$/);
  assert.deepEqual(a.overview.map((o: any) => [o.id, o.opponent, o.my_turn]), [[gid, "xenograph", true]]);

  ws.push({ i: [90, 164, 15, 0, 8, 3, 1, 1, 300, -1, 7, 25, -1, 6, 0, 5, 0, 0, 2, 1, 2, 0, 60, 0, 300] });   // black's main time is up
  await until(() => a.normMine().clock.black.moves_left === 25);
  assert.deepEqual(a.normMine().clock.black, { main: 60, moves_left: 25 });
  await a.act("move", { game_id: "164", x: 2, y: 2 });
  assert.deepEqual((ws.sent.at(-1) as any).i.slice(0, 4), [92, 164, 0, 40]);
  ws.push({ i: [92, 164, 160], s: ["c-7"] });
  ws.push({ i: [90, 164, 15, 1, 8, 3, 0, 1, 1500, -1, 7, -1, -1, 6, 0, 5, 0, 0, 2, 1, 2, 0, 294, 0, 300] });
  await until(() => page.got.some((e) => e.ev === "move"));
  assert.deepEqual(page.got.find((e) => e.ev === "move"), { ev: "move", server: "playok", game_id: gid, x: 2, y: 2 });
  // the opponent asks for an undo; we refuse
  ws.push({ i: [93, 164, 2], s: [""] });
  await until(() => a.normMine().undo !== null);
  assert.equal(a.normMine().undo.role, "white");
  await a.act("undo_decline", { game_id: "164" });
  assert.deepEqual((ws.sent.at(-1) as any).i.slice(0, 4), [93, 164, 3, 2]);
  ws.push({ i: [93, 164, 0] });
  await until(() => a.normMine().undo === null);
  ws.push({ i: [92, 164, 481], s: ["g-3"] });
  ws.push({ i: [92, 164, 1600], s: ["-"] });
  ws.push({ i: [92, 164, 1601], s: ["-"] });
  // counting: we mark white's stone dead, then press done
  ws.push({ i: [90, 164, 33, 0, 8, 3, 0, 1, 1426, -1, 7, -1, -1, 6, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 64, 0, 0, 0, 0, 0, 5, 1, 0, 2, 1, 2, 1, 285, 1, 296] });
  await until(() => a.normMine().phase === "stone removal");
  g = a.normMine();
  assert.deepEqual([g.removed, g.can_mark, g.pok_count, g.moves], [[[6, 6]], true, "mark", [[2, 2], [6, 6], [-1, -1], [-1, -1]]]);
  await a.act("accept_score", { game_id: "164" });
  assert.deepEqual((ws.sent.at(-1) as any).i.slice(0, 4), [92, 164, 0, 400]);
  ws.push({ i: [90, 164, 33, 1, 8, 3, 0, 1, 1482, -1, 7, -1, -1, 6, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 64, 0, 0, 0, 0, 0, 5, 2, 0, 2, 1, 2, 1, 284, 1, 296] });
  await until(() => a.normMine().pok_count === "wait");
  await assert.rejects(a.act("accept_score", { game_id: "164" }), /Waiting for your opponent/);
  // the game ends: the record has the result
  ws.push({ i: [81, 164], s: ["+ territory -- black: 80, white: 0, prisoners -- black: 2, white: 1, komi: 5.5, black wins by 75.5"] });
  ws.push({ i: [90, 164, 30, -1, 0, 3, 0, 7, -1, -1, 6, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 64, 0, 0, 0, 0, 0, 5, 1, 0, 2, 1, 2, 79, 284, 16387, 284] });
  ws.push({ i: [95, 164], s: ["go", "(;GM[1]SZ[9]KM[5.5]RE[B+75.5]\n;B[cc];W[gg];B[];W[]\n)\n"] });
  ws.push({ i: [88, 164, 71, 10, 0] });
  await until(() => a.normMine().phase === "finished");
  g = a.normMine();
  assert.deepEqual([g.winner, g.outcome, g.komi, g.caps.rematch, g.clock.to_move], ["black", "B+75.5", 5.5, true, null]);
  assert.ok(g.chat.some((c: any) => /black wins by 75\.5/.test(c.text)));
  assert.deepEqual(a.overview, []);
  // leaving a finished game's table
  await a.act("close", { game_id: "164" });
  assert.deepEqual(ws.sent.at(-1), { i: [73, 164] });
  assert.equal(a.my, null);
  await a.stop();
});

test("PlayOK play: an invitation, sitting at someone's table, and the tables waiting for an opponent", async () => {
  const f = fakePlatform([(r) => r.url.endsWith("/en/go/") ? { text: "<script>window.ge = 1;\nwindow.ap = 2;</script>" }
    : r.url.includes("login.phtml?js=1") ? { text: '{ "ksession": "s3ss" }' } : undefined]);
  const hub = new Hub(f.platform);
  await hub.store.saveCred("playok", "xenograph", "pw");
  const a = new PlayOK(hub);
  hub.adapters.set("playok", a);
  const page = { got: [] as any[], closed: false, send(t: string) { this.got.push(JSON.parse(t)); }, close() {} };
  hub.clients.add(page as any);
  await a.start();
  await until(() => f.sockets.length === 1 && a.connected);
  const ws = f.sockets[0];
  ws.push({ i: [18, 0, 0], s: ["xenograph", "en", "", "go"] });
  ws.push({ i: [71, 4, 3, 168, 0, 1, 0, 132, 2, 1, 0, 117, 0, 1, 1, 101, 3, 1, 0],
            s: ["15+5m, 19, x", "tiki4tiki", "", "60+1m, 19, x", "inigoes", "", "15+5m, 19", "a", "b", "20+10m, 19", "dpb268g", ""] });
  await until(() => a.status().signed_in === true);
  // open tables: one seat taken, not private (132 is private, 117 is full)
  assert.deepEqual(a.seeksMsg().seeks.map((s: any) => [s.id, s.user, s.ranked, s.size]),
                   [["168", "tiki4tiki", false, "19x19"], ["101", "dpb268g", true, "19x19"]]);
  ws.push({ i: [75, 164], s: ["aoeui1 [1200] invites you to table #164 (5+1m, 9, x); accept?", "aoeui1"] });
  await until(() => page.got.some((e) => e.ev === "invite"));
  assert.deepEqual(page.got.find((e) => e.ev === "invite"),
                   { ev: "invite", server: "playok", from: "aoeui1", challenge_id: "164", text: "aoeui1 [1200] invites you to table #164 (5+1m, 9, x)" });
  const joining = a.act("accept_seek", { challenge_id: "164" });
  await until(() => ws.sent.some((m: any) => m.i[0] === 72 && m.i[1] === 164));
  ws.push({ i: [73, 164, 2, 0, 0], s: ["5+1m, 9, x", "aoeui1", ""] });
  assert.deepEqual(await joining, {});
  assert.deepEqual(ws.sent.at(-1), { i: [83, 164, 1] });               // the free seat
  ws.push({ i: [88, 164, 70, 10, 1] });
  await until(() => ws.sent.some((m: any) => m.i[0] === 85));
  // decline another invitation
  ws.push({ i: [75, 170], s: ["someone invites you; accept?", "someone"] });
  await until(() => a.invites.has(170));
  await a.act("decline_invite", { challenge_id: "170" });
  assert.deepEqual(ws.sent.at(-1), { i: [74, 170], s: ["someone"] });
  await a.stop();
});

test("PlayOK: 'ignore invitations' follows whether the person is taking games, other preferences unchanged", async () => {
  const f = fakePlatform([(r) => r.url.endsWith("/en/go/") ? { text: "<script>window.ge = 1;\nwindow.ap = 2;</script>" }
    : r.url.includes("login.phtml?js=1") ? { text: '{ "ksession": "s3ss" }' } : undefined]);
  const hub = new Hub(f.platform);
  await hub.store.saveCred("playok", "aoeui1", "secret");
  const a = new PlayOK(hub);
  hub.adapters.set("playok", a);
  await a.start();
  await until(() => f.sockets.length === 1 && a.connected);
  const ws = f.sockets[0];
  ws.push({ i: [18, 0, 0], s: ["aoeui1", "en", "", "go"] });
  await until(() => a.status().signed_in === true);
  const prefsSent = () => (ws.sent as any[]).filter((m) => m.i?.[0] === 52).map((m) => m.s[0]);
  ws.push({ i: [23], s: ["noi=0&nop=1&prb=0&snd=1&_bd=3"] });       // available: nothing to change
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(prefsSent(), []);
  hub.active = false;                                              // the big switch: watching
  await hub.applyAvailable("playok", false);
  assert.deepEqual(prefsSent(), ["noi=1&nop=1&prb=0&snd=1&_bd=3"]);
  hub.active = true;
  await hub.applyAvailable("playok", true);
  assert.deepEqual(prefsSent().at(-1), "noi=0&nop=1&prb=0&snd=1&_bd=3");
  await a.stop();
});
