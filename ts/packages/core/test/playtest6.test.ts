/** Fixes from the IGS / Tygem / Fox two-emulator play test (batch 6): IGS games lost to a dropped connection or a
 *  restart, IGS's rank-based terms, match request cards, non-ASCII text and IGS's automatic "Hi!"; Fox moves missed
 *  after a reconnect and the rematch's komi; Tygem's silent no-start, the opponent leaving and the count note; OGS
 *  private messages repeated on every reconnect. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { IGS, gameline, igsAscii, igsText, matchDesc, storedGames } from "../src/igs";
import { Fox, idKey } from "../src/fox";
import { OGS } from "../src/ogs";
import { PlaySession, Person, setClock, type PlayOwner } from "../src/tygem_play";
import { cat, fBytes, fInt, hex, utf8 } from "../src/bytes";
import { latin1, type Json } from "../src/util";
import { fakePlatform, fakeClient } from "./fake";

const ticks = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const GL = (id: number, w: string, b: string, sz = 19, hc = 0, k = "6.5", mv = 0) =>
  `7 [${String(id).padStart(3)}]  ${w.padStart(10)} [ 3k*] vs.  ${b.padStart(10)} [ 5k*] (${String(mv).padStart(3)} ${sz}  ${hc}  ${k.padStart(4)} 10  I) (  0)`;

/** An IGS adapter signed in as chris, with IGS's answers scripted per command. */
function igs(answers: Record<string, string[]> = {}) {
  const hub = new Hub(fakePlatform([]).platform);
  const g = new IGS(hub);
  g.user = { id: "chris", username: "chris" }; g.guest = false; g.connected = true;
  const sent: string[] = [];
  (g as any).cmd = async (text: string) => { sent.push(text); return [...(answers[text] ?? [])]; };
  const page = fakeClient();
  hub.clients.add(page);
  return { g, sent, page, answers };
}

/** our game 12 with xeno, two moves in, our move */
async function igsGame(answers: Record<string, string[]> = {}) {
  const t = igs({ "games 12": [GL(12, "xeno", "chris")], ...answers });
  for (const l of ["15 Game 12 I: xeno (0 600 -1) vs chris (0 600 -1)", "15   0(B): C3", "15   1(W): G7"]) await t.g.onLine(l);
  await ticks();
  return t;
}

test("IGS: a game that ended while we were offline is shown as over, never as 'Your move'", async () => {
  const t = await igsGame();
  assert.equal(t.g.norm(12).clock.to_move, "black");
  // back online: IGS no longer lists game 12, and there's no adjourned game with xeno
  delete t.answers["games 12"];
  t.page.got.length = 0;
  await t.g.verify(12, true);
  const n = t.g.norm(12);
  assert.equal(n.phase, "finished");
  assert.equal(n.clock.to_move, null);
  assert.match(n.outcome, /ended on IGS/);
  assert.ok(t.page.got.some((e: any) => e.ev === "notice" && /over — IGS ended it while you were offline/.test(e.text)));
  assert.deepEqual(t.g.overview, []);
  // a move now is refused in plain words, without asking IGS
  await assert.rejects(t.g.act("move", { game_id: 12, x: 3, y: 3 }), /This game is over/);
  assert.ok(!t.sent.some((s) => /^[A-T]\d/.test(s)));
});

test("IGS: 'Unknown command' for a move means we're out of the game — a plain message, and the game is checked", async () => {
  const t = await igsGame({ "D16": ["5 D16: Unknown command."] });
  delete t.answers["games 12"];
  await assert.rejects(t.g.act("move", { game_id: 12, x: 3, y: 3 }), /not in this game any more/);
  await ticks(10);
  assert.ok(t.sent.includes("games 12"), "IGS is asked about the game");
  assert.equal(t.g.norm(12).phase, "finished");
});

