import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { IGS, coordToXy, igsRankVal, handicapPoints, matchRequest, igsTell, igsLine, retryDelay, matchDesc, seekConfigs } from "../src/igs";
import { latin1 } from "../src/util";
import type { SocketConn } from "../src/platform";
import { fakePlatform, fakeClient, until } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "igs.json"), "utf8"));
const ticks = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const noElapsed = (x: any): any => Array.isArray(x) ? x.map(noElapsed)
  : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).filter(([k]) => !["elapsed", "caps", "chat", "undo"].includes(k)).map(([k, v]) => [k, noElapsed(v)])) : x;

test("IGS: the same telnet lines give the page exactly what the Python version gives", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const g = new IGS(hub);
  g.user = { id: "chris", username: "chris" }; g.guest = false; g.connected = true;
  const sent: string[] = [];
  (g as any).cmd = async (text: string) => { sent.push(text); return [...(fx.cmds[text] || [])]; };
  const page = fakeClient();
  hub.clients.add(page);
  for (let i = 0; i < fx.lines.length; i++) {
    page.got.length = 0;
    await g.onLine(fx.lines[i]);
    await ticks();
    assert.deepEqual(noElapsed(page.got), fx.out[i], `after line ${i}: ${fx.lines[i]}`);
  }
  assert.deepEqual(await g.watchlist({}), fx.watchlist[0]);
  assert.deepEqual(await g.watchlist({ size: "9x9" }), fx.watchlist[1]);
  assert.deepEqual(await g.watchlist({ size: "other" }), fx.watchlist[2]);
  await g.loadPlayers();
  assert.deepEqual(g.players, fx.players);
  assert.deepEqual(noElapsed(g.seeksMsg()), fx.seeks);
  assert.deepEqual(await g.profile(), fx.profile);
  assert.deepEqual(sent, fx.sent_cmds);
  for (const [c, s, o] of fx.coord) assert.deepEqual(coordToXy(c, s), o, c);
  for (const [r, o] of fx.rank_val) assert.equal(igsRankVal(r), o, String(r));
  for (const [s, n, o] of fx.handicap) assert.deepEqual(handicapPoints(s, n), o, `${s} ${n}`);
  for (const [t, o] of fx.line) assert.equal(igsLine(t), o, JSON.stringify(t));
  for (const [a, live, o] of fx.retry) assert.equal(retryDelay(a, live), o, `${a} ${live}`);
  for (const [c, o] of fx.desc) assert.equal(matchDesc(c), o, c);
});

test("IGS: an undo in a game we watch takes the stone off, and the move played instead shows", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const g = new IGS(hub);
  g.connected = true;
  (g as any).cmd = async () => [];
  const page = fakeClient();
  hub.clients.add(page);
  for (const l of ["15 Game 207 I: ann (0 600 -1) vs bob (0 600 -1)", "15   0(B): Q16", "15   1(W): D4"]) await g.onLine(l);
  g.games.get(207)!.loaded = true; g.watching.add(207);
  page.got.length = 0;
  await g.onLine("28 Undo in game 207: ann vs bob:  D4");
  assert.deepEqual(g.norm(207).moves, [[15, 3]]);
  assert.ok(page.got.some((e: any) => e.ev === "game" && e.game.moves.length === 1), "the board is sent again");
  // the same undo again (or one for another point) doesn't take a second stone off
  await g.onLine("28 Undo in game 207: ann vs bob:  D4");
  assert.equal(g.norm(207).moves.length, 1);
  // the replacement move has the old number: it's new now, so it goes to the page
  page.got.length = 0;
  await g.onLine("15 Game 207 I: ann (0 590 -1) vs bob (0 600 -1)");
  await g.onLine("15   1(W): C3");
  assert.ok(page.got.some((e: any) => e.ev === "move" && e.x === 2 && e.y === 16));
  assert.deepEqual(g.norm(207).moves, [[15, 3], [2, 16]]);
});

