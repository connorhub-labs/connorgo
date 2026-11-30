import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { Tygem, addCrc, pongValue, loginBody, parseGames, parseMatch, parseUserinfo, tygemText, textSc, tygemRank, PacketSplitter } from "../src/tygem";
import { hex, unhex } from "../src/bytes";
import { fakePlatform, fakeClient } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "tygem.json"), "utf8"));

test("Tygem bytes and text decoding match Python", () => {
  for (const [h, k, out] of fx.crc) assert.equal(hex(addCrc(unhex(h), k)), out);
  for (const [v, o] of fx.pong) assert.equal(pongValue(v), o, String(v));
  assert.equal(hex(loginBody("+", "")), fx.login[0]);
  assert.equal(hex(loginBody("a-very-long-user-name", "pw-longer-than-13")), fx.login[1]);
  assert.deepEqual(parseGames(unhex(fx.games_rsp)), fx.games);
  assert.deepEqual(parseMatch(unhex(fx.pkts[6])), fx.match);
  assert.deepEqual(parseUserinfo(unhex(fx.userinfo_in)), fx.userinfo);
  for (const [h, s] of fx.texts) assert.equal(tygemText(unhex(h)), s, h);
  for (const [h, sc, s] of fx.text_sc) assert.equal(textSc(unhex(h), sc), s, h);
  for (const [g, r] of fx.ranks) assert.equal(tygemRank(g), r, String(g));
});

test("Tygem: the same packets give the page exactly what the Python version gives", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const t = new Tygem(hub);
  const sent: string[] = [];
  t.ws = { send() {}, sendBinary: (b: Uint8Array) => sent.push(hex(b)), close: () => sent.push("close"), onMessage() {}, onClose() {} };
  const [, games] = parseGames(unhex(fx.games_rsp));
  t.list = games;
  t.connected = true;
  t.games.set(101, { info: games[0], size: 19, moves: new Map(), loaded: true, phase: "play" });
  t.watching.add(101);
  const page = fakeClient();
  hub.clients.add(page);
  const split = new PacketSplitter();
  for (let i = 0; i < fx.pkts.length; i++) {
    page.got.length = 0;
    const b = unhex(fx.pkts[i]);
    for (const part of [b.slice(0, 3), b.slice(3)]) for (const pk of split.push(part)) await t.onPacket(pk[3], pk);
    assert.deepEqual(page.got.map((m) => (m.ev === "status" ? { ev: "status" } : m)), fx.per[i], `after packet ${i}`);
  }
  assert.deepEqual(sent, fx.sent);
  assert.equal(t.key, fx.key);
  assert.deepEqual(t.norm(101), fx.norm);
  (t as any).freshList = async () => t.list.map((g) => [t, g]);
  assert.deepEqual(await t.watchlist({}), fx.watchlist[0]);
  assert.deepEqual(await t.watchlist({ size: "9x9" }), fx.watchlist[1]);
  assert.deepEqual(await t.watchlist({ size: "other" }), fx.watchlist[2]);
});