test("IGS: a game number IGS gave to someone else's game isn't taken for ours", async () => {
  const t = await igsGame();
  t.answers["games 12"] = [GL(12, "ann", "bob")];
  await t.g.verify(12, true);
  assert.equal(t.g.norm(12).phase, "finished");
  assert.equal(t.g.norm(12).white.name, "xeno", "our game keeps its players");
  // re-opening it shows what we had, without watching the stranger's game
  t.sent.length = 0;
  await t.g.act("open", { game_id: 12 });
  assert.deepEqual(t.sent, []);
  // and if the stranger's game lines do arrive, they start a new game under that number, not ours
  await t.g.onLine("15 Game 12 I: ann (0 600 -1) vs bob (0 600 -1)");
  assert.equal(t.g.mine.has(12), false);
  assert.equal(t.g.games.get(12)!.moves.size, 0);
});

test("IGS: adjourned games show Adjourned with Resume (load), on Home and in the game", async () => {
  const t = await igsGame({ "stored": ["18 Found 1 stored games.", "18 xeno-chris", "1 5"] });
  t.page.got.length = 0;
  await t.g.onLine("9 {Game 12: xeno vs chris : has adjourned.}");
  const n = t.g.norm(12);
  assert.equal(n.phase, "play");
  assert.equal(n.clock.adjourned, true);
  assert.deepEqual(t.g.overview.map((e: Json) => [e.id, e.adjourned, e.timestamp, e.my_turn]), [[12, true, "xeno", false]]);
  await assert.rejects(t.g.act("move", { game_id: 12, x: 3, y: 3 }), /adjourned — Resume it first/);
  // Resume: load, and the game comes back under a new number (that one takes the old entry's place)
  t.answers["load xeno"] = [];
  t.answers["games 30"] = [GL(30, "xeno", "chris", 19, 0, "6.5", 2)];
  const r = t.g.act("resume", { timestamp: "xeno" });
  await ticks();
  await t.g.onLine("15 Game 30 I: xeno (0 500 -1) vs chris (0 500 -1)");
  assert.deepEqual(await r, { game_id: 30 });
  assert.ok(t.sent.includes("load xeno"));
  assert.equal(t.g.mine.has(12), false);
  assert.ok(!t.g.overview.some((e: Json) => e.adjourned));
});

test("IGS: after a restart, our game still going is picked up and adjourned ones are listed for Resume", async () => {
  const t = igs({
    "games": [GL(40, "ann", "bob"), GL(41, "chris", "zed", 9, 0, "-5.5", 4)],
    "games 41": [GL(41, "chris", "zed", 9, 0, "-5.5", 4)],
    "stored": ["18 xeno-chris  amy-bob"],
  });
  await t.g.afterSignIn();
  await ticks(10);
  assert.ok(t.g.mine.has(41));
  assert.ok(!t.g.mine.has(40));
  assert.deepEqual(t.g.overview.map((e: Json) => [e.id, e.opponent, !!e.adjourned]).sort(), [[41, "zed", false], ["adj:xeno", "xeno", true]]);
  assert.deepEqual(storedGames(["18 Found 2 stored games.", "18 xeno-chris  amy-bob", "1 5"], "chris"), [["xeno", "chris"]]);
});

test("IGS: a request card shows the terms from its own command; IGS's rank-based terms go in the game chat", async () => {
  const t = igs();
  // a stale "Match[...]" line from an earlier request must not describe this one
  await t.g.onLine("9 Match[9x9] in 10 minutes requested with ann as Black.");
  await t.g.onLine("9 Use <match bob B 19 1 10> or <decline bob> to respond.");
  assert.equal(t.g.requests.get("bob")!.desc, "19×19, 1 min, you play Black");
  assert.ok(t.page.got.some((e: any) => e.ev === "notice" && e.text === "bob wants to play you on IGS — see Play"));
  assert.equal(matchDesc("match ann W 9 5 10"), "9×9, 5 min, you play White");
  // the game IGS made: handicap 5 by rank, and Black for us although we asked for White
  t.answers["games 50"] = [GL(50, "bob", "chris", 19, 5, "0.5")];
  t.g.params.set(50, ["W", 19, 1, 10]);
  await t.g.onLine("15 Game 50 I: bob (0 60 -1) vs chris (0 60 -1)");
  await ticks(10);
  const chat = t.g.norm(50).chat;
  assert.equal(chat.length, 1);
  assert.match(chat[0].text, /^IGS set handicap 5, you play Black from the ranks/);
  assert.equal(t.g.norm(50).handicap, 5);
});