test("IGS: an adjourned game is not read as a result; nmatch offers are listed and answered; withdrawn ones go", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const g = new IGS(hub);
  g.user = { id: "chris", username: "chris" }; g.guest = false; g.connected = true;
  const sent: string[] = [];
  (g as any).cmd = async (text: string) => { sent.push(text); return []; };
  const page = fakeClient();
  hub.clients.add(page);
  // a watched game adjourned: not "finished"
  for (const l of ["15 Game 9 I: ann (0 600 -1) vs bob (0 600 -1)", "15   0(B): Q16"]) await g.onLine(l);
  await g.onLine("9 {Game 9: ann vs bob : has adjourned.}");
  assert.equal(g.norm(9).phase, "play");
  assert.equal(g.norm(9).outcome, "");
  // an nmatch offer (handicap 2, nigiri) from GoPanda
  await g.onLine("9 Use <nmatch bob N 2 19 600 300 25 0 0 0> or <decline bob> to respond.");
  assert.deepEqual(g.requests.get("bob"), { cmd: "nmatch bob N 2 19 600 300 25 0 0 0", desc: "19×19, 10 min, 25 stones / 5 min, handicap 2, Nigiri (random)" });
  assert.deepEqual(matchRequest("9 Use <nmatch bob B 0 9 60 30 25 0 0 0> or <decline bob> to respond."), ["nmatch bob B 0 9 60 30 25 0 0 0", "bob"]);
  await g.act("accept_seek", { challenge_id: "bob" });
  assert.equal(sent.at(-1), "nmatch bob N 2 19 600 300 25 0 0 0");
  await g.onLine("9 Creating match [18] with bob.");
  assert.deepEqual(g.params.get(18), ["N", 19, 10, 5]);
  // withdrawn: gone from the list
  await g.onLine("9 Use <match amy W 9 5 10> or <decline amy> to respond.");
  assert.ok(g.requests.has("amy"));
  await g.onLine("9 amy withdraws the match offer.");
  assert.equal(g.requests.has("amy"), false);
  page.got.length = 0;
  await g.onLine("9 zed declines your request for a match.");
  assert.ok(page.got.some((e: any) => e.ev === "notice" && e.text === "zed declined your IGS match request"));
});

test("IGS: while a game of ours is in play, reconnecting stays well inside IGS's 5-minute forfeit window", async () => {
  let sum = 0;
  for (let a = 0; a < 8; a++) { const d = retryDelay(a, true); assert.ok(d <= 30); sum += d; }
  assert.ok(sum < 300 - 30, `8 tries take ${sum}s`);
  assert.equal(retryDelay(6, false), 300, "without a game it backs off to 5 minutes");
  // a real drop mid-game: back within about 2 s
  const f = igsServer();
  f.files.set("logins/igs.cred", "chris\npw\n");
  const hub = new Hub(f.platform);
  const g = new IGS(hub);
  hub.adapters.set("igs", g);
  await g.start();
  try {
    await until(() => g.connected);
    g.games.set(16, { moves: new Map(), removed: new Map(), phase: "play", white: "xeno", black: "chris" });
    g.mine.add(16);
    assert.equal(g.liveGame(), true);
    f.conns[0].conn.close();
    await until(() => g.connected && f.conns.length === 2, 3500);
  } finally {
    await g.stop();
  }
});

test("IGS: after a restart, our game is found even when it's our move (nothing arrives from the opponent)", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const g = new IGS(hub);
  g.user = { id: "chris", username: "chris" }; g.guest = false; g.connected = true;
  const GLn = "7 [ 41]         zed [ 3k*] vs.       chris [ 5k*] (  0 19  0  6.5 10  I) (  0)";
  const answers: Record<string, string[]> = { "games": [GLn], "games 41": [GLn] };
  const sent: string[] = [];
  (g as any).cmd = async (text: string) => { sent.push(text); return [...(answers[text] ?? [])]; };
  await g.afterSignIn();
  await ticks(10);
  assert.ok(g.mine.has(41));
  assert.ok(sent.includes("moves 41"), "its moves are read");
  assert.deepEqual(g.overview.map((e: any) => [e.id, e.color, e.my_turn]), [[41, "black", true]]);
});

