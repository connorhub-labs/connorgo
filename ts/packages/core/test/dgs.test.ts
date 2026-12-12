process.env.TZ = "America/Los_Angeles";     // the fixtures were made in this zone
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { DGS, dgsComments, dgsError, dgsFormResult, dgsGameForm, parseSgf, rk, dgsRank, untable, parseAllGames, pickStats,
         overviewRow, finishedRows, playerCard, inviteText, QUOTA_LOW } from "../src/dgs";
import { fakePlatform, fakeClient, until } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "dgs.json"), "utf8"));

test("DGS helpers match Python", () => {
  assert.deepEqual(parseSgf(fx.parse_sgf[0]), fx.parse_sgf[1]);
  for (const [i, o] of fx.rk) assert.equal(rk(i), o);
  for (const [i, o] of fx.dgs_rank) assert.equal(dgsRank(i), o, i);
  assert.deepEqual(untable(structuredClone(fx.untable[0])), fx.untable[1]);
  assert.deepEqual(parseAllGames(fx.all_games[0]), fx.all_games[1]);
  assert.deepEqual(pickStats(fx.pick_stats[0], { extra: [] }), fx.pick_stats[1]);
  for (const [g, want] of fx.overview_row) assert.deepEqual(overviewRow(g), want, String(g.id));
  assert.deepEqual(finishedRows(fx.finished_rows[0], fx.finished_rows[1]), fx.finished_rows[2]);
  for (const [u, f, want] of fx.player_card) assert.deepEqual(playerCard(u, f), want, u.handle);
});

test("DGS games look exactly like the Python version's", () => {
  const f = fakePlatform([]);
  const d = new DGS(new Hub(f.platform));
  for (const [k, g] of Object.entries<any>(fx.games)) d.games.set(Number(k), g);
  const py = (g: any) => { const { caps, chat, undo, setup_handicap, can_cancel, pending_msg, notes_start, ...rest } = g; return rest; };   // TS-only fields
  assert.deepEqual(py(d.norm(77)), fx.norm77);
  assert.deepEqual(py(d.norm(78)), fx.norm78);
});

test("DGS: game messages from the record, private notes cut off; free handicap; messages go with the next move", async () => {
  const sgf = "(;FF[4]SZ[9]HA[2]PB[A (ann)]PW[B (bob)]AB[gg][cc]C[Onegaishimasu]PL[W]\n;MN[1]W[ee]C[hi from white]\n;B[cg]C[and from black\n\nNotes - A (ann): my secret plan])";
  assert.deepEqual(dgsComments(sgf, "ann", "bob"), [
    { node: -1, user: "ann", text: "Onegaishimasu" }, { node: 0, user: "bob", text: "hi from white" }, { node: 1, user: "ann", text: "and from black" }]);
  const f = fakePlatform([]);
  const d = new DGS(new Hub(f.platform));
  d.user = { username: "chris" }; d.connected = true;
  const info = { ...INFO, handicap: 2, game_action: 1, move_id: 0, move_count: 0, handicap_mode: "FREE" };
  d.games.set(77, { info, root: { SZ: ["9"] }, moves: [], chat: [] });
  const n = d.norm(77);
  assert.equal(n.setup_handicap, 2); assert.equal(n.can_cancel, true); assert.equal(n.caps.chat_with_move, true);
  const sent: any[] = [];
  (d as any).q = async (p: any) => { sent.push(p); return {}; };
  (d as any).load = async (gid: number) => d.games.get(gid);
  assert.deepEqual(await d.act("chat", { game_id: 77, text: "Onegaishimasu" }), { queued: true });
  await assert.rejects(d.act("set_handicap", { game_id: 77, points: [[2, 2]] }), /exactly 2/);
  await d.act("set_handicap", { game_id: 77, points: [[2, 2], [6, 6]] });
  assert.deepEqual(sent.find((p) => p.cmd === "set_handicap"), { obj: "game", cmd: "set_handicap", gid: "77", move_id: "0", move: "cc,gg", msg: "Onegaishimasu" });
  assert.equal(d.norm(77).pending_msg, null);                 // sent with the stones
  await d.act("chat", { game_id: 77, text: "good luck" });
  await d.act("move", { game_id: 77, x: 4, y: 4 });
  assert.deepEqual(sent.find((p) => p.cmd === "move"), { obj: "game", gid: "77", move_id: "0", cmd: "move", move: "ee", msg: "good luck" });
  await d.act("cancel_game", { game_id: 77 });
  assert.ok(sent.some((p) => p.cmd === "delete" && p.gid === "77"));
});

