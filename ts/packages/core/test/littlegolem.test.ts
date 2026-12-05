import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { LittleGolem, lgChat, lgCount, lgMove, lgPoint } from "../src/littlegolem";
import { fakePlatform } from "./fake";

test("Little Golem points: columns from the left, rows from the bottom", () => {
  // recorded: jmove "cc" on 9×9 is C3, and the game record has it as SGF cg
  assert.deepEqual(lgPoint("cc", 9), [2, 6]);
  assert.equal(lgMove(2, 6, 9), "cc");
  assert.deepEqual(lgPoint("pass", 19), [-1, -1]);
  assert.equal(lgMove(-1, -1, 19), "pass");
  assert.equal(lgPoint("resign", 9), null);
  assert.equal(lgPoint("zz", 9), null);
});

test("Little Golem chat page and count line", () => {
  const html = '<p class="lg-muted">Private conversation between the players.</p><div class="lg-chat-messages">' +
    '<article class="lg-chat-message" data-message-id="4566203" data-incoming="false"><div class="lg-chat-meta"><a href="/web/players/178302">aoeui1</a><span>2026-12-01 22:16 UTC</span></div><div class="markdown"><p>hello &amp; gl</p>\n</div></article>' +
    '<article class="lg-chat-message" data-message-id="4566204" data-incoming="true"><div class="lg-chat-meta"><a href="/web/players/2"></a><span>2026-12-01 22:22 UTC</span></div><div class="markdown"><p>white won by 0.5 points</p> </div></article></div>';
  const lines = lgChat(html, "aoeui1");
  assert.deepEqual(lines.map((l) => [l.id, l.user, l.text, l.mine]), [[4566203, "aoeui1", "hello & gl", true], [4566204, "Little Golem", "white won by 0.5 points", false]]);
  assert.equal(lines[0].t, Date.UTC(2026, 11, 1, 22, 16) / 1000);
  assert.deepEqual(lgCount(lines[1].text), { winner: "white", margin: "0.5 points" });
  assert.equal(lgCount("hello"), null);
});

// API answers as Little Golem sent them (2026-12-01), trimmed
const P = (plid: number, name: string) => ({ player: { plid, real_name: name, membership: false, country: "" }, rating: 1500 });
const GAME = (moves: string[], extra = {}) => ({
  gid: 2574512, gtid: "go19", variant: "GO9", players: [P(178302, "aoeui1"), P(178303, "xenograph")], status: 0, results: [0, 0],
  onmove: moves.length % 2 ? 178303 : 178302, expire_time: 1797026108153,
  moves: [{ nmove: 0, plid: 1, jmove: "6.5|0", dmove: "" }, ...moves.map((j, i) => ({ nmove: i + 1, plid: i % 2 ? 178303 : 178302, jmove: j, dmove: "" }))],
  ...extra,
});

