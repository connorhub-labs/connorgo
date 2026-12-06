import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { KGS, kgsRankVal, kgsTime, kgsProposal } from "../src/kgs";
import { fakePlatform, fakeClient, until } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "kgs.json"), "utf8"));
const tick = () => new Promise((r) => setImmediate(r));
/** Features only the TypeScript version has (the Python version is being replaced): left out of the comparison. */
const TS_ONLY = new Set(["caps", "chat", "undo", "accepted"]);   // (accepted: newer than the Python fixtures)
const pyView = (x: any): any => Array.isArray(x) ? x.map(pyView)
  : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).filter(([k]) => !TS_ONLY.has(k)).map(([k, v]) => [k, pyView(v)])) : x;

test("KGS: the same KGS messages give the page exactly what the Python version gives", async () => {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" };
  k.connected = true;
  const posted: any[] = [];
  (k as any).post = async (msg: any) => {
    posted.push(msg);
    if (msg.type === "JOIN_ARCHIVE_REQUEST") setImmediate(() => void k.onMessage(structuredClone(fx.archive)));
  };
  const page = fakeClient();
  hub.clients.add(page);
  for (let i = 0; i < fx.in.length; i++) {
    page.got.length = 0;
    await k.onMessage(structuredClone(fx.in[i]));
    await tick();
    // "marks" (the dead-stone marks moved on, with KGS's doneId) is TypeScript-only too
    assert.deepEqual(pyView(page.got.filter((e: any) => e.ev !== "marks")), fx.out[i], `after message ${i} (${fx.in[i].type})`);
  }
  assert.deepEqual(k.watchlist({}), fx.watchlist[0]);
  assert.deepEqual(k.watchlist({ size: "19x19", hide_bots: false }), fx.watchlist[1]);
  assert.deepEqual(k.watchlist({ size: "other", from: 0, limit: 1 }), fx.watchlist[2]);
  assert.deepEqual(await k.history(), fx.history);
  assert.deepEqual(posted, fx.posted);
  for (const [i, o] of fx.rank_val) assert.equal(kgsRankVal(i), o, String(i));
  for (const [i, o] of fx.kgs_time) assert.equal(kgsTime(i), o);
});

test("KGS signs in over the long poll, and stops for a wrong password", async () => {
  const queue: any[][] = [];
  let loginOk = true;
  const f = fakePlatform([
    (r) => {
      if (r.method !== "POST") return undefined;
      const msg = JSON.parse(r.body!);
      if (msg.type === "LOGIN") {
        queue.push([loginOk ? { type: "LOGIN_SUCCESS", you: { name: msg.name, rank: "5k" }, rooms: [] }
                            : { type: "LOGIN_FAILED_BAD_PASSWORD" }]);
        return { setCookies: ["JSESSIONID=k1; Path=/json"] };
      }
      return {};
    },
    (r) => {
      if (r.method !== "GET") return undefined;
      assert.match(r.headers?.Cookie || "", /JSESSIONID=k1/);
      return { text: JSON.stringify({ messages: queue.shift() || [] }) };
    },
  ]);
  f.files.set("logins/kgs.cred", "chris\npw\n");
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  await k.start();
  try {
    await until(() => k.connected);
    const { play_caps, automatch, my_seek, ...st } = k.status();
    assert.deepEqual(st, { label: "KGS", connected: true, user: { id: "chris", username: "chris", rank: "5k" }, error: null, signed_in: true });
    assert.equal(play_caps.invite, true); assert.equal(automatch, false); assert.equal(my_seek, null);
    const posts = () => f.requests.filter((r) => r.method === "POST").map((r) => JSON.parse(r.body!).type);
    await until(() => posts().length >= 3);              // the two list joins go out right after LOGIN_SUCCESS
    const sent = posts();
    assert.deepEqual(sent.slice(0, 3), ["LOGIN", "GLOBAL_LIST_JOIN_REQUEST", "GLOBAL_LIST_JOIN_REQUEST"]);
    loginOk = false;
    await k.relogin();
    queue.push([{ type: "LOGOUT" }]);
    await until(() => k.error === "KGS login failed: wrong password", 3000);
    assert.equal(k.connected, false);
  } finally {
    await k.stop();
  }
});

test("KGS: signed in on another device, it steps aside until this one is used again", async () => {
  const queue: any[][] = [];
  const f = fakePlatform([
    (r) => {
      if (r.method !== "POST") return undefined;
      const msg = JSON.parse(r.body!);
      if (msg.type === "LOGIN") queue.push([{ type: "LOGIN_SUCCESS", you: { name: msg.name, rank: "5k" }, rooms: [] }]);
      return msg.type === "LOGIN" ? { setCookies: ["JSESSIONID=k1; Path=/json"] } : {};
    },
    (r) => (r.method === "GET" ? { text: JSON.stringify({ messages: queue.shift() || [] }) } : undefined),
  ]);
  f.files.set("logins/kgs.cred", "chris\npw\n");
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  hub.adapters.set("kgs", k);
  await k.start();
  try {
    await until(() => k.connected);
    queue.push([{ type: "RECONNECT" }]);           // KGS: this account signed in somewhere else
    await until(() => k.status().elsewhere === true, 3000);
    assert.equal(k.connected, false);
    const logins = () => f.requests.filter((r) => r.method === "POST" && JSON.parse(r.body!).type === "LOGIN").length;
    const n = logins();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(logins(), n, "it doesn't sign in again by itself");
    const page = fakeClient();
    await hub.handle(page, { id: 1, op: "take_back", server: "all" });
    assert.deepEqual(page.got.at(-1).data, { taken: ["kgs"] });
    await until(() => k.connected && logins() === n + 1, 3000);
    assert.equal(k.status().elsewhere, undefined);
  } finally {
    await k.stop();
  }
});

