/** Round 28: OGS's pulse only during a live game (no "reconnecting" after a finished one); a PlayOK rematch is its own
 *  game (own id, empty chat, both in Completed); PlayOK re-sends a private table's invitation; DGS times are UTC; an
 *  answered undo request is over at once (PlayOK, IGS, PlayGo). */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { OGS } from "../src/ogs";
import { PlayOK, pokGameId, pokTable } from "../src/playok";
import { IGS } from "../src/igs";
import { PlayGo } from "../src/playgo";
import { finishedRows } from "../src/dgs";
import { StorageGameLog } from "../src/gamelog";
import { fakePlatform, fakeClient, until } from "./fake";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => { for (const s of stops.splice(0)) await s().catch(() => {}); });
const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");

test("OGS: with no live game of ours the pulse doesn't watch, so a quiet socket after a game isn't dropped", async () => {
  const f = fakePlatform([(r) => r.url.endsWith("/api/v1/ui/config") ? { text: JSON.stringify({ csrf_token: "c", user: { id: 0, anonymous: true } }) } : undefined]);
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  ogs.quietMs = 40; ogs.deadMs = 120;
  hub.adapters.set("ogs", ogs);
  let live = false;
  hub.liveGameOn = () => live;
  await ogs.start();
  stops.push(() => ogs.stop());
  await until(() => ogs.connected && f.sockets.length === 1);
  f.sockets[0].silent = true;                                       // nothing arrives (as after a game: OGS goes quiet)
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(f.sockets.length, 1, "kept: no game to watch");
  assert.ok(!f.sockets[0].closed);
  live = true;                                                       // during a game it does watch
  await until(() => f.sockets.length === 2, 3000);
});

test("the page: a finished game shows no reconnecting banner or line, whatever the server's state", () => {
  const p = page();
  assert.ok(p.includes('const off=!!g && !g.archived && g.phase!=="finished" && srvState(g.server)[0]==="off";'));
  assert.ok(p.includes('ready(S.game)&&S.game.phase!=="finished"'));
});

async function pokTableGame(opp = "") {
  const f = fakePlatform([(r) => r.url.endsWith("/en/go/") ? { text: "<script>window.ge = 1;\nwindow.ap = 2;</script>" }
    : r.url.includes("login.phtml?js=1") ? { text: '{ "ksession": "s3ss" }' } : undefined]);
  const hub = new Hub(f.platform);
  hub.gamelog = await StorageGameLog.open(f.platform.storage, f.platform.log);
  await hub.store.saveCred("playok", "aoeui1", "secret");
  const a = new PlayOK(hub);
  a.openWaitMs = 300; a.startGapMs = 0; a.reinviteGapS = 0;
  hub.adapters.set("playok", a);
  const pg = fakeClient();
  hub.clients.add(pg);
  await a.start();
  stops.push(() => a.stop());
  await until(() => f.sockets.length === 1 && a.connected);
  const ws = f.sockets[0];
  ws.push({ i: [18, 0, 0], s: ["aoeui1", "en", "", "go"] });
  await until(() => a.status().signed_in === true);
  const opening = a.act("create_seek", { size: 9, main_time: 900, byo_minutes: 5, rated: false, ...(opp ? { opponent: opp } : {}) });
  await until(() => ws.sent.some((m: any) => m.i[0] === 71));
  ws.push({ i: [73, 113, 0, 0, 0], s: ["15+5m, 9, x", "", ""] });
  await opening;
  ws.push({ i: [88, 113, 4, 4, 0] });
  await until(() => a.my?.seat === 0);
  return { f, hub, a, ws, pg };
}