test("IGS: a just-created game missing from the list is looked up again (its handicap decides who moves first)", async () => {
  const t = igs();
  let n = 0;
  (t.g as any).cmd = async (text: string) => { t.sent.push(text); if (text === "games 60") return ++n < 2 ? [] : [GL(60, "bob", "chris", 19, 3, "0.5")]; return []; };
  await t.g.onLine("15 Game 60 I: bob (0 60 -1) vs chris (0 60 -1)");
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(t.sent.filter((s) => s === "games 60").length, 2);
  assert.equal(t.g.norm(60).handicap, 3);
  assert.equal(t.g.norm(60).clock.to_move, "white");
});

test("IGS: text goes out as plain ASCII (and says what was sent); UTF-8 from others is read as UTF-8", async () => {
  assert.equal(igsAscii("IGS test café 你好"), "IGS test cafe ??");
  assert.equal(igsText(latin1.decode(new TextEncoder().encode("héllo 你好"))), "héllo 你好");
  assert.equal(igsText("plain"), "plain");
  assert.equal(igsText("caf\xe9"), "caf\xe9", "latin-1 that isn't UTF-8 stays as it is");
  const t = await igsGame();
  assert.deepEqual(await t.g.act("chat", { game_id: 12, text: "hi café" }), { sent: "hi cafe" });
  assert.equal(t.sent.at(-1), "say hi cafe");
  assert.equal(await t.g.act("chat", { game_id: 12, text: "plain" }), null);
  await assert.rejects(t.g.act("chat", { game_id: 12, text: "你好" }), /plain English letters/);
  // ü loses its accent; ß has no plain-letter form, so it becomes "?"
  assert.deepEqual(await t.g.act("pm", { name: "xeno", text: "Grüße" }), { sent: "Gru?e" });
});

test("IGS: the opponent's 'Hi!' (the Pandanet app's greeting, its own 'say') shows; one in our own name doesn't", async () => {
  const t = igs({ "games 70": [GL(70, "xeno", "chris")] });
  for (const l of ["15 Game 70 I: xeno (0 600 -1) vs chris (0 600 -1)", "15   0(B): C3", "15   1(W): G7"]) await t.g.onLine(l);
  await ticks();
  await t.g.onLine("51 Say in game 70"); await t.g.onLine("19 *xeno*: Hi!");
  assert.deepEqual(t.g.norm(70).chat.map((c: any) => [c.user, c.text]), [["xeno", "Hi!"]]);
  await t.g.onLine("51 Say in game 70"); await t.g.onLine("19 *chris*: Hi!");
  assert.equal(t.g.norm(70).chat.length, 1);
});

test("IGS: chat at the very start of a game, before its header, isn't lost (the Pandanet app's 'say Hi!')", async () => {
  const t = igs({ "games 71": [GL(71, "xeno", "chris")] });
  // as captured: the game starts, the app says Hi! before its first move, so before ConnorGo has the game
  await t.g.onLine("9 Match [71] with xeno in 10 accepted.");
  await t.g.onLine("51 Say in game 71"); await t.g.onLine("19 *xeno*: Hi!");
  await t.g.onLine("19 *xeno*: good luck");        // (no "51" line: matched by name once the game is known)
  for (const l of ["15 Game 71 I: chris (0 600 -1) vs xeno (0 600 -1)", "15   0(B): C3"]) await t.g.onLine(l);
  await ticks();
  assert.deepEqual(t.g.norm(71).chat.map((c: any) => [c.user, c.text]), [["xeno", "Hi!"], ["xeno", "good luck"]]);
  assert.ok(t.page.got.some((e: any) => e.ev === "chat" && e.game_id === 71 && e.line.text === "Hi!"));
});

