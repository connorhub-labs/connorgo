/** Round 27: a network drop that leaves the socket "open" (no close frame — Android airplane mode for 12 s). Each
 *  adapter notices (its pulse, or our move not coming back), reconnects at once, rejoins the game and finishes the
 *  action; the page says "Connection lost — reconnecting…" while it's off. The fake socket's `silent` mode is that
 *  drop: what's sent goes nowhere, nothing arrives, no close event. */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { Liveness } from "../src/live";
import { OGS } from "../src/ogs";
import { PlayGo } from "../src/playgo";
import { Fox } from "../src/fox";
import { IGS } from "../src/igs";
import { fakePlatform, fakeClient, until } from "./fake";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => { for (const s of stops.splice(0)) await s().catch(() => {}); });
const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");

test("Liveness: probes after a quiet spell, gives the connection up after the dead time, and only watches when asked to", async () => {
  let probes = 0, dead = 0, watch = false;
  const l = new Liveness({ quietMs: 30, deadMs: 90, tickMs: 5, probe: () => probes++, dead: () => dead++ });
  l.start();
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(probes >= 1 && dead === 0);
  l.seen();                                                          // something arrived: alive again
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(dead, 1);
  const w = new Liveness({ quietMs: 20, deadMs: 40, tickMs: 5, dead: () => dead++, when: () => watch });
  w.start();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(dead, 1, "not watched while `when` is false (e.g. no game of ours in play)");
  watch = true;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(dead, 2);
  w.stop();
});

test("OGS: a socket that goes silent (no close) is found dead by its pulse and replaced at once", async () => {
  const f = fakePlatform([(r) => r.url.endsWith("/api/v1/ui/config") ? { text: JSON.stringify({ csrf_token: "c", user: { id: 0, anonymous: true } }) } : undefined]);
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  ogs.quietMs = 60; ogs.deadMs = 200;
  hub.adapters.set("ogs", ogs);
  hub.liveGameOn = () => true;                                      // (the pulse watches while a live game of ours is on)
  const pg = fakeClient();
  hub.clients.add(pg);
  await ogs.start();
  stops.push(() => ogs.stop());
  await until(() => ogs.connected && f.sockets.length === 1);
  const ws = f.sockets[0];
  ws.push(["net/pong", { client: Date.now(), server: Date.now() }]);
  ws.silent = true;                                                  // the drop: no close event comes
  await until(() => f.sockets.length === 2 && ogs.connected, 3000);
  assert.ok(ws.closed, "the dead socket was closed");
  assert.ok(ws.lost.some((m: any) => m[0] === "net/ping"), "it was probed first");
  assert.ok(pg.got.some((e: any) => e.ev === "status" && e.servers?.ogs?.connected === false), "the page was told it's off meanwhile");
});

/** PlayGo signed in (a token that still works: no Cognito sign-in on a reconnect), with our 9×9 game, our move. */
async function playgo() {
  const f = fakePlatform([(r) => r.url.includes("api2.playgo.gg") ? { text: '{"ok":true}' } : undefined]);
  const hub = new Hub(f.platform);
  const p = new PlayGo(hub);
  p.user = { id: "u1", username: "test" }; p.idToken = "tok"; p.tokenExp = Date.now() / 1000 + 3600;
  (p as any).signedGen = (p as any).loginGen;
  p.moveWaitMs = 150; p.reconnectWaitMs = 3000;
  p.pause = async () => {}; p.resignRevive = false;                  // (the checks after a resign: no waiting in a test)
  p.watching.add("g9");                                              // the game is open on the page
  hub.adapters.set("playgo", p);
  const pg = fakeClient();
  hub.clients.add(pg);
  await p.start();
  stops.push(() => p.stop());
  await until(() => p.connected && f.sockets.length === 1);
  const joined = (moves: any[]) => ({ type: "joined", gameId: "g9", size: 9, color: 1, gameEnded: false, moves, turn: moves.length % 2,
                                      players: { black: { username: "test" }, white: { username: "aoeui1" } } });
  f.sockets[0].push(joined([{ x: 4, y: 4, color: 1 }, { x: 6, y: 6, color: 2 }]));
  await until(() => p.games.has("g9"));
  // the server's side of a new socket: answer connectToGame with the game as it stands
  const serve = (ws: any, moves: any[]) => setInterval(() => {
    if (ws.sent.some((m: any) => m.action === "connectToGame" && m.gameId === "g9") && !ws._joined) { ws._joined = true; ws.push(joined(moves)); }
  }, 5);
  return { f, hub, p, pg, joined, serve };
}

