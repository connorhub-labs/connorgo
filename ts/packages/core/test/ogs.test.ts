import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { OGS, ogsBoard, ogsGroup, ogsRatingHistory, ogsRatingToRank } from "../src/ogs";
import { fakePlatform, fakeClient, until } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "ogs.json"), "utf8"));

function ogsServer(opts: { password?: string } = {}) {
  return fakePlatform([
    (r) => r.method === "POST" && r.url.endsWith("/api/v0/login")
      ? (JSON.parse(r.body!).password === opts.password
         ? { setCookies: ["sessionid=abc; Path=/; HttpOnly", "csrftoken=t1; Max-Age=3600"] } : { status: 401, text: "bad" })
      : undefined,
    (r) => r.url.endsWith("/api/v1/ui/config")
      ? { text: JSON.stringify((r.headers?.Cookie || "").includes("sessionid=abc")
          ? { csrf_token: "csrf1", user_jwt: "JWT", user: { id: 7, username: "chris", ranking: 25 } }
          : { csrf_token: "csrf0", user: { id: 0, anonymous: true } }) }
      : undefined,
    (r) => r.url.endsWith("/api/v1/ui/overview")
      ? { text: JSON.stringify({ active_games: [{ id: 99, name: "", json: fx.gamedata }] }) } : undefined,
  ]);
}

test("OGS signs in with the saved login, authenticates the socket and lists games", async () => {
  const f = ogsServer({ password: "pw" });
  f.files.set("logins/ogs.cred", "chris\npw\n");
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  hub.adapters.set("ogs", ogs);
  const page = fakeClient();
  await hub.connect(page);
  await ogs.start();
  try {
    await until(() => f.sockets.length === 1 && f.sockets[0].sent.length > 0);
    const ws = f.sockets[0];
    assert.deepEqual(ws.sent[0], ["authenticate", { jwt: "JWT", client: "gobana", client_version: "9.9.9-test", device_id: "connorgo" }]);
    assert.equal(ws.headers.Cookie?.includes("sessionid=abc"), true);
    const { play_caps, automatch, ...st } = ogs.status();
    assert.deepEqual(st, { label: "OGS", connected: true, user: { id: 7, username: "chris", ranking: 25 }, error: null, signed_in: true });
    assert.equal(play_caps.invite, true); assert.equal(automatch, false);
    await until(() => page.got.some((m) => m.ev === "games" && m.games.length === 1));
    const games = page.got.filter((m) => m.ev === "games").pop();
    assert.deepEqual(games.games[0], fx.summary);
    const ov = f.requests.find((r) => r.url.endsWith("/api/v1/ui/overview"))!;
    assert.equal(ov.headers!["X-CSRFToken"], "csrf1");

    // a game arrives: the page gets exactly what the Python version sends
    ws.push(["game/99/gamedata", fx.gamedata]);
    await until(() => page.got.some((m) => m.ev === "game"));
    const g = page.got.find((m) => m.ev === "game");
    const { caps, chat, undo, can_cancel, ...rest } = g.game;      // TS-only additions
    const { pauses_left, ...clk } = rest.clock || {};
    assert.deepEqual({ ...rest, clock: rest.clock ? clk : rest.clock }, fx.norm);
    assert.deepEqual(caps, { undo: true, undo_cancel: true, chat: true, pause: true, cancel: true, rematch: true });

    ws.push(["game/99/move", { move_number: 4, move: [16, 3, 500] }]);
    await until(() => page.got.some((m) => m.ev === "move"));
    assert.deepEqual(page.got.find((m) => m.ev === "move"), { ev: "move", server: "ogs", game_id: 99, move_number: 4, x: 16, y: 3, can_cancel: false });

    // playing a move
    await hub.handle(page, { id: 1, op: "move", server: "ogs", game_id: 99, x: 3, y: 15 });
    assert.deepEqual(ws.sent.at(-1), ["game/move", { game_id: 99, move: "dp" }]);
    assert.deepEqual(page.got.at(-1), { re: 1, ok: true, data: null });

    // a request that waits for OGS's reply
    const done = hub.handle(page, { id: 2, op: "watchlist", server: "ogs", list: "live" });
    await until(() => (ws.sent.at(-1) as any)[0] === "gamelist/query");
    const [, q, rid] = ws.sent.at(-1) as any;
    assert.deepEqual(q, { list: "live", sort_by: "rank", where: { hide_bot_games: true }, from: 0, limit: 50 });
    ws.push([rid, { size: 1, results: [{ id: 5, width: 19, height: 19, black: { username: "a", rank: 35 },
                                          white: { username: "b", professional: true }, move_number: 40, in_middle: true }] }]);
    await done;
    assert.deepEqual(page.got.at(-1).data.games[0], { id: 5, name: null, size: "19x19", black: { name: "a", rank: "6d", id: null },
      white: { name: "b", rank: "pro", id: null }, moves: 40, bot: false, ranked: false, handicap: 0, stage: "middle game" });

    // seeks and bots
    ws.push(["seekgraph/global", fx.seeks_in]);
    await until(() => page.got.some((m) => m.ev === "seeks" && m.seeks.length));
    assert.deepEqual(page.got.filter((m) => m.ev === "seeks").pop(), fx.seeks);
    ws.push(["active-bots", fx.bots_in]);
    await until(() => page.got.some((m) => m.ev === "bots" && m.bots.length));
    assert.deepEqual(page.got.filter((m) => m.ev === "bots").pop(), fx.bots);
  } finally {
    await ogs.stop();
  }
});

