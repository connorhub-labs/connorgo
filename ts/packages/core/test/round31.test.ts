/** Round 31: a "Your move" chip for another live game; PlayOK's Rematch status follows the seats; a finished game's end
 *  time stays when it's saved again; final clocks (the loser on time at 0:00) and byo-yomi periods left. */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { PlayOK } from "../src/playok";
import { StorageGameLog } from "../src/gamelog";
import { Clock } from "../src/tygem_play";
import { fakePlatform, fakeClient, until } from "./fake";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => { for (const s of stops.splice(0)) await s().catch(() => {}); });
const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "gobana", "static", "index.html")).find((p) => existsSync(p))!, "utf8");

test("the page: 'Your move on PlayOK vs X · Open' for a game other than the one on screen, once a minute, opening it", () => {
  const p = page();
  assert.ok(p.includes('<button id="turnchip" type="button" hidden></button>'));
  assert.ok(p.includes("const chip=!document.hidden&&S.game&&!S.game.archived;\n    if(chip) turnChip(k,g);") ||
    p.includes("const chip=!document.hidden&&S.game&&!S.game.archived;\r\n    if(chip) turnChip(k,g);"), "only with another game on screen");
  assert.ok(p.includes("if(!TURN.ready.has(k)||viewing) continue;"), "not for the game on screen");
  assert.ok(p.includes('trT("Your move on {0} vs {1}",LABEL[k]||k,opp)'));
  assert.ok(p.includes("if(t-(TURN.chipAt.get(key)||0)<60000) return;"), "rate-limited per game");
  assert.ok(p.includes("c.onclick=()=>{ c.hidden=true; openGame(k,g.id); };"));
  assert.ok(p.includes('c.className=corr?"quiet":"";'), "quieter for correspondence games");
});

test("the page: a clock that ran out shows 0:00; byo-yomi shows the periods left ('0:17 ×3')", () => {
  const p = page();
  assert.ok(p.includes("if(t.out) return [fmt(0),true];"));
  assert.ok(p.includes(": inByo ? `${fmt(main)} ×${periods+1}`"));
  assert.ok(p.includes("if(!inByo && !t.bank && !t.moves_left && pt && periods>0 && main<=0) roll();"));
});

test("Tygem clocks: frozen at the game's end; the loser on time at 0:00, not back at the turn's start", () => {
  const c = new Clock(60, 20, 3);
  c.start = Date.now() / 1000 - 30;                                  // 30 s into the 60 s main time
  c.freeze();
  const [left, periods, out] = c.left();
  assert.ok(left > 29 && left <= 30.5 && periods === 3 && !out, "the time as it stood");
  const l = new Clock(60, 20, 3);
  l.start = Date.now() / 1000 - 5;                                   // the server says time before our clock does
  l.freeze(true);
  assert.deepEqual(l.left(), [0, 0, true, true]);
  const free = new Clock(0, 0, 0);
  free.freeze(true);
  assert.equal(free.final, null, "no time limit: nothing to show");
});

test("game logs: a finished game saved again later keeps the time it ended", async () => {
  const f = fakePlatform([]);
  let now = new Date("2026-12-05T03:30:00");
  const g = await StorageGameLog.open(f.platform.storage, f.platform.log, () => now);
  const game = (phase: string, extra: Record<string, unknown> = {}) => ({ ev: "game", server: "playok",
    game: { server: "playok", id: "192-tpklk7", phase, me: "black", black: { name: "me" }, white: { name: "bob" }, moves: [],
            winner: phase === "finished" ? "white" : null, outcome: phase === "finished" ? "W+Resign" : "", ...extra } });
  g.onBroadcast(game("play"));
  now = new Date("2026-12-05T03:36:30");
  g.onBroadcast(game("finished"));
  now = new Date("2026-12-05T03:39:25");
  g.onBroadcast(game("finished", { finish_note: "Rematch didn't start", rematch: "failed" }));
  g.onBroadcast({ ev: "phase", server: "playok", game_id: "192-tpklk7", phase: "finished" });
  const rows = await g.history();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ended, "2026-12-05 03:36:30");
});

async function atTable() {
  const f = fakePlatform([(r) => r.url.endsWith("/en/go/") ? { text: "<script>window.ge = 1;\nwindow.ap = 2;</script>" }
    : r.url.includes("login.phtml?js=1") ? { text: '{ "ksession": "s3ss" }' } : undefined]);
  const hub = new Hub(f.platform);
  hub.gamelog = await StorageGameLog.open(f.platform.storage, f.platform.log);
  await hub.store.saveCred("playok", "aoeui1", "secret");
  const a = new PlayOK(hub);
  a.openWaitMs = 300; a.startGapMs = 0; a.reinviteGapS = 0;
  hub.adapters.set("playok", a);
  const pg = fakeClient();
  hub.clients.add(pg);
  await a.start();
  stops.push(() => a.stop());
  await until(() => f.sockets.length === 1 && a.connected);
  const ws = f.sockets[0];
  ws.push({ i: [18, 0, 0], s: ["aoeui1", "en", "", "go"] });
  await until(() => a.status().signed_in === true);
  const opening = a.act("create_seek", { size: 9, main_time: 900, byo_minutes: 5, rated: false });
  await until(() => ws.sent.some((m: any) => m.i[0] === 71));
  ws.push({ i: [73, 113, 0, 0, 0], s: ["15+5m, 9, x", "", ""] });
  await opening;
  ws.push({ i: [88, 113, 4, 4, 0] });
  await until(() => a.my?.seat === 0);
  ws.push({ i: [70, 113, 0, 1, 1], s: ["15+5m, 9, x", "aoeui1", "guest_x"] });
  ws.push({ i: [88, 113, 12, 9, 0] });
  await until(() => a.my?.started === true);
  ws.push({ i: [92, 113, (2 * 19 + 2) << 2] });
  ws.push({ i: [90, 113, 2, -1, 1, 0] });
  ws.push({ i: [88, 113, 4, 8, 0] });                                // over; both still seated, start wanted
  ws.push({ i: [95, 113], s: ["go", "(;GM[1]SZ[9]KM[5.5]RE[W+5.5];B[cc])"] });
  await until(() => a.normMine().phase === "finished" && a.normMine().outcome === "W+5.5");
  return { a, ws, pg };
}

test("PlayOK: the Rematch status follows the seats — PlayOK frees the opponent's seat, then they sit and it waits for start", async () => {
  const { a, ws, pg } = await atTable();
  await a.act("rematch", { game_id: a.normMine().id });
  assert.match(a.normMine().finish_note, /Your opponent must press start too/);
  ws.push({ i: [88, 113, 12, 4, 0] });                               // their seat freed: the table waits for an opponent
  await until(() => /Waiting for your opponent to sit down again/.test(a.normMine().finish_note));
  ws.push({ i: [88, 113, 12, 8, 0] });                               // they sat down: it waits for start again
  await until(() => /Your opponent must press start too/.test(a.normMine().finish_note));
  ws.push({ i: [70, 113, 0, 1, 1], s: ["15+5m, 9, x", "aoeui1", ""] });       // the table list: their seat is empty
  await until(() => pg.got.some((e: any) => e.ev === "game" && /sit down again/.test(e.game.finish_note ?? "")));
  assert.equal(a.normMine().white.name, "guest_x", "the finished game keeps its players' names");
});
