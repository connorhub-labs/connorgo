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
