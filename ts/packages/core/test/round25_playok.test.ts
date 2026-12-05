/** Round 25: PlayOK tables in the live test — start is pressed every time PlayOK waits for it (it unseats whoever
 *  doesn't press in its countdown), a lost seat is taken again once and then the table is closed with a notice, a table
 *  that closed before any move shows no result, our table's frames are in its Connection log (in memory), and Cancel
 *  answers. Flags as go.js reads [88, t, mine, table, seat]: mine 4 = seated, 8 = pressed start; table 1 = game on,
 *  4 = awaiting an opponent, 8 = waiting for start. */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { PlayOK } from "../src/playok";
import { fakePlatform, fakeClient, until } from "./fake";

/** every PlayOK adapter a test made, stopped after each test even when it fails (a running one keeps the process alive) */
const made: PlayOK[] = [];
afterEach(async () => { for (const a of made.splice(0)) await a.stop(); });

async function atTable(opp = "guest_x") {
  const f = fakePlatform([(r) => r.url.endsWith("/en/go/") ? { text: "<script>window.ge = 1;\nwindow.ap = 2;</script>" }
    : r.url.includes("login.phtml?js=1") ? { text: '{ "ksession": "s3ss" }' } : undefined]);
  const hub = new Hub(f.platform);
  await hub.store.saveCred("playok", "aoeui1", "secret");
  const a = new PlayOK(hub);
  made.push(a);
  a.openWaitMs = 300; a.startGapMs = 0;
  hub.adapters.set("playok", a);
  const page = fakeClient();
  hub.clients.add(page);
  await a.start();
  await until(() => f.sockets.length === 1 && a.connected);
  const ws = f.sockets[0];
  ws.push({ i: [18, 0, 0], s: ["aoeui1", "en", "", "go"] });
  await until(() => a.status().signed_in === true);
  const opening = a.act("create_seek", { size: 9, main_time: 900, byo_minutes: 5, rated: false, ...(opp ? { opponent: opp } : {}) });
  await until(() => ws.sent.some((m: any) => m.i[0] === 71));
  ws.push({ i: [73, 149, 0, 0, 0], s: ["15+5m, 9, x", "", ""] });
  await opening;
  ws.push({ i: [88, 149, 4, 4, 0] });                               // we sit in seat #1; awaiting an opponent
  await until(() => a.my?.seat === 0);
  return { f, hub, a, ws, page };
}
const starts = (ws: any) => ws.sent.filter((m: any) => m.i[0] === 85 && m.i[1] === 149).length;

test("PlayOK: start is pressed every time PlayOK waits for it — the guest's second try after missing the countdown starts the game", async () => {
  const { a, ws } = await atTable();
  ws.push({ i: [70, 149, 2, 1, 1], s: ["15+5m, 9, x", "aoeui1", "guest_x"] });
  ws.push({ i: [88, 149, 4, 8, 0] });                               // the guest sat down: waiting for start
  await until(() => starts(ws) === 1);
  ws.push({ i: [88, 149, 12, 8, 0] });                              // we pressed; the guest hasn't
  ws.push({ i: [88, 149, 4, 4, 0] });                               // the countdown ran out: PlayOK unseated the guest
  ws.push({ i: [88, 149, 4, 8, 0] });                               // the guest sits again: start has to be pressed again
  await until(() => starts(ws) === 2);
  assert.equal(a.my?.seat, 0, "still seated");
  ws.push({ i: [88, 149, 12, 9, 0] });                              // both pressed: the game is on
  await until(() => a.my?.started === true);
  ws.push({ i: [88, 149, 4, 8, 0] });                               // (after the game: no automatic start of another)
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(starts(ws), 2);
});

test("PlayOK: our seat taken while the table waits → sit again once; taken again → the table is closed and that's said", async () => {
  const { a, ws, page } = await atTable();
  ws.push({ i: [88, 149, 0, 4, -1] });                              // seat #1 empty: we're not seated any more
  await until(() => ws.sent.filter((x: any) => x.i[0] === 83 && x.i[1] === 149).length === 2);   // (the first was the open)
  ws.push({ i: [88, 149, 4, 4, 0] });                               // back in the seat
  ws.push({ i: [88, 149, 0, 4, -1] });                              // and gone again
  await until(() => page.got.some((e: any) => e.ev === "notice" && /PlayOK took your seat at table #149, so ConnorGo closed it/.test(e.text)));
  assert.equal(a.my, null);
  assert.ok(ws.sent.some((m: any) => m.i[0] === 73 && m.i[1] === 149), "the table is left");
  assert.deepEqual(a.seeksMsg().seeks, [], "Play no longer shows it waiting");
});

test("PlayOK: a table that closed before any move shows no result (it said 'Game over. <you> wins')", async () => {
  const { a, ws } = await atTable("");
  ws.push({ i: [70, 149, 0, 1, 1], s: ["15+5m, 9, x", "aoeui1", "stranger"] });
  ws.push({ i: [88, 149, 4, 8, 0] });
  await until(() => starts(ws) === 1);
  ws.push({ i: [88, 149, 12, 9, 0] });                              // the game started…
  ws.push({ i: [90, 149, 2, -1, 0, 0] });                           // …and the table closed at once: over, result 0, no moves
  ws.push({ i: [88, 149, 4, 4, 0] });
  await until(() => a.normMine().phase === "finished");
  const g = a.normMine();
  assert.deepEqual([g.moves.length, g.winner, g.outcome], [0, null, "The table closed before the game started"]);
});

test("PlayOK: our table's frames are in its Connection log (in memory), with the open, the seat flags and the start", async () => {
  const { a, ws, hub } = await atTable();
  ws.push({ i: [88, 149, 4, 8, 0] });
  await until(() => starts(ws) === 1);
  const fr = a.framesFor("149")!;
  assert.ok(fr.some((x: any) => x.dir === "out" && x.data.i[0] === 71), "the open-table frame");
  assert.ok(fr.some((x: any) => x.dir === "in" && x.data.i[0] === 73), "PlayOK's answer");
  assert.ok(fr.some((x: any) => x.dir === "in" && x.data.i[0] === 88), "the seat / start flags");
  assert.ok(fr.some((x: any) => x.dir === "out" && x.data.i[0] === 85), "our start");
  assert.ok(fr.some((x: any) => x.dir === "out" && x.data.i[0] === 95 && x.data.s[0] === "guest_x"), "the invitation");
  const c = fakeClient();
  hub.clients.add(c);
  await (hub as any).handle(c, { id: 7, op: "connection_log", server: "playok", game_id: "149", limit: 300 });
  assert.ok(c.got.find((e: any) => e.re === 7).data.frames.length >= 5);
  assert.ok(!JSON.stringify(fr).includes("s3ss"), "no session in it");
});

test("PlayOK: Cancel on our table answers ok (the page's done/failed feedback)", async () => {
  const { a, ws } = await atTable();
  assert.deepEqual(await a.act("cancel_seek", { challenge_id: "149" }), { ok: true, closed: "149" });
  assert.ok(ws.sent.some((m: any) => m.i[0] === 73 && m.i[1] === 149));
  assert.equal(a.my, null);
});
