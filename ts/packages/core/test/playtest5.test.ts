/** Fixes from the two-emulator retest of test18 (batch 5): KGS adjourned flags that stuck, a live KGS game found again
 *  after a restart, OGS invitations that were refused, Watch on contact cards, and just-finished games in Completed. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub, sameGame } from "../src/hub";
import { KGS } from "../src/kgs";
import { OGS, ogsLiveRow } from "../src/ogs";
import { fakePlatform, fakeClient } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "kgs.json"), "utf8"));
const tick = () => new Promise((r) => setImmediate(r));

async function kgsSignedIn() {
  const hub = new Hub(fakePlatform([]).platform);
  const k = new KGS(hub);
  const posted: any[] = [];
  (k as any).post = async (msg: any) => { posted.push(msg); };
  const page = fakeClient();
  hub.clients.add(page);
  await k.onMessage({ type: "LOGIN_SUCCESS", you: { name: "chris", rank: "5k" }, rooms: [] });
  posted.length = 0;
  return { k, posted, page };
}

test("KGS: an adjourned game that runs again clears Adjourned (KGS leaves false flags out of a full state)", async () => {
  const { k, page } = await kgsSignedIn();
  const join = structuredClone(fx.in.find((m: any) => m.type === "GAME_JOIN"));
  const cid = join.channelId;
  const clocks = { black: { time: 404, running: true }, white: { time: 300 } };
  await k.onMessage({ ...join, adjourned: true, clocks });
  assert.equal(k.norm(cid).clock.adjourned, true);
  assert.equal(k.norm(cid).clock.paused, true);
  page.got.length = 0;
  // the next full state has no "adjourned": play goes on
  await k.onMessage({ type: "GAME_STATE", channelId: cid, clocks });
  const c = k.norm(cid).clock;
  assert.equal(c.adjourned, undefined);
  assert.equal(c.paused, false);
  assert.ok(page.got.some((e: any) => e.ev === "game" && !e.game.clock.adjourned), "the game view is drawn again without Adjourned");
  // a pause comes and goes the same way
  await k.onMessage({ type: "GAME_STATE", channelId: cid, clocks, paused: true });
  assert.equal(k.norm(cid).clock.paused, true);
  await k.onMessage({ type: "GAME_STATE", channelId: cid, clocks });
  assert.equal(k.norm(cid).clock.paused, false);
  // a part-update (not a full state) doesn't clear anything
  await k.onMessage({ type: "GAME_STATE", channelId: cid, clocks, adjourned: true });
  k.updateState((k as any).games.get(cid), { clocks });
  assert.equal(k.norm(cid).clock.adjourned, true);
});

test("KGS: after a restart, our game that's still going is found in the room's game list and joined", async () => {
  const { k, posted } = await kgsSignedIn();
  await k.onMessage({ type: "GAME_LIST", channelId: 7, games: [
    { channelId: 900, gameType: "free", players: { black: { name: "chris" }, white: { name: "ann" } } },
    { channelId: 901, gameType: "free", players: { black: { name: "x" }, white: { name: "y" } } },
    { channelId: 902, gameType: "challenge", players: { challengeCreator: { name: "chris" } } },
    { channelId: 903, gameType: "free", over: true, players: { black: { name: "chris" }, white: { name: "bob" } } }] });
  assert.deepEqual(posted.filter((m) => m.type === "JOIN_REQUEST").map((m) => m.channelId), [900]);
  assert.ok(k.roomChallenges.has(902));
  assert.ok(k.roomGames.has(900));
});

test("KGS: Resume of an archive entry that KGS still has loaded joins that game instead of loading it again", async () => {
  const { k, posted } = await kgsSignedIn();
  k.roomId = 7;
  const ts = "2026-12-03T10:00:00.000Z";
  k.adjourned.set(ts, { timestamp: ts, inPlay: true, players: { black: { name: "chris" }, white: { name: "ann" } } });
  k.roomGames.set(900, { channelId: 900, gameType: "free", players: { black: { name: "chris" }, white: { name: "ann" } } });
  // (round 38: Resume waits for KGS to send the game it joins, so a failure is said instead of nothing happening)
  const resuming = k.act("resume", { timestamp: ts });
  for (let i = 0; i < 20 && !posted.some((m) => m.type === "JOIN_REQUEST" && m.channelId === 900); i++) await new Promise((r) => setImmediate(r));
  await k.onMessage({ type: "GAME_JOIN", channelId: 900, gameSummary: { gameType: "free", players: { black: { name: "chris" }, white: { name: "ann" } } }, sgfEvents: [] });
  assert.deepEqual(await resuming, { game_id: 900 });
  assert.ok(!posted.some((m) => m.type === "ROOM_LOAD_GAME" || m.type === "LOAD_GAME"));
});

test("Completed: a just-finished game KGS hasn't filed yet (or filed under another id) is shown from the game log", () => {
  // KGS's archive time is the game's start, in UTC; the log has local times and when it last changed (seconds)
  const start = new Date(2026, 11, 3, 10, 0, 0), end = new Date(2026, 11, 3, 10, 40, 0);
  const p = (n: number) => String(n).padStart(2, "0");
  const local = (d: Date) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const utc = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
  const logged = { opponent: "ann", started: local(start), ended: local(end), t: end.getTime() / 1000 };
  assert.ok(sameGame({ opponent: "Ann", ended: utc(start), utc: true }, logged), "the archive entry for this game");
  assert.ok(!sameGame({ opponent: "ann", ended: utc(new Date(2026, 11, 2, 9, 0, 0)), utc: true }, logged), "yesterday's game with the same player");
  assert.ok(!sameGame({ opponent: "bob", ended: utc(start), utc: true }, logged), "another player");
  assert.ok(sameGame({ opponent: "ann", ended: local(end) }, logged), "a server that gives the end in local time");
});

function ogsSignedIn() {
  const hub = new Hub(fakePlatform([]).platform);
  const o = new OGS(hub);
  o.user = { id: 2, username: "bee" };
  const calls: string[] = [];
  const page = fakeClient();
  hub.clients.add(page);
  return { o, calls, page };
}

test("OGS: an invitation refused under its id is accepted under the same player's waiting challenge", async () => {
  const { o, calls } = ogsSignedIn();
  o.invites.set(50, { id: "n-1", type: "challenge", challenge_id: 50, user: { id: 1, username: "ay" } });
  (o as any).rest = async (method: string, path: string) => {
    calls.push(`${method} ${path}`);
    if (path === "/api/v1/me/challenges/50/accept") throw new Error("OGS said 404: Not found");
    if (path.startsWith("/api/v1/me/challenges?")) return { results: [
      { id: 61, challenger: { id: 1 }, challenged: { id: 2 } },
      { id: 62, challenger: { id: 9 }, challenged: { id: 2 } },          // someone else's: never accepted
      { id: 63, challenger: { id: 2 }, challenged: { id: 1 } }] };       // ours to them
    if (path === "/api/v1/me/challenges/61/accept") return { game: 777 };
    throw new Error(`unexpected ${path}`);
  };
  (o as any).refreshOverview = async () => {};
  assert.deepEqual(await o.act("accept_seek", { challenge_id: 50, direct: true }), { game_id: 777 });
  assert.ok(calls.includes("POST /api/v1/me/challenges/61/accept"));
  assert.equal(o.invites.size, 0);
});

test("OGS: with nothing else waiting from that player, the refusal is plain", async () => {
  const { o } = ogsSignedIn();
  o.invites.set(50, { id: "n-1", type: "challenge", challenge_id: 50, user: { id: 1 } });
  (o as any).rest = async (_m: string, path: string) => {
    if (path.endsWith("/accept")) throw new Error("OGS said 404: Not found");
    return { results: [{ id: 62, challenger: { id: 9 }, challenged: { id: 2 } }] };
  };
  await assert.rejects(o.act("accept_seek", { challenge_id: 50, direct: true }), /isn't open any more/);
  assert.ok(!o.invites.has(50));
});

test("OGS: a withdrawn challenge's notification is taken back, and the page drops the invitation", async () => {
  const { o, page } = ogsSignedIn();
  await o.onMessage(["notification", { id: "n-7", type: "challenge", challenge_id: 70, user: { id: 1, username: "ay" }, game: { width: 9, height: 9 } }]);
  assert.ok(o.invites.has(70));
  await o.onMessage(["notification", { id: "n-7", type: "delete" }]);
  assert.ok(!o.invites.has(70));
  assert.ok(page.got.some((e: any) => e.ev === "invite_gone" && e.challenge_id === 70));
});

test("OGS: a contact's live game is found for Watch (speed in any of the shapes OGS sends)", async () => {
  assert.equal(ogsLiveRow({ time_control_parameters: '{"speed":"live","system":"byoyomi"}' }), true);
  assert.equal(ogsLiveRow({ time_control_parameters: { speed: "correspondence" } }), false);
  assert.equal(ogsLiveRow({ time_control: { system: "fischer", time_per_move: 20 } }), true);
  assert.equal(ogsLiveRow({ time_per_move: 86400 }), false);
  assert.equal(ogsLiveRow({ time_per_move: 15 }), true);
  assert.equal(ogsLiveRow({}), false);
  const { o } = ogsSignedIn();
  (o as any).rest = async (_m: string, path: string) => {
    if (path === "/api/v1/players/5/full") return { active_games: [
      { id: 10, time_per_move: 86400 },
      { id: 12, time_control: '{"speed":"rapid"}' },
      { id: 11, time_per_move: 20, ended: "2026-12-01T00:00:00Z" }] };
    throw new Error("not this one");
  };
  assert.equal(await o.liveGameOf(5), 12);
  // no player record: the unfinished-games list instead
  (o as any).rest = async (_m: string, path: string) => {
    if (path.includes("/full")) throw new Error("OGS said 500");
    return { results: [{ id: 20, time_control_parameters: '{"speed":"blitz"}' }] };
  };
  assert.equal(await o.liveGameOf(5), 20);
  await tick();
});