test("IGS reconnect: the opponent's 'load' restarted our game under a new number — ConnorGo follows it, not 'over'", async () => {
  const t = await igsGame();                            // game 12, xeno (White) vs chris (Black)
  await t.g.onLine("51 Say in game 12"); await t.g.onLine("19 *xeno*: good luck");
  // back after a drop: 12 is gone; Pandanet loaded it again, now game 228 (same players), and IGS sent us nothing
  (t.g as any).dropBefore = true; (t.g as any).signedInAt = Date.now();
  delete t.answers["games 12"];
  t.answers["games"] = [GL(5, "ann", "bob"), GL(228, "xeno", "chris", 19, 0, "6.5", 4)];
  t.page.got.length = 0;
  await t.g.verify(12, true);
  assert.equal(t.g.norm(12).phase, "finished");
  assert.equal(t.g.norm(12).outcome, "continued", "the old number is closed as continued, not 'ended on IGS'");
  assert.ok((t.g as any).mine.has(228), "the new number is our game");
  assert.equal(t.g.norm(228).black.name, "chris");
  assert.deepEqual(t.g.norm(228).chat.map((c: any) => c.text), ["good luck"], "its chat came along");
  assert.ok(t.page.got.some((e: any) => e.ev === "notice" && /goes on \(IGS restarted it as game 228\)/.test(e.text)));
  assert.ok(!t.page.got.some((e: any) => e.ev === "notice" && /is over/.test(e.text)));
});

test("IGS reconnect: a game not found right after our drop isn't called over within IGS's 5 minutes; stored: we load it", async () => {
  const t = await igsGame();
  (t.g as any).dropBefore = true; (t.g as any).signedInAt = Date.now();
  delete t.answers["games 12"];
  t.answers["games"] = [];
  t.answers["stored"] = [];
  await t.g.verify(12, true);
  assert.notEqual(t.g.norm(12).phase, "finished", "kept (Resume), not 'ended on IGS'");
  assert.equal(t.g.norm(12).clock.adjourned, true);
  // IGS has it stored: ConnorGo loads it itself (once), as the Pandanet app does
  const t2 = await igsGame({ "stored": ["18 xeno-chris"], "load xeno": [] });
  (t2.g as any).dropBefore = true; (t2.g as any).signedInAt = Date.now();
  delete t2.answers["games 12"];
  t2.answers["games"] = [];
  await t2.g.verify(12, true);
  assert.ok(t2.sent.includes("load xeno"));
  // long after the drop, still nowhere: over (IGS sends results only to players online then)
  const t3 = await igsGame();
  (t3.g as any).dropBefore = true; (t3.g as any).signedInAt = Date.now() - 10 * 60_000;
  delete t3.answers["games 12"];
  await t3.g.verify(12, true);
  assert.equal(t3.g.norm(12).phase, "finished");
});

test("IGS: Pandanet's 'Hi!' in the order captured for game 149 (we're Black; its say comes before its first move)", async () => {
  const t = igs({ "games 149": [GL(149, "aoeui1", "chris", 9)], "D4": ["15 Game 149 I: aoeui1 (0 600 -1) vs chris (0 594 -1)", "15   0(B): D4"] });
  await t.g.onLine("9 Match [149] with aoeui1 in 10 accepted.");
  await t.g.onLine("15 Game 149 I: aoeui1 (0 600 -1) vs chris (0 600 -1)");
  await ticks();
  await t.g.act("move", { game_id: 149, x: 3, y: 5 });           // our first move (its answer comes in the command's output)
  for (const l of ["15 Game 149 I: aoeui1 (0 600 -1) vs chris (0 594 -1)", "15   0(B): D4"]) await t.g.onLine(l);
  // the app's 'say Hi!' as IGS passes it on (with and without IGS's "51 Say in game" line before it), then its G3
  await t.g.onLine("51 Say in game 149"); await t.g.onLine("19 *aoeui1*: Hi!");
  for (const l of ["15 Game 149 I: aoeui1 (0 596 -1) vs chris (0 594 -1)", "15   1(W): G3"]) await t.g.onLine(l);
  await t.g.onLine("19 *aoeui1*: Hi!");
  await ticks();
  assert.deepEqual(t.g.norm(149).chat.filter((c: any) => c.text === "Hi!").map((c: any) => c.user), ["aoeui1", "aoeui1"]);
});

test("IGS: 'Setting you open for matches.' around a match request isn't a failure; a real refusal is", async () => {
  const t = igs({
    "match xeno B 9 10 10": ["5 Setting you open for matches.", "9 Requesting match in 10 min with xeno as Black."],
    "match bob B 9 10 10": ["5 bob is currently not accepting matches."],
  });
  assert.deepEqual(await t.g.act("accept_seek", { challenge_id: "player:xeno", size: 9, time: "live", color: "black" }), { sent: true });
  await assert.rejects(t.g.act("accept_seek", { challenge_id: "player:bob", size: 9, time: "live", color: "black" }), /not accepting matches/);
});