test("IGS: no character can become a line break and start a command of its own", async () => {
  // the encoder: U+010A / U+010D are not LF / CR, and nothing above U+00FF keeps its low byte
  assert.deepEqual([...latin1.encode("aĊčŁb")], [0x61, 0x3f, 0x3f, 0x3f, 0x62]);
  assert.deepEqual([...latin1.encode("\r\n\xe9")], [0x0d, 0x0a, 0xe9]);
  assert.equal(igsLine("say hiĊresign"), "say hi?resign");
  assert.equal(igsLine("say a\rb\nc\x7f"), "say a?b?c?");
  // over a real connection: "say hiĊresign" goes out as one line, and no "resign" line reaches IGS
  const f = igsServer();
  f.files.set("logins/igs.cred", "chris\npw\n");
  const hub = new Hub(f.platform);
  const g = new IGS(hub);
  hub.adapters.set("igs", g);
  await g.start();
  try {
    await until(() => g.connected);
    await g.cmd("say hiĊresign");
    await g.cmd("tell bob xč\nresign");
    const got = f.conns[0].got;
    assert.ok(!got.includes("resign"), JSON.stringify(got));
    assert.ok(got.includes("say hi?resign"));
    assert.ok(got.includes("tell bob x??resign"));
    // the chat and message paths: the text arrives as one plain-ASCII line
    const t: string[] = [];
    (g as any).cmd = async (text: string) => { t.push(text); return []; };
    g.mine.add(16); g.games.set(16, { moves: new Map(), removed: new Map(), phase: "play", white: "xeno", black: "chris" });
    await g.act("chat", { game_id: 16, text: "hiĊresignč\rpass" });
    await g.act("pm", { name: "bob", text: "aĊresign" });
    for (const s of t) assert.ok(!/[\r\n]/.test(latin1.decode(latin1.encode(s))), s);
    assert.equal(t.length, 2);
  } finally {
    await g.stop();
  }
});

/** A fake IGS telnet server on the Sockets interface. */
function igsServer(password = "pw") {
  const conns: { conn: SocketConn; got: string[] }[] = [];
  const f = fakePlatform([]);
  f.platform.sockets = {
    async connect(host, port) {
      assert.equal(`${host}:${port}`, "igs.joyjoy.net:6969");
      let dataFn: (d: Uint8Array) => void = () => {};
      const closeFns: ((r: string) => void)[] = [];
      const got: string[] = [];
      let stage = "login";
      const say = (s: string) => setImmediate(() => dataFn(latin1.encode(s)));
      const conn: SocketConn = {
        write(d) {
          for (const line of latin1.decode(d).split("\r\n").filter(Boolean)) {
            got.push(line);
            if (stage === "login") { stage = line === "guest" ? "in" : "pw"; say(line === "guest" ? "\r\n#> " : "1 1\r\n"); }
            else if (stage === "pw") { if (line === password) { stage = "in"; say("1 5\r\n"); } else say("Invalid password\r\n"); }
            else if (line === "games") say("7 [ 44]        foo [ 3d*] vs.         bar [ 2d*] (120 19  0  6.5 10  I) ( 21)\r\n1 5\r\n");
            else if (line.startsWith("observe 1")) say("5 There is no such game.\r\n1 5\r\n");
            else say("1 5\r\n");
          }
        },
        close() { for (const fn of closeFns.splice(0)) fn("closed"); },
        onData(fn) { dataFn = fn; },
        onClose(fn) { closeFns.push(fn); },
      };
      conns.push({ conn, got });
      setImmediate(() => dataFn(latin1.encode("Welcome to IGS\r\nLogin: ")));
      return conn;
    },
  };
  return { ...f, conns };
}

test("IGS: guests watch; the game list comes over a real command/prompt exchange", async () => {
  const f = igsServer();
  const hub = new Hub(f.platform);
  const g = new IGS(hub);
  hub.adapters.set("igs", g);
  await g.start();
  try {
    await until(() => g.connected);
    assert.equal(g.status().note, "watching as guest — save an IGS login to play");
    const page = fakeClient();
    await hub.handle(page, { id: 1, op: "watchlist", server: "igs" });
    assert.deepEqual(page.got.at(-1).data.games[0], { id: 44, name: null, size: "19x19", black: { name: "bar", rank: "2d*" },
      white: { name: "foo", rank: "3d*" }, moves: 120, bot: false, ranked: true, handicap: 0, stage: "21 watching" });
    await hub.handle(page, { id: 2, op: "open", server: "igs", game_id: 1 });
    assert.deepEqual(page.got.at(-1), { re: 2, ok: false, error: "There is no such game." });
    await hub.handle(page, { id: 3, op: "move", server: "igs", game_id: 44, x: 0, y: 0 });
    assert.match(page.got.at(-1).error, /guests can only watch/);
    assert.deepEqual(f.conns[0].got.slice(0, 3), ["guest", "toggle client true", "toggle quiet true"]);
  } finally {
    await g.stop();
  }
});

