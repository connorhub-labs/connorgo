/** Round 26: one Fox invitation per challenge (none while a game with that player goes on); KGS handicap and komi in
 *  a challenge, both ways; Little Golem's "both passed" wait for GoArbiter; PlayOK's Connection log asked without a game. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { Fox } from "../src/fox";
import { KGS } from "../src/kgs";
import { LittleGolem } from "../src/littlegolem";
import { PlayOK } from "../src/playok";
import { cat, fBytes, fInt } from "../src/bytes";
import { fakePlatform, fakeClient } from "./fake";

const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");

function fox() {
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  f.uid = 4242; f.connected = true; f.user = { username: "me" };
  (f as any).loginInfo = { dan: 10 };
  const invites: any[] = [];
  (f as any).userByName = async (name: string) => ({ uid: 77, username: name, dan: 10 });
  (f as any).request = async (id: number) => {
    if (id !== 100133) throw new Error("not in this test");
    invites.push(id);
    await new Promise((r) => setTimeout(r, 20));                    // Fox takes a moment to answer
    return cat(fInt(1, 0), fInt(2, 9000 + invites.length));
  };
  (f as any).send = async () => {};
  (f as any).joinChat = async () => {};
  hub.clients.add(fakeClient());
  return { f, invites };
}

test("Fox: one invitation per challenge — a double send goes once, none while it's open, none during a game with that player", async () => {
  const { f, invites } = fox();
  const args = { opponent: "tablet", size: 19, main_time: 300, byo_time: 30, byo_periods: 3 };
  // the same challenge twice at once (a double tap, a page that sent it again): one invitation reaches Fox
  const [a, b] = await Promise.allSettled([f.act("create_seek", args), f.act("create_seek", args)]);
  assert.equal(invites.length, 1, "only one 100133");
  assert.equal(a.status, "fulfilled");
  assert.match(String((b as any).reason?.message), /being sent/);
  // still open on Fox: no second (different) one on top
  await assert.rejects(f.act("create_seek", { ...args, main_time: 900 }), /still open — wait for their answer/);
  assert.equal(invites.length, 1);
  // they accept: the game starts (room notice) — that invitation is over, and none goes out while the game lasts
  const gid = "31000-61-700-1796300000";
  await f.startMyGame(gid, 31000, 61, { users: [cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 1)), cat(fInt(1, 77), fBytes(3, "tablet"), fInt(6, 2))] });
  assert.equal(f.sentInvites.size, 0);
  await assert.rejects(f.act("create_seek", args), /already playing tablet on Fox/);
  assert.equal(invites.length, 1, "nothing after the game started");
  // once it's over, a new challenge can go
  f.games.get(gid).phase = "finished";
  await f.act("create_seek", args);
  assert.equal(invites.length, 2);
});

test("Fox: Fox's end of our invitation (declined or run out) closes it here, so the next challenge can go", async () => {
  const { f, invites } = fox();
  await f.act("create_seek", { opponent: "tablet", size: 9 });
  assert.equal(f.sentInvites.size, 1);
  await f.onMessage(100138, 30006, cat(fInt(1, 108081)));            // from Fox's game manager (30006): declined
  assert.equal(f.sentInvites.size, 0);
  await f.act("create_seek", { opponent: "tablet", size: 9 });
  assert.equal(invites.length, 2);
});

/** A KGS adapter signed in as chris whose upstream messages are recorded (and answered where needed). */
function kgs() {
  const hub = new Hub(fakePlatform([]).platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" };
  k.connected = true; k.roomId = 13;
  const posted: any[] = [];
  (k as any).post = async (msg: any) => {
    posted.push(msg);
    if (msg.type === "CHALLENGE_CREATE") await k.onMessage({ type: "CHALLENGE_CREATED", callbackKey: msg.callbackKey, game: { channelId: 88 } });
    if (msg.type === "CONVO_REQUEST") setTimeout(() => k.onMessage({ type: "CONVO_JOIN", callbackKey: msg.callbackKey, channelId: 500, user: { name: msg.name } }), 5);
  };
  const pg = fakeClient();
  hub.clients.add(pg);
  return { k, posted, page: pg };
}

test("KGS challenge with handicap and komi: the proposal carries them (no nigiri), and the invitation says so", async () => {
  const { k, posted } = kgs();
  await k.act("create_seek", { size: 19, opponent: "xeno", color: "black", handicap: 2, komi: 0.5, time: "live", ranked: false, private: true });
  const create = posted.find((p) => p.type === "CHALLENGE_CREATE");
  assert.equal(create.proposal.rules.handicap, 2);
  assert.equal(create.proposal.rules.komi, 0.5);
  assert.equal(create.proposal.nigiri, false);
  assert.deepEqual(create.proposal.players[0], { role: "black", name: "chris" }, "we take Black (the handicap)");
  assert.match(posted.at(-1).text, /19x19 free game, 2 stones, komi 0\.5/);
  // handicap without a komi: KGS's usual 0.5
  posted.length = 0; (k as any).myChallenge = null;
  await k.act("create_seek", { size: 13, opponent: "xeno", color: "black", handicap: 3 });
  assert.equal(posted.find((p) => p.type === "CHALLENGE_CREATE").proposal.rules.komi, 0.5);
});

test("KGS: an incoming handicap invitation shows its stones and komi; accepting keeps them; the game has the stones, White to move", async () => {
  const { k, posted, page: pg } = kgs();
  await k.onMessage({ type: "CONVO_JOIN", channelId: 501, user: { name: "ann" } });
  await k.onMessage({ type: "CHAT", channelId: 501, user: { name: "ann" }, text: "ann invites you to a 19x19 free game, 2 stones, komi 0.5 (KGS challenge 99 in room 7)" });
  assert.equal(pg.got.filter((e: any) => e.ev === "invite").at(-1).text, "19×19, free, 2 stones, komi 0.5");
  // ann's open game, as KGS lists it: ann White (giving 2 stones), the Black seat free for us
  const proposal = { gameType: "free", nigiri: false,
    rules: { rules: "japanese", size: 19, komi: 0.5, handicap: 2, timeSystem: "byo_yomi", mainTime: 600, byoYomiTime: 30, byoYomiPeriods: 5 },
    players: [{ role: "white", user: { name: "ann" } }, { role: "black" }] };
  (k as any).roomChallenges.set(99, { initialProposal: proposal });
  const accepting = k.act("accept_seek", { challenge_id: 99 });
  await new Promise((r) => setTimeout(r, 5));
  await k.onMessage({ type: "CHALLENGE_JOIN", channelId: 99, gameSummary: {} });
  const submit = posted.find((p) => p.type === "CHALLENGE_SUBMIT");
  assert.equal(submit.rules.handicap, 2);
  assert.equal(submit.rules.komi, 0.5);
  assert.ok(submit.players.some((p: any) => p.role === "black" && p.name === "chris"), "we take the free Black seat");
  await k.onMessage({ type: "CHALLENGE_FINAL", channelId: 99, gameChannelId: 300 });
  assert.deepEqual(await accepting, { game_id: 300 });
  // the game: KGS's fixed handicap stones are on the root node; White plays first; komi 0.5
  await k.onMessage({ type: "GAME_JOIN", channelId: 300, gameSummary: { players: { black: { name: "chris" }, white: { name: "ann" } }, gameType: "free" },
    sgfEvents: [{ type: "PROP_GROUP_ADDED", nodeId: 0, props: [
      { name: "RULES", size: 19, komi: 0.5, handicap: 2, rules: "japanese", timeSystem: "byo_yomi", mainTime: 600, byoYomiTime: 30, byoYomiPeriods: 5 },
      { name: "ADDSTONE", color: "black", loc: { x: 15, y: 3 } }, { name: "ADDSTONE", color: "black", loc: { x: 3, y: 15 } }] }] });
  const g = k.norm(300);
  assert.deepEqual(g.initial.black, [[15, 3], [3, 15]]);
  assert.equal(g.handicap, 2);
  assert.equal(g.komi, 0.5);
  assert.equal(g.initial_player, "white");
  assert.equal(g.me, "black");
});

test("the page: KGS's challenge dialog has Handicap and Komi (0.5 with a handicap) and sends them", () => {
  const p = page();
  assert.ok(p.includes('<select id="chhc">'));
  assert.ok(p.includes('<input id="chkomi" type="number" step="0.5"'));
  assert.ok(p.includes('k==="kgs"?{handicap:+$("#chhc").value,komi:Number($("#chkomi").value||($("#chhc").value>0?0.5:6.5))}:{}'));
});

test("Little Golem: both passed → nobody to move and 'Little Golem is scoring the game', then the result", () => {
  const lg = new LittleGolem(new Hub(fakePlatform([]).platform), "https://api.test");
  lg.user = { id: 178302, username: "aoeui1", rank: "" };
  const P = (plid: number, name: string) => ({ player: { plid, real_name: name } });
  const base = { gid: 5, gtid: "go19", variant: "GO9", players: [P(178302, "aoeui1"), P(178303, "xenograph")], results: [0, 0], expire_time: Date.UTC(2026, 11, 15),
                 moves: [{ jmove: "6.5|0", plid: 1 }, { jmove: "ee", plid: 178302 }, { jmove: "gc", plid: 178303 }, { jmove: "pass", plid: 178302 }, { jmove: "pass", plid: 178303 }] };
  lg.games.set(5, { ...base, status: 0, onmove: 2 });                // GoArbiter (Little Golem's scorer) has the move
  let g = lg.norm(5);
  assert.deepEqual([g.phase, g.clock.to_move, g.status_note], ["play", null, "Both passed — Little Golem is scoring the game"]);
  lg.games.set(5, { ...base, status: 2, results: [0, 2] });
  g = lg.norm(5);
  assert.equal(g.phase, "finished");
  assert.equal(g.status_note, undefined);
  // one pass isn't the end
  lg.games.set(5, { ...base, moves: base.moves.slice(0, 4), status: 0, onmove: 178303 });
  assert.equal(lg.norm(5).status_note, undefined);
  // (round 39: a note can carry names — status_vars; without them it's translated as before)
  assert.ok(page().includes("g.status_note ? `<b>${esc(Array.isArray(g.status_vars)?trT(g.status_note,...g.status_vars):tr(g.status_note))}</b>`"));
});

test("PlayOK: the Connection log asked without a game (call('connection_log', {server:'playok'})) gives the table's frames", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const a = new PlayOK(hub);
  hub.adapters.set("playok", a);
  a.logFrame(149, "in", { i: [88, 149, 4, 8, 0] });
  a.logFrame(149, "out", { i: [85, 149] });
  const c = fakeClient();
  hub.clients.add(c);
  await (hub as any).handle(c, { id: 3, op: "connection_log", server: "playok" });
  const d = c.got.find((e: any) => e.re === 3).data;
  assert.equal(d.frames.length, 2);
  assert.equal(d.game_id, "149");
  await (hub as any).handle(c, { id: 4, op: "connection_log", server: "playok", game_id: "149" });
  assert.equal(c.got.find((e: any) => e.re === 4).data.frames.length, 2, "the same as the Log button's call");
});