test("KGS: when someone answers our open game we send the owner's CHALLENGE_PROPOSAL, and they accept it", async () => {
  const queue: any[][] = [];
  const f = fakePlatform([
    (r) => {
      if (r.method !== "POST") return undefined;
      const msg = JSON.parse(r.body!);
      if (msg.type === "LOGIN") {
        queue.push([{ type: "LOGIN_SUCCESS", you: { name: msg.name, rank: "5k" }, rooms: [{ channelId: 7, name: "English Game Room" }] }]);
        return { setCookies: ["JSESSIONID=k1; Path=/json"] };
      }
      if (msg.type === "CHALLENGE_CREATE")
        queue.push([{ type: "CHALLENGE_CREATED", callbackKey: msg.callbackKey, game: { channelId: 555, gameType: "challenge", initialProposal: msg.proposal } }]);
      return {};
    },
    (r) => r.method === "GET" ? { text: JSON.stringify({ messages: queue.shift() || [] }) } : undefined,
  ]);
  f.files.set("logins/kgs.cred", "chris\npw\n");
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  await k.start();
  try {
    await until(() => k.connected);
    (k as any).roomId = (k as any).roomId || 7;
    const r = await k.act("create_seek", { size: 9, time: "live", ranked: false, color: "black" });
    assert.equal(r.challenge_id, 555);
    // the challenger's client changed the terms (Shin GoKGS turns nigiri on and may swap the seats): the final offer
    // must still be the game we posted, ConnorGo black
    const proposal = { gameType: "free", nigiri: true,
                       rules: { rules: "japanese", size: 9, komi: 6.5, timeSystem: "byo_yomi", mainTime: 600, byoYomiTime: 30, byoYomiPeriods: 5 },
                       players: [{ role: "black", user: { name: "xenograph" } }, { role: "white", user: { name: "chris" } }] };
    queue.push([{ type: "CHALLENGE_SUBMIT", channelId: 555, user: { name: "xenograph" }, proposal }]);
    const posted = () => f.requests.filter((q) => q.method === "POST").map((q) => JSON.parse(q.body!));
    // different terms: nothing starts by itself; the person sees what changed and decides
    await until(() => k.answers.has("xenograph"));
    assert.deepEqual(k.answers.get("xenograph").diff, ["random colours"]);
    assert.ok(!posted().some((m) => m.type === "CHALLENGE_PROPOSAL"), "a changed game doesn't start by itself");
    // playing them gives them back exactly their terms (their client leaves on anything else)
    await k.act("answer_accept", { name: "xenograph" });
    const p = posted().find((m) => m.type === "CHALLENGE_PROPOSAL");
    assert.equal(p.channelId, 555); assert.equal(p.nigiri, true);
    assert.deepEqual(p.players, [{ role: "black", name: "xenograph" }, { role: "white", name: "chris" }]);
    // the same terms as posted start at once
    queue.push([{ type: "CHALLENGE_SUBMIT", channelId: 555, user: { name: "bob" }, proposal: { ...proposal, nigiri: false,
      rules: { rules: "japanese", size: 9, komi: 6.5, timeSystem: "byo_yomi", mainTime: 600, byoYomiTime: 30, byoYomiPeriods: 5 },
      players: [{ role: "black", user: { name: "chris" } }, { role: "white", user: { name: "bob" } }] } }]);
    await until(() => posted().filter((m) => m.type === "CHALLENGE_PROPOSAL").length === 2);
    assert.equal(posted().filter((m) => m.type === "CHALLENGE_PROPOSAL")[1].players[1].name, "bob");
    assert.ok(!posted().some((m) => m.type === "CHALLENGE_SUBMIT"), "the owner never sends the challenger's message");
  } finally {
    await k.stop();
  }
});

test("KGS clock: periodsLeft 0 during main time still shows all the byo-yomi periods", () => {
  const k = new KGS(new Hub(fakePlatform([]).platform));
  const rules = { timeSystem: "byo_yomi", mainTime: 60, byoYomiTime: 10, byoYomiPeriods: 5 };
  (k as any).games.set(1, { tree: { find: () => rules }, summary: {}, state: { clocks: {
    white: { periodsLeft: 0, time: 41.5, running: true }, black: { periodsLeft: 3, time: 7 } } } });
  (k as any).toMove = () => "white";
  const c = k.clock(1);
  assert.deepEqual(c.white, { main: 41.5, periods: 5, period_time: 10 });
  assert.deepEqual(c.black, { main: 7, periods: 3, period_time: 10 });
});

test("KGS: after signing in again, our unfinished games in the active list are joined, so they're back on Home", async () => {
  const queue: any[][] = [];
  const f = fakePlatform([
    (r) => {
      if (r.method !== "POST") return undefined;
      const msg = JSON.parse(r.body!);
      if (msg.type === "LOGIN") {
        queue.push([{ type: "LOGIN_SUCCESS", you: { name: "chris", rank: "5k" }, rooms: [] }]);
        return { setCookies: ["JSESSIONID=k1; Path=/json"] };
      }
      if (msg.type === "GLOBAL_LIST_JOIN_REQUEST" && msg.list === "ACTIVES")
        queue.push([{ type: "GLOBAL_GAMES_JOIN", channelId: 40, containerType: "ACTIVES", games: [
          { channelId: 900, gameType: "free", players: { black: { name: "chris" }, white: { name: "xenograph" } } },
          { channelId: 901, gameType: "free", players: { black: { name: "a" }, white: { name: "b" } } }] }]);
      return {};
    },
    (r) => r.method === "GET" ? { text: JSON.stringify({ messages: queue.shift() || [] }) } : undefined,
  ]);
  f.files.set("logins/kgs.cred", "chris\npw\n");
  const k = new KGS(new Hub(f.platform));
  await k.start();
  try {
    const joins = () => f.requests.filter((q) => q.method === "POST").map((q) => JSON.parse(q.body!)).filter((m) => m.type === "JOIN_REQUEST");
    await until(() => joins().some((m) => m.channelId === 900));
    assert.ok(!joins().some((m) => m.channelId === 901), "only our own games");
  } finally {
    await k.stop();
  }
});