test("OGS offers cancelling only before each side has played, and never in tournament or ladder games", () => {
  const ogs = new OGS(new Hub(ogsServer().platform));
  const mv = (n: number) => Array.from({ length: n }, (_, i) => [i, 0, 100]);
  assert.equal(ogs.canCancel({ phase: "play", moves: [] }), true);
  assert.equal(ogs.canCancel({ phase: "play", moves: mv(1) }), true);
  assert.equal(ogs.canCancel({ phase: "play", moves: mv(2) }), false);
  assert.equal(ogs.canCancel({ phase: "play", moves: mv(13) }), false);       // Chris's game: still offered at move 13
  // free handicap: Black's 3 stones are moves too, then White's first
  assert.equal(ogs.canCancel({ phase: "play", free_handicap_placement: true, handicap: 3, moves: mv(3) }), true);
  assert.equal(ogs.canCancel({ phase: "play", free_handicap_placement: true, handicap: 3, moves: mv(4) }), false);
  assert.equal(ogs.canCancel({ phase: "play", tournament_id: 12, moves: [] }), false);
  assert.equal(ogs.canCancel({ phase: "play", ladder_id: 3, moves: [] }), false);
  assert.equal(ogs.canCancel({ phase: "finished", moves: [] }), false);
});

test("OGS without a login watches as a guest and says why", async () => {
  const f = ogsServer();
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  await ogs.start();
  try {
    await until(() => ogs.connected);
    assert.equal(ogs.error, "not signed in (no OGS login saved yet)");
    assert.equal(ogs.status().signed_in, false);
    await assert.rejects(ogs.act("move", { game_id: 1, x: 0, y: 0 }), /Sign in to OGS first/);
  } finally {
    await ogs.stop();
  }
});

test("a wrong password is reported, and relogin uses the new one", async () => {
  const f = ogsServer({ password: "right" });
  f.files.set("logins/ogs.cred", "chris\nwrong\n");
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  await ogs.start();
  try {
    await until(() => ogs.connected);
    assert.match(ogs.error!, /^login failed \(401\)/);
    f.files.set("logins/ogs.cred", "chris\nright\n");
    await ogs.relogin();
    await until(() => ogs.connected && ogs.status().signed_in);
    assert.equal(ogs.error, null);
  } finally {
    await ogs.stop();
  }
});

test("the hub answers unknown servers with an error and keeps a game open while another page watches it", async () => {
  const f = ogsServer();
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  hub.adapters.set("ogs", ogs);
  await ogs.start();
  try {
    await until(() => ogs.connected);
    const a = fakeClient(), b = fakeClient();
    await hub.handle(a, { id: 1, op: "open", server: "kgs", game_id: 1 });
    assert.deepEqual(a.got.at(-1), { re: 1, ok: false, error: "unknown server kgs" });
    await hub.handle(a, { id: 2, op: "open", server: "ogs", game_id: 99 });
    await hub.handle(b, { id: 2, op: "open", server: "ogs", game_id: 99 });
    const ws = f.sockets.at(-1)!;
    await hub.handle(a, { id: 3, op: "close", server: "ogs", game_id: 99 });
    assert.notDeepEqual(ws.sent.at(-1), ["game/disconnect", { game_id: 99 }]);
    await hub.handle(b, { id: 3, op: "close", server: "ogs", game_id: 99 });
    assert.deepEqual(ws.sent.at(-1), ["game/disconnect", { game_id: 99 }]);
  } finally {
    await ogs.stop();
  }
});