test("IGS: signs in with a saved login, and says so when the password is wrong", async () => {
  const f = igsServer("right");
  f.files.set("logins/igs.cred", "chris\nwrong\n");
  const g = new IGS(new Hub(f.platform));
  await g.start();
  try {
    await until(() => g.error === "IGS login failed: wrong password");
    f.files.set("logins/igs.cred", "chris\nright\n");
    await g.relogin();
    await until(() => g.connected, 3000);
    assert.equal(g.status().signed_in, true);
    assert.deepEqual(f.conns.at(-1)!.got.slice(0, 5), ["chris", "right", "toggle client true", "toggle quiet true", "toggle newundo on"]);
  } finally {
    await g.stop();
  }
});

test("IGS match requests are read without a regex a crafted line could slow down", async () => {
  assert.deepEqual(matchRequest("9 Use <match bob B 19 10 10> or <decline bob> to respond."), ["match bob B 19 10 10", "bob"]);
  assert.deepEqual(matchRequest("Use <match x> junk Use <match a W 9 1 10> or <decline a> to respond"), ["match a W 9 1 10", "a"]);
  assert.equal(matchRequest("Use <match > or <decline a> to respond"), null);
  assert.equal(matchRequest("Use <match a> or <decline a b> to respond"), null);
  const t0 = Date.now();
  matchRequest("Use <match ".repeat(50000));
  matchRequest("Use <match a> or <decline " + "Use <match ".repeat(50000));
  assert.ok(Date.now() - t0 < 500);
});

test("IGS: dropped twice right after signing in, it steps aside for the other device until this one is used", async () => {
  const f = igsServer();
  f.files.set("logins/igs.cred", "chris\npw\n");
  const hub = new Hub(f.platform);
  const g = new IGS(hub);
  hub.adapters.set("igs", g);
  await g.start();
  try {
    for (let i = 0; i < 2; i++) {
      await until(() => g.connected && f.conns.length === i + 1, 9000);
      f.conns.at(-1)!.conn.close();                  // the other device signed in: IGS drops this session
    }
    await until(() => g.status().elsewhere === true, 9000);
    assert.equal(g.connected, false);
    assert.match(g.error!, /another device/);
    const n = f.conns.length;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(f.conns.length, n, "it doesn't sign in again by itself");
    const page = fakeClient();
    await hub.handle(page, { id: 1, op: "take_back", server: "all" });
    assert.deepEqual(page.got.at(-1).data, { taken: ["igs"] });
    await until(() => g.connected && f.conns.length === n + 1, 3000);
    assert.equal(g.status().elsewhere, undefined);
  } finally {
    await g.stop();
  }
});

