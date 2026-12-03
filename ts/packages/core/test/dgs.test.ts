process.env.TZ = "America/Los_Angeles";     // the fixtures were made in this zone
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { DGS, dgsComments, dgsError, parseSgf, rk, dgsRank, untable, parseAllGames, pickStats } from "../src/dgs";
import { fakePlatform, fakeClient, until } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "dgs.json"), "utf8"));

test("DGS helpers match Python", () => {
  assert.deepEqual(parseSgf(fx.parse_sgf[0]), fx.parse_sgf[1]);
  for (const [i, o] of fx.rk) assert.equal(rk(i), o);
  for (const [i, o] of fx.dgs_rank) assert.equal(dgsRank(i), o, i);
  assert.deepEqual(untable(structuredClone(fx.untable[0])), fx.untable[1]);
  assert.deepEqual(parseAllGames(fx.all_games[0]), fx.all_games[1]);
  assert.deepEqual(pickStats(fx.pick_stats[0], { extra: [] }), fx.pick_stats[1]);
});

test("DGS games look exactly like the Python version's", () => {
  const f = fakePlatform([]);
  const d = new DGS(new Hub(f.platform));
  for (const [k, g] of Object.entries<any>(fx.games)) d.games.set(Number(k), g);
  const py = (g: any) => { const { caps, chat, undo, setup_handicap, can_cancel, pending_msg, ...rest } = g; return rest; };   // TS-only fields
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
    (r) => r.url.includes("login.php") ? (r.url.includes("passwd=pw") ? { setCookies: ["cookie_handle=chris; path=/"], text: "#OK" }
                                                                     : { text: "#Error: wrong_password" }) : undefined,
    (r) => {
      if (!r.url.includes("quick_do.php")) return undefined;
      if (!(r.headers?.Cookie || "").includes("cookie_handle=chris")) return { text: JSON.stringify({ error: "not_logged_in" }) };
      const q = new URL(r.url).searchParams;
      if (q.get("obj") === "game" && q.get("cmd") === "list")
        return { text: JSON.stringify({ list_header: ["id", "size", "my_id", "move_uid", "status", "move_count", "black_user.id",
          "black_user.handle", "white_user.id", "white_user.handle", "white_user.rating"],
          list_result: [[77, 9, 11, 11, "PLAY", 2, 11, "chris", 12, "bob", "4k (+3%)"]], list_totals: "1" }) };
      if (q.get("cmd") === "info") return { text: JSON.stringify(INFO) };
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
    await hub.handle(page, { id: 3, op: "create_seek", server: "dgs" });
    assert.match(page.got.find((m) => m.re === 3).error, /doesn't let apps post new game offers/);
  } finally {
    await dgs.stop();
  }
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
});
