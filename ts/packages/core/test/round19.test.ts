/** Round 19: a PlayGo game we resign ends in ConnorGo (PlayGo didn't send this connection the end), PlayGo games
 *  get a game log (Connection log) without tokens, and our challenge withdrawal is the web client's own call. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { PlayGo } from "../src/playgo";
import { StorageGameLog } from "../src/gamelog";
import { type Json } from "../src/util";
import { fakePlatform, fakeClient } from "./fake";

/** Let pending work run until `cond` holds (no wall-clock timing: the re-reads after a resign are stepped by the
 *  test through PlayGo.pause, so a slow machine can't make them race the test). */
async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 2000 && !cond(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(cond(), what);
}

async function setup(answers: Record<string, any> = {}, log = false) {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  if (log) hub.gamelog = await StorageGameLog.open(f.platform.storage, f.platform.log);
  const p = new PlayGo(hub);
  p.connected = true; p.user = { id: "u1", username: "test" };
  p.pause = async () => {};                  // the checks after a resign run at once (test 2 steps them itself)
  p.moveWaitMs = 0;                          // (no server here to show a move back: round 27's tests cover that wait)
  p.resignRevive = false;
  const asked: string[] = [];
  (p as any).rest = async (method: string, path: string, body?: Json) => {
    asked.push(`${method} ${path}${body ? " " + JSON.stringify(body) : ""}`);
    const a = answers[path];
    if (a !== undefined) return typeof a === "function" ? a() : a;
    throw new Error("PlayGo: not here");
  };
  const sent: Json[] = [];
  (p as any).ws = { send: (t: string) => sent.push(JSON.parse(t)) };
  const page = fakeClient();
  hub.clients.add(page);
  // game b0d5835eaa8d as in the live test: we're Black on 9×9, two moves in, our move
  await p.onMessage({ type: "joined", gameId: "b0d5835eaa8d", size: 9, color: 1, isFriendGame: true, gameEnded: false,
                      moves: [{ x: 4, y: 4, color: 1 }, { x: 6, y: 6, color: 2 }], turn: 0,
                      players: { black: { username: "test" }, white: { username: "aoeui1" } } });
  return { f, hub, p, asked, sent, page };
}

test("PlayGo: after our resign the game ends in ConnorGo from PlayGo's record when no end comes on the socket", async () => {
  const { p, asked, sent, page } = await setup({
    "/games/b0d5835eaa8d": { ok: true, game: { gameId: "b0d5835eaa8d", gameEnded: true, winner: "aoeui1", winnerColor: "white", winReason: "resign",
                                               moves: [[4, 4], [6, 6]] } },
  });
  assert.equal(p.norm("b0d5835eaa8d").phase, "play");
  await p.act("resign", { game_id: "b0d5835eaa8d" });
  assert.deepEqual(sent.filter((m) => m.action === "resign"), [{ action: "resign", gameId: "b0d5835eaa8d" }], "the web client's own frame");
  await until(() => p.norm("b0d5835eaa8d").phase === "finished", "the game ends from PlayGo's record");
  const n = p.norm("b0d5835eaa8d");
  assert.equal(n.winner, "white");
  assert.equal(n.outcome, "W+Resign");
  assert.ok(asked.includes("GET /games/b0d5835eaa8d"));
  assert.ok(page.got.some((e: any) => e.ev === "game" && e.game.id === "b0d5835eaa8d" && e.game.phase === "finished"));
  await p.refreshOverview(0, true);
  assert.deepEqual(p.overview, [], "no longer on Home as YOUR MOVE");
});

test("PlayGo: the record not over yet → ConnorGo asks for the game again on the socket, and its end then counts", async () => {
  let ended = false;
  const { p, sent, asked } = await setup({ "/games/b0d5835eaa8d": () => ({ ok: true, game: ended ? { gameEnded: true, winnerColor: 2, winReason: "resign" } : { gameEnded: false } }) });
  // each wait between checks is a gate the test opens
  const gates: (() => void)[] = [];
  p.pause = () => new Promise<void>((r) => gates.push(r));
  await p.act("resign", { game_id: "b0d5835eaa8d" });
  await until(() => gates.length === 1, "waiting before the first check");
  gates[0]();
  await until(() => gates.length === 2, "first check done, waiting before the second");
  assert.equal(asked.filter((a) => a === "GET /games/b0d5835eaa8d").length, 1);
  assert.equal(p.norm("b0d5835eaa8d").phase, "play", "PlayGo's record isn't over yet");
  assert.ok(sent.some((m) => m.action === "connectToGame" && m.gameId === "b0d5835eaa8d" && m.size === 9));
  ended = true;
  gates[1]();
  await until(() => p.norm("b0d5835eaa8d").phase === "finished", "the second check ends it");
  assert.equal(gates.length, 2, "no third check once it's over");
  assert.equal(p.norm("b0d5835eaa8d").winner, "white");
});