test("OGS: undo, chat, pause and challenges in a game", async () => {
  const f = fakePlatform([
    (r) => r.url.includes("/api/v1/players/?username=") ? { text: JSON.stringify({ results: [{ id: 42, username: "Xeno" }] }) } : undefined,
    (r) => r.url.endsWith("/api/v1/players/42/challenge") ? { text: JSON.stringify({ challenge: 5, game: 6 }) } : undefined,
    (r) => r.url.endsWith("/api/v1/me/challenges/77/accept") ? { text: JSON.stringify({ game: 88 }) } : undefined,
  ]);
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  ogs.user = { id: 7, username: "chris", ranking: 25 };
  (ogs as any).session = new (require("../src/session").HttpSession)(f.platform.http);
  const sent: any[] = [];
  (ogs as any).send = async (cmd: string, data: any) => { sent.push([cmd, data]); return null; };
  const page = fakeClient();
  hub.clients.add(page);
  const gd = { game_id: 9, phase: "play", width: 9, height: 9, players: { black: { id: 7, username: "chris" }, white: { id: 42, username: "Xeno" } },
               moves: [[2, 2, 100], [6, 6, 100]], time_control: {} };
  await ogs.onMessage(["game/9/gamedata", gd]);
  // chat comes in on "main"; a replay after reconnecting isn't shown twice; the opponent's malkovich notes aren't shown to us
  const line = (id: string, who: number, name: string, body: string, ch = "main") => ["game/9/chat", { channel: ch, line: { chat_id: id, player_id: who, username: name, body, date: 1 } }];
  await ogs.onMessage(line("a", 42, "Xeno", "hi"));
  await ogs.onMessage(line("a", 42, "Xeno", "hi"));
  await ogs.onMessage(line("b", 42, "Xeno", "secret plan", "malkovich"));
  await ogs.onMessage(line("c", 7, "chris", "hello"));
  assert.deepEqual(ogs.norm(9).chat.map((l: any) => [l.user, l.text, l.mine]), [["Xeno", "hi", false], ["chris", "hello", true]]);
  await ogs.act("chat", { game_id: 9, text: " gg " });
  assert.deepEqual(sent.at(-1), ["game/chat", { game_id: 9, body: "gg", type: "main", move_number: 2 }]);
  // the opponent asks to undo; we allow it and their move comes off
  await ogs.onMessage(["game/9/undo_requested", { move_number: 2, requested_by: 42, undo_move_count: 1 }]);
  assert.deepEqual(ogs.norm(9).undo, { by: "Xeno", role: "white", state: "asked", move_number: 2 });
  await ogs.act("undo_accept", { game_id: 9 });
  assert.deepEqual(sent.at(-1), ["game/undo/accept", { game_id: 9, move_number: 2 }]);
  await ogs.onMessage(["game/9/undo_accepted", { move_number: 2, undo_move_count: 1 }]);
  assert.equal(ogs.norm(9).moves.length, 1); assert.equal(ogs.norm(9).undo, null);
  // we ask; a move by the opponent closes it; declining posts a chat line
  await ogs.act("undo_request", { game_id: 9 });
  assert.deepEqual(sent.at(-1), ["game/undo/request", { game_id: 9, move_number: 1 }]);
  await ogs.onMessage(["game/9/undo_requested", { move_number: 1, requested_by: 7, undo_move_count: 1 }]);
  await ogs.onMessage(["game/9/move", { move_number: 2, move: [5, 5, 10] }]);
  assert.equal(ogs.norm(9).undo, null);
  await ogs.onMessage(["game/9/undo_requested", { move_number: 2, requested_by: 42, undo_move_count: 1 }]);
  await ogs.act("undo_decline", { game_id: 9 });
  assert.equal(sent.at(-1)[1].body, "(declined the undo request)"); assert.equal(ogs.norm(9).undo, null);
  // pause: OGS keeps paused_since after a resume, so pause.paused decides
  await ogs.onMessage(["game/9/clock", { current_player: 7, black_player_id: 7, white_player_id: 42, paused_since: 5,
    pause: { paused: true, paused_since: 5, pause_control: { paused: { pausing_player_id: 7, pauses_left: 4 } } } }]);
  assert.equal(ogs.norm(9).clock.paused, true); assert.equal(ogs.norm(9).clock.pauses_left, 4);
  await ogs.onMessage(["game/9/clock", { current_player: 7, black_player_id: 7, white_player_id: 42, paused_since: 5, pause: { paused: false, pause_control: {} } }]);
  assert.equal(ogs.norm(9).clock.paused, false);
  // challenge a player by name
  const r = await ogs.act("create_seek", { size: 13, opponent: "xeno", handicap: 2, komi: 0.5, rules: "aga", private: true, ranked: true });
  assert.deepEqual(r, { challenge_id: 5, game_id: 6 });
  const body = JSON.parse(f.requests.find((q) => q.url.endsWith("/players/42/challenge"))!.body!);
  assert.deepEqual([body.game.handicap, body.game.komi_auto, body.game.komi, body.game.rules, body.game.private, body.game.ranked], [2, "custom", 0.5, "aga", true, false]);
  // a direct challenge to us arrives and is accepted
  await ogs.onMessage(["notification", { type: "challenge", challenge_id: 77, user: { username: "ann" }, game: { width: 9, height: 9, ranked: false } }]);
  const inv = page.got.filter((e: any) => e.ev === "invite").at(-1);
  assert.deepEqual([inv.from, inv.challenge_id, inv.direct, inv.text], ["ann", 77, true, "9x9 game, free"]);
  assert.deepEqual(await ogs.act("accept_seek", { challenge_id: 77 }), { game_id: 88 });
});