test("IGS: a challenge sent while not taking games doesn't leave us open for matches", async () => {
  const t = igs({ "match xeno B 9 10 10": ["5 Setting you open for matches."], "match ann B 9 10 10": [] });
  (t.g as any).hub.available = () => false;          // Watching on IGS
  (t.g as any).openForChallengeMs = 40;
  await t.g.act("accept_seek", { challenge_id: "player:xeno", size: 9, time: "live", color: "black" });
  assert.ok(!t.sent.includes("toggle open false"), "open while the request waits for their answer");
  await t.g.onLine("9 xeno declines your request for a match.");
  assert.equal(t.sent.filter((s) => s === "toggle open false").length, 1, "closed again once they declined");
  // no answer at all: closed when the time is up
  t.sent.length = 0;
  await t.g.act("accept_seek", { challenge_id: "player:ann", size: 9, time: "live", color: "black" });
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(t.sent.filter((s) => s.startsWith("toggle open")), ["toggle open false"]);
  // taking games: open is how it should be, nothing closes it
  (t.g as any).hub.available = () => true;
  t.sent.length = 0;
  await t.g.act("accept_seek", { challenge_id: "player:xeno", size: 9, time: "live", color: "black" });
  await t.g.onLine("9 xeno declines your request for a match.");
  assert.ok(!t.sent.includes("toggle open false"));
});

test("IGS: Give 1 min shows on the opponent's clock as soon as IGS says so", async () => {
  const t = await igsGame();
  const before = t.g.norm(12).clock.white.main;
  t.page.got.length = 0;
  await t.g.onLine("9 Increase xeno's time by 1 minute");
  assert.equal(t.g.norm(12).clock.white.main, before + 60);
  assert.ok(t.page.got.some((e: any) => e.ev === "clock" && e.game_id === 12));
});

test("IGS: the opponent losing the connection is said; an undo that went through says 'accepted'", async () => {
  const t = await igsGame();
  t.page.got.length = 0;
  await t.g.onLine("9 xeno has lost his connection.");
  assert.ok(t.page.got.some((e: any) => e.ev === "notice" && /^xeno left the game/.test(e.text)));
  t.page.got.length = 0;
  await t.g.onLine("28 xeno undid the last move (G7) .");
  assert.ok(t.page.got.some((e: any) => e.ev === "undo" && e.undo === null && e.accepted === true));
  assert.equal(gameline("nonsense"), null);
});

test("IGS: a challenge blocked by an adjourned game with that player says so", async () => {
  const t = igs({ "match zed B 19 10 10": ["9 You have an adjourned game with zed. Use load to continue it."] });
  await assert.rejects(t.g.act("accept_seek", { challenge_id: "player:zed", size: 19, time: "live", color: "black" }), /adjourned IGS game with zed/);
});

// ---------- Fox ----------
function fox() {
  const hub = new Hub(fakePlatform([]).platform);
  const f = new Fox(hub);
  f.uid = 4242; f.connected = true; f.user = { username: "me" };
  const sent: any[] = [];
  (f as any).send = async (id: number, st: number, _p?: Uint8Array, sid?: number) => { sent.push([id, st, sid ?? null]); };
  const page = fakeClient();
  hub.clients.add(page);
  return { f, sent, page };
}