const INFO = { id: 77, status: "PLAY", move_color: "B", move_id: 3, my_id: 11, size: 9,
               black_user: { id: 11, handle: "chris", rating: "5k (+1%)" }, white_user: { id: 12, handle: "bob", rating: "4k" },
               handicap: 0, komi: 6.5, ruleset: "JAPANESE", time_limit: "F: 7d", score: "" };

function dgsServer(state: { moves: string; moved: string[] }) {
  return fakePlatform([
    // login is a form post: the password is in the body, never the URL
    (r) => r.url.includes("login.php") ? (r.method === "POST" && !r.url.includes("passwd") && new URLSearchParams(r.body || "").get("passwd") === "pw"
                                          ? { setCookies: ["cookie_handle=chris; path=/"], text: "#OK" }
                                          : { text: "#Error: wrong_password" }) : undefined,
    (r) => {
      if (!r.url.includes("quick_do.php")) return undefined;
      if (!(r.headers?.Cookie || "").includes("cookie_handle=chris")) return { text: JSON.stringify({ error: "not_logged_in" }) };
      const q = new URL(r.url).searchParams;
      if (q.get("obj") === "game" && q.get("cmd") === "list")
        return { text: JSON.stringify({ list_header: ["id", "size", "my_id", "move_uid", "status", "move_count", "black_user.id",
          "black_user.handle", "white_user.id", "white_user.handle", "white_user.rating"],
          list_result: [[77, 9, 11, 11, "PLAY", 2, 11, "chris", 12, "bob", "4k (+3%)"]], list_totals: "1" }) };
      if (q.get("cmd") === "info") return { text: JSON.stringify({ ...INFO, move_id: INFO.move_id + state.moved.length }) };
      if (q.get("cmd") === "move") { state.moved.push(q.get("move")!); state.moves += `;B[${q.get("move")}]`; return { text: "{}" }; }
      return { text: JSON.stringify({ error: "unknown", error_msg: "not in this test" }) };
    },
    (r) => r.url.includes("sgf.php") ? { text: `(;GM[1]SZ[9]${state.moves})` } : undefined,
  ]);
}

test("DGS signs in, lists your games, opens one and plays a move", async () => {
  const state = { moves: ";B[cc];W[gg]", moved: [] as string[] };
  const f = dgsServer(state);
  f.files.set("logins/dgs.cred", "chris\npw\n");
  const hub = new Hub(f.platform);
  const dgs = new DGS(hub);
  hub.adapters.set("dgs", dgs);
  const page = fakeClient();
  await hub.connect(page);
  await dgs.start();
  try {
    await until(() => page.got.some((m) => m.ev === "games" && m.server === "dgs" && m.games.length));
    assert.deepEqual(page.got.filter((m) => m.ev === "games").pop().games, [{ server: "dgs", id: 77, size: "9x9",
      opponent: "bob", opponent_rank: "4k", color: "black", my_turn: true, phase: "play", speed: "correspondence", moves: 2 }]);
    await hub.handle(page, { id: 1, op: "open", server: "dgs", game_id: "77" });
    const opened = page.got.find((m) => m.re === 1);
    assert.equal(opened.ok, true);
    assert.deepEqual(opened.data.moves, [[2, 2], [6, 6]]);
    assert.equal(opened.data.me, "black");
    await hub.handle(page, { id: 2, op: "move", server: "dgs", game_id: 77, x: 4, y: 4 });
    assert.deepEqual(state.moved, ["ee"]);
    const g = page.got.filter((m) => m.ev === "game").pop();
    assert.deepEqual(g.game.moves.at(-1), [4, 4]);
  } finally {
    await dgs.stop();
  }
});

