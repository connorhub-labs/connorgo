import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { PlayGo, playgoRank, jwtClaims, playgoWheel, playgoEmote, PLAYGO_FREE_EMOTES } from "../src/playgo";
import { fakePlatform, fakeClient } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "playgo.json"), "utf8"));
const tick = () => new Promise((r) => setImmediate(r));
const noElapsed = (x: any): any => Array.isArray(x) ? x.map(noElapsed)
  : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== "elapsed").map(([k, v]) => [k, noElapsed(v)])) : x;

test("PlayGo: the same PlayGo messages give the page exactly what the Python version gives", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const p = new PlayGo(hub);
  p.connected = true;
  const sent: any[] = [];
  p.ws = { send: (t: string) => sent.push(JSON.parse(t)), close() {}, onMessage() {}, onClose() {} };
  (p as any).rest = async (_m: string, path: string) => {
    if (path.startsWith("/spectate?page=")) return structuredClone(fx.spectate[path.split("=")[1]]);
    if (path.startsWith("/users/")) return structuredClone(fx.profile_in);
    throw new Error("PlayGo: not in this test");
  };
  const page = fakeClient();
  hub.clients.add(page);
  for (let i = 0; i < fx.in.length; i++) {
    page.got.length = 0;
    await p.onMessage(structuredClone(fx.in[i]));
    await tick();
    assert.deepEqual(noElapsed(page.got), fx.out[i], `after message ${i} (${fx.in[i].type})`);
  }
  assert.deepEqual(sent, fx.sent);
  p.user = { id: "u1", username: "chris" };
  assert.deepEqual(await p.act("watchlist", {}), fx.watchlist[0]);
  assert.deepEqual(await p.act("watchlist", { size: "9x9" }), fx.watchlist[1]);
  assert.deepEqual(await p.act("watchlist", { size: "other" }), fx.watchlist[2]);
  assert.deepEqual(await p.act("watchlist", { from: 5 }), fx.watchlist[3]);
  assert.deepEqual(await p.profile(), fx.profile);
  assert.deepEqual(p.botsMsg(), fx.bots);
  for (const [e, r] of fx.ranks) assert.equal(playgoRank(e), r, String(e));
});

test("PlayGo reads the account out of the Cognito id token", () => {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  assert.deepEqual(jwtClaims(`h.${b64({ sub: "u-1", preferred_username: "Chrïs", exp: 123 })}.s`), { sub: "u-1", preferred_username: "Chrïs", exp: 123 });
  assert.deepEqual(jwtClaims("garbage"), {});
});

test("PlayGo emotes: only the player's own wheel, one per cooldown, and none once a player hides them", async () => {
  assert.deepEqual(playgoWheel(null), PLAYGO_FREE_EMOTES);
  assert.deepEqual(playgoWheel([null, null, null, null]), PLAYGO_FREE_EMOTES);
  assert.deepEqual(playgoWheel(["cheer_cat", null, "made_up", "cheer_cat"]), ["cheer_cat"]);
  assert.deepEqual(playgoEmote("sad_dragon"), { id: "sad_dragon", icon: "😢", label: "Sad" });

  const hub = new Hub(fakePlatform([]).platform);
  const p = new PlayGo(hub);
  p.connected = true;
  const sent: any[] = [];
  p.ws = { send: (t: string) => sent.push(JSON.parse(t)), close() {}, onMessage() {}, onClose() {} };
  (p as any).rest = async () => { throw new Error("not in this test"); };
  p.user = { id: "u1", username: "chris" };
  await p.onMessage({ type: "joined", gameId: "f1", size: 9, color: 1, isFriendGame: true, initialTime: 300, increment: 5,
                      players: { black: { username: "chris", userId: "u1" }, white: { username: "pal", userId: "u2" } }, moves: [] });
  let g = p.norm("f1");
  assert.deepEqual(g.emotes.map((e: any) => e.id), PLAYGO_FREE_EMOTES);
  assert.equal(g.emote_wait, 0);
  await assert.rejects(p.act("emote", { game_id: "f1", emote: "cheer_cat" }), /isn't on your PlayGo emote wheel/);
  await p.act("emote", { game_id: "f1", emote: "wave_sheep" });
  assert.deepEqual(sent.at(-1), { action: "emote", gameId: "f1", emoteId: "wave_sheep" });
  await assert.rejects(p.act("emote", { game_id: "f1", emote: "sad_dragon" }), /wait \d+ s/);
  assert.ok(p.norm("f1").emote_wait > 0);
  (p.games.get("f1") as any)._emoteAt = 0;
  await p.onMessage({ type: "emoteMuteState", gameId: "f1", off: ["white"] });
  g = p.norm("f1");
  assert.deepEqual([g.emotes, g.emotes_off], [[], true]);
  await assert.rejects(p.act("emote", { game_id: "f1", emote: "sad_dragon" }), /turned off/);
  await p.onMessage({ type: "emoteMuteState", gameId: "f1", off: [] });
  await p.onMessage({ type: "joined", gameId: "f1", size: 9, color: 1, isFriendGame: true, gameEnded: true,
                      players: { black: { username: "chris", userId: "u1" }, white: { username: "pal", userId: "u2" } }, moves: [] });
  assert.equal(p.norm("f1").emotes.length, 4, "a few seconds after the end, still open");
  (p.games.get("f1") as any)._endedAt -= 20;
  assert.deepEqual(p.norm("f1").emotes, []);
  await assert.rejects(p.act("emote", { game_id: "f1", emote: "sad_dragon" }), /game is over/);
});