test("KGS: undo requests both ways, chat, and adding time to the opponent's clock", async () => {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" };
  k.connected = true;
  const posted: any[] = [];
  (k as any).post = async (msg: any) => { posted.push(msg); };
  const page = fakeClient();
  hub.clients.add(page);
  const props = (n: number, extra: any[] = []) => ({ type: "PROP_GROUP_ADDED", nodeId: n, props: extra });
  await k.onMessage({ type: "GAME_JOIN", channelId: 5, gameSummary: { players: { black: { name: "chris" }, white: { name: "xeno" } }, gameType: "free" },
    sgfEvents: [{ type: "PROP_GROUP_ADDED", nodeId: 0, props: [{ name: "RULES", size: 9, komi: 6.5, timeSystem: "byo_yomi", mainTime: 60, byoYomiTime: 10, byoYomiPeriods: 5 }] },
                { type: "CHILD_ADDED", nodeId: 0, childNodeId: 1 }, { type: "ACTIVATED", nodeId: 1, prevNodeId: 0 },
                props(1, [{ name: "MOVE", color: "black", loc: { x: 4, y: 4 } }])] });
  const g = (k as any).norm(5);
  assert.deepEqual(g.caps, { undo: true, chat: true, add_time: true, rematch: true });
  assert.equal(g.me, "black");
  // we ask for an undo (we have a move on the board)
  await k.act("undo_request", { game_id: 5 });
  assert.deepEqual(posted.at(-1), { type: "GAME_UNDO_REQUEST", channelId: 5 });
  assert.deepEqual(page.got.at(-1), { ev: "undo", server: "kgs", game_id: 5, undo: { by: "chris", role: "black", state: "asked" } });
  // a chat line (KGS sends it as the move's COMMENT) leaves the request open
  await k.onMessage({ type: "GAME_UPDATE", channelId: 5, sgfEvents: [{ type: "PROP_ADDED", nodeId: 1, prop: { name: "COMMENT", text: "xeno [3k]: hmm\n" } }] });
  assert.equal((k as any).norm(5).undo.state, "asked");
  // the board changes (the undo happened, or a move): the request is closed
  await k.onMessage({ type: "GAME_UPDATE", channelId: 5, sgfEvents: [{ type: "CHILD_ADDED", nodeId: 1, childNodeId: 2 }, { type: "ACTIVATED", nodeId: 2, prevNodeId: 1 },
    props(2, [{ name: "MOVE", color: "white", loc: { x: 2, y: 2 } }])] });
  assert.equal((k as any).norm(5).undo, null);
  // the opponent asks; we allow it
  await k.onMessage({ type: "GAME_UNDO_REQUEST", channelId: 5, role: "white" });
  assert.deepEqual((k as any).norm(5).undo, { by: "xeno", role: "white", state: "asked" });
  await k.act("undo_accept", { game_id: 5 });
  assert.deepEqual(posted.at(-1), { type: "GAME_UNDO_ACCEPT", channelId: 5 });
  // asked again; this time we decline (KGS has no "no", so a line goes to the chat)
  await k.onMessage({ type: "GAME_UNDO_REQUEST", channelId: 5, user: { name: "xeno" } });
  await k.act("undo_decline", { game_id: 5 });
  assert.equal(posted.at(-1).type, "CHAT");
  assert.equal((k as any).norm(5).undo, null);
  // chat both ways
  await k.act("chat", { game_id: 5, text: "  have a good game  " });
  assert.deepEqual(posted.at(-1), { type: "CHAT", channelId: 5, text: "have a good game" });
  await assert.rejects(k.act("chat", { game_id: 5, text: "   " }), /Nothing to send/);
  await k.onMessage({ type: "CHAT", channelId: 5, user: { name: "xeno" }, text: "you too" });
  const ev = page.got.filter((e: any) => e.ev === "chat").at(-1);
  assert.equal(ev.line.user, "xeno"); assert.equal(ev.line.mine, false); assert.equal(ev.line.text, "you too");
  assert.equal((k as any).norm(5).chat.at(-1).text, "you too");
  // players' chat comes back as the COMMENT of the current move, re-sent whole as it grows
  const chats = () => page.got.filter((e: any) => e.ev === "chat").map((e: any) => [e.line.user, e.line.text, e.line.mine]);
  const n0 = chats().length;
  await k.onMessage({ type: "GAME_UPDATE", channelId: 5, sgfEvents: [{ type: "PROP_ADDED", nodeId: 2, prop: { name: "COMMENT", text: "chris [5k]: have a good game\n" } }] });
  await k.onMessage({ type: "GAME_UPDATE", channelId: 5, sgfEvents: [{ type: "PROP_ADDED", nodeId: 2, prop: { name: "COMMENT", text: "chris [5k]: have a good game\nxeno [3k]: thanks: you too\n" } }] });
  await k.onMessage({ type: "GAME_UPDATE", channelId: 5, sgfEvents: [{ type: "PROP_ADDED", nodeId: 2, prop: { name: "COMMENT", text: "chris [5k]: have a good game\nxeno [3k]: thanks: you too\n" } }] });
  assert.deepEqual(chats().slice(n0), [["chris", "have a good game", true], ["xeno", "thanks: you too", false]]);
  // reopening the game reads the chat already in it
  await k.onMessage({ type: "GAME_JOIN", channelId: 5, gameSummary: { players: { black: { name: "chris" }, white: { name: "xeno" } }, gameType: "free" },
    sgfEvents: [{ type: "PROP_GROUP_ADDED", nodeId: 0, props: [{ name: "RULES", size: 9 }, { name: "COMMENT", text: "xeno [3k]: hi\n" }] }] });
  assert.deepEqual((k as any).norm(5).chat.map((l: any) => l.text), ["hi"]);
  // time goes to the opponent's clock
  await k.act("add_time", { game_id: 5, seconds: 60 });
  assert.deepEqual(posted.at(-1), { type: "GAME_ADD_TIME", channelId: 5, role: "white", time: 60 });
});

test("KGS: new-game options become a proposal KGS accepts", () => {
  const p = kgsProposal("chris", { size: 19, ranked: true, color: "black", handicap: 2, komi: 0.5, rules: "aga", time: "blitz" });
  assert.equal(p.gameType, "ranked"); assert.equal(p.nigiri, false);
  assert.deepEqual(p.rules, { rules: "aga", size: 19, komi: 0.5, handicap: 2, timeSystem: "byo_yomi", mainTime: 60, byoYomiTime: 10, byoYomiPeriods: 5 });
  assert.deepEqual(p.players, [{ role: "black", name: "chris" }, { role: "white" }]);
  // ranked isn't possible on 9x9, with 7+ stones or private: it becomes free
  assert.equal(kgsProposal("chris", { size: 9, ranked: true }).gameType, "free");
  assert.equal(kgsProposal("chris", { ranked: true, handicap: 7 }).gameType, "free");
  const pr = kgsProposal("chris", { ranked: true, private: true, opponent: " xeno ", main_time: 300, byo_time: 0 });
  assert.equal(pr.gameType, "free"); assert.equal(pr.private, true);
  assert.deepEqual(pr.players[1], { role: "black", name: "xeno" });
  assert.deepEqual([pr.rules.timeSystem, pr.rules.mainTime], ["absolute", 300]);
  assert.equal(kgsProposal("chris", { main_time: 0, byo_time: 0 }).rules.timeSystem, "none");
  // nonsense is clamped, not passed on
  const odd = kgsProposal("chris", { size: 99, handicap: 20, komi: 6.3, rules: "ing" });
  assert.deepEqual([odd.rules.size, odd.rules.handicap, odd.rules.komi, odd.rules.rules], [38, 9, 6.5, "japanese"]);
});