test("IGS: undo (ask, allow, decline), say and add time from the telnet lines", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const g = new IGS(hub);
  g.user = { id: "chris", username: "chris" }; g.guest = false; g.connected = true;
  const sent: string[] = [];
  (g as any).cmd = async (text: string) => { sent.push(text); return []; };
  const page = fakeClient();
  hub.clients.add(page);
  g.mine.add(16);
  (g as any).offered.set("xeno", ["B", 9, 1, 10]);
  for (const l of ["9 Match [16] with xeno in 1 accepted.", "15 Game 16 I: xeno (0 60 -1) vs chris (0 60 -1)", "15   0(B): C3",
                   "15 Game 16 I: xeno (0 59 -1) vs chris (0 60 -1)", "15   1(W): G7"]) await g.onLine(l);
  g.games.get(16)!.loaded = true; g.watching.add(16);
  assert.equal(g.norm(16).moves.length, 2);
  // the opponent asks; we allow it; their move comes off
  await g.onLine("24 *SYSTEM*: xeno requests undo.");
  assert.deepEqual(g.norm(16).undo, { by: "xeno", role: "white", state: "asked" });
  await g.act("undo_accept", { game_id: 16 });
  assert.equal(sent.at(-1), "undo");
  await g.onLine("28 chris undid the last move (G7) .");
  assert.equal(g.norm(16).moves.length, 1); assert.equal(g.norm(16).undo, null);
  // they ask again; we decline: no more undos in this game
  await g.onLine("24 *SYSTEM*: xeno requests undo.");
  await g.act("undo_decline", { game_id: 16 });
  assert.equal(sent.at(-1), "noundo");
  await g.onLine("9 chris declines undo.");
  assert.equal(g.norm(16).caps.undo, false);
  await assert.rejects(g.act("undo_request", { game_id: 16 }), /no more undos/);
  // say: ours is shown at once (IGS doesn't echo it); theirs arrives as 51 + 19
  await g.act("chat", { game_id: 16, text: "have fun" });
  assert.equal(sent.at(-1), "say have fun");
  await g.onLine("51 Say in game 16"); await g.onLine("19 *xeno*: you too");
  assert.deepEqual(g.norm(16).chat.map((l: any) => [l.user, l.text, l.mine]), [["chris", "have fun", true], ["xeno", "you too", false]]);
  // accepting a challenge clears it from the list and keeps its settings for a rematch
  await g.onLine("9 Use <match bob W 13 5 10> or <decline bob> to respond.");
  await g.onLine("9 Creating match [17] with bob.");
  assert.equal(g.requests.has("bob"), false); assert.deepEqual(g.params.get(17), ["W", 13, 5, 10]);
  // add time
  await g.act("add_time", { game_id: 16, seconds: 60 });
  assert.equal(sent.at(-1), "addtime 1");
  // the count after both 'done': black wins by 5.5 (white's score includes IGS's negative komi)
  g.games.get(16)!.phase = "stone removal";
  await g.onLine("20 xeno (W:O): -5.5 to chris (B:#):  0.0");
  assert.deepEqual([g.norm(16).phase, g.norm(16).winner, g.norm(16).outcome], ["finished", "black", "B+5.5"]);
  // rematch asks for the other colour with the same settings
  await g.act("rematch", { game_id: 16 });
  assert.equal(sent.at(-1), "match xeno W 9 1 10");
});

test("IGS: player_info gives a card from stats and who (Watch with the game number); an unknown name says so", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const g = new IGS(hub);
  g.user = { id: "chris", username: "chris" }; g.guest = false; g.connected = true;
  const answers: Record<string, string[]> = {
    "stats busy": ["9 Player:      busy", "9 Game:        go (1)", "9 Rating:      2k*  1834", "9 Rated Games:     310",
                   "9 Wins:        160", "9 Losses:      150", "9 Idle Time:  (On server) 0s", "9 Address:  hidden",
                   "9 Country:     Japan", "9 Info:  Hello, I like fast games"],
    "stats zed": ["9 Player:      zed", "9 Rating:      NR", "9 Wins:        0", "9 Losses:      0", "9 Country:     -",
                  "9 Info:  <None>", "9 Last Access(GMT):   Tue Nov 30 10:01:02 2026"],
    "stats nobody": ["5 Cannot find player."],
    "who": fx.cmds.who,
    "games 12": ["7 [ 12]         opp [ 3k*] vs.        busy [ 2k*] ( 40 19  0  6.5 10  I) (  3)"],
  };
  const sent: string[] = [];
  (g as any).cmd = async (text: string) => { sent.push(text); return [...(answers[text] ?? [])]; };
  const page = fakeClient();
  hub.adapters.set("igs", g);
  await hub.handle(page, { id: 1, op: "player_info", server: "igs", name: "busy" });
  assert.deepEqual(page.got.at(-1).data, { name: "busy", id: "busy", rank: "2k*", country: "Japan", about: "Hello, I like fast games",
    wins: 160, losses: 150, online: true, playing: [{ game_id: 12, opponent: "opp", opponent_rank: "3k*" }] });
  assert.deepEqual(await g.act("player_info", { name: "zed" }),
    { name: "zed", id: "zed", rank: "NR", wins: 0, losses: 0, last_seen: "Tue Nov 30 10:01:02 2026", online: true });
  await hub.handle(page, { id: 2, op: "player_info", server: "igs", name: "nobody" });
  assert.deepEqual(page.got.at(-1), { re: 2, ok: false, error: "No such player on IGS" });
  await assert.rejects(g.act("player_info", { name: "bad name\r\nresign" }), /No such player on IGS/);
  assert.ok(!sent.some((s) => /resign/.test(s)));
});

