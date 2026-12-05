/** Round 20: Little Golem — no "Clock paused" (it has move deadlines, and vacation in its own words), a resignation
 *  names the winner (W+Resign / B+Resign), a wrong login is said as such and not retried, and the sign-in token is
 *  kept on the device so the password isn't sent on every start. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { LittleGolem, lgMove, lgPoint } from "../src/littlegolem";
import { savedSecrets } from "../src/report";
import { login as apiLogin } from "../src/api";
import { FILE_RE } from "../src/copy";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fakePlatform } from "./fake";

const P = (plid: number, name: string) => ({ player: { plid, real_name: name, country: "" }, rating: 1500 });
const GAME = (moves: string[], extra = {}) => ({
  gid: 2574600, gtid: "go19", variant: "GO9", players: [P(178302, "aoeui1"), P(178303, "xenograph")], status: 0, results: [0, 0],
  onmove: moves.length % 2 ? 178303 : 178302, expire_time: Date.UTC(2026, 11, 15, 2, 8),
  moves: [{ nmove: 0, plid: 1, jmove: "6.5|0", dmove: "" }, ...moves.map((j, i) => ({ nmove: i + 1, plid: i % 2 ? 178303 : 178302, jmove: j, dmove: "" }))],
  ...extra,
});
const NO_ROWS = JSON.stringify({ name: "fault", id: "x", message: "sql: no rows in result set", temporary: false, timeout: false, fault: true });

/** A Little Golem with scripted answers; `login` decides what /admin/loginPassword says. */
function lg(opts: { login?: (n: number) => { status?: number; text: string }; game?: () => any; vacation?: number } = {}) {
  let logins = 0;
  let game = opts.game ?? (() => GAME([]));
  const tokens = new Set(["t1"]);            // tokens Little Golem takes
  const issue = { token: "t1" };             // the token a password sign-in gives
  const f = fakePlatform([(r) => {
    if (r.url.endsWith("/admin/loginPassword")) {
      logins++;
      return opts.login ? opts.login(logins) : { text: JSON.stringify({ token: issue.token, vacation: opts.vacation ?? 0, player: { plid: 178302, real_name: "aoeui1", country: "cz" } }) };
    }
    const tok = String(r.headers?.Authorization ?? "").replace("Bearer ", "");
    if (!tokens.has(tok)) return { status: 401, text: "{}" };
    if (r.url.endsWith("/games/mygames")) return { text: JSON.stringify({ onmove: [game()], waiting: [], recent: [] }) };
    if (r.url.includes("/games/gamedetail/")) return { text: JSON.stringify(game()) };
    if (r.url.endsWith("/invitations")) return { text: "[]" };
    if (r.url.endsWith("/games/sendmove")) {
      const body = JSON.parse(r.body!);
      const g0 = game();
      const g1 = GAME([...g0.moves.slice(1).map((m: any) => m.jmove), body.jmove]);   // (results still [0, 0], status 0)
      game = () => g1;
      return { text: JSON.stringify(g1) };
    }
    return { status: 404, text: "" };
  }]);
  const hub = new Hub(f.platform);
  return { f, hub, tokens, issue, logins: () => logins, make: () => { const a = new LittleGolem(hub, "https://api.test"); a.pause = async () => {}; hub.adapters.set("littlegolem", a); return a; } };
}

test("Little Golem: no 'Clock paused' — the move deadline is the clock text; the login's vacation is days left, not a pause", async () => {
  const t = lg();
  await t.hub.store.saveCred("littlegolem", "me@example.com", "pw");
  const a = t.make();
  await a.refresh();
  const g = await a.act("open", { game_id: "2574600" });
  assert.equal(g.clock.paused, false);
  assert.equal(g.clock.pause_text, undefined);
  assert.equal(g.clock.black.text, "move by 2026-12-15 02:08 UTC", "the turn deadline, which the page shows (and doesn't count down)");
  // round 22, live: the test account's login reply has vacation: 5 with a normal 10-day deadline and nothing on the
  // website — the vacation days left. Not paused; our own card says how many days are left.
  const v = lg({ vacation: 5 });
  await v.hub.store.saveCred("littlegolem", "me@example.com", "pw");
  const b = v.make();
  await b.refresh();
  const gv = await b.act("open", { game_id: "2574600" });
  assert.equal(gv.clock.paused, false);
  assert.equal(gv.clock.pause_text, undefined);
  const card = await b.act("player_info", { name: "aoeui1" });
  assert.equal(card.vacation_days_left, 5);
  assert.equal(card.about, undefined);
  // kept with the token: still known after a restart that reuses it
  const c = v.make();
  await c.refresh();
  assert.equal((await c.act("player_info", { name: "aoeui1" })).vacation_days_left, 5);
});