test("KGS: choosing who plays your open game, and automatch on/off", async () => {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" };
  k.connected = true; k.roomId = 13;
  const posted: any[] = [];
  (k as any).post = async (msg: any) => {
    posted.push(msg);
    if (msg.type === "CHALLENGE_CREATE") await k.onMessage({ type: "CHALLENGE_CREATED", callbackKey: msg.callbackKey, game: { channelId: 77 } });
  };
  const page = fakeClient();
  hub.clients.add(page);
  const r = await k.act("create_seek", { size: 9, auto_accept: false, private: true });
  assert.deepEqual(r, { challenge_id: 77 });
  assert.equal(posted.at(-1).global, false);
  await assert.rejects(k.act("create_seek", { size: 9 }), /already have an open KGS game/);
  const prop = (who: string) => ({ gameType: "free", rules: { size: 9 }, players: [{ role: "white", user: { name: "chris" } }, { role: "black", user: { name: who } }] });
  await k.onMessage({ type: "CHALLENGE_SUBMIT", channelId: 77, user: { name: "ann", rank: "4k" }, proposal: prop("ann") });
  await k.onMessage({ type: "CHALLENGE_SUBMIT", channelId: 77, user: { name: "bob", rank: "9k" }, proposal: prop("bob") });
  assert.notEqual(posted.at(-1).type, "CHALLENGE_PROPOSAL");      // nothing starts by itself
  assert.deepEqual(page.got.filter((e: any) => e.ev === "seek_answers").at(-1).answers.map((x: any) => [x.name, x.rank]), [["ann", "4k"], ["bob", "9k"]]);
  await k.act("answer_decline", { name: "ann" });
  assert.deepEqual(posted.at(-1), { type: "CHALLENGE_DECLINE", channelId: 77, name: "ann" });
  await k.act("answer_accept", { name: "bob" });
  assert.equal(posted.at(-1).type, "CHALLENGE_PROPOSAL"); assert.equal(posted.at(-1).players[1].name, "bob");
  await assert.rejects(k.act("answer_accept", { name: "ann" }), /isn't waiting/);
  // automatch
  await assert.rejects(k.act("automatch_start", { rank: "3d" }), /30k to 1k/);
  await k.act("automatch_start", { rank: "5k", speeds: ["fast"], max_handicap: 2 });
  const am = posted.at(-1);
  assert.equal(am.type, "AUTOMATCH_CREATE"); assert.equal(am.estimatedRank, "5k"); assert.equal(am.estiamtedRank, "5k");
  assert.deepEqual([am.fastOk, am.mediumOk, am.blitzOk, am.robotOk, am.maxHandicap], [true, false, false, false, 2]);
  await k.act("automatch_stop", {});
  assert.deepEqual(posted.at(-1), { type: "AUTOMATCH_CANCEL" });
});

test("KGS: inviting one player (private game + access + a private message), and receiving an invitation", async () => {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" };
  k.connected = true; k.roomId = 13;
  const posted: any[] = [];
  (k as any).post = async (msg: any) => {
    posted.push(msg);
    if (msg.type === "CHALLENGE_CREATE") await k.onMessage({ type: "CHALLENGE_CREATED", callbackKey: msg.callbackKey, game: { channelId: 88 } });
    if (msg.type === "CONVO_REQUEST") setTimeout(() => k.onMessage({ type: "CONVO_JOIN", callbackKey: msg.callbackKey, channelId: 500, user: { name: msg.name } }), 5);
  };
  const page = fakeClient();
  hub.clients.add(page);
  await k.act("create_seek", { size: 13, opponent: "xeno", color: "black" });
  const create = posted.find((p) => p.type === "CHALLENGE_CREATE");
  assert.equal(create.global, false); assert.equal(create.proposal.private, true);
  assert.deepEqual(create.proposal.players, [{ role: "black", name: "chris" }, { role: "white" }]);   // no named seat
  assert.deepEqual(posted.find((p) => p.type === "CHANNEL_ADD_ACCESS"), { type: "CHANNEL_ADD_ACCESS", channelId: 88, name: "xeno" });
  const msg = posted.at(-1);
  assert.equal(msg.type, "CHAT"); assert.equal(msg.channelId, 500);
  assert.match(msg.text, /chris invites you to a 13x13 free game.*\(KGS challenge 88 in room 13\)/);
  // someone else answering is turned away; the invited player starts at once
  const prop = (who: string) => ({ ...create.proposal, players: [{ role: "black", user: { name: "chris" } }, { role: "white", user: { name: who } }] });
  await k.onMessage({ type: "CHALLENGE_SUBMIT", channelId: 88, user: { name: "bob" }, proposal: prop("bob") });
  assert.deepEqual(posted.at(-1), { type: "CHALLENGE_DECLINE", channelId: 88, name: "bob" });
  await k.onMessage({ type: "CHALLENGE_SUBMIT", channelId: 88, user: { name: "xeno" }, proposal: prop("xeno") });
  assert.equal(posted.at(-1).type, "CHALLENGE_PROPOSAL");
  // the other side: the private message becomes an invitation the page can accept
  await k.onMessage({ type: "CONVO_JOIN", channelId: 501, user: { name: "ann" } });
  await k.onMessage({ type: "CHAT", channelId: 501, user: { name: "ann" }, text: "ann invites you to a 9x9 free game, komi 6.5 (KGS challenge 99 in room 7)" });
  assert.deepEqual(page.got.filter((e: any) => e.ev === "invite").at(-1),
    { ev: "invite", server: "kgs", from: "ann", challenge_id: 99, room_id: 7, text: "9×9, free, komi 6.5" });
  await k.onMessage({ type: "CHAT", channelId: 501, user: { name: "ann" }, text: "hi there" });
  assert.equal(page.got.at(-1).ev, "pm"); assert.equal(page.got.at(-1).from, "ann"); assert.equal(page.got.at(-1).text, "hi there");
});

test("KGS: a ranked invitation or rematch is never ranked and private (KGS: private games can't be ranked)", async () => {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" };
  k.connected = true; k.roomId = 13;
  const posted: any[] = [];
  (k as any).post = async (msg: any) => {
    posted.push(msg);
    if (msg.type === "CHALLENGE_CREATE") await k.onMessage({ type: "CHALLENGE_CREATED", callbackKey: msg.callbackKey, game: { channelId: 90 } });
    if (msg.type === "CONVO_REQUEST") setTimeout(() => k.onMessage({ type: "CONVO_JOIN", callbackKey: msg.callbackKey, channelId: 600, user: { name: msg.name } }), 5);
  };
  await k.act("create_seek", { size: 19, ranked: true, opponent: "xeno", color: "black" });
  let create = posted.find((p) => p.type === "CHALLENGE_CREATE");
  assert.equal(create.proposal.gameType, "ranked");
  assert.equal(create.proposal.private, undefined, "ranked stays public");
  assert.equal(create.global, false, "listed only in our room");
  assert.ok(!posted.some((p) => p.type === "CHANNEL_ADD_ACCESS"), "no access list for a public game");
  assert.match(posted.at(-1).text, /19x19 ranked game/);
  // others answering are still turned away
  await k.onMessage({ type: "CHALLENGE_SUBMIT", channelId: 90, user: { name: "bob" }, proposal: { players: [] } });
  assert.deepEqual(posted.at(-1), { type: "CHALLENGE_DECLINE", channelId: 90, name: "bob" });
  await k.act("cancel_seek", { challenge_id: 90 });
  // asked to be private: a free private game
  posted.length = 0;
  await k.act("create_seek", { size: 19, ranked: true, private: true, opponent: "xeno" });
  create = posted.find((p) => p.type === "CHALLENGE_CREATE");
  assert.deepEqual([create.proposal.gameType, create.proposal.private], ["free", true]);
  await k.act("cancel_seek", { challenge_id: 90 });
  // a rematch of a finished ranked game
  posted.length = 0;
  await k.onMessage({ type: "GAME_JOIN", channelId: 70, gameSummary: { players: { black: { name: "chris" }, white: { name: "xeno" } }, gameType: "ranked" },
    sgfEvents: [{ type: "PROP_GROUP_ADDED", nodeId: 0, props: [{ name: "RULES", size: 19, komi: 6.5, rules: "japanese", timeSystem: "byo_yomi", mainTime: 600, byoYomiTime: 30, byoYomiPeriods: 5 }] }] });
  await k.onMessage({ type: "GAME_OVER", channelId: 70, score: "W+RESIGN" });
  await k.act("rematch", { game_id: 70 });
  create = posted.find((p) => p.type === "CHALLENGE_CREATE");
  assert.equal(create.proposal.gameType, "ranked");
  assert.ok(!(create.proposal.gameType === "ranked" && create.proposal.private), "never ranked + private");
});

/** A KGS adapter signed in as chris whose upstream messages are only recorded. */
async function signedIn() {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  const posted: any[] = [];
  (k as any).post = async (msg: any) => { posted.push(msg); };
  const page = fakeClient();
  hub.clients.add(page);
  await k.onMessage({ type: "LOGIN_SUCCESS", you: { name: "chris", rank: "5k" }, rooms: [] });
  posted.length = 0;
  return { k, posted, page };
}

test("KGS: signing in again after a dropped connection joins every open game again; a move waits until it's back", async () => {
  const f = fakePlatform([]);
  const k = new KGS(new Hub(f.platform));
  const posted: any[] = [];
  (k as any).post = async (msg: any) => { posted.push(msg); };
  k.watching.add(900); k.watching.add(777);            // our game and a watched one, open before the drop
  await k.onMessage({ type: "LOGIN_SUCCESS", you: { name: "chris", rank: "5k" }, rooms: [] });
  assert.deepEqual(posted.filter((m) => m.type === "JOIN_REQUEST").map((m) => m.channelId).sort(), [777, 900]);
  // KGS would take this move for a game the new session isn't in and never confirm it: say so instead
  await assert.rejects(k.act("move", { game_id: 900, x: 3, y: 3 }), /Getting the game back from KGS/);
  assert.ok(!posted.some((m) => m.type === "GAME_MOVE"));
  // KGS points us at a game of ours we haven't joined
  await k.onMessage({ type: "GAME_NOTIFY", game: { channelId: 950 } });
  assert.ok(posted.some((m) => m.type === "JOIN_REQUEST" && m.channelId === 950));
});

test("KGS: opening a game KGS no longer has fails clearly instead of loading for ever", async () => {
  const { k } = await signedIn();
  const p = k.act("open", { game_id: 1234 });
  await tick();
  await k.onMessage({ type: "CLOSE", channelId: 1234 });
  await assert.rejects(p, /isn't on KGS any more/);
  assert.ok(!k.watching.has(1234));
});

test("KGS: a new doneId (our own mark included) reaches the page, so Accept approves the current marks", async () => {
  const { k, page } = await signedIn();
  const join = structuredClone(fx.in.find((m: any) => m.type === "GAME_JOIN"));
  await k.onMessage(join);
  page.got.length = 0;
  await k.onMessage({ type: "GAME_STATE", channelId: join.channelId, doneId: 42 });
  const marks = page.got.find((e: any) => e.ev === "marks");
  assert.ok(marks, "a marks event");
  assert.equal(marks.done_id, 42);
  assert.equal(k.norm(join.channelId).done_id, 42);
});

test("KGS: after Accept score the view says we accepted; KGS clearing it (marks changed) takes it back", async () => {
  const { k, page } = await signedIn();
  const join = structuredClone(fx.in.find((m: any) => m.type === "GAME_JOIN"));
  await k.onMessage(join);
  const me = k.norm(join.channelId).me as string;
  assert.ok(me === "black" || me === "white", "the fixture's game is ours");
  const scoring = { type: "GAME_STATE", channelId: join.channelId, doneId: 7, actions: [{ action: "SCORE", user: { name: "x" } }] };
  await k.onMessage(scoring);
  assert.equal(k.norm(join.channelId).phase, "stone removal");
  assert.equal(k.norm(join.channelId).accepted, false);
  // KGS records our GAME_SCORING_DONE: the game is sent again, and it says we accepted
  page.got.length = 0;
  await k.onMessage({ ...scoring, [`${me}DoneSent`]: true });
  const ev = page.got.find((e: any) => e.ev === "game");
  assert.ok(ev, "the view is sent again");
  assert.equal(ev.game.accepted, true);
  // a re-mark: KGS's next state has a new doneId and no DoneSent: accepted goes
  page.got.length = 0;
  await k.onMessage({ ...scoring, doneId: 8 });
  assert.equal(page.got.find((e: any) => e.ev === "game").game.accepted, false);
});

test("KGS: an adjourned game from the archive is on Home with Resume, and resuming loads it again", async () => {
  const { k, posted } = await signedIn();
  k.roomId = 5;
  const ts = "2026-12-01T10:00:00.000Z";
  (k as any).post = async (msg: any) => {
    posted.push(msg);
    if (msg.type === "JOIN_ARCHIVE_REQUEST") setImmediate(() => void k.onMessage({ type: "ARCHIVE_JOIN", channelId: 60, games: [
      { timestamp: ts, inPlay: true, size: 9, gameType: "free", players: { black: { name: "chris", rank: "5k" }, white: { name: "ann", rank: "4k" } } },
      { timestamp: "2026-11-01T10:00:00.000Z", score: "W+RESIGN", size: 9, gameType: "free", players: { black: { name: "chris" }, white: { name: "ann" } } }] }));
  };
  const hist = await k.history();
  assert.equal(hist.length, 1, "the finished one is history");
  assert.equal(hist[0].outcome, "W+Resign");
  const card = k.overview.find((g) => g.adjourned);
  assert.ok(card, "the adjourned game is on Home");
  assert.equal(card.opponent, "ann"); assert.equal(card.timestamp, ts); assert.equal(card.phase, "adjourned");
  const r = k.act("resume", { timestamp: ts });
  await tick();
  assert.ok(!posted.some((m) => m.type === "LOAD_GAME"), "LOAD_GAME isn't in KGS's protocol");
  assert.deepEqual(posted.find((m) => m.type === "ROOM_LOAD_GAME"), { type: "ROOM_LOAD_GAME", timestamp: ts, channelId: 5 });
  const join = structuredClone(fx.in.find((m: any) => m.type === "GAME_JOIN"));
  join.channelId = 3000;
  join.gameSummary = { ...(join.gameSummary || {}), players: { black: { name: "chris" }, white: { name: "ann" } } };
  await k.onMessage(join);
  assert.deepEqual(await r, { game_id: 3000 });
  assert.ok(!k.overview.some((g) => g.adjourned), "resumed: a live game on Home now");
});

test("KGS mailbox: messages left while away reach the page, stay in status, and leave KGS once the page has them", async () => {
  const { k, posted, page } = await signedIn();
  const box = { type: "MESSAGES", messages: [
    { time: "2026-12-01T08:00:00.000Z", user: { name: "ann", rank: "4k" }, text: "rematch tomorrow?" },
    { time: "2026-12-02T09:30:00.000Z", user: "bob", text: "hi" }] };
  await k.onMessage(structuredClone(box));
  const pms = page.got.filter((e: any) => e.ev === "pm");
  assert.deepEqual(pms.map((e: any) => [e.from, e.text, e.mailbox, e.at]),
    [["ann", "rematch tomorrow?", true, Date.parse("2026-12-01T08:00:00.000Z")], ["bob", "hi", true, Date.parse("2026-12-02T09:30:00.000Z")]]);
  assert.equal(pms[0].id, "kgs-mail:2026-12-01T08:00:00.000Z|ann");
  assert.equal(k.status().mailbox.length, 2);
  // sent again (a new sign-in): nothing new for the page
  page.got.length = 0;
  await k.onMessage(structuredClone(box));
  assert.equal(page.got.filter((e: any) => e.ev === "pm").length, 0);
  assert.equal((await k.act("mailbox", {})).length, 2);
  // the page stored ann's: it leaves the KGS mailbox
  assert.deepEqual(await k.act("mailbox_done", { ids: [pms[0].id, "nope"] }), { deleted: 1 });
  assert.deepEqual(posted.at(-1), { type: "MESSAGE_DELETE", messages: [{ date: "2026-12-01T08:00:00.000Z", name: "ann" }] });
  assert.deepEqual(k.status().mailbox.map((x: any) => x.from), ["bob"]);
  assert.deepEqual(await k.act("mailbox_done", { ids: [] }), { deleted: 0 });
});

test("KGS: a message to a player who's away is left in their mailbox (MESSAGE_CREATE); online, it opens a conversation", async () => {
  const { k, posted } = await signedIn();
  let answer = "MESSAGE_CREATE_SUCCESS";
  (k as any).post = async (msg: any) => {
    posted.push(msg);
    if (msg.type === "MESSAGE_CREATE") setTimeout(() => k.onMessage({ type: answer, callbackKey: msg.callbackKey }), 2);
    if (msg.type === "CONVO_REQUEST") setTimeout(() => k.onMessage({ type: "CONVO_JOIN", callbackKey: msg.callbackKey, channelId: 700, user: { name: msg.name } }), 2);
  };
  assert.deepEqual(await k.act("pm", { name: "ann", text: " see you " }), { sent: "see you", mailbox: true });
  const mc = posted.find((p) => p.type === "MESSAGE_CREATE");
  assert.deepEqual([mc.name, mc.text, typeof mc.callbackKey], ["ann", "see you", "number"]);
  answer = "MESSAGE_CREATE_NO_USER";
  await assert.rejects(k.act("pm", { name: "nobody", text: "x" }), /no KGS player called nobody/);
  answer = "MESSAGE_CREATE_FULL";
  await assert.rejects(k.act("pm", { name: "ann", text: "x" }), /mailbox is full/);
  answer = "MESSAGE_CREATE_CONNECTED";
  posted.length = 0;
  assert.equal(await k.act("pm", { name: "bob", text: "hello" }), null);
  assert.deepEqual(posted.map((p) => p.type), ["MESSAGE_CREATE", "CONVO_REQUEST", "CHAT"]);
  assert.deepEqual(posted.at(-1), { type: "CHAT", channelId: 700, text: "hello" });
  // a conversation already open: straight to it
  posted.length = 0;
  await k.act("pm", { name: "bob", text: "again" });
  assert.deepEqual(posted.map((p) => p.type), ["CHAT"]);
});

test("KGS idle: no timer keeps the account awake; IDLE_WARNING asks the page, and Stay signed in sends WAKE_UP", async () => {
  const { k, posted, page } = await signedIn();
  await k.onMessage({ type: "IDLE_WARNING" });
  assert.deepEqual(page.got.at(-1), { ev: "idle_warning", server: "kgs", minutes: 10 });
  assert.ok(!posted.some((p) => p.type === "WAKE_UP"), "the warning alone doesn't wake KGS");
  // lists the page refreshes by itself aren't activity
  for (const op of ["games", "seeks", "bots", "watchlist", "seek_answers", "mailbox"]) await k.act(op, {});
  assert.ok(!posted.some((p) => p.type === "WAKE_UP"));
  await k.act("wake_up", {});
  assert.deepEqual(posted.at(-1), { type: "WAKE_UP" });
  // something the person does wakes it too, at most every two minutes
  posted.length = 0;
  (k as any).lastWake = 0;
  await assert.rejects(k.act("chat", { game_id: 1, text: "hi" }), /Open the game first/);
  await assert.rejects(k.act("chat", { game_id: 1, text: "hi" }), /Open the game first/);
  assert.equal(posted.filter((p) => p.type === "WAKE_UP").length, 1);
});

test("KGS: an account KGS keeps out says why and isn't signed in again until the login is saved", async () => {
  const queue: any[][] = [];
  let keepOut = true;
  const f = fakePlatform([
    (r) => {
      if (r.method !== "POST") return undefined;
      const msg = JSON.parse(r.body!);
      if (msg.type === "LOGIN") {
        queue.push([keepOut ? { type: "LOGIN_FAILED_KEEP_OUT", text: "spamming" } : { type: "LOGIN_SUCCESS", you: { name: msg.name, rank: "5k" }, rooms: [] }]);
        return { setCookies: ["JSESSIONID=k1; Path=/json"] };
      }
      return {};
    },
    (r) => (r.method === "GET" ? { text: JSON.stringify({ messages: queue.shift() || [] }) } : undefined),
  ]);
  f.files.set("logins/kgs.cred", "chris\npw\n");
  const k = new KGS(new Hub(f.platform));
  await k.start();
  try {
    await until(() => k.error === "KGS has blocked this account from signing in: spamming", 3000);
    assert.equal(k.connected, false);
    const logins = () => f.requests.filter((r) => r.method === "POST" && JSON.parse(r.body!).type === "LOGIN").length;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(logins(), 1, "no retry loop against the block");
    keepOut = false;
    await k.relogin();                  // the login saved again
    await until(() => k.connected, 3000);
  } finally {
    await k.stop();
  }
});

test("KGS player card: details, rank graph, recent games and the game going on now; both channels left afterwards", async () => {
  const { k, posted } = await signedIn();
  await k.onMessage({ type: "LOGIN_SUCCESS", you: { name: "chris", rank: "5k" }, rooms: [],
                      friends: [{ friendType: "buddy", user: { name: "Ann" } }, { friendType: "fan", user: { name: "ann" } }, { friendType: "censored", user: { name: "troll" } }] });
  k.actives.set(4000, { channelId: 4000, gameType: "free", players: { black: { name: "ann", rank: "4k" }, white: { name: "bob", rank: "6k" } } });
  (k as any).post = async (msg: any) => {
    posted.push(msg);
    const reply = (x: any) => setImmediate(() => void k.onMessage(x));
    if (msg.type === "DETAILS_JOIN_REQUEST") {
      if (msg.name === "ghost") reply({ type: "DETAILS_NONEXISTANT", name: "ghost" });
      else reply({ type: "DETAILS_JOIN", channelId: 81, user: { name: "ann", rank: "4k", flags: "cp" }, personalName: "Ann Lee",
                   personalInfo: "Plays on Sundays.", lastOn: "2026-12-02T20:00:00.000Z", locale: "de_DE", regStartDate: "2010-01-01" });
    }
    if (msg.type === "DETAILS_RANK_GRAPH_REQUEST") reply({ type: "DETAILS_RANK_GRAPH", channelId: 81, rankData: [2550, 0x7fff, 2650, 3050] });
    if (msg.type === "JOIN_ARCHIVE_REQUEST") reply({ type: "ARCHIVE_JOIN", channelId: 82, user: { name: "ann" }, games: [
      { timestamp: "2026-11-30T10:00:00.000Z", gameType: "ranked", size: 19, score: -3.5, players: { black: { name: "ann", rank: "4k" }, white: { name: "zed", rank: "3k" } } },
      { timestamp: "2026-12-01T10:00:00.000Z", gameType: "free", size: 9, score: "W+RESIGN", players: { white: { name: "ann" }, black: { name: "yo", rank: "9k" } } },
      { timestamp: "2026-11-29T10:00:00.000Z", gameType: "free", size: 13, score: 0, players: { white: { name: "ann" }, black: { name: "xi" } } },
      { timestamp: "2026-11-28T10:00:00.000Z", gameType: "review", players: { owner: { name: "ann" } } },
      { timestamp: "2026-12-02T10:00:00.000Z", inPlay: true, players: { black: { name: "ann" }, white: { name: "bob" } } }] });
  };
  const p = await k.act("player_info", { server: "kgs", name: "ann" });
  assert.equal(p.name, "ann"); assert.equal(p.rank, "4k"); assert.equal(p.country, "DE");
  assert.equal(p.about, "Ann Lee\n\nPlays on Sundays."); assert.equal(p.online, true); assert.equal(p.last_seen, "2026-12-02T20:00:00.000Z");
  assert.equal(p.profile_url, "https://www.gokgs.com/gameArchives.jsp?user=ann");
  assert.equal(p.report_url, undefined);
  assert.deepEqual(p.recent.map((r: any) => [r.opponent, r.color, r.result, r.ended, r.size]), [
    ["yo", "W", "won", "2026-12-01 10:00:00", "9x9"], ["zed", "B", "lost", "2026-11-30 10:00:00", "19x19"], ["xi", "W", "draw", "2026-11-29 10:00:00", "13x13"]]);
  assert.equal(p.recent[0].utc, true);
  assert.equal(p.recent[0].game_id, "2026-12-01T10:00:00.000Z|ann|yo");
  assert.ok((k as any).archive.has(p.recent[0].game_id), "opens from the card");
  assert.deepEqual(p.playing, [{ game_id: 4000, opponent: "bob", opponent_rank: "6k" }]);
  // the graph: 0x7fff (no rank) left out; band middles are ranks (2550 = 5k, 2650 = 4k, 3050 = 1d)
  assert.equal(p.rank_history.kind, "rank");
  assert.deepEqual(p.rank_history.points.map((x: any) => x[1]), [-5, -4, 0]);
  const t = p.rank_history.points.map((x: any) => x[0]);
  assert.equal(t[2] - t[1], 86400000); assert.equal(t[1] - t[0], 2 * 86400000);
  assert.ok(t[2] <= Date.now() && Date.now() - t[2] < 86400000, "the last value is the latest midnight GMT");
  assert.deepEqual([p.friend, p.blocked, p.fan, p.can_friend, p.can_block], [true, false, true, true, true]);
  assert.deepEqual(posted.filter((x) => x.type === "UNJOIN_REQUEST").map((x) => x.channelId).sort(), [81, 82]);
  // an unknown player
  await assert.rejects(k.act("player_info", { name: "ghost" }), /no KGS player called ghost/);
  await assert.rejects(k.act("player_info", { name: "not a name!" }), /isn't a KGS username/);
});

test("KGS: friend, block and follow a player (FRIEND_ADD / FRIEND_REMOVE), and the card shows it", async () => {
  const { k, posted } = await signedIn();
  (k as any).post = async (msg: any) => {
    posted.push(msg);
    if (msg.type === "FRIEND_ADD" || msg.type === "FRIEND_REMOVE")
      setImmediate(() => void k.onMessage(msg.name === "ghost" ? { type: "FRIEND_CHANGE_NO_USER", callbackKey: msg.callbackKey }
        : { type: `${msg.type}_SUCCESS`, callbackKey: msg.callbackKey, friendType: msg.friendType, user: { name: msg.name } }));
  };
  assert.deepEqual(await k.act("player_friend", { name: "ann", on: true }), { ok: true });
  const add = posted.at(-1);
  assert.deepEqual([add.type, add.friendType, add.name, typeof add.callbackKey], ["FRIEND_ADD", "buddy", "ann", "number"]);
  assert.deepEqual(await k.act("player_block", { name: "troll", on: true }), { ok: true });
  assert.equal(posted.at(-1).friendType, "censored");
  await k.act("player_fan", { name: "ann", on: true });
  assert.equal(posted.at(-1).friendType, "fan");
  assert.equal((k as any).onList("ann", "buddy"), true);
  assert.equal((k as any).onList("troll", "censored"), true);
  await k.act("player_block", { name: "troll", on: false });
  assert.deepEqual([posted.at(-1).type, (k as any).onList("troll", "censored")], ["FRIEND_REMOVE", false]);
  await assert.rejects(k.act("player_friend", { name: "ghost", on: true }), /no KGS player called ghost/);
  await assert.rejects(k.act("player_block", { name: "chris", on: true }), /That's you/);
});

test("KGS Watch: games of players we follow (FANS) and demonstrations/reviews are listed", async () => {
  const { k, posted } = await signedIn();
  await k.onMessage({ type: "LOGIN_SUCCESS", you: { name: "chris", rank: "5k" }, rooms: [] });
  assert.ok(posted.some((x) => x.type === "GLOBAL_LIST_JOIN_REQUEST" && x.list === "FANS"));
  await k.onMessage({ type: "GLOBAL_GAMES_JOIN", channelId: 10, containerType: "ACTIVES", games: [
    { channelId: 1, gameType: "free", size: 19, players: { black: { name: "a", rank: "1k" }, white: { name: "b", rank: "2k" } } },
    { channelId: 2, gameType: "demonstration", size: 19, name: "Pro game review", players: { owner: { name: "teacher", rank: "5d" } } }] });
  await k.onMessage({ type: "GLOBAL_GAMES_JOIN", channelId: 11, containerType: "FANS", games: [
    { channelId: 3, gameType: "ranked", size: 19, players: { black: { name: "ann", rank: "4k" }, white: { name: "c", rank: "4k" } } },
    { channelId: 1, gameType: "free", size: 19, players: { black: { name: "a", rank: "1k" }, white: { name: "b", rank: "2k" } } }] });
  const wl = k.watchlist({});
  assert.equal(wl.total, 3);
  const byId = new Map<number, any>(wl.games.map((g: any) => [g.id, g]));
  assert.deepEqual([byId.get(2).stage, byId.get(2).black.name, byId.get(2).name], ["review", "teacher", "Pro game review"]);
  assert.equal(byId.get(3).fan, true); assert.equal(byId.get(1).fan, true);
  await k.onMessage({ type: "GAME_CONTAINER_REMOVE_GAME", channelId: 11, gameId: 3 });
  assert.equal(k.watchlist({}).total, 2);
});

/** Signed in with one adjourned game (chris v ann) in the archive, in room 5. */
async function withAdjourned(ts: string, priv = false) {
  const s = await signedIn();
  s.k.roomId = 5;
  (s.k as any).adjourned.set(ts, { timestamp: ts, inPlay: true, size: 9, gameType: "free", ...(priv ? { private: true } : {}),
                                   players: { black: { name: "chris" }, white: { name: "ann" } } });
  // (round 43: Resume reads our archive first, which lists the game as unfinished)
  (s.k as any).askArchive = async () => ({ type: "ARCHIVE_JOIN", channelId: 77,
    games: [{ timestamp: ts, inPlay: true, players: { black: { name: "chris" }, white: { name: "ann" } } }] });
  return s;
}

test("KGS resume: LOAD_FAILED ends the wait at once with a plain message; a private game is loaded as private", async () => {
  const ts = "2026-12-02T10:00:00.000Z";
  const { k, posted } = await withAdjourned(ts, true);
  const r = k.act("resume", { timestamp: ts });
  await tick();
  assert.deepEqual(posted.find((m) => m.type === "ROOM_LOAD_GAME"), { type: "ROOM_LOAD_GAME", timestamp: ts, channelId: 5, private: true });
  await k.onMessage({ type: "LOAD_FAILED", gameSummary: { timestamp: ts } });
  await assert.rejects(r, /couldn't load that game/);
  // a LOAD_FAILED nobody is waiting for is still told
  const { k: k2, page } = await withAdjourned(ts);
  await k2.onMessage({ type: "LOAD_FAILED", gameSummary: { timestamp: ts } });
  assert.match(page.got.at(-1).text, /couldn't load that game/);
});

test("KGS resume: GAME_STARTED joins the loaded game (by its channel, or by its start time)", async () => {
  const ts = "2026-12-02T10:00:00.000Z";
  const { k, posted } = await withAdjourned(ts);
  const r = k.act("resume", { timestamp: ts });
  await tick();
  await k.onMessage({ type: "GAME_STARTED", gameSummary: { timestamp: ts, players: { black: { name: "chris" }, white: { name: "ann" } } } });
  assert.deepEqual(posted.at(-1), { type: "JOIN_GAME_BY_ID", timestamp: ts });
  assert.ok(!(k as any).adjourned.has(ts), "not adjourned any more");
  const join = structuredClone(fx.in.find((m: any) => m.type === "GAME_JOIN"));
  join.channelId = 3100;
  join.gameSummary = { players: { black: { name: "chris" }, white: { name: "ann" } } };
  await k.onMessage(join);
  assert.deepEqual(await r, { game_id: 3100 });
  // with a channel id it's joined like any game of ours
  const s2 = await signedIn();
  await s2.k.onMessage({ type: "GAME_STARTED", channelId: 3200, gameSummary: { timestamp: ts } });
  assert.deepEqual(s2.posted.at(-1), { type: "JOIN_REQUEST", channelId: 3200 });
});