test("OGS live challenges: connect to the challenge's game while waiting, leave it when withdrawn; dead invites drop", async () => {
  const f = fakePlatform([
    (r) => r.url.includes("/api/v1/players/?username=") ? { text: JSON.stringify({ results: [{ id: 42, username: "Xeno" }] }) } : undefined,
    (r) => r.url.endsWith("/api/v1/players/42/challenge") ? { text: JSON.stringify({ challenge: 5, game: 6 }) } : undefined,
    (r) => r.method === "DELETE" && r.url.endsWith("/api/v1/me/challenges/5") ? { text: "{}" } : undefined,
    (r) => r.url.endsWith("/api/v1/me/challenges/78/accept") ? { status: 404, text: JSON.stringify({ error: "Challenge does not exist" }) } : undefined,
  ]);
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  ogs.user = { id: 7, username: "chris", ranking: 25 };
  ogs.connected = true;
  (ogs as any).session = new (require("../src/session").HttpSession)(f.platform.http);
  const sent: any[] = [];
  (ogs as any).send = async (cmd: string, data: any) => { sent.push([cmd, data]); return null; };
  hub.clients.add(fakeClient());
  // a live challenge: keepalive + game/connect (as the official client does)
  await ogs.act("create_seek", { size: 9, opponent: "xeno", time_control: { speed: "live", system: "byoyomi", main_time: 600, periods: 5, period_time: 30 } });
  assert.deepEqual(sent.find((m) => m[0] === "game/connect"), ["game/connect", { game_id: 6, chat: true }]);
  assert.ok(ogs.keepalive.has(5));
  // closing the game page while still waiting doesn't leave the game
  sent.length = 0;
  await ogs.act("close", { game_id: 6 });
  assert.equal(sent.length, 0);
  // withdrawn: stop the keepalive and leave the game
  await ogs.act("cancel_seek", { challenge_id: 5 });
  assert.ok(!ogs.keepalive.has(5));
  // a direct challenge is withdrawn under /me/challenges, as the official client does
  assert.deepEqual(f.requests.filter((q) => q.method === "DELETE").map((q) => q.url.replace(/^.*\/api\/v1/, "")), ["/me/challenges/5"]);
  assert.deepEqual(sent.at(-1), ["game/disconnect", { game_id: 6 }]);
  // accepted: the game stays connected for the player to open
  await ogs.act("create_seek", { size: 9, opponent: "xeno", time_control: { speed: "blitz", system: "byoyomi", main_time: 60, periods: 5, period_time: 10 } });
  sent.length = 0;
  // an active_game for the challenge's game before anyone accepted (no phase, or not both players) keeps it alive
  await ogs.onMessage(["active_game", { id: 6 }]);
  await ogs.onMessage(["active_game", { id: 6, phase: "play", black: { id: 7 } }]);
  assert.ok(ogs.keepalive.has(5));
  // the real start: gamedata for the game in play
  await ogs.onMessage(["game/6/gamedata", { phase: "play", players: { black: { id: 7 }, white: { id: 42 } }, moves: [] }]);
  assert.ok(!ogs.keepalive.has(5));
  assert.ok(!sent.some((m) => m[0] === "game/disconnect"));
  assert.ok(f.logs.some((l: string) => /challenge 5 \(game 6\): keepalive stopped, game started \(gamedata, phase play\)/.test(l)));
  assert.ok(f.logs.some((l: string) => /active_game 6 .*keepalive continues/.test(l)));
  // or an active_game in play with both players
  await ogs.act("create_seek", { size: 9, opponent: "xeno", time_control: { speed: "blitz", system: "byoyomi", main_time: 60, periods: 5, period_time: 10 } });
  ogs.games.delete(6);
  await ogs.onMessage(["active_game", { id: 6, phase: "play", black: { id: 7 }, white: { id: 42 } }]);
  assert.ok(!ogs.keepalive.has(5));
  // an invite whose challenge OGS no longer has is dropped with the usual "isn't open" message
  await ogs.onMessage(["notification", { type: "challenge", challenge_id: 78, user: { username: "ann" }, game: { width: 9, height: 9, ranked: false } }]);
  await assert.rejects(ogs.act("accept_seek", { challenge_id: 78 }), /isn't open any more/);
  assert.ok(!ogs.invites.has(78));
});

test("OGS board: captures, free handicap, groups", () => {
  // white takes black's corner stone (0,0) with (1,0) and (0,1)
  const g = { width: 5, height: 5, moves: [[0, 0], [1, 0], [4, 4], [0, 1]] };
  const b = ogsBoard(g);
  assert.equal(b[0][0], 0);                     // taken
  assert.equal(b[0][1], 2); assert.equal(b[1][0], 2); assert.equal(b[4][4], 1);
  // free handicap: black's two stones first, then white
  const h = ogsBoard({ width: 5, height: 5, handicap: 2, free_handicap_placement: true, moves: [[0, 0], [1, 1], [2, 2]] });
  assert.deepEqual([h[0][0], h[1][1], h[2][2]], [1, 1, 2]);
  // initial stones, white to play first, and a pass
  const i = ogsBoard({ width: 5, height: 5, initial_player: "white", initial_state: { black: "aa", white: "" }, moves: [[3, 3], [-1, -1], [4, 3]] });
  assert.deepEqual([i[0][0], i[3][3], i[3][4]], [1, 2, 2]);
  const grp = ogsGroup(i, 3, 3).stones.map(([x, y]) => `${x},${y}`).sort();
  assert.deepEqual(grp, ["3,3", "4,3"]);
});

test("OGS stone removal: the whole group is marked, and strict seki mode is echoed", async () => {
  const ogs = new OGS(new Hub(ogsServer().platform));
  ogs.user = { id: 7, username: "chris", ranking: 25 };
  const sent: any[] = [];
  (ogs as any).send = async (cmd: string, data: any) => { sent.push([cmd, data]); return null; };
  // black: c3 d3 (2,2) (3,2); white: a1
  ogs.games.set(3, { phase: "stone removal", width: 9, height: 9, players: { black: { id: 7 }, white: { id: 8 } },
                     moves: [[2, 2], [0, 0], [3, 2], [-1, -1]], removed: "" });
  await ogs.act("mark_dead", { game_id: 3, x: 3, y: 2 });
  const [cmd, d] = sent.at(-1);
  assert.equal(cmd, "game/removed_stones/set");
  assert.equal(d.removed, true);
  assert.deepEqual(d.stones.match(/../g).sort(), ["cc", "dc"]);
  // OGS echoes the marks; tapping a marked stone brings the group back
  await ogs.onMessage(["game/3/removed_stones", { removed: true, stones: "dccc" }]);
  await ogs.act("mark_dead", { game_id: 3, x: 2, y: 2 });
  assert.equal(sent.at(-1)[1].removed, false);
  // strict seki mode as OGS has it
  await ogs.act("accept_score", { game_id: 3 });
  assert.equal(sent.at(-1)[1].strict_seki_mode, false);
  await ogs.onMessage(["game/3/removed_stones", { strict_seki_mode: true }]);
  await ogs.act("accept_score", { game_id: 3 });
  assert.deepEqual(sent.at(-1), ["game/removed_stones/accept", { game_id: 3, stones: "dccc", strict_seki_mode: true }]);
});

test("OGS live challenge: an object-valued game is unwrapped, and a dropped socket comes back in under a second", async () => {
  const f = ogsServer({ password: "pw" });
  f.files.set("logins/ogs.cred", "chris\npw\n");
  const routes = f.platform.http.request.bind(f.platform.http);
  (f.platform.http as any).request = async (r: any) => r.method === "POST" && r.url.endsWith("/api/v1/challenges")
    ? { status: 200, url: r.url, headers: {}, setCookies: [], text: JSON.stringify({ challenge: 31, game: { id: 32, name: "x" } }) }
    : routes(r);
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  await ogs.start();
  try {
    await until(() => ogs.connected && ogs.status().signed_in);
    const r = await ogs.act("create_seek", { size: 9, time_control: { speed: "live", system: "byoyomi", main_time: 600, periods: 5, period_time: 30 } });
    assert.deepEqual(r, { challenge_id: 31, game_id: 32 });
    assert.deepEqual(ogs.keepalive.get(31)?.[0], 32);
    await until(() => f.sockets[0].sent.some((m: any) => m[0] === "challenge/keepalive" && m[1].game_id === 32), 2500);
    const t0 = Date.now();
    f.sockets[0].close();
    await until(() => f.sockets.length === 2 && ogs.connected, 1500);
    assert.ok(Date.now() - t0 < 1500);
    // the new socket connects to the challenge's game again
    assert.ok(f.sockets[1].sent.some((m: any) => m[0] === "game/connect" && m[1].game_id === 32));
  } finally { await ogs.stop(); }
});

test("OGS rating history: TSV to rank points, oldest first", () => {
  const tsv = fx_ratingTsv();
  const pts = ogsRatingHistory(tsv);
  assert.equal(pts.length, 3);
  assert.deepEqual(pts.map((p: any) => p[0]), [1600000000000, 1600086400000, 1600172800000]);
  // 1500 -> about 24.3 (6k on OGS) -> -5.7; 2000 -> ~30.96 (1d) -> 0.96
  assert.equal(pts[0][1], Math.round((ogsRatingToRank(1500) - 30) * 100) / 100);
  assert.ok(pts[0][1] < -5 && pts[0][1] > -6.5);
  assert.ok(pts[2][1] > 0.5 && pts[2][1] < 1.5);
  assert.deepEqual(ogsRatingHistory(""), []);
  assert.deepEqual(ogsRatingHistory("a\tb\n1\t2"), []);
});

function fx_ratingTsv(): string {
  // OGS sends newest first; columns as RatingEntry reads them
  return ["ended\tgame_id\tplayed_black\thandicap\trating\tdeviation\tvolatility\topponent_id\topponent_rating\topponent_deviation\toutcome\textra",
    "1600172800\t3\t1\t0\t2000\t60\t0.06\t9\t1900\t60\t1\t{}",
    "1600086400\t2\t0\t0\t1700\t70\t0.06\t9\t1900\t60\t0\t{}",
    "1600000000\t1\t1\t0\t1500\t80\t0.06\t9\t1900\t60\t1\t{}", ""].join("\n");
}

function playerServer() {
  const f = ogsServer({ password: "pw" });
  f.files.set("logins/ogs.cred", "chris\npw\n");
  const routes = f.platform.http.request.bind(f.platform.http);
  const json = (r: any, v: unknown) => ({ status: 200, url: r.url, headers: {}, setCookies: [], text: JSON.stringify(v) });
  (f.platform.http as any).request = async (r: any) => {
    const u: string = r.url.replace(/^https:\/\/online-go\.com/, "");
    if (!/ui\/config|v0\/login|ui\/overview/.test(u)) f.requests.push(r);
    if (u.startsWith("/api/v1/players/?username=")) {
      const n = decodeURIComponent(u.split("=").pop()!).toLowerCase();
      return json(r, { results: n === "bo" ? [{ id: 55, username: "Bo", ranking: 27 }] : [] });
    }
    if (u === "/api/v1/players/55/") return json(r, { id: 55, username: "Bo", ranking: 27.4, country: "gb", about: "  Hi, I'm Bo  " });
    if (u === "/api/v1/players/55/full") return json(r, { user: { id: 55, about: "Hi, I'm Bo" }, vs: { wins: 3, losses: 1, draws: 0 },
      active_games: [{ id: 900, phase: "play", black: { id: 55, username: "Bo" }, white: { id: 66, username: "Cy", ranking: 31 } },
                     { id: 901, phase: "finished", black: { id: 55 }, white: { id: 67 } }] });
    if (u.startsWith("/api/v1/players/55/games/")) return json(r, { results: [
      { id: 800, ended: "2026-11-30T10:00:00.123Z", width: 19, height: 19, black_lost: false, white_lost: true,
        players: { black: { id: 55, username: "Bo" }, white: { id: 7, username: "chris", ranking: 25 } } },
      { id: 799, ended: "2026-11-29T09:00:00Z", width: 9, height: 9, black_lost: false, white_lost: true,
        players: { black: { id: 66, username: "Cy" }, white: { id: 55, username: "Bo" } } }] });
    if (u.startsWith("/termination-api/player/55/v5-rating-history")) return { status: 200, url: r.url, headers: {}, setCookies: [], text: fx_ratingTsv() };
    if (u === "/api/v1/ui/friends") return json(r, { friends: [{ id: 55, username: "Bo" }] });
    if (u === "/api/v1/me/blocks") return json(r, [{ blocked: 56, block_chat: true, block_games: false }]);
    if (u === "/api/v1/players/404/") return { status: 404, url: r.url, headers: {}, setCookies: [], text: JSON.stringify({ detail: "Not found." }) };
    if (u === "/api/v1/me/friends" && r.method === "POST") return json(r, {});
    if (u === "/api/v1/players/55/block" && r.method === "PUT") return json(r, {});
    return routes(r);
  };
  return f;
}

test("OGS player_info: rank, country, about, online, record, current and recent games, rank history, friend/block", async () => {
  const f = playerServer();
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  await ogs.start();
  try {
    await until(() => ogs.connected && ogs.status().signed_in);
    const ws = f.sockets[0];
    const p = ogs.act("player_info", { server: "ogs", name: "bo" });
    await until(() => ws.sent.some((m: any) => m[0] === "user/monitor"));
    assert.deepEqual(ws.sent.find((m: any) => m[0] === "user/monitor"), ["user/monitor", { user_ids: [55] }]);
    ws.push(["user/state", { "55": 1 }]);
    const r: any = await p;
    const { rank_history, recent, ...rest } = r;
    assert.deepEqual(rest, {
      name: "Bo", id: 55, rank: "3k", country: "GB", about: "Hi, I'm Bo", online: true,
      wins: 3, losses: 1, draws: 0, record_vs_me: true,
      playing: [{ game_id: 900, opponent: "Cy", opponent_rank: "2d" }],
      profile_url: "https://online-go.com/player/55", report_url: "https://online-go.com/player/55",
      can_friend: true, can_block: true, friend: true, blocked: false,
    });
    assert.deepEqual(recent, [
      { opponent: "chris", opponent_rank: "5k", color: "B", result: "won", ended: "2026-11-30 10:00:00", utc: true, game_id: 800, size: 19 },
      { opponent: "Cy", color: "W", result: "lost", ended: "2026-11-29 09:00:00", utc: true, game_id: 799, size: 9 },
    ]);
    assert.equal(rank_history.kind, "rank"); assert.equal(rank_history.points.length, 3);
    // by id, without a search
    const before = f.requests.filter((q) => q.url.includes("username=")).length;
    ws.push(["user/state", { "55": 0 }]);
    const r2: any = await ogs.act("player_info", { name: "Bo", player_id: 55 });
    assert.equal(r2.online, false);
    assert.equal(f.requests.filter((q) => q.url.includes("username=")).length, before);
    // unknown players
    await assert.rejects(ogs.act("player_info", { name: "nobody" }), /There's no OGS player called nobody/);
    await assert.rejects(ogs.act("player_info", { name: "ghost", player_id: 404 }), /There's no OGS player called ghost/);
    // friend and block, as the official client does
    assert.deepEqual(await ogs.act("player_friend", { name: "Bo", player_id: 55, on: true }), { ok: true });
    assert.deepEqual(await ogs.act("player_friend", { name: "Bo", player_id: 55, on: false }), { ok: true });
    assert.deepEqual(await ogs.act("player_block", { name: "Bo", on: true }), { ok: true });
    const writes = f.requests.filter((q) => q.method === "POST" && q.url.endsWith("/me/friends") || q.method === "PUT")
      .map((q) => [q.method, q.url.replace(/^.*\/api\/v1/, ""), JSON.parse(q.body!)]);
    assert.deepEqual(writes, [["POST", "/me/friends", { player_id: 55 }], ["POST", "/me/friends", { delete: true, player_id: 55 }],
                              ["PUT", "/players/55/block", { block_chat: 1, block_games: 1 }]]);
    await assert.rejects(ogs.act("player_block", { name: "chris", player_id: 7, on: true }), /That's you/);
  } finally { await ogs.stop(); }
});

test("OGS player card from a game: the opponent's id from the game data, not the page's request number (gobana-reports#11)", async () => {
  // game 93229157: AliceWolf (1654319) Black, Chris (2155819) White. The card came up with player 57's old account:
  // the page's call() puts its request number in `id`, over the player's id.
  const f = playerServer();
  const routes = f.platform.http.request.bind(f.platform.http);
  const json = (r: any, v: unknown) => ({ status: 200, url: r.url, headers: {}, setCookies: [], text: JSON.stringify(v) });
  (f.platform.http as any).request = async (r: any) => {
    const u: string = r.url.replace(/^https:\/\/online-go\.com/, "");
    if (/^\/api\/v1\/players\/(1654319|57)\//.test(u)) f.requests.push(r);
    if (u === "/api/v1/players/1654319/") return json(r, { id: 1654319, username: "AliceWolf", ranking: 13.5, country: "ua" });
    if (u.startsWith("/api/v1/players/1654319/")) return json(r, u.includes("/games/") ? { results: [] } : {});
    if (/^\/api\/v1\/players\/57\//.test(u)) return json(r, { id: 57, username: "someone-else", ranking: 24, country: "us" });
    return routes(r);
  };
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  hub.adapters.set("ogs", ogs);
  await ogs.start();
  try {
    await until(() => ogs.connected && ogs.status().signed_in);
    ogs.user = { id: 2155819, username: "chris", ranking: 20 };
    await ogs.onMessage(["game/93229157/gamedata", { game_id: 93229157, phase: "play", width: 9, height: 9, moves: [],
      players: { black: { id: 1654319, username: "AliceWolf" }, white: { id: 2155819, username: "chris" } },
      clock: { black_player_id: 1654319, white_player_id: 2155819 }, time_control: {} }]);
    const g = ogs.norm(93229157);
    assert.equal(g.black.id, 1654319);
    assert.equal(g.me, "white");
    // what the page sends when the opponent's name is tapped (call() sets id last: the request number)
    const page = fakeClient();
    const card = hub.handle(page, { server: "ogs", name: g.black.name, player_id: g.black.id, id: 57, op: "player_info" });
    await until(() => f.sockets[0].sent.some((m: any) => m[0] === "user/monitor"));
    f.sockets[0].push(["user/state", { "1654319": 0 }]);
    await card;
    const d = page.got.at(-1).data;
    assert.equal(page.got.at(-1).re, 57);
    assert.deepEqual([d.id, d.name, d.rank, d.country, d.profile_url, d.report_url],
      [1654319, "AliceWolf", "17k", "UA", "https://online-go.com/player/1654319", "https://online-go.com/player/1654319"]);
    assert.ok(!f.requests.some((q) => /players\/57\//.test(q.url)), "nothing about player 57 was asked");
    assert.ok(f.requests.some((q) => q.url.includes("/api/v1/players/1654319/games/")), "the card's games are AliceWolf's");
    // friend / block from the card go to the same player
    await hub.handle(page, { server: "ogs", name: "AliceWolf", player_id: 1654319, on: true, id: 58, op: "player_friend" });
    assert.deepEqual(JSON.parse(f.requests.filter((q) => q.url.endsWith("/me/friends")).at(-1)!.body!), { player_id: 1654319 });
  } finally { await ogs.stop(); }
});

test("the page sends the player's id as player_id (call() keeps `id` for its request number)", () => {
  const page = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "index.html"), "utf8");
  assert.ok(/ws\.send\(JSON\.stringify\(Object\.assign\(\{server:S\.srv\},args,\{id,op\}\)\)\)/.test(page), "call() sets id last");
  assert.ok(page.includes('call("player_info",{server:k,name,player_id:id})'));
  assert.ok(page.includes("n.onclick=tap?()=>playerInfo(g.server,p.name,p.id):null;"), "a game's player bar passes the game data's id");
  for (const op of ["player_friend", "player_fan", "player_block"]) assert.ok(page.includes(`"${op}",{server:k,name,player_id:d.id??id,`), op);
  assert.ok(!/(call|submit)\([^;]*"player_\w+",\{[^}]*[{,]id[:,}]/.test(page), "no player op sends id");
  assert.ok(/a\.b\{color:var\(--accent\)\}/.test(page), "card links use the accent colour");
});

test("OGS private-message history loads with the conversation; a declined challenge is told to the challenger", async () => {
  const f = playerServer();
  (f.platform.http as any).request = ((orig) => async (r: any) => r.url.endsWith("/api/v1/players/55/challenge")
    ? { status: 200, url: r.url, headers: {}, setCookies: [], text: JSON.stringify({ challenge: 12, game: 13 }) } : orig(r))(f.platform.http.request);
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  const page = fakeClient();
  await hub.connect(page);
  await ogs.start();
  try {
    await until(() => ogs.connected && ogs.status().signed_in);
    const ws = f.sockets[0];
    // a message seen before (already passed on) still belongs to the history
    ws.push(["private-message", { from: { id: 55, username: "Bo" }, to: { id: 7, username: "chris" }, message: { i: "m2", t: 1700000100, m: "sure" } }]);
    await until(() => page.got.some((m) => m.ev === "pm" && m.id === "m2"));
    const n = page.got.length;
    const p = ogs.act("pm_history", { name: "bo" });
    await until(() => ws.sent.some((m: any) => m[0] === "chat/pm/load"));
    assert.deepEqual(ws.sent.find((m: any) => m[0] === "chat/pm/load"), ["chat/pm/load", { player_id: 55 }]);
    ws.push(["private-message", { from: { id: 55, username: "Bo" }, to: { id: 7, username: "chris" }, message: { i: "m2", t: 1700000100, m: "sure" } }]);
    ws.push(["private-message", { from: { id: 7, username: "chris" }, to: { id: 55, username: "Bo" }, message: { i: "m1", t: 1700000000, m: "game?" } }]);
    const r: any = await p;
    assert.deepEqual(r.messages, [
      { from: "chris", to: "Bo", mine: true, text: "game?", at: 1700000000000, id: "m1" },
      { from: "Bo", to: "chris", mine: false, text: "sure", at: 1700000100000, id: "m2" },
    ]);
    // the history isn't news: nothing new went to the page
    assert.ok(!page.got.slice(n).some((m) => m.ev === "pm"));
    // challenge Bo; Bo declines
    await ogs.act("create_seek", { size: 9, opponent: "bo", time_control: { speed: "live", system: "byoyomi", main_time: 600, periods: 5, period_time: 30 } });
    assert.ok(ogs.keepalive.has(12));
    ws.push(["notification", { id: "n9", type: "gameOfferRejected", game_id: 13, message: "no thanks" }]);
    await until(() => page.got.some((m) => m.ev === "notice"));
    assert.deepEqual(page.got.find((m) => m.ev === "notice"), { ev: "notice", server: "ogs", text: "bo declined your OGS challenge" });
    assert.ok(!ogs.keepalive.has(12));
    assert.deepEqual(ws.sent.find((m: any) => m[0] === "notification/delete"), ["notification/delete", { notification_id: "n9" }]);
    assert.ok(ws.sent.some((m: any) => m[0] === "game/disconnect" && m[1].game_id === 13));
    // sent again (before the delete got through): told once
    ws.push(["notification", { id: "n9", type: "gameOfferRejected", game_id: 13 }]);
    await new Promise((r2) => setTimeout(r2, 50));
    assert.equal(page.got.filter((m) => m.ev === "notice").length, 1);
  } finally { await ogs.stop(); }
});

test("OGS players: who's online (user/monitor -> user/state), private messages both ways", async () => {
  const f = ogsServer({ password: "pw" });
  f.files.set("logins/ogs.cred", "chris\npw\n");
  const hub = new Hub(f.platform);
  const ogs = new OGS(hub);
  hub.adapters.set("ogs", ogs);
  const page = fakeClient();
  await hub.connect(page);
  // player search
  (f.platform.http as any).request = ((orig) => async (r: any) => r.url.includes("/api/v1/players/?username=")
    ? { status: 200, url: r.url, headers: {}, setCookies: [], text: JSON.stringify({ results: decodeURIComponent(r.url.split("=").pop()) === "bo" ? [{ id: 55, username: "Bo" }] : [] }) }
    : orig(r))(f.platform.http.request.bind(f.platform.http));
  await ogs.start();
  try {
    await until(() => f.sockets.length === 1 && ogs.status().connected === true);
    const ws = f.sockets[0];
    const p = ogs.act("presence", { names: ["bo", "nobody"] });
    await until(() => ws.sent.some((m: any) => m[0] === "user/monitor"));
    assert.deepEqual(ws.sent.find((m: any) => m[0] === "user/monitor"), ["user/monitor", { user_ids: [55] }]);
    ws.push(["user/state", { "55": 1 }]);
    const pr: any = await p;
    assert.equal(pr.bo.online, true); assert.equal(pr.bo.exists, true); assert.deepEqual(pr.nobody, { online: null, exists: false });
    // a new socket asks about the same players again
    ws.close();
    await until(() => f.sockets.length === 2 && f.sockets[1].sent.some((m: any) => m[0] === "user/monitor"), 4000);
    assert.deepEqual(f.sockets[1].sent.find((m: any) => m[0] === "user/monitor"), ["user/monitor", { user_ids: [55] }]);
    await until(() => ogs.connected);
    const ws2 = f.sockets[1];
    await ogs.act("pm", { name: "bo", text: "fancy a game?" });
    const pm: any = ws2.sent.find((m: any) => m[0] === "chat/pm");
    assert.equal(pm[1].player_id, 55); assert.equal(pm[1].message, "fancy a game?");
    ws2.push(["private-message", { from: { id: 55, username: "Bo" }, to: { id: 7, username: "chris" }, message: { i: "x", t: 1, m: "sure!" } }]);
    await until(() => page.got.some((m) => m.ev === "pm" && m.text === "sure!" && m.from === "Bo" && !m.mine));
  } finally { await ogs.stop(); }
});
