/** Round 18: an IGS game Pandanet restarts under a new number after our drop ('load') is followed — the open view,
 *  chat and moves go over to it — even when IGS never said the old one was adjourned; never "ended on IGS". */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { IGS, samePlayers } from "../src/igs";
import { StorageGameLog } from "../src/gamelog";
import { type Json } from "../src/util";
import { fakePlatform, fakeClient } from "./fake";

const ticks = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const GL = (id: number, w: string, b: string, sz = 19, hc = 0, k = "6.5", mv = 0) =>
  `7 [${String(id).padStart(3)}]  ${w.padStart(10)} [ 3k*] vs.  ${b.padStart(10)} [ 5k*] (${String(mv).padStart(3)} ${sz}  ${hc}  ${k.padStart(4)} 10  I) (  0)`;

function igs(answers: Record<string, string[]> = {}) {
  const hub = new Hub(fakePlatform([]).platform);
  const g = new IGS(hub);
  g.user = { id: "test", username: "test" }; g.guest = false; g.connected = true;
  const sent: string[] = [];
  (g as any).cmd = async (text: string) => { sent.push(text); return [...(answers[text] ?? [])]; };
  const page = fakeClient();
  hub.clients.add(page);
  return { g, sent, page, answers };
}

/** Game 31 as in the live test: Pandanet's aoeui1 White, ConnorGo Black on 9×9; C7, its 'say Hi!' and G3, then C3. */
async function game31() {
  const t = igs({ "games 31": [GL(31, "aoeui1", "test", 9, 0, "6.5", 3)], "games 127": [GL(127, "aoeui1", "test", 9, 0, "6.5", 4)] });
  await t.g.onLine("9 Match [31] with aoeui1 in 10 accepted.");
  for (const l of ["15 Game 31 I: aoeui1 (0 600 -1) vs test (0 600 -1)", "15   0(B): C7"]) await t.g.onLine(l);
  await t.g.onLine("51 Say in game 31"); await t.g.onLine("19 *aoeui1*: Hi!");
  for (const l of ["15 Game 31 I: aoeui1 (0 590 -1) vs test (0 595 -1)", "15   1(W): G3"]) await t.g.onLine(l);
  for (const l of ["15 Game 31 I: aoeui1 (0 590 -1) vs test (0 588 -1)", "15   2(B): C3"]) await t.g.onLine(l);
  await ticks();
  return t;
}

/** IGS's 'moves 127' after Pandanet's 'load aoeui1-test': the whole game, with G7 played while we were offline. */
const GAME127 = ["15 Game 127 I: aoeui1 (0 560 -1) vs test (0 580 -1)", "15   0(B): C7", "15   1(W): G3", "15   2(B): C3", "15   3(W): G7"];

test("IGS reconnect (game 31 → 127): the new game's header while 31 is still 'play' is its continuation, not a new game", async () => {
  const t = await game31();
  assert.equal(t.g.norm(31).moves.length, 3);
  assert.equal(t.g.norm(31).phase, "play");
  assert.ok(!t.g.norm(31).clock.adjourned, "IGS never told ConnorGo that 31 was adjourned");
  t.page.got.length = 0;
  for (const l of GAME127) await t.g.onLine(l);
  await ticks(20);
  // 31 is closed as continued, 127 is our game: moves (with G7), chat, and the open view go over
  assert.equal(t.g.norm(31).phase, "finished");
  assert.equal(t.g.norm(31).outcome, "continued");
  assert.ok(!t.g.mine.has(31) && t.g.mine.has(127));
  const n = t.g.norm(127);
  assert.equal(n.moves.length, 4);
  assert.equal(n.me, "black");
  assert.equal(n.clock.to_move, "black", "our move in 127");
  assert.deepEqual(n.chat.map((c: Json) => [c.user, c.text]), [["aoeui1", "Hi!"]]);
  const moved = t.page.got.find((e: any) => e.ev === "game_continued");
  assert.deepEqual([moved.server, moved.old_id, moved.game_id], ["igs", 31, 127]);
  assert.ok(t.page.got.findIndex((e: any) => e.ev === "game_continued")
            < t.page.got.findIndex((e: any) => e.ev === "game" && e.game.id === 31 && e.game.phase === "finished"),
            "the view moves before the old number's end arrives");
  assert.ok(t.page.got.some((e: any) => e.ev === "notice" && /goes on \(IGS restarted it as game 127\)/.test(e.text)));
  assert.deepEqual(t.g.overview.map((e: Json) => [e.id, e.my_turn]), [[127, true]], "Home lists 127, our move");
  // the checks after signing in again (and the watchdog) find 31 gone: it stays continued, never "ended on IGS"
  t.answers["games"] = [GL(127, "aoeui1", "test", 9, 0, "6.5", 4)];
  delete t.answers["games 31"];
  await t.g.verify(31, true);
  await t.g.afterSignIn();
  await ticks(20);
  assert.equal(t.g.norm(31).outcome, "continued");
  assert.ok(!t.page.got.some((e: any) => e.ev === "notice" && /is over/.test(e.text)));
});