test("PlayGo: our move into a silently dead socket → reconnect, rejoin the game, send it again; never 'not connected'", async () => {
  const { f, p, serve } = await playgo();
  const old = f.sockets[0];
  old.silent = true;                                                 // airplane mode for 12 s: no close event
  const playing = p.act("move", { game_id: "g9", x: 2, y: 2 });
  await until(() => f.sockets.length === 2, 3000);                   // our move didn't come back: a new socket at once
  const ws2 = f.sockets[1];
  const timer = serve(ws2, [{ x: 4, y: 4, color: 1 }, { x: 6, y: 6, color: 2 }]);   // the move never reached PlayGo
  await until(() => ws2.sent.some((m: any) => m.action === "playMove"), 3000);
  ws2.push({ type: "move", gameId: "g9", x: 2, y: 2, color: 1, moveNumber: 3 });
  assert.equal(await playing, null);
  clearInterval(timer);
  assert.ok(old.closed, "the dead socket was given up");
  assert.ok(old.lost.some((m: any) => m.action === "playMove"), "the first send went nowhere");
  assert.ok(ws2.sent.findIndex((m: any) => m.action === "connectToGame") < ws2.sent.findIndex((m: any) => m.action === "playMove"),
            "rejoined before sending again");
  assert.equal(p.norm("g9").moves.length, 3);
});

test("PlayGo: if the move did reach PlayGo before the drop, the rejoined game has it and it isn't sent twice", async () => {
  const { f, p, serve } = await playgo();
  f.sockets[0].silent = true;
  const playing = p.act("move", { game_id: "g9", x: 2, y: 2 });
  await until(() => f.sockets.length === 2, 3000);
  const timer = serve(f.sockets[1], [{ x: 4, y: 4, color: 1 }, { x: 6, y: 6, color: 2 }, { x: 2, y: 2, color: 1 }]);
  assert.equal(await playing, null);
  clearInterval(timer);
  assert.ok(!f.sockets[1].sent.some((m: any) => m.action === "playMove"));
});

test("PlayGo: an action while the connection is down waits for it (reconnects now), instead of 'PlayGo is not connected'", async () => {
  const { f, p } = await playgo();
  (p as any).kick.clear();
  f.sockets[0].close();                                              // a drop the adapter did see
  await until(() => !p.connected || f.sockets.length === 2);
  await p.act("resign", { game_id: "g9" });
  assert.ok(f.sockets.length >= 2 && f.sockets.at(-1)!.sent.some((m: any) => m.action === "resign"), "sent on the new socket");
});

test("PlayGo: 'game not found' for our live game reconnects and rejoins, instead of saying 'that game is gone'", async () => {
  const { f, p, pg, serve } = await playgo();
  pg.got.length = 0;
  f.sockets[0].push({ type: "error", message: "game_not_found" });
  await until(() => f.sockets.length === 2, 3000);
  const timer = serve(f.sockets[1], [{ x: 4, y: 4, color: 1 }, { x: 6, y: 6, color: 2 }]);
  await until(() => pg.got.some((e: any) => e.ev === "notice" && /reconnected to your game/.test(e.text)), 3000);
  clearInterval(timer);
  assert.ok(!pg.got.some((e: any) => /that game is gone/.test(JSON.stringify(e))));
});

test("Fox: its pulse watches only while a game of ours against a person is in play", () => {
  const f = new Fox(new Hub(fakePlatform([]).platform));
  assert.equal(f.livePlay(), false);
  f.mine.set("g", [1, 2]); f.games.set("g", { phase: "play", ai: false });
  assert.equal(f.livePlay(), true);
  f.games.get("g").ai = true;
  assert.equal(f.livePlay(), false, "not an AI game (the AI server answers differently)");
  f.games.get("g").ai = false; f.games.get("g").phase = "finished";
  assert.equal(f.livePlay(), false);
});

test("IGS: 'are you there' every 20 s while a game of ours is in play (it was every 4 minutes); IGS's silence drops the line", () => {
  const g = new IGS(new Hub(fakePlatform([]).platform));
  const sent: [string, number | undefined][] = [];
  (g as any).cmd = (t: string, ms?: number) => { sent.push([t, ms]); return Promise.resolve([]); };
  (g as any).watchdog = async () => {};
  for (let b = 1; b <= 6; b++) g.beatTick(b);
  assert.equal(sent.length, 0, "no game: every 24 beats only");
  (g as any).liveGame = () => true;
  for (let b = 1; b <= 6; b++) g.beatTick(b);
  assert.deepEqual(sent, [["ayt", 8000], ["ayt", 8000], ["ayt", 8000]]);
});

test("the page: the game view says 'Connection lost — reconnecting…' while its server is off, and when it's back", () => {
  const p = page();
  assert.ok(p.includes('stt.innerHTML = (!g.archived&&srvState(g.server)[0]==="off") ? `<b>${esc(trT("Connection to {0} lost — reconnecting…",LABEL[g.server]))}</b>`'));
  assert.ok(p.includes('else if(was) toast(trT("Back online — {0} reconnected",LABEL[S.game.server]),"ok");'));
});
