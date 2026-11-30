import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { OGS } from "../src/ogs";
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
    assert.deepEqual(ws.sent[0], ["authenticate", { jwt: "JWT", client: "connorgo", client_version: "9.9.9-test", device_id: "connorgo" }]);
    assert.equal(ws.headers.Cookie?.includes("sessionid=abc"), true);
    assert.deepEqual(ogs.status(), { label: "OGS", connected: true, user: { id: 7, username: "chris", ranking: 25 }, error: null, signed_in: true });
    await until(() => page.got.some((m) => m.ev === "games" && m.games.length === 1));
    const games = page.got.filter((m) => m.ev === "games").pop();
    assert.deepEqual(games.games[0], fx.summary);
    const ov = f.requests.find((r) => r.url.endsWith("/api/v1/ui/overview"))!;
    assert.equal(ov.headers!["X-CSRFToken"], "csrf1");

    // a game arrives: the page gets exactly what the Python version sends
    ws.push(["game/99/gamedata", fx.gamedata]);
    await until(() => page.got.some((m) => m.ev === "game"));
    const g = page.got.find((m) => m.ev === "game");
    assert.deepEqual(g.game, fx.norm);

    ws.push(["game/99/move", { move_number: 4, move: [16, 3, 500] }]);
    await until(() => page.got.some((m) => m.ev === "move"));
    assert.deepEqual(page.got.find((m) => m.ev === "move"), { ev: "move", server: "ogs", game_id: 99, move_number: 4, x: 16, y: 3 });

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