test("DGS offer and invitation forms, and DGS's answers to them, match Python", () => {
  for (const [m, inv, want] of fx.game_form) assert.deepEqual(dgsGameForm(m, inv), want);
  for (const [m, inv, want] of fx.game_form_bad) assert.throws(() => dgsGameForm(m, inv), (e: any) => e.message === want, String(want));
  for (const [s, u, t, want] of fx.form_result) assert.deepEqual(dgsFormResult({ status: s, url: u, text: t }), want, u);
});

/** A DGS that takes new_game.php / message.php posts: what was posted, and what it answers. */
function dgsForms(st: { posts: { path: string; body: URLSearchParams; cookie: string }[]; offers: number[]; reply?: (path: string) => any; logins: number }) {
  return fakePlatform([
    (r) => {
      if (!r.url.includes("login.php")) return undefined;
      st.logins++;
      return { setCookies: [`cookie_handle=chris; path=/`, `cookie_sessioncode=s${st.logins}; path=/`], text: "#OK" };
    },
    (r) => {
      if (r.method !== "POST") return undefined;
      const path = new URL(r.url).pathname.slice(1);
      st.posts.push({ path, body: new URLSearchParams(r.body || ""), cookie: r.headers?.Cookie || "" });
      const own = st.reply?.(path);
      if (own) return own;
      if (path === "new_game.php") { st.offers.push(900 + st.offers.length); return { url: "https://www.dragongoserver.net/waiting_room.php?good=2&sysmsg=Game+added!", text: "<html></html>" }; }
      return { url: "https://www.dragongoserver.net/status.php?sysmsg=Message+sent!", text: "<html></html>" };
    },
    (r) => {
      if (!r.url.includes("quick_do.php")) return undefined;
      const q = new URL(r.url).searchParams;
      if (q.get("obj") === "wroom" && q.get("cmd") === "list" && q.get("filter_suitable") === "2")
        return { text: JSON.stringify({ list_header: ["id", "size", "time_limit", "comment"], list_result: st.offers.map((id) => [id, 19, "F: 30d + 1d", "hi"]) }) };
      if (q.get("obj") === "wroom" && q.get("cmd") === "list") return { text: JSON.stringify({ list_result: [] }) };
      return { text: JSON.stringify({ error: "unknown", error_msg: "not in this test" }) };
    },
  ]);
}