test("IGS reconnect: after ConnorGo restarted, 127 found in the games list takes 31's place (31 never called over)", async () => {
  const t = await game31();
  // the restart: 31 comes back from the saved state as one to check; IGS lists 127 (and not 31)
  t.g.mine.delete(31);
  (t.g as any).recheck.add(31);
  (t.g as any).signedInAt = Date.now(); (t.g as any).dropBefore = false;
  delete t.answers["games 31"];
  t.answers["games"] = [GL(5, "ann", "bob"), GL(127, "aoeui1", "test", 9, 0, "6.5", 4)];
  t.answers["moves 127"] = GAME127;
  t.page.got.length = 0;
  await t.g.afterSignIn();
  await ticks(20);
  assert.equal(t.g.norm(31).outcome, "continued");
  assert.ok(t.g.mine.has(127) && !t.g.mine.has(31));
  assert.ok(t.page.got.some((e: any) => e.ev === "game_continued" && e.old_id === 31 && e.game_id === 127));
  assert.ok(!t.page.got.some((e: any) => e.ev === "notice" && /is over/.test(e.text)));
});

test("IGS reconnect: right after signing in, a vanished game is held (Resume) even when this run of ConnorGo saw no drop", async () => {
  const t = await game31();
  (t.g as any).signedInAt = Date.now(); (t.g as any).dropBefore = false;     // e.g. the app restarted
  delete t.answers["games 31"];
  t.answers["games"] = []; t.answers["stored"] = [];
  await t.g.verify(31, true);
  assert.notEqual(t.g.norm(31).phase, "finished");
  assert.equal(t.g.norm(31).clock.adjourned, true);
  // a later check by the watchdog (not right after signing in), long after: over
  (t.g as any).signedInAt = Date.now() - 10 * 60_000;
  await t.g.verify(31);
  assert.equal(t.g.norm(31).phase, "finished");
});

test("IGS: the same two players in either colour; a game with someone else isn't a continuation", async () => {
  assert.equal(samePlayers({ white: "a", black: "b" }, { white: "a", black: "b" }), true);
  assert.equal(samePlayers({ white: "a", black: "b" }, { white: "b", black: "a" }), true);
  assert.equal(samePlayers({ white: "a", black: "b" }, { white: "a", black: "c" }), false);
  assert.equal(samePlayers({ white: "a" }, { white: "a", black: "b" }), false);
  const t = await game31();
  for (const l of ["15 Game 140 I: zed (0 600 -1) vs test (0 600 -1)"]) await t.g.onLine(l);
  await ticks(20);
  assert.equal(t.g.norm(31).phase, "play", "a game with another opponent leaves 31 alone");
  assert.ok(t.g.mine.has(31) && t.g.mine.has(140));
});

test("Completed: a game closed as 'continued' isn't listed (it goes on under its new number)", async () => {
  const f = fakePlatform([]);
  const gl = await StorageGameLog.open(f.platform.storage, f.platform.log);
  const base = { server: "igs", width: 9, height: 9, me: "black", black: { name: "test" }, white: { name: "aoeui1" }, moves: [], winner: null };
  gl.mark("igs", 31, "test"); gl.mark("igs", 127, "test");
  gl.onBroadcast({ ev: "game", server: "igs", game: { ...base, id: 31, phase: "finished", outcome: "continued" } });
  gl.onBroadcast({ ev: "game", server: "igs", game: { ...base, id: 127, phase: "finished", outcome: "B+Resign", winner: "black" } });
  const h = await gl.history();
  assert.deepEqual(h.map((x: Json) => x.id), [127]);
});

test("the page: game_continued moves the open game view to the new number", () => {
  const page = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "connorgo", "static", "index.html"), "utf8");
  assert.ok(/case "game_continued":[\s\S]{0,300}S\.game\.id==m\.old_id\) openGame\(m\.server,m\.game_id\)/.test(page));
});
