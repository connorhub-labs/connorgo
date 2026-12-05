/** Round 17: PlayGo's own game list on Home (either side to move), our sent challenges as PlayGo has them,
 *  and the Connection log hiding secrets by key name only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { PlayGo } from "../src/playgo";
import { redact, secretKey } from "../src/gamelog";
import { fakePlatform, fakeClient } from "./fake";

function playgo(answers: Record<string, any>) {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  const p = new PlayGo(hub);
  p.connected = true; p.user = { id: "u1", username: "testacct", display: "TestAcct" };
  const asked: string[] = [];
  (p as any).rest = async (_m: string, path: string) => {
    asked.push(path);
    if (path in answers) return typeof answers[path] === "function" ? answers[path]() : answers[path];
    throw new Error("PlayGo: not here");
  };
  const sent: any[] = [];
  (p as any).ws = { send: (t: string) => sent.push(JSON.parse(t)) };
  const page = fakeClient();
  hub.clients.add(page);
  return { p, hub, asked, sent, page, f };
}

test("PlayGo Home: the player's game list puts an unfinished game on Home whoever is to move, joined at its real size", async () => {
  const { p, asked, sent, page } = playgo({
    "/me/active-game": { ok: true },
    "/me/correspondence-games": { ok: true, games: [] },              // their move: not in this list
    "/challenges/accepted": { ok: true, challenges: [] },
    "/challenges/sent": { ok: true, challenges: [] },
    "/users/TestAcct/games?limit=50": { ok: true, games: [
      { gameId: "g-3day", size: 9, playerBlackName: "aoeui1", playerWhiteName: "TestAcct", gameEnded: false, createdAt: 1764600000 },
      { gameId: "g-old", size: 19, playerBlackName: "TestAcct", playerWhiteName: "x", gameEnded: true, winner: "x" },
      { gameId: "g-other", size: 9, playerBlackName: "a", playerWhiteName: "b", gameEnded: false } ] },
  });
  const games = await p.act("games", {});
  assert.ok(asked.includes("/users/TestAcct/games?limit=50"), "PlayGo's own list, by display name");
  assert.deepEqual(games.map((g: any) => [g.id, g.color, g.opponent, g.size, g.my_turn]), [["g-3day", "white", "aoeui1", "9x9", false]],
    "before PlayGo sends the game itself it's on Home from the list, as THEIR MOVE");
  const conn = sent.find((m) => m.action === "connectToGame" && m.gameId === "g-3day");
  assert.equal(conn.size, 9, "connectToGame with the game's real board size, as PlayGo's client does (it was 19)");
  assert.ok(!sent.some((m) => m.gameId === "g-old" || m.gameId === "g-other"));
  assert.ok(page.got.some((e: any) => e.ev === "games" && e.games.length === 1));
  // PlayGo's "joined" has no colour for us: the list says which side we are; now it's our move
  await p.onMessage({ type: "joined", gameId: "g-3day", size: 9, moves: [{ x: 3, y: 3, color: 1 }, { x: 5, y: 5, color: 2 }, { x: 3, y: 5, color: 1 }],
                      turn: 1, players: { black: { username: "aoeui1" }, white: { username: "TestAcct" } }, gameEnded: false });
  await p.refreshOverview();
  assert.deepEqual(p.overview.map((g: any) => [g.id, g.color, g.my_turn, g.moves]), [["g-3day", "white", true, 3]]);
});

test("PlayGo Home: a game from /me/correspondence-games shows as YOUR MOVE even before PlayGo sends it", async () => {
  const { p, sent } = playgo({
    "/me/correspondence-games": { ok: true, games: [{ gameId: "g-c", fromUserId: "u2", fromDisplayName: "aoeui1", size: 9, moveNumber: 4 }] },
    "/users/TestAcct/games?limit=50": { ok: true, games: [{ gameId: "g-c", size: 9, playerBlackName: "TestAcct", playerWhiteName: "aoeui1", gameEnded: false }] },
    "/challenges/sent": { ok: true, challenges: [] },
  });
  await p.refreshOverview(0, true);
  assert.deepEqual(p.overview.map((g: any) => [g.id, g.color, g.opponent, g.my_turn]), [["g-c", "black", "aoeui1", true]]);
  assert.equal(sent.find((m) => m.action === "connectToGame").size, 9);
});

test("PlayGo: the player's list is fetched on Refresh, but at most once a minute after moves", async () => {
  const { p, asked } = playgo({ "/users/TestAcct/games?limit=50": { ok: true, games: [] }, "/challenges/sent": { ok: true, challenges: [] } });
  await p.refreshOverview(0, true);
  await p.refreshOverview();
  assert.equal(asked.filter((x) => x.startsWith("/users/")).length, 1);
  assert.equal(asked.filter((x) => x === "/challenges/sent").length, 1);
  await p.act("games", {});
  assert.equal(asked.filter((x) => x.startsWith("/users/")).length, 2, "Refresh always asks");
});

test("PlayGo: what the lists answered is a line in ConnorGo's log, written again only when it changes", async () => {
  const { p, f } = playgo({ "/me/correspondence-games": { ok: true, games: [] }, "/challenges/sent": { ok: true, challenges: [] },
                            "/users/TestAcct/games?limit=50": { ok: true, games: [] } });
  const lines: string[] = [];
  const info = f.platform.log.info.bind(f.platform.log);
  (f.platform.log as any).info = (s: string) => { lines.push(s); info(s); };
  await p.refreshOverview(0, true);
  await p.refreshOverview(0, true);
  assert.equal(lines.filter((s) => s.startsWith("PlayGo /me/correspondence-games → ")).length, 1);
  assert.ok(lines.some((s) => s.startsWith("PlayGo /users/<you>/games → []")));
  assert.ok(lines.some((s) => s.startsWith("PlayGo /challenges/sent → ")));
});

test("PlayGo: our sent challenge shows its real state from /challenges/sent; one PlayGo dropped is said, not kept waiting", async () => {
  const day = 86400, t0 = Date.now() / 1000;
  let list: any[] = [{ gameId: "ch1", size: 9, initialTime: 300, increment: 20, challengerColor: "black", komi: 6.5, createdAt: Math.round(t0 - 3 * day) }];
  const { p, page } = playgo({ "/challenges/received": { ok: true, challenges: [] }, "/challenges/sent": () => ({ ok: true, challenges: list }) });
  p.sentCh.set("ch1", { to: "aoeui1", text: "9×9" });             // what we kept when we sent it
  await p.loadChallenges();
  let card = p.seeksMsg().seeks.find((s: any) => s.id === "ch:ch1");
  assert.equal(card.user, "Waiting for aoeui1 to answer…", "the name we sent it to (PlayGo's list may not carry it)");
  assert.equal(card.time, "challenge sent 3 days ago — still open on PlayGo");
  list = [];
  page.got.length = 0;
  await p.loadSent();
  assert.equal(p.seeksMsg().seeks.length, 0);
  assert.ok(page.got.some((e: any) => e.ev === "notice" && e.text === "PlayGo: your challenge to aoeui1 isn't open any more"));
});

test("PlayGo: a challenge accepted while away isn't reported as 'not open any more'", async () => {
  const { p, page } = playgo({ "/challenges/accepted": { ok: true, challenges: [{ gameId: "ch2" }] }, "/challenges/sent": { ok: true, challenges: [] } });
  p.sentCh.set("ch2", { to: "aoeui1", text: "9×9" });
  await p.refreshOverview(0, true);
  assert.ok(!page.got.some((e: any) => e.ev === "notice" && /isn't open/.test(e.text)));
  assert.ok(!p.sentCh.has("ch2"));
});

test("Connection log: secrets are hidden by key name (password, token, jwt, auth, csrf, secret, cookie…), flags like 'private' stay", () => {
  for (const k of ["password", "auth", "chat_auth", "user_jwt", "jwt", "IdToken", "idToken", "accessToken", "csrf_token", "csrftoken",
                   "secret", "Cookie", "set-cookie", "sessionid", "Authorization", "privateKey", "api_key", "apiKey", "key", "superchat_secret"])
    assert.equal(secretKey(k), true, k);
  for (const k of ["private", "passes", "pass", "authorName", "monkey", "keys_pressed", "ranked", "player_id", "tokenize_me_not"])
    assert.equal(secretKey(k), false, k);
  const gd = { private: false, auth: "abc", game_id: 9, players: { black: { username: "web" } }, privateKey: "pk", authenticated: true,
               jwt: null, password: "pw" };
  assert.deepEqual(redact(gd), { private: false, auth: "[redacted]", game_id: 9, players: { black: { username: "web" } },
                                 privateKey: "[redacted]", authenticated: true, jwt: null, password: "[redacted]" });
  assert.deepEqual(redact({ token: true, auth: { a: 1 } }), { token: true, auth: "[redacted]" }, "a yes/no flag isn't a secret; anything else under the key is");
});