test("Little Golem: sign in, my games, moves (with a stale count retried), invitations, the result", async () => {
  let game: any = GAME([]);
  let logins = 0;
  let chatHtml = "";
  const invitations: any[] = [];
  const sent: any[] = [];
  const f = fakePlatform([(r) => {
    let body: any = null; try { body = r.body ? JSON.parse(r.body) : null; } catch { body = r.body; }
    if (r.url.endsWith("/admin/loginPassword")) {
      logins++;
      if (logins === 1) return { status: 500, text: "" };           // Little Golem's occasional hiccup
      return { status: 200, text: JSON.stringify({ token: "t0k", player: { plid: 178302, real_name: "aoeui1" } }) };
    }
    if (r.url.endsWith("/web/session")) return r.headers?.Authorization === "Bearer t0k" ? { text: '{"token":"x","player":178302}', setCookies: ["lg_web=c00k; Path=/"] } : { status: 401, text: "" };
    if (r.url.includes("/web/game-chat")) return r.headers?.Cookie?.includes("lg_web=c00k") ? { text: chatHtml } : { status: 200, url: "https://www.littlegolem.net/web/login", text: "login" };
    if (r.url.endsWith("/web/invitations") && r.method === "POST") { if (r.headers?.Cookie?.includes("lg_web=c00k") && r.body?.includes("action=cancel")) invitations.splice(0); return { text: "ok" }; }
    if (r.headers?.Authorization !== "Bearer t0k") return { status: 401, text: "{}" };
    if (r.url.endsWith("/games/mygames")) return { text: JSON.stringify({ onmove: [game], waiting: [], recent: [] }) };
    if (r.url.endsWith("/games/gamedetail/2574512")) return { text: JSON.stringify(game) };
    if (r.url.endsWith("/games/sendmove")) {
      sent.push(body);
      if (body.nmove !== game.moves.length) return { status: 409, text: '{"message":"game state changed"}' };
      game = GAME([...game.moves.slice(1).map((m: any) => m.jmove), body.jmove]);
      return { text: JSON.stringify(game) };
    }
    if (r.url.endsWith("/invitations") && r.method === "GET") return { text: JSON.stringify(invitations) };
    if (r.url.endsWith("/invitations") && r.method === "POST") {
      const inv = { id: 189826, from: { plid: 178302, real_name: "aoeui1" }, to: { plid: body.player, real_name: "xenograph" }, gtype: body.gtype,
                    variant: body.variant, first_player: body.first_player, rated: body.rated, message: body.message };
      invitations.push(inv);
      return { text: JSON.stringify(inv) };
    }
    if (r.url.endsWith("/players/search")) return { text: JSON.stringify(body.name === "xenograph" ? [{ plid: 178303, real_name: "xenograph" }] : []) };
    if (/\/invitations\/\d+\/response$/.test(r.url)) return { text: JSON.stringify({ game_id: body.accept ? 2574512 : 0 }) };
    if (r.url.endsWith("/games/message")) {
      sent.push(body);
      chatHtml = `<article data-message-id="1" data-incoming="false"><div class="lg-chat-meta"><a href="/web/players/178302">aoeui1</a><span>2026-12-01 22:16 UTC</span></div><div class="markdown"><p>${body.message}</p></div></article>`;
      return { text: JSON.stringify(game) };
    }
    return { status: 404, text: "" };
  }]);
  const hub = new Hub(f.platform);
  await hub.store.saveCred("littlegolem", "me@example.com", "pw");
  const a = new LittleGolem(hub);
  a.pause = async () => {};                       // (the pause before trying again after a 500)
  hub.adapters.set("littlegolem", a);
  await a.refresh();
  assert.equal(logins, 2, "signs in again after the 500");
  assert.deepEqual(a.status().user, { id: 178302, username: "aoeui1", rank: "" });
  assert.deepEqual(a.overview.map((o: any) => [o.id, o.opponent, o.color, o.my_turn, o.size]), [["2574512", "xenograph", "black", true, "9x9"]]);

  let g = await a.act("open", { game_id: "2574512" });
  assert.deepEqual([g.me, g.black.name, g.white.name, g.komi, g.width, g.clock.to_move, g.phase], ["black", "aoeui1", "xenograph", 6.5, 9, "black", "play"]);
  assert.match(g.clock.black.text, /^move by 2026-12-1\d \d\d:\d\d UTC$/);
  await a.act("move", { game_id: "2574512", x: 2, y: 6 });
  assert.deepEqual(sent.at(-1), { gameid: 2574512, jmove: "cc", nmove: 1 });
  // the opponent moved meanwhile: the stale count gets a 409, ConnorGo reloads and sends again with the new count
  game = GAME(["cc", "gg"]);
  a.games.set(2574512, { ...GAME(["cc"]), onmove: 178302 });      // what ConnorGo last saw claims it's our turn
  await a.act("move", { game_id: "2574512", x: 4, y: 4 });
  assert.deepEqual(sent.slice(-2).map((s) => s.nmove), [2, 3]);
  assert.deepEqual(a.norm(2574512).moves, [[2, 6], [6, 2], [4, 4]]);
  await assert.rejects(a.act("move", { game_id: "2574512", x: 1, y: 1 }), /your opponent's turn/);
  await assert.rejects(a.act("resign", { game_id: "2574512" }), /only lets you resign on your turn/);
  game = GAME(["cc", "gg", "ee", "dd"]);
  await a.act("pass", { game_id: "2574512" });
  assert.equal(sent.at(-1).jmove, "pass");
  await a.act("chat", { game_id: "2574512", text: " hello " });
  assert.deepEqual(sent.at(-1), { gameid: 2574512, message: "hello" });
  assert.deepEqual(a.norm(2574512).chat.map((l: any) => [l.user, l.text, l.mine]), [["aoeui1", "hello", true]]);

  // invite someone by name
  await assert.rejects(a.act("create_seek", { opponent: "nobody", size: 9 }), /No Little Golem player called nobody/);
  const r = await a.act("create_seek", { opponent: "xenograph", size: 13, color: "white", rated: false, message: "hi" });
  assert.deepEqual(r, { challenge_id: "189826" });
  assert.deepEqual(invitations[0].variant + "/" + invitations[0].first_player, "GO13/2");
  assert.deepEqual(a.seeksMsg().seeks.map((s: any) => [s.id, s.user, s.mine, s.size]), [["189826", "waiting for xenograph", true, "13x13"]]);
  assert.equal(await a.act("cancel_seek", { challenge_id: "189826" }), null);      // withdrawn through the website
  assert.deepEqual(a.seeksMsg().seeks, []);

  // Little Golem counts after two passes and posts the result in the chat
  game = GAME(["cc", "gg", "ee", "dd", "pass", "pass"], { status: 2, results: [0, 2] });
  chatHtml += '<article data-message-id="2" data-incoming="true"><div class="lg-chat-meta"><a href="/web/players/2"></a><span>2026-12-01 22:22 UTC</span></div><div class="markdown"><p>white won by 3.5 points</p></div></article>';
  await a.refresh();
  assert.deepEqual([a.norm(2574512).winner, a.norm(2574512).outcome], ["white", "W+3.5"]);
  // a finished game is never fetched again
  const fetched = f.requests.filter((r: any) => r.url.includes("/gamedetail/")).length;
  await a.refresh();
  assert.equal(f.requests.filter((r: any) => r.url.includes("/gamedetail/")).length, fetched);
  // the game ends by resignation (seen by a fresh start: what we had is forgotten)
  game = GAME(["cc", "gg", "ee", "dd", "pass", "resign"], { status: 2, results: [2, 0] });
  a.games.delete(2574512);
  await a.refresh();
  g = a.norm(2574512);
  assert.deepEqual([g.phase, g.winner, g.outcome, g.clock.to_move], ["finished", "black", "B+Resign", null]);
  assert.deepEqual(a.overview, []);
});

test("Little Golem: an invitation to us is announced and can be accepted or declined", async () => {
  const inv = { id: 7, from: { plid: 178302, real_name: "aoeui1" }, to: { plid: 178303, real_name: "xenograph" }, gtype: "go19", variant: "DEFAULT",
                first_player: 1, rated: false, message: "gl" };
  const answers: any[] = [];
  const f = fakePlatform([(r) => {
    if (r.url.endsWith("/admin/loginPassword")) return { text: JSON.stringify({ token: "t", player: { plid: 178303, real_name: "xenograph" } }) };
    if (r.url.endsWith("/games/mygames")) return { text: '{"onmove":[],"waiting":[],"recent":[]}' };
    if (r.url.endsWith("/invitations")) return { text: JSON.stringify(answers.length ? [] : [inv, { ...inv, id: 8, gtype: "hex" }]) };
    if (r.url.endsWith("/invitations/7/response")) { answers.push(JSON.parse(r.body!)); return { text: '{"game_id":0}' }; }
    return { status: 404, text: "" };
  }]);
  const hub = new Hub(f.platform);
  await hub.store.saveCred("littlegolem", "x@example.com", "pw");
  const a = new LittleGolem(hub);
  const page = { got: [] as any[], closed: false, send(t: string) { this.got.push(JSON.parse(t)); }, close() {} };
  hub.clients.add(page as any);
  await a.refresh();
  const ev = page.got.filter((e) => e.ev === "invite");
  assert.deepEqual(ev, [{ ev: "invite", server: "littlegolem", from: "aoeui1", challenge_id: "7", text: "19×19 · unrated · they play Black · gl" }]);
  assert.equal(await a.act("decline_invite", { challenge_id: "7" }), null);
  assert.deepEqual(answers, [{ accept: false }]);
});

test("Little Golem: a login name instead of an email gets a clear message, with no request sent", async () => {
  let calls = 0;
  const f = fakePlatform([(r) => { calls++; return { status: 400, text: "{}" }; }]);
  const hub = new Hub(f.platform);
  await hub.store.saveCred("littlegolem", "aoeui1", "pw");
  const a = new LittleGolem(hub, "https://api.test");
  await assert.rejects(a.call("GET", "/games/mygames"), /email address/);
  assert.equal(calls, 0);
});

test("Little Golem: 'too many requests' is reported as rate limiting, with no immediate retries", async () => {
  let calls = 0;
  const f = fakePlatform([(r) => { calls++; return { status: 500, text: JSON.stringify({ message: "too many requests" }) }; }]);
  const hub = new Hub(f.platform);
  await hub.store.saveCred("littlegolem", "me@example.com", "pw");
  const a = new LittleGolem(hub, "https://api.test");
  await assert.rejects(a.call("GET", "/games/mygames"), /limiting sign-ins/);
  assert.equal(calls, 1);
  // still inside the back-off: no new sign-in attempt
  await assert.rejects(a.call("GET", "/games/mygames"), /limiting sign-ins/);
  assert.equal(calls, 1);
  assert.match(a.status().error, /limiting sign-ins/);
});

test("Little Golem: the minute poll fetches a game's detail only when mygames says it changed", async () => {
  const RATED = (g: any) => ({ ...g, players: g.players.map((e: any) => ({ ...e, rating_available: true })) });
  let game: any = RATED(GAME(["cc"]));                             // their turn
  const done: any = { ...GAME(["cc", "resign"], { status: 2, results: [2, 0] }), gid: 2500000 };
  const lists = () => game.onmove === 178302 ? { onmove: [game], waiting: [], recent: [done] } : { onmove: [], waiting: [game], recent: [done] };
  const f = fakePlatform([(r) => {
    if (r.url.endsWith("/admin/loginPassword"))
      return { text: JSON.stringify({ token: "t", vacation: 3, player: { plid: 178302, real_name: "aoeui1", country: "cz" } }) };
    if (r.url.endsWith("/games/mygames")) return { text: JSON.stringify(lists()) };
    if (r.url.endsWith("/games/gamedetail/2574512")) return { text: JSON.stringify(game) };
    if (r.url.endsWith("/games/gamedetail/2500000")) return { text: JSON.stringify(done) };
    if (r.url.endsWith("/invitations")) return { text: "[]" };
    if (r.url.endsWith("/players/search")) return { text: JSON.stringify([{ plid: 5, real_name: "someone" }]) };
    return { status: 404, text: "" };
  }]);
  const hub = new Hub(f.platform);
  await hub.store.saveCred("littlegolem", "me@example.com", "pw");
  const a = new LittleGolem(hub, "https://api.test");
  const details = () => f.requests.filter((r) => r.url.includes("/gamedetail/")).map((r) => r.url.split("/").pop());
  await a.refresh();
  assert.deepEqual(details(), ["2574512"], "a game already over when first seen isn't fetched");
  await a.refresh();
  await a.refresh();
  assert.deepEqual(details(), ["2574512"], "nothing changed: no detail fetches");
  game = RATED(GAME(["cc", "gg"]));                                // they moved: it's in onmove now
  await a.refresh();
  assert.deepEqual(details(), ["2574512", "2574512"]);
  assert.equal(a.norm(2574512).moves.length, 2);
  await a.refresh();
  assert.equal(details().length, 2);
  game = RATED(GAME(["cc", "gg", "resign"], { status: 2, results: [0, 2] }));
  await a.refresh();                                               // it ended: fetched once…
  await a.refresh();                                               // …and never again
  assert.equal(details().length, 3);
  assert.equal(a.norm(2574512).winner, "white");

  // the player card from what we have: rating, games between us, our own country and vacation
  const card = await a.act("player_info", { name: "xenograph" });
  assert.deepEqual([card.name, card.id, card.rank, card.profile_url], ["xenograph", "178303", "1500", "https://www.littlegolem.net/web/players/178303"]);
  assert.deepEqual(card.recent, [{ opponent: "aoeui1", opponent_rank: "1500", color: "W", result: "won", game_id: "2574512", size: 9 }]);
  assert.deepEqual(card.playing, []);
  const own = await a.act("player_info", { name: "aoeui1" });
  // the login reply's vacation: 3 is the vacation days left, not "on vacation"
  assert.deepEqual([own.id, own.country, own.about, own.vacation_days_left], ["178302", "CZ", undefined, 3]);
  assert.equal(a.norm(2574512).clock.paused, false);
  const other = await a.act("player_info", { name: "someone" });
  assert.deepEqual([other.id, other.recent.length], ["5", 0]);
  await assert.rejects(a.act("player_info", { name: "nobody" }), /No Little Golem player called nobody/);
});

test("Little Golem: watching needs no login (public game list and game detail)", async () => {
  const seen: string[] = [];
  const list = (v: string) => ({ games: [
    { gid: v === "GO9" ? 9 : v === "GO13" ? 13 : 19, player1: "Alice", player2: "Bob", rating1: v === "GO9" ? 2100.4 : 1500, rating2: 1400, status: 0 },
    { gid: 99, player1: "GolemBot Five", player2: "Carol", rating1: 1400, rating2: 1300, status: 0 } ], has_more: false });
  const f = fakePlatform([(r) => {
    seen.push(r.url);
    if (r.headers?.Authorization) throw new Error("no sign-in expected");
    const v = /\/games\/variant\/go19\/(\w+)\?state=ongoing/.exec(r.url);
    if (v) return { text: JSON.stringify(list(v[1])) };
    if (r.url.endsWith("/games/gamedetail/9")) return { text: JSON.stringify(GAME(["cc"])) };
    return { status: 404, text: "" };
  }]);
  const hub = new Hub(f.platform);
  const a = new LittleGolem(hub, "https://api.test");
  const w = await a.act("watchlist", { size: "all" });
  assert.equal(w.total, 3, "the bot game is hidden");
  assert.deepEqual(w.games[0].black, { name: "Alice", rank: "2100" });
  assert.equal(w.games[0].moves, null, "no move counts in these lists");
  assert.equal((await a.act("watchlist", { size: "9x9", hide_bots: false })).total, 2);
  const g = await a.act("open", { game_id: "9" });
  assert.equal(g.moves.length, 1);
  assert.equal(g.me, null);
  assert.equal(a.status().connected, true, "no login saved still counts as connected (guest)");
  assert.ok(seen.every((u) => !u.includes("loginPassword")));
});