test("Fox: after a reconnect our game's room is entered again and the record read, so missed moves show", async () => {
  const { f, sent, page } = fox();
  const gid = "31000-61-562-1796101195";
  await f.startMyGame(gid, 31000, 61, { users: [cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 1)), cat(fInt(1, 77), fBytes(3, "xeno"), fInt(6, 2))] });
  f.games.get(gid).moves.push([3, 3]);
  let setups = 0;
  (f as any).fetchSetup = async (g: string, quiet: boolean) => { setups++; assert.equal(g, gid); assert.equal(quiet, true); };
  (f as any).joinChat = async () => {};
  sent.length = 0;
  await f.rejoin(gid);
  assert.deepEqual(sent[0], [200, 31000, 61]);
  assert.equal(setups, 1);
  // the game server says it's further on than we are: read again (but not more than once in 30 s)
  f.syn.set(gid, 3);
  await f.onMessage(200, 31000, fBytes(3, fInt(1, 5)));
  await f.onMessage(200, 31000, fBytes(3, fInt(1, 6)));
  await ticks();
  assert.equal(setups, 1, "rejoin just read it; the 30 s gap applies");
  (f as any).resynced.clear();
  f.syn.set(gid, 3);
  await f.onMessage(200, 31000, fBytes(3, fInt(1, 5)));
  await ticks();
  assert.equal(setups, 2);
  // opening the game again also checks it
  (f as any).resynced.clear();
  await f.act("open", { game_id: gid });
  await ticks();
  assert.equal(setups, 3);
  page.got.length = 0;
});

test("Fox: a rematch in the same room takes komi and colours from its start record", async () => {
  const { f } = fox();
  const gid = "31000-61-562-99";
  f.ended.set(gid, [31000, 61]);
  (f as any).fetchSetup = async () => {};
  (f as any).joinChat = async () => {};
  const rule = cat(fInt(1, 19), fInt(3, 0), fInt(4, 375), fInt(6, 300), fInt(7, 30), fInt(8, 3));
  const users = [cat(fInt(1, 4242), fBytes(3, "me"), fInt(6, 2)), cat(fInt(1, 77), fBytes(3, "xeno"), fInt(6, 1))];
  await f.onMessage(107, 31000, cat(fBytes(1, rule), fInt(6, 562), fInt(7, 99), ...users.map((u) => fBytes(9, u)), fInt(11, 31000), fInt(12, 61)));
  const n = f.norm(gid + "-2");          // a rematch has its own id: the room key and a rematch number
  assert.equal(n.komi, 7.5);
  assert.equal(n.me, "white");
  assert.equal(n.black.name, "xeno");
  assert.equal(hex(idKey(gid + "-2")), hex(idKey(gid)), "sent with the room's key");
});

// ---------- Tygem ----------
test("Tygem: both accepted but the game never starts — said, and the room is closed", async () => {
  setClock(() => 1000);
  const notices: string[] = [];
  const owner = {
    hub: { gamelog: { writeActions() {} }, platform: { log: { info() {}, error() {} } }, broadcast: async () => {} },
    name: "tygem", readCred: async () => ["x", "y"], setAccount() {}, seeksMsg: () => ({ ev: "seeks" }),
    refreshOverview: async () => {}, normHuman: () => ({}), notice: async (text: string) => { notices.push(text); },
  } as unknown as PlayOwner;
  const s = new PlaySession(owner);
  s.me = new Person(utf8("alice"), 20, "alice", 0);
  const sent: number[] = [];
  s.send = async (cmd: number) => { sent.push(cmd); };
  s.startWaitMs = 30;
  s.fixed = "bob";
  s.watchStart(77, "bob", "19×19, 1 min + 3×20s");
  await new Promise((r) => setTimeout(r, 80));
  assert.match(notices[0], /^Tygem didn't start the game with bob \(19×19, 1 min \+ 3×20s\)/);
  assert.deepEqual(sent, [61]);
  assert.equal(s.fixed, null);
  // a game that did start in time: nothing said
  notices.length = 0;
  s.watchStart(78, "bob", "x");
  s.startedAt.set(78, 1000);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(notices, []);
});

// ---------- OGS ----------
test("OGS: a private message repeated on reconnect (same id) is passed on once, with OGS's own time", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const o = new OGS(hub);
  o.user = { id: 7, username: "chris" };
  const page = fakeClient();
  hub.clients.add(page);
  const msg = { from: { id: 55, username: "Bo" }, to: { id: 7, username: "chris" }, message: { i: "abc", t: 1764800000, m: "hello" } };
  await o.onMessage(["private-message", structuredClone(msg)]);
  await o.onMessage(["private-message", structuredClone(msg)]);
  const pms = page.got.filter((e: any) => e.ev === "pm");
  assert.equal(pms.length, 1);
  assert.equal(pms[0].id, "abc");
  assert.equal(pms[0].at, 1764800000 * 1000);
});