test("Little Golem: Resign is greyed out on the opponent's turn, with Little Golem's reason; the page draws it that way", async () => {
  const t = lg({ game: () => GAME(["ee"]) });                      // their move (we're Black)
  await t.hub.store.saveCred("littlegolem", "me@example.com", "pw");
  const a = t.make();
  await a.refresh();
  const g = await a.act("open", { game_id: "2574600" });
  assert.equal(g.caps.resign_my_turn, "Little Golem only lets you resign on your turn");
  const file = [4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!;
  const page = readFileSync(file, "utf8");
  assert.ok(page.includes('caps.resign_my_turn && !myTurn(g) ? `<button class="b quiet" id="a-res" style="grid-column:1/-1" disabled title="${esc(tr(String(caps.resign_my_turn)))}">'));
  assert.ok(page.includes('if(d.vacation_days_left!=null) facts.push('));
});

test("the page: a clock paused with its own reason shows that reason, not 'Either player can resume it'", async () => {
  // (run from the sources or from the compiled tests: the page is 4 or 5 folders up)
  const file = [4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!;
  const page = readFileSync(file, "utf8");
  assert.ok(page.includes("(g.clock&&g.clock.paused&&g.clock.pause_text) ? `<b>${esc(tr(g.clock.pause_text))}</b>`"));
});

test("Little Golem: after our resign the result names the winner (W+Resign), even before Little Golem marks it finished", async () => {
  const t = lg({ game: () => GAME(["ee", "gc"]) });               // our move (Black): E5, their G3
  await t.hub.store.saveCred("littlegolem", "me@example.com", "pw");
  const a = t.make();
  await a.refresh();
  await a.act("open", { game_id: "2574600" });
  assert.deepEqual(a.norm(2574600).moves, [[4, 4], [6, 6]], "their G3 is x 6, y 6 from the top-left");
  assert.equal(a.overview.length, 1);
  await a.act("resign", { game_id: "2574600" });
  const g = a.norm(2574600);
  assert.deepEqual([g.phase, g.winner, g.outcome, g.clock.to_move], ["finished", "white", "W+Resign", null]);
  assert.deepEqual(a.overview, [], "off Home");
});

test("Little Golem notation: columns a… without skipping, rows from the bottom; ConnorGo's G3 (x 6, y 6 on 9×9) is 'gc'", () => {
  assert.equal(lgMove(6, 6, 9), "gc");
  assert.deepEqual(lgPoint("gc", 9), [6, 6]);
  assert.equal(lgMove(8, 0, 9), "ii", "the ninth column is 'i' to Little Golem (ConnorGo shows it as J)");
  assert.deepEqual(lgPoint("ii", 9), [8, 0]);
  assert.equal(lgMove(18, 18, 19), "sa");
});

test("Little Golem: a wrong email or password ('sql: no rows in result set') is said as such and not tried again until the login changes", async () => {
  const t = lg({ login: (n) => n <= 1 ? { status: 500, text: NO_ROWS } : { text: JSON.stringify({ token: "t1", player: { plid: 178302, real_name: "aoeui1" } }) } });
  await t.hub.store.saveCred("littlegolem", "me@example.com", "wrong");
  const a = t.make();
  await assert.rejects(a.call("GET", "/games/mygames"), /didn't accept the email or password/);
  assert.equal(t.logins(), 1, "no retries of a refused login");
  assert.match(a.status().error, /didn't accept the email or password/);
  assert.doesNotMatch(a.status().error, /limiting/);
  await a.refresh();
  await a.refresh();
  assert.equal(t.logins(), 1, "the minute loop doesn't try it again either");
  // the login is changed (Me → Manage logins): signs in again at once
  await apiLogin(t.hub, { server: "littlegolem", username: "me@example.com", password: "right" });
  assert.equal(t.logins(), 2);
  assert.equal(a.status().signed_in, true);
});

test("Little Golem: the sign-in token is kept on the device and reused on the next start; a lapsed one falls back to the password", async () => {
  const t = lg();
  await t.hub.store.saveCred("littlegolem", "me@example.com", "pw");
  const a = t.make();
  await a.refresh();
  assert.equal(t.logins(), 1);
  const kept = await t.hub.store.readSession("littlegolem");
  assert.equal(kept?.token, "t1");
  assert.equal(kept?.email, "me@example.com");
  await t.hub.store.writeSession("littlegolem", { ...kept, token: "lg-token-0123" });
  assert.ok((await savedSecrets(t.hub)).includes("lg-token-0123"), "problem reports scrub a kept token");
  await t.hub.store.writeSession("littlegolem", kept!);
  // a new start: no password sign-in
  const b = t.make();
  await b.refresh();
  assert.equal(t.logins(), 1, "the kept token is used");
  assert.deepEqual(b.status().user, { id: 178302, username: "aoeui1", rank: "" });
  assert.equal(b.overview.length, 1, "and the games load with it");
  // Little Golem stops taking it: one password sign-in, and the new token is kept
  t.tokens.clear(); t.tokens.add("t2"); t.issue.token = "t2";
  const c = t.make();
  await c.refresh();
  assert.equal(t.logins(), 2, "one password sign-in after the kept token lapsed");
  assert.equal(c.status().signed_in, true);
  assert.equal((await t.hub.store.readSession("littlegolem"))?.token, "t2");
  // a kept token from another account isn't used for this login
  await t.hub.store.writeSession("littlegolem", { email: "other@example.com", token: "t2", plid: 1, name: "other" });
  const d = t.make();
  await d.refresh();
  assert.equal(t.logins(), 3);
  assert.equal(d.status().user?.username, "aoeui1");
});

test("Copy to another device leaves the kept token behind; saving a login drops it", async () => {
  assert.ok(FILE_RE.test("logins/littlegolem.cred"));
  assert.ok(!FILE_RE.test("logins/littlegolem.session.json"));
  const t = lg();
  await t.hub.store.writeSession("littlegolem", { email: "me@example.com", token: "t1" });
  await apiLogin(t.hub, { server: "littlegolem", username: "me@example.com", password: "new" });
  assert.equal(await t.hub.store.readSession("littlegolem"), null);
});