test("PlayGo: a 'gameOver' message (reason, won) ends the game with the right winner", async () => {
  const { p } = await setup({ "/games/b0d5835eaa8d": { ok: true, game: { gameEnded: true } } });
  await p.onMessage({ type: "gameOver", gameId: "b0d5835eaa8d", reason: "resign", won: false, size: 9 });
  const n = p.norm("b0d5835eaa8d");
  assert.equal(n.phase, "finished");
  assert.equal(n.winner, "white", "we (Black) didn't win");
  assert.equal(n.outcome, "W+Resign");
});

test("PlayGo: a game Home still has but PlayGo's own list shows over is ended from its record", async () => {
  const { p } = await setup({
    "/users/test/games?limit=50": { ok: true, games: [{ gameId: "b0d5835eaa8d", size: 9, playerBlackName: "test", playerWhiteName: "aoeui1", gameEnded: true, winner: "aoeui1" }] },
    "/games/b0d5835eaa8d": { ok: true, game: { gameEnded: true, winner: "aoeui1", winReason: "resign" } },
    "/challenges/sent": { ok: true, challenges: [] },
  });
  await p.refreshOverview(0, true);
  assert.equal(p.norm("b0d5835eaa8d").phase, "finished");
  assert.equal(p.norm("b0d5835eaa8d").winner, "white", "the winner's name gives the colour");
});

test("PlayGo games get a game log: the Connection log shows the frames and the resign, without tokens", async () => {
  const { f, hub, p } = await setup({ "/games/b0d5835eaa8d": { ok: true, game: { gameEnded: true, winnerColor: "white", winReason: "resign" } } }, true);
  (p as any).idToken = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJlc2lnbmF0dXJl";
  hub.adapters.set("playgo", p as any);
  await p.act("move", { game_id: "b0d5835eaa8d", x: 2, y: 2 });
  await (hub as any).handle(fakeClient(), { id: 1, op: "resign", server: "playgo", game_id: "b0d5835eaa8d" });
  await until(() => p.norm("b0d5835eaa8d").phase === "finished", "the game ends");
  await (hub.gamelog as any).flush();
  const names = await f.platform.storage.list("gamelogs/");
  assert.ok(names.some((n: string) => /-playgo-b0d5835eaa8d\.jsonl$/.test(n)), "a PlayGo file in gamelogs/");
  const fr = await (hub.gamelog as any).frames("playgo", "b0d5835eaa8d");
  assert.ok(fr.some((x: Json) => x.dir === "in" && x.data.msg?.type === "joined"), "from the first frame");
  assert.ok(fr.some((x: Json) => x.dir === "out" && x.data.msg?.action === "playMove"));
  assert.ok(fr.some((x: Json) => x.dir === "out" && x.data.msg?.action === "resign"));
  assert.ok(fr.some((x: Json) => x.dir === "op" && x.data.op === "resign"));
  assert.ok(!JSON.stringify(fr).includes("eyJhbGci"), "no token in the log");
  const text = await f.platform.storage.get(names.find((n: string) => n.includes("playgo"))!);
  assert.ok(!String(text).includes("eyJhbGci"), "nor in the file");
});

test("PlayGo: withdrawing our challenge is the web client's Revoke (POST /challenges/revoke), not decline or resign", async () => {
  const { p, asked, sent } = await setup({ "/challenges/revoke": { ok: true } });
  p.sentCh.set("ch9", { to: "aoeui1", text: "9×9" });
  await p.act("cancel_seek", { challenge_id: "ch:ch9" });
  assert.deepEqual(asked.filter((a) => a.startsWith("POST")), ['POST /challenges/revoke {"gameId":"ch9"}']);
  assert.ok(!sent.some((m) => m.action === "resign" || m.action === "abort"));
});
