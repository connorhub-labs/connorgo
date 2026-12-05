/** Round 36 (KGS against ShinKGS): an answer that changes nothing starts the game — compared with the terms KGS keeps for
 *  our challenge, not only what we sent; Rematch says where it stands on the game screen; a clock that ran out reads
 *  0:00, not "No time limit". */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { KGS, kgsProposal, kgsTermsDiff } from "../src/kgs";
import { fakePlatform, fakeClient } from "./fake";

const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");
const live = { timeSystem: "byo_yomi", mainTime: 60, byoYomiTime: 10, byoYomiPeriods: 5 };
/** an answer as a KGS client sends it back: 'user' objects instead of names */
const echo = (p: any, me: string, them: string) => ({ ...structuredClone(p),
  players: p.players.map((pl: any) => ({ role: pl.role, user: { name: pl.name ?? them, rank: "5k" } })), _me: me });

test("KGS terms: an answer echoing a random-colours game is the same game; a real change of colour or time isn't", () => {
  const mine = kgsProposal("chris", { size: 19, color: "automatic", main_time: 60, byo_time: 10, byo_periods: 5 });
  assert.equal(mine.nigiri, true);
  assert.deepEqual(kgsTermsDiff(mine, echo(mine, "chris", "bob"), "chris"), [], "nothing changed");
  // KGS lists random colours with roles of its own choosing: still nothing changed
  const roles = echo(mine, "chris", "bob"); roles.players = roles.players.map((p: any) => ({ ...p, role: p.role === "white" ? "black" : "white" }));
  assert.deepEqual(kgsTermsDiff(mine, roles, "chris"), []);
  const fixed = kgsProposal("chris", { size: 19, color: "black", main_time: 60, byo_time: 10, byo_periods: 5 });
  assert.deepEqual(kgsTermsDiff(fixed, echo(fixed, "chris", "bob"), "chris"), [], "fixed colours echoed");
  assert.deepEqual(kgsTermsDiff(fixed, echo(mine, "chris", "bob"), "chris"), ["random colours"], "colours made random: a change");
  const slower = echo(mine, "chris", "bob"); slower.rules = { ...slower.rules, mainTime: 600 };
  assert.deepEqual(kgsTermsDiff(mine, slower, "chris"), ["other time settings"]);
  const white = echo(fixed, "chris", "bob"); white.players = white.players.map((p: any) => ({ ...p, role: p.user.name === "chris" ? "white" : "black" }));
  assert.deepEqual(kgsTermsDiff(fixed, white, "chris"), ["you play white"]);
});