test("DGS: post a waiting-room offer, send an invitation, and say plainly why DGS refused one", async () => {
  const st = { posts: [] as { path: string; body: URLSearchParams; cookie: string }[], offers: [900], logins: 0, reply: undefined as any };
  const f = dgsForms(st);
  f.files.set("logins/dgs.cred", "chris\npw\n");
  const dgs = new DGS(new Hub(f.platform));
  assert.equal(await dgs.login(), true);
  // an offer: the new_game.php form, with the session's cookies, and the new waiting-room id back
  const r = await dgs.act("create_seek", { size: 13, main_days: 10, byo_type: "japanese", byo_days: 1, byo_periods: 5, color: "white",
                                            handicap_type: "manual", handicap: 0, komi: 0.5, rated: true, comment: "be kind" });
  assert.deepEqual(r, { seek_id: 901 });
  const p = st.posts[0];
  assert.equal(p.path, "new_game.php");
  assert.match(p.cookie, /cookie_handle=chris/); assert.match(p.cookie, /cookie_sessioncode=s1/);
  for (const [k, v] of [["add_game", "Add Game"], ["nrGames", "1"], ["size", "13"], ["color_m", "white"], ["komi_m", "0.5"], ["byoyomitype", "JAP"],
                        ["byoperiods_jap", "5"], ["rated", "Y"], ["comment", "be kind"], ["timevalue", "10"], ["timeunit", "days"]] as const)
    assert.equal(p.body.get(k), v, k);
  assert.equal(p.body.get("passwd"), null);                       // the password only ever goes to login.php
  // our offers show with Cancel
  const seeks = await dgs.act("seeks", {});
  assert.deepEqual(seeks.map((s: any) => [s.id, s.mine, s.can, s.user]), [[901, true, false, "chris"], [900, true, false, "chris"]]);
  // an invitation: the message.php form
  assert.deepEqual(await dgs.act("create_seek", { opponent: "Bob", size: 19, color: "black", handicap_type: "conventional", rated: false }), {});
  const inv = st.posts[1];
  assert.equal(inv.path, "message.php");
  for (const [k, v] of [["mode", "Invite"], ["type", "INVITATION"], ["to", "Bob"], ["cat_htype", "conv"], ["color_m", "black"], ["send_message", "Send Invitation"]] as const)
    assert.equal(inv.body.get(k), v, k);
  assert.equal(inv.body.get("rated"), null);
  assert.equal(inv.body.get("add_game"), null);
  await assert.rejects(dgs.act("create_seek", { opponent: "CHRIS" }), /can't invite yourself/);
  assert.equal(st.posts.length, 2);                               // checked before anything was sent
  // DGS's own refusals in words
  st.reply = (path: string) => path === "message.php" ? { text: '<form></form><br>\n<table><tr><td colspan="1"><span class="ErrorMsg">There are some errors:<br>\n</span>\n<ul><li><span class="TWarning">Unknown message receiver [nobody]</span>\n</ul>\n</td></tr></table>' }
                                                     : { url: "https://www.dragongoserver.net/error.php?err=max_games&debugmsg=x", text: "" };
  await assert.rejects(dgs.act("create_seek", { opponent: "nobody" }), (e: any) => e.message === "DGS: Unknown message receiver [nobody]");
  await assert.rejects(dgs.act("create_seek", {}), /as many games as DGS allows/);
  await assert.rejects(dgs.act("create_seek", { size: 30 }), /5×5 to 25×25/);
  // the session ran out: sign in again and send it once more
  let first = true;
  st.reply = () => { if (!first) return undefined; first = false; return { url: "https://www.dragongoserver.net/error.php?err=login_if_not_logged_in&page=new_game.php", text: "" }; };
  const n = st.posts.length, logins = st.logins;
  assert.deepEqual(await dgs.act("create_seek", {}), { seek_id: 902 });
  assert.equal(st.posts.length, n + 2); assert.equal(st.logins, logins + 1);
  assert.match(st.posts.at(-1)!.cookie, new RegExp(`cookie_sessioncode=s${logins + 1}`));
});

test("a wrong DGS password is reported", async () => {
  const f = dgsServer({ moves: "", moved: [] });
  f.files.set("logins/dgs.cred", "chris\nnope\n");
  const dgs = new DGS(new Hub(f.platform));
  await dgs.start();
  try {
    await until(() => dgs.error !== null);
    assert.equal(dgs.error, "DGS login failed: #Error: wrong_password");
    await assert.rejects(dgs.act("games", {}), /DGS login failed/);
  } finally {
    await dgs.stop();
  }
});

test("DGS errors read as words", () => {
  assert.equal(dgsError("x", "QuickHandlerGame.prepare(179406,1512964).check.miss_handicap(179406,move,0,2)"), "Place your handicap stones first");
  assert.equal(dgsError("x", "QuickHandlerGame.prepare(1,2).check.status.finished"), "The game is already over");
  assert.equal(dgsError("ko", ""), "That's a ko: play elsewhere first");
  assert.equal(dgsError("odd_thing", "something new"), "DGS: something new");
  assert.equal(dgsError("unknown_user", ""), "There's no DGS player by that name");
  assert.match(dgsError("already_played", "x"), /moved on/);
});

/** A signed-in DGS whose quick_do answers come from `answer` (q = the query); every request is kept. */
function quickServer(answer: (q: URLSearchParams) => any, sgf = () => "(;GM[1]SZ[9];B[cc])") {
  const f = fakePlatform([
    (r) => r.url.includes("login.php") ? { setCookies: ["cookie_handle=chris; path=/"], text: "#OK" } : undefined,
    (r) => r.url.includes("quick_do.php") ? { text: JSON.stringify(answer(new URL(r.url).searchParams)) } : undefined,
    (r) => r.url.includes("sgf.php") ? { text: sgf() } : undefined,
  ]);
  f.files.set("logins/dgs.cred", "chris\npw\n");
  const quick = () => f.requests.filter((r) => r.url.includes("quick_do.php")).map((r) => new URL(r.url).searchParams);
  return { f, quick };
}

const runningRow = (id: number) => ({ id, size: 19, my_id: 11, move_uid: 11, status: id % 2 ? "PASS" : "PLAY", move_count: 10,
  black_user: { id: 11, handle: "chris" }, white_user: { id: 100 + id, handle: `p${id}`, rating: "3k" } });

test("DGS Home lists every running game, 100 a page, not just DGS's default 10", async () => {
  const all = Array.from({ length: 230 }, (_, i) => runningRow(i + 1));
  const { f, quick } = quickServer((q) => {
    if (q.get("obj") === "game" && q.get("cmd") === "list") {
      const off = Number(q.get("off")), lim = Number(q.get("limit"));
      return { list_result: all.slice(off, off + lim), list_has_next: off + lim < all.length ? 1 : 0, quota_count: 400 };
    }
    return { list_result: [] };
  });
  const d = new DGS(new Hub(f.platform));
  assert.equal(await d.login(), true);
  await d.refreshOverview();
  assert.equal(d.overview.length, 230);
  assert.deepEqual(quick().filter((q) => q.get("view") === "running").map((q) => [q.get("limit"), q.get("off")]),
                   [["100", "0"], ["100", "100"], ["100", "200"]]);
  assert.equal(d.overview[0].my_turn, true);                       // status PASS: the opponent passed, our move
  assert.equal(d.overview[1].my_turn, true);
});

test("DGS login is a form post: the password never goes in a URL", async () => {
  const { f } = quickServer(() => ({}));
  const d = new DGS(new Hub(f.platform));
  assert.equal(await d.login(), true);
  const r = f.requests.find((x) => x.url.includes("login.php"))!;
  assert.equal(r.method, "POST");
  assert.doesNotMatch(r.url, /passwd|pw/);
  assert.equal(new URLSearchParams(r.body || "").get("passwd"), "pw");
});

test("DGS watches its hourly quota: a plain note when low, open boards stop polling, and nothing is sent near the limit", async () => {
  let left = 450;
  const { f, quick } = quickServer((q) => {
    left--;
    if (q.get("cmd") === "info") return { ...INFO, quota_count: left, quota_expire: "2026-12-03 18:00:00" };
    return { list_result: [], quota_count: left };
  });
  const hub = new Hub(f.platform);
  const d = new DGS(hub);
  hub.adapters.set("dgs", d);
  assert.equal(await d.login(), true);
  d.connected = true;
  await d.act("open", { game_id: 77 });
  assert.equal(d.quotaLeft(), 449);
  assert.equal(d.status().quota_note, undefined);
  // the game record is fetched again only when the game has moved on
  await d.load(77, true);
  await d.load(77, true);
  assert.equal(f.requests.filter((r) => r.url.includes("sgf.php")).length, 1);
  // low: a note for the page, and the open-game poll skips its turn
  left = QUOTA_LOW;
  await d.load(77, true);
  assert.match(d.status().quota_note, /running low this hour \(99 left\)/);
  const before = quick().length;
  await (d as any).watchTick();
  assert.equal(quick().length, before);
  // nearly gone: refused without asking DGS
  left = 5;
  await d.load(77);
  const n = quick().length;
  await assert.rejects(d.act("games", {}), /hourly request limit is nearly used up \(4 left\)/);
  assert.equal(quick().length, n);
  // an hour on, the allowance has reset
  d.quota!.at -= 3600001;
  assert.equal(d.quotaLeft(), null);
  assert.equal(d.status().quota_note, undefined);
});

test("DGS invitations: opened on the website too (all folders), with our colour, handicap and komi", async () => {
  const inv = { id: 501, type: "INVITATION", game_status: "INVITED", user_from: { handle: "bob" }, text: "hi",
                game_settings: { size: 19, rated: 1, handicap: 0, komi: 6.5, calc_color: "white", calc_handicap: 3, calc_komi: 0.5,
                                 time_limit: "F: 30d + 1d" } };
  const { f, quick } = quickServer((q) => q.get("obj") === "message" ? { list_result: [inv] } : { list_result: [] });
  const hub = new Hub(f.platform);
  const d = new DGS(hub);
  hub.adapters.set("dgs", d);
  const page = fakeClient();
  await hub.connect(page);
  assert.equal(await d.login(), true);
  await d.refreshOverview();
  assert.equal(quick().find((q) => q.get("obj") === "message")!.get("filter_folders"), "0");
  const card = page.got.find((m) => m.ev === "invite");
  assert.equal(card.challenge_id, 501);
  assert.equal(card.text, `19x19, rated, you play White, 3 stones, komi 0.5, F: 30d + 1d, "hi"`);
  assert.equal(inviteText({ game_settings: { size: 9, rated: 0, calc_color: "fairkomi", calc_komi: "", komi: 6.5 } }),
               "9x9, free, fair komi: bid on the DGS website");
  assert.equal(inviteText({ game_settings: { size: 13, rated: 0, handicap: 2, komi: 0.5 } }), "13x13, free, 2 stones, komi 0.5");
});

test("DGS player card: user info and recent games in two requests; an unknown name in words", async () => {
  const [u, fin, want] = fx.player_card[0];
  const { f, quick } = quickServer((q) => {
    if (q.get("obj") === "user") return q.get("user") === "nobody" ? { error: "unknown_user", error_msg: "x" } : u;
    if (q.get("view") === "finished") return { list_result: fin };
    return { error: "unknown" };
  });
  const d = new DGS(new Hub(f.platform));
  assert.equal(await d.login(), true);
  assert.deepEqual(await d.act("player_info", { server: "dgs", name: "chris" }), want);
  const qs1 = quick();
  assert.equal(qs1.length, 2);
  assert.equal(qs1[0].get("user"), "chris");
  assert.deepEqual([qs1[1].get("uid"), qs1[1].get("view")], ["11", "finished"]);
  await d.act("player_info", { name: "x", player_id: 11 });
  assert.equal(quick()[2].get("uid"), "11");                        // an id when the page has one
  await assert.rejects(d.act("player_info", { name: "nobody" }), (e: any) => e.message === "There's no DGS player by that name");
  await assert.rejects(d.act("player_info", {}), /Which DGS player/);
});

test("DGS game notes (view only), and finished games for the history", async () => {
  const { f, quick } = quickServer((q) => {
    if (q.get("cmd") === "get_notes") return { hidden: 0, notes: "watch the corner\nladder works" };
    if (q.get("view") === "finished") return { list_result: fx.finished_rows[0].map((g: any) => ({ ...g, my_id: 11 })) };
    if (q.get("cmd") === "info") return { ...INFO, notes: "watch the co" };
    return { list_result: [] };
  });
  const d = new DGS(new Hub(f.platform));
  assert.equal(await d.login(), true);
  assert.deepEqual(await d.act("game_notes", { game_id: "77" }),
                   { notes: "watch the corner\nladder works", hidden: false, url: "https://www.dragongoserver.net/game.php?gid=77" });
  assert.equal((await d.act("open", { game_id: 77 })).notes_start, "watch the co");
  assert.equal(quick().find((q) => q.get("cmd") === "info")!.get("with"), "user_id,notes");
  const h = await d.history();
  assert.deepEqual(h, fx.finished_rows[2]);
  await d.history();                                               // kept a minute: no second request
  assert.equal(quick().filter((q) => q.get("view") === "finished").length, 1);
  const snap = await d.historyGame(90);
  assert.equal(snap.server, "dgs");
});
