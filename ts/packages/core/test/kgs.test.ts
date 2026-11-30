import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { KGS, kgsRankVal, kgsTime } from "../src/kgs";
import { fakePlatform, fakeClient, until } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "kgs.json"), "utf8"));
const tick = () => new Promise((r) => setImmediate(r));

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
    assert.deepEqual(page.got, fx.out[i], `after message ${i} (${fx.in[i].type})`);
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
    assert.deepEqual(k.status(), { label: "KGS", connected: true, user: { id: "chris", username: "chris", rank: "5k" }, error: null, signed_in: true });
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
    const proposal = { gameType: "free", nigiri: false, rules: { rules: "japanese", size: 9, komi: 6.5 },
                       players: [{ role: "black", user: { name: "chris" } }, { role: "white", user: { name: "xenograph" } }] };
    queue.push([{ type: "CHALLENGE_SUBMIT", channelId: 555, user: { name: "xenograph" }, proposal }]);
    const posted = () => f.requests.filter((q) => q.method === "POST").map((q) => JSON.parse(q.body!));
    await until(() => posted().some((m) => m.type === "CHALLENGE_PROPOSAL"));
    const p = posted().find((m) => m.type === "CHALLENGE_PROPOSAL");
    assert.equal(p.channelId, 555);
    assert.deepEqual(p.players, [{ role: "black", name: "chris" }, { role: "white", name: "xenograph" }]);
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

test("KGS: after signing in again, our unfinished games in the active list are joined, so they're back in My games", async () => {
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