function kgs() {
  const hub = new Hub(fakePlatform([]).platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" } as any;
  k.connected = true;
  const sent: any[] = [];
  (k as any).post = async (msg: any) => { sent.push(msg); };
  const pg = fakeClient();
  hub.clients.add(pg);
  return { k, sent, pg };
}

test("KGS rematch: the invitee's answer echoing the terms KGS keeps (random colours) starts the game at once", async () => {
  const { k, sent, pg } = kgs();
  // what we sent: fixed colours (a rematch swaps them) — but KGS keeps the challenge as random colours
  const ours = kgsProposal("chris", { size: 19, color: "white", ...{ main_time: 60, byo_time: 10, byo_periods: 5 }, opponent: "bob" });
  for (const p of ours.players) if (p.name === "bob") delete p.name;
  k.myProposal = structuredClone(ours); k.invitee = "bob"; k.autoAccept = true;
  (k as any).createKey = 1;
  const kept = { ...structuredClone(ours), nigiri: true, players: [{ role: "white", user: { name: "chris" } }, { role: "black" }] };
  await k.onMessage({ type: "CHALLENGE_CREATED", callbackKey: 1, game: { channelId: 77, initialProposal: kept } });
  assert.equal(k.myChallenge, 77);
  await k.onMessage({ type: "CHALLENGE_SUBMIT", channelId: 77, user: { name: "bob", rank: "6k" },
    proposal: { ...structuredClone(kept), players: [{ role: "white", user: { name: "chris" } }, { role: "black", user: { name: "bob" } }] } });
  assert.equal(sent.at(-1)?.type, "CHALLENGE_PROPOSAL", "offered back: the game starts");
  assert.equal(k.answers.size, 0, "not filed as different terms");
  assert.ok(pg.got.some((e: any) => e.ev === "notice" && /bob answered your KGS game — starting/.test(e.text)));
});

test("KGS open game (Automatic): the terms KGS lists for the challenge (its summary) are the base too; a real change still waits", async () => {
  const { k, sent } = kgs();
  const ours = kgsProposal("chris", { size: 19, color: "automatic", main_time: 60, byo_time: 10, byo_periods: 5 });
  k.myProposal = { ...structuredClone(ours), nigiri: false };       // (however ours came to differ from KGS's copy)
  k.autoAccept = true; k.myChallenge = 88;
  k.challenges.set(88, { initialProposal: structuredClone(ours) });  // KGS's own copy (CHALLENGE_JOIN / the list)
  const answer = (p: any) => k.onMessage({ type: "CHALLENGE_SUBMIT", channelId: 88, user: { name: "ann", rank: "3k" }, proposal: p });
  await answer({ ...structuredClone(ours), players: [{ role: "white", user: { name: "chris" } }, { role: "black", user: { name: "ann" } }] });
  assert.equal(sent.at(-1)?.type, "CHALLENGE_PROPOSAL");
  sent.length = 0;
  await answer({ ...structuredClone(ours), rules: { ...ours.rules, ...live, mainTime: 1800 }, players: [{ role: "white", user: { name: "chris" } }, { role: "black", user: { name: "ann" } }] });
  assert.equal(sent.length, 0, "other time settings: the person decides");
  assert.deepEqual(k.answers.get("ann")?.diff, ["other time settings"]);
});

test("KGS: after a loss on time the loser's clock reads 0:00 (out), not 'No time limit'", () => {
  const { k } = kgs();
  const rules = { timeSystem: "byo_yomi", mainTime: 60, byoYomiTime: 10, byoYomiPeriods: 5 };
  (k as any).games.set(1, { tree: { find: () => rules }, summary: {}, state: { clocks: { black: { time: 0 }, white: { time: 60, periodsLeft: 5 } } } });
  (k as any).toMove = () => null;
  const c = k.clock(1);
  assert.deepEqual(c.black, { main: 0, periods: 0, period_time: 10, out: true });
  assert.deepEqual(c.white, { main: 60, periods: 5, period_time: 10 });
  const none = { timeSystem: "none" };
  (k as any).games.set(2, { tree: { find: () => none }, summary: {}, state: { clocks: { black: { time: 0 }, white: { time: 0 } } } });
  assert.equal(k.clock(2).black.out, undefined, "an untimed game stays untimed");
});

test("the page: Rematch says sending / sent / failed on the game screen, an answer needing a decision shows there, the new game opens", () => {
  const p = page();
  assert.ok(p.includes('const R=S.rematch={server:g.server,from:String(g.id),opp:oppName(g),state:"sending"}; renderGame();'));
  assert.ok(p.includes('trT("Rematch sent — waiting for {0}",R.opp||tr("your opponent"))'));
  assert.ok(p.includes('trT("Rematch failed: {0}",tr(R.error||""))'));
  assert.ok(p.includes('h+=`<button class="b pri" id="a-rmplay">Play</button><button class="b" id="a-rmdec">Decline</button>`'));
  assert.ok(p.includes('if(S.game&&S.rematch&&rematchFor(S.game)) renderGame();'));
  assert.ok(p.includes('S.rematch=null; play("start"); toast("Rematch started ✓","ok"); openGame(m.server,m.game.id);'));
});
