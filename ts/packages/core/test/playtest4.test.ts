/** Fixes from the two-emulator play test (batch 4) that don't need a server: plain network errors, opening a game
 *  while its server connects, and OGS ranks. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { netFailure, plainNetError, rankStr } from "../src/util";
import { fakePlatform, fakeClient } from "./fake";

test("network failures read plainly: offline, or the server can't be reached", () => {
  const dns = 'connection: UnknownHostException: Unable to resolve host "www.gokgs.com": No address associated with hostname';
  assert.equal(netFailure(dns), "offline");
  assert.equal(plainNetError(dns, "move", "KGS"), "You're offline — the move wasn't sent");
  assert.equal(plainNetError(dns, "pass", "KGS"), "You're offline — the move wasn't sent");
  assert.equal(plainNetError("TypeError: fetch failed", "open", "OGS"), "You're offline — the game couldn't be opened");
  assert.equal(plainNetError("getaddrinfo ENOTFOUND online-go.com", "resign", "OGS"), "You're offline — try again once you're connected");
  assert.equal(plainNetError("connect ECONNREFUSED 1.2.3.4:443", "chat", "OGS"), "Can't reach OGS — the message wasn't sent");
  assert.equal(plainNetError("java.net.SocketTimeoutException: Read timed out", "move", "KGS"), "Can't reach KGS — the move wasn't sent");
  assert.equal(plainNetError("That point is taken", "move", "OGS"), null);
  assert.equal(plainNetError("KGS didn't send that game — it may have ended or been adjourned", "open", "KGS"), null);
});

/** A stand-in server: not connected until connect() is called; opening needs the connection. */
function stubServer(hub: Hub, opts: { slow?: boolean } = {}) {
  const s = { connected: false, opens: 0 };
  hub.adapters.set("ogs", {
    name: "ogs", label: "OGS", overview: [], status: () => ({ connected: s.connected, error: s.connected ? null : "connection: UnknownHostException: Unable to resolve host" }),
    start: async () => {}, stop: async () => {}, relogin: async () => {},
    act: async (op: string) => {
      if (op !== "open") return null;
      s.opens++;
      if (!s.connected) throw new Error("OGS isn't connected");
      if (opts.slow) await new Promise(() => {});       // never answers
      return { id: 5, moves: [] };
    },
  });
  return s;
}

test("opening a game while its server is still connecting waits for the connection, then opens it", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const s = stubServer(hub);
  const page = fakeClient();
  setTimeout(() => { s.connected = true; }, 400);
  await hub.handle(page, { id: 7, op: "open", server: "ogs", game_id: 5 });
  const reply = page.got.find((m: any) => m.re === 7);
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(reply.data, { id: 5, moves: [] });
  assert.equal(s.opens, 2, "tried, waited for the connection, tried again");
});

test("a server status with a network failure says offline in plain words", () => {
  const hub = new Hub(fakePlatform([]).platform);
  stubServer(hub);
  const st = hub.status().servers.ogs;
  assert.equal(st.error, "offline — reconnects when the internet is back");
  assert.equal(st.offline, true);
});

test("OGS rankings: 30 is 1d, below is kyu rounded the way OGS shows it", () => {
  assert.equal(rankStr(30), "1d");
  assert.equal(rankStr(30.9), "1d");
  assert.equal(rankStr(29), "1k");
  assert.equal(rankStr(29.9), "1k");
  assert.equal(rankStr(28.5), "2k");       // 1.5 kyu: OGS shows 2k
  assert.equal(rankStr(25.6), "5k");       // 4.4 kyu: OGS shows 5k (not 4k)
  assert.equal(rankStr(23), "7k");
  assert.equal(rankStr(0), "30k");
  assert.equal(rankStr(5.5), "25k");
  assert.equal(rankStr(45), "9d");
});
