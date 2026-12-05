/** Round 23: PlayOK "Open table" failing says why (PlayOK's own words when it sends any, else that its room may be
 *  full), and frames ConnorGo doesn't handle are logged so a live test shows them; Yike's broadcasts aren't "ranked"
 *  and its link says it needs a Yike login. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { PlayOK } from "../src/playok";
import { Yike } from "../src/yike";
import { fakePlatform, until } from "./fake";

async function signedIn() {
  const f = fakePlatform([(r) => r.url.endsWith("/en/go/") ? { text: "<script>window.ge = 1;\nwindow.ap = 2;</script>" }
    : r.url.includes("login.phtml?js=1") ? { text: '{ "ksession": "s3ss" }' } : undefined]);
  const hub = new Hub(f.platform);
  await hub.store.saveCred("playok", "aoeui1", "secret");
  const a = new PlayOK(hub);
  a.openWaitMs = 30;
  hub.adapters.set("playok", a);
  const lines: string[] = [];
  const info = f.platform.log.info.bind(f.platform.log);
  (f.platform.log as any).info = (m: string) => { lines.push(m); info(m); };
  await a.start();
  await until(() => f.sockets.length === 1 && a.connected);
  const ws = f.sockets[0];
  ws.push({ i: [18, 0, 0], s: ["aoeui1", "en", "", "go"] });
  // the room's tables, as in the live test: bogart, #100–199
  ws.push({ i: [71, 4, 3, 111, 0, 1, 1, 164, 0, 1, 0], s: ["5+5m, 9", "park01", "lcw", "15+5m, 19", "someone", ""] });
  await until(() => a.status().signed_in === true);
  return { f, hub, a, ws, lines };
}

test("PlayOK: no table comes — the error says the room (#100–199) may be full, not a bare timeout", async () => {
  const { a, ws } = await signedIn();
  await assert.rejects(a.act("create_seek", { size: 9, main_time: 420, byo_minutes: 7, rated: false }),
    /PlayOK didn't open a table and didn't say why — its room for tables #100–199 may be full/);
  assert.ok(ws.sent.some((m: any) => m.i[0] === 71 && m.i.length === 1), "the open-table frame went out");
  assert.equal(a.my, null);
  await a.stop();
});

test("PlayOK: what PlayOK sends instead of a table is shown as the reason, and logged", async () => {
  const { a, ws, lines } = await signedIn();
  const opening = a.act("create_seek", { size: 9, main_time: 420, byo_minutes: 7, rated: false });
  await until(() => ws.sent.some((m: any) => m.i[0] === 71));
  ws.push({ i: [57, 3], s: ["this room is full"] });              // (a frame type ConnorGo doesn't know)
  await assert.rejects(opening, /PlayOK didn't open the table: this room is full/);
  assert.ok(lines.some((l) => l.startsWith("PlayOK while opening a table: ") && l.includes("this room is full")));
  await a.stop();
});

test("PlayOK: a frame type ConnorGo doesn't use is logged once a connection (the room list, refusals…)", async () => {
  const { a, ws, lines } = await signedIn();
  ws.push({ i: [24, 5, 100, 0, 200, 32], s: ["bogart", "chengdu"] });
  ws.push({ i: [24, 5, 100, 0, 200, 31], s: ["bogart", "chengdu"] });
  await until(() => lines.some((l) => l.includes("doesn't use")));
  assert.equal(lines.filter((l) => l.startsWith("PlayOK frame ConnorGo doesn't use: ") && l.includes('"i":[24')).length, 1);
  assert.equal(a.roomRange(), "#100–199");
  await a.stop();
});

test("Yike: pro broadcasts aren't labelled ranked; the game's link notes it needs a Yike login", async () => {
  const y = new Yike(new Hub(fakePlatform([]).platform));
  (y as any).list = async () => [{ Id: 199755, Status: 1, HandsCount: 214, BlackName: "A", WhiteName: "B", GameName: "Cup" }];
  const w = await y.act("watchlist", { size: "all" });
  assert.equal(w.games[0].ranked, false);
  (y as any).get = async () => ({ live: { Content: "(;SZ[19];B[pd];W[dp])", Status: 1, GameName: "Cup", BlackPlayer: "A", WhitePlayer: "B" } });
  const { snap } = await y.detail("199755");
  assert.equal(snap.url, "https://home.yikeweiqi.com/#/live/new-room/199755/0/0");
  assert.equal(snap.url_note, "needs a Yike login");
});