test("PlayOK: a rematch at the same table is its own game — its own id, an empty chat, and Completed keeps both", async () => {
  const { hub, a, ws, pg } = await pokTableGame();
  ws.push({ i: [70, 113, 0, 1, 1], s: ["15+5m, 9, x", "aoeui1", "guest_x"] });
  ws.push({ i: [88, 113, 12, 9, 0] });                              // game 1 is on
  await until(() => a.my?.started === true);
  const id1 = a.normMine().id;
  assert.match(id1, /^113-[0-9a-z]+$/, "table + start time: a table number alone comes back in a later session");
  assert.equal(pokTable(id1), 113);
  ws.push({ i: [92, 113, (2 * 19 + 2) << 2] });
  ws.push({ i: [81, 113], s: ["+ #1 passes"] });
  ws.push({ i: [81, 113], s: ["+ player #2 wins"] });
  ws.push({ i: [90, 113, 2, -1, 1, 0] });                           // over
  ws.push({ i: [88, 113, 4, 4, 0] });
  ws.push({ i: [95, 113], s: ["go", "(;GM[1]SZ[9]KM[5.5]RE[W+5.5];B[cc])"] });
  await until(() => a.normMine().phase === "finished" && a.normMine().outcome === "W+5.5");
  assert.ok(a.normMine().chat.some((c: any) => /player #2 wins/.test(c.text)));
  // Rematch: both press start, a new game at table 113
  await a.act("rematch", { game_id: id1 });
  ws.push({ i: [88, 113, 12, 9, 0] });
  await until(() => a.normMine().id !== id1 && a.normMine().phase === "play");
  const id2 = a.normMine().id;
  assert.equal(pokTable(id2), 113);
  const g2 = a.normMine();
  assert.deepEqual([g2.phase, g2.moves.length, g2.chat.length], ["play", 0, 0], "no moves or chat from the first game");
  assert.equal(g2.name, "Table #113", "the table number stays for PlayOK");
  assert.equal(pokTable("113-2"), 113); assert.equal(pokGameId(113, 2), "113-2"); assert.equal(pokGameId(113), "113");
  ws.push({ i: [91, 113, ((4 * 19 + 4) << 2)] });
  ws.push({ i: [90, 113, 2, -1, 0, 0] });
  ws.push({ i: [88, 113, 4, 4, 0] });
  ws.push({ i: [95, 113], s: ["go", "(;GM[1]SZ[9]KM[5.5]RE[B+3.5];B[ee])"] });
  await until(() => a.normMine().phase === "finished" && a.normMine().outcome === "B+3.5");
  assert.ok(pg.got.some((e: any) => e.ev === "game" && e.game.id === id1 && e.game.outcome === "W+5.5"));
  await (hub.gamelog as any).flush();
  const done = await hub.gamelog.history();
  assert.deepEqual(done.filter((g: any) => g.server === "playok").map((g: any) => [g.id, g.outcome]).sort(),
    [[id1, "W+5.5"], [id2, "B+3.5"]].sort(), "both games are in Completed");
  // the earlier game's id doesn't open the new one
  await assert.rejects(a.act("open", { game_id: id1 }), /That game is over/);
});

test("PlayOK: a private table's invitation goes again (once) when the invited player comes online, and by hand", async () => {
  const { a, ws, pg } = await pokTableGame("guest_x");
  const invites = () => ws.sent.filter((m: any) => m.i[0] === 95 && m.s?.[0] === "guest_x").length;
  assert.equal(invites(), 1);
  assert.equal(a.seeksMsg().seeks[0].invited, "guest_x", "the waiting card knows who's invited (Re-send invite)");
  ws.push({ i: [25, 16, 0, 1500], s: ["someone_else"] });
  ws.push({ i: [25, 16, 0, 1400], s: ["guest_x"] });                  // they come online
  await until(() => invites() === 2);
  assert.ok(pg.got.some((e: any) => e.ev === "notice" && /guest_x is online now — invitation sent again/.test(e.text)));
  ws.push({ i: [25, 16, 0, 1400], s: ["guest_x"] });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(invites(), 2, "only once by itself");
  a.reinviteGapS = 30;
  a.my!.invitedAt = 0;                                               // (a while later: the 3-s guard on the button is past)
  assert.deepEqual(await a.act("resend_invite", { challenge_id: "113" }), { ok: true, to: "guest_x" });
  assert.equal(invites(), 3);
  await assert.rejects(a.act("resend_invite", { challenge_id: "113" }), /just sent/);
  assert.ok(page().includes('data-reinv="${esc(s.id)}">Re-send invite</button>'));
});

test("DGS: game end times are UTC — in Completed they show in the device's time (Pacific: 06:43 UTC is 22:43 the day before)", async () => {
  const tz = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  try {
    const hub = new Hub(fakePlatform([]).platform);
    const rows = finishedRows([{ id: 5, score: "W+R", size: 9, time_lastmove: "2026-12-05 06:43:00",
      black_user: { id: 1, handle: "chris" }, white_user: { id: 2, handle: "x" } }], 1);
    assert.equal(rows[0].utc, true);
    hub.adapters.set("dgs", { name: "dgs", label: "DGS", history: async () => rows } as any);
    const h = await hub.mergedHistory();
    assert.equal(h.games[0].ended, "2026-12-04 22:43:00");
  } finally {
    if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
  }
});

test("PlayOK undo: answering (Allow or Decline) ends the request at once; so does a new move or PlayOK's 'over'", async () => {
  const { a, ws, pg } = await pokTableGame();
  ws.push({ i: [70, 113, 0, 1, 1], s: ["15+5m, 9, x", "aoeui1", "guest_x"] });
  ws.push({ i: [88, 113, 12, 9, 0] });
  await until(() => a.my?.started === true);
  ws.push({ i: [93, 113, 2], s: [""] });                             // they ask
  await until(() => a.normMine().undo?.state === "asked");
  pg.got.length = 0;
  await a.act("undo_decline", { game_id: "113" });
  assert.equal(a.normMine().undo, null);
  assert.ok(pg.got.some((e: any) => e.ev === "game" && e.game.undo === null), "the page's Allow / Decline card goes");
  ws.push({ i: [93, 113, 2], s: [""] });
  await until(() => a.normMine().undo?.state === "asked");
  await a.act("undo_accept", { game_id: "113" });
  assert.equal(a.normMine().undo, null);
  ws.push({ i: [93, 113, 2], s: [""] });
  await until(() => a.normMine().undo?.state === "asked");
  ws.push({ i: [92, 113, (3 * 19 + 3) << 2] });                       // they play on instead
  await until(() => a.normMine().undo === null);
  await a.act("undo_request", { game_id: "113" });                    // and we can ask again
  assert.equal(a.normMine().undo?.state, "asked");
  ws.push({ i: [81, 113], s: ["+ request to undo the turn declined"] });
  await until(() => a.normMine().undo === null);
});

test("IGS undo: declining ends the request at once (the card went, Ask for undo comes back)", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const g = new IGS(hub);
  g.user = { id: "chris", username: "chris" }; g.guest = false; g.connected = true;
  (g as any).cmd = async () => [];
  const pg = fakeClient();
  hub.clients.add(pg);
  for (const l of ["15 Game 12 I: xeno (0 600 -1) vs chris (0 600 -1)", "15   0(B): C3"]) await g.onLine(l);
  g.games.get(12)!.undo = { by: "xeno", state: "asked" };
  await g.act("undo_decline", { game_id: 12 });
  assert.equal(g.games.get(12)!.undo, null);
  assert.ok(pg.got.some((e: any) => e.ev === "undo" && e.game_id === 12 && e.undo === null));
});

test("PlayGo undo: answering ends the request here at once", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const p = new PlayGo(hub);
  p.connected = true; p.user = { id: "u1", username: "test" };
  (p as any).ws = { send: () => {} };
  const pg = fakeClient();
  hub.clients.add(pg);
  await p.onMessage({ type: "joined", gameId: "g1", size: 9, color: 1, moves: [], isFriendGame: true, players: { black: { username: "test" }, white: { username: "x" } } });
  p.games.get("g1").pendingUndo = { by: "u2" };
  await p.act("undo_decline", { game_id: "g1" });
  assert.equal(p.games.get("g1").pendingUndo, null);
  assert.ok(pg.got.some((e: any) => e.ev === "game" && e.game.id === "g1" && !e.game.undo));
});