test("IGS: automatch with 'seek' (time settings from IGS, entry, paired, cancel) and handicap challenges with 'nmatch'", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const g = new IGS(hub);
  g.user = { id: "chris", username: "chris" }; g.guest = false; g.connected = true;
  const answers: Record<string, string[]> = {
    "seek config_list": ["63 CONFIG_LIST_START 3", "63 CONFIG_LIST 0 60 600 25", "63 CONFIG_LIST 1 600 600 25", "63 CONFIG_LIST 2 1800 600 25", "63 CONFIG_LIST_END"],
    "seek entry 1 19 2 2 0": ["63 ENTRY_LIST_START 1", "63 ENTRY_LIST chris 600 600 25 2 2 0", "63 ENTRY_LIST_END"],
    "seek entry 0 19 9 9 0": ["63 ERROR You are not allowed to seek now."],
  };
  const sent: string[] = [];
  (g as any).cmd = async (text: string) => { sent.push(text); return [...(answers[text] ?? [])]; };
  const page = fakeClient();
  hub.clients.add(page);
  g.seekConfigs = seekConfigs(await g.cmd("seek config_list"));
  assert.deepEqual(g.seekConfigs.map((c) => [c.id, c.main, c.period, c.stones]), [[0, 60, 600, 25], [1, 600, 600, 25], [2, 1800, 600, 25]]);
  assert.deepEqual(g.status().play_caps, { handicap: true, automatch: true });
  assert.deepEqual(await g.act("automatch_start", { config: 1, rank_range: 2 }), { searching: true });
  assert.equal(sent.at(-1), "seek entry 1 19 2 2 0");
  assert.equal(g.status().automatch, true);
  assert.ok(page.got.some((e: any) => e.ev === "automatch" && e.on === true));
  // paired: the search is over (the game itself arrives as a normal match)
  page.got.length = 0;
  await g.onLine("63 OPPONENT_FOUND xeno");
  assert.equal(g.status().automatch, false);
  assert.ok(page.got.some((e: any) => e.ev === "automatch" && e.on === false));
  // refused: said, not searching
  await assert.rejects(g.act("automatch_start", { config: 0, rank_range: 9 }), /not allowed to seek/);
  assert.equal(g.status().automatch, false);
  // stop
  await g.act("automatch_start", { config: 1, rank_range: 2 });
  await g.act("automatch_stop", {});
  assert.equal(sent.at(-1), "seek entry_cancel");
  assert.equal(g.status().automatch, false);
  // a handicap challenge goes out as nmatch (seconds; nigiri when no colour is picked); an even one as match
  await g.act("accept_seek", { challenge_id: "player:zed", size: 19, time: "live", color: "automatic", handicap: 3 });
  assert.equal(sent.at(-1), "nmatch zed N 3 19 600 600 25 0 0 0");
  await g.act("accept_seek", { challenge_id: "player:zed", size: 9, time: "blitz", color: "white", handicap: 0 });
  assert.equal(sent.at(-1), "match zed W 9 1 10");
  // guests can't
  g.guest = true;
  await assert.rejects(g.act("automatch_start", { config: 1 }), /guests can only watch/);
});

test("IGS tells are private messages; the system's lines aren't", () => {
  assert.deepEqual(igsTell("24 *bo*: hi there"), ["bo", "hi there"]);
  assert.equal(igsTell("24 *SYSTEM*: bo requests undo."), null);
  assert.equal(igsTell("19 *bo*: in game"), null);
});
