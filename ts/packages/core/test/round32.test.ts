/** Round 32: watching on Tygem and Yike. Frames captured from Tygem's Championship room server (guest session,
 *  2026-12-05): its room list holds every room — finished games and "[사전승부예측]" result-prediction rooms with a
 *  placeholder board, as well as games being played; a watched room's clocks come in TIME packets every second. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { Tygem, parseMatch, tygemPrediction } from "../src/tygem";
import { Yike } from "../src/yike";
import { cat, hex, unhex } from "../src/bytes";
import { fakePlatform, fakeClient, until } from "./fake";

/** a packet as it comes off the wire: length, version, command, body */
const pkt = (cmd: number, body: string) => { const b = unhex(body); return cat(Uint8Array.from([(b.length + 4) >> 8, (b.length + 4) & 255, 19, cmd]), b); };
// captured bodies
const JOIN_107 = "006b0101b9dab9ceb1d4000000000000000000235061726b4d4b000000000000000000060034040000ff00000000000a13000038393030303939303630303631322f36000000000100006339090000ff0000010000001776000000040000000000000000000000000000000000";
const PREDICTION_NOTICE_107 = "006b0b01bfeebfb5c0da3233000000000000001a48654970323300000000000000001e005bbbe7c0fcbdc2bacebfb9c3f85dbfc0b4c3c0c720c3dfc3b520b4ebb1b90000";
const PLACEHOLDER_MOVES_107 = ["006b06030000000000010002", "006b85ef0000000000020003", "006b04620000000000030004"];
const MATCH_107 = "006b8041d6dcd7d3dec400000000000000000021b9dab9ceb1d400000000000000000023003c0a0000000100010000000643cd9a0062c221010001005a686f755a695969000000025061726b4d4b000000000000000000006b13bf1f010000130000ffff0000000000000000";
const JOIN_10 = "000a0103c2c0c1a2d1d4000000000000000000204c764c6959000000000000020000004b02f6000000ff00000000000013000000";
const MOVE_10 = "000a85cf0b00000000ac00ad";
const TIME_10 = ["000a00010003068000140040", "000a010100100040000a0680"];   // white thinking at 6:03; later black at 0:16

const row = (room: number, type: number, status: number, comment: string, rank = 30) => ({ room, mode: 0, setup: 0, type, dolcolor: 65,
  watchers: 0, hidden: 0, channel: 255, notify: 128, white_id: "w", white_rank: rank, white_nick: `W${room}`, black_id: "b", black_rank: rank,
  black_nick: `B${room}`, status, board: 19, comment });
const LIST = [row(107, 4, 1, "12/6", 35), row(58, 4, 2, "12/5 (1)", 35), row(21, 4, 1, "英超 12-05 23:00 曼联 vs 考文垂 [PBT]", 35),
  row(18, 4, 4, "1R 고려아연 vs. 원익 4국 12/5", 34), row(9, 0, 4, "[12/5 15:00]", 34), row(10, 0, 3, "[12/5 21:00]", 32)];

function watcher() {
  const hub = new Hub(fakePlatform([]).platform);
  const t = new Tygem(hub);
  const sent: Uint8Array[] = [];
  t.ws = { send() {}, sendBinary: (b: Uint8Array) => sent.push(b), close() {}, onMessage() {}, onClose() {} } as any;
  t.connected = true;
  t.list = LIST.map((g) => ({ ...g }));
  t.loadWaitMs = 60;
  const page = fakeClient();
  hub.clients.add(page);
  const feed = async (cmd: number, body: string) => { const d = pkt(cmd, body); await t.onPacket(d[3], d); };
  return { t, sent, page, feed };
}

test("Tygem's list: prediction rooms are left out, finished games are marked and listed after the live ones", async () => {
  assert.deepEqual(LIST.map(tygemPrediction), [true, true, true, false, false, false]);
  const { t } = watcher();
  (t as any).freshList = async () => t.list.map((g) => [t, g]);
  const r = await t.watchlist({});
  assert.deepEqual(r.games.map((g: any) => [g.id, Boolean(g.finished)]), [[10, false], [18, true], [9, true]]);
});

test("Tygem: a prediction room isn't opened as a game (from the list, or by what the room says)", async () => {
  const { t, sent, feed } = watcher();
  await assert.rejects(t.open(107), /result-prediction room, not a game/);
  assert.equal(sent.length, 0, "not even joined");
  t.list = [];                                                       // (not in the list: the room's notice says it)
  const opening = t.open(107);
  await until(() => sent.length === 1);
  await feed(57, JOIN_107);
  await feed(131, PREDICTION_NOTICE_107);
  for (const m of PLACEHOLDER_MOVES_107) await feed(124, m);
  await assert.rejects(opening, /result-prediction room, not a game/);
  assert.equal(sent[1][3], 61, "and left again (UNJOIN)");
  assert.equal(t.games.has(107), false);
});

test("Tygem: a room that sends no game says so instead of an empty board", async () => {
  const { t, sent, feed } = watcher();
  t.list = [];
  const opening = t.open(93);
  await until(() => sent.length === 1);
  await feed(57, "005d01" + "00".repeat(40));
  await assert.rejects(opening, /Tygem sent nothing for that game/);
});

test("Tygem: a watched game gets its moves and its clocks (TIME packets)", async () => {
  const { t, sent, page, feed } = watcher();
  const opening = t.open(10);
  await until(() => sent.length === 1);
  await feed(57, JOIN_10);
  await feed(113, MATCH_107.replace(/^006b/, "000a"));
  await feed(124, MOVE_10);
  const g = await opening;
  assert.equal(g.moves.length, 1);
  assert.equal(g.clock.white.text, "—", "no clock before the room sends one");
  await feed(124, "000a04e90c00000000ad00ae");                       // a live move
  assert.ok(page.got.some((e: any) => e.ev === "move" && e.game_id === 10));
  page.got.length = 0;
  await feed(125, TIME_10[0]);
  const ev = page.got.find((e: any) => e.ev === "clock");
  assert.ok(ev, "the clocks go to the page");
  const m = parseMatch(pkt(113, MATCH_107));
  assert.equal(ev.clock.white.main, 6 * 60 + 3);
  assert.equal(ev.clock.black.main, 20);
  assert.equal(ev.clock.white.period_time, m.sec);
  assert.equal(ev.clock.last_move, 1, "the page counts down the player to move");
  page.got.length = 0;
  await feed(125, TIME_10[1]);
  assert.equal(page.got.filter((e: any) => e.ev === "clock").length, 0, "at most every few seconds");
  assert.equal(t.clock(10).black.main, 16, "but kept");
  assert.equal(hex(sent[0]).slice(6, 8), "38", "joined with JOIN_REQ");
});

test("Tygem: a finished room whose result never comes reads as finished, not as being played", async () => {
  const { t, sent, feed } = watcher();
  const opening = t.open(18);
  await until(() => sent.length === 1);
  await feed(57, "001201" + "00".repeat(40));
  const line = (s: string) => "0012" + "00".repeat(10) + hex(new TextEncoder().encode(s + "\n")) + "00";
  await feed(104, line("STO 0 2 1 15 3"));
  await feed(104, line("STO 0 3 2 3 3"));
  const g = await opening;
  assert.deepEqual([g.moves.length, g.phase], [2, "finished"]);
});

test("Yike: a game its list still calls live is checked against the game itself (move count, finished)", async () => {
  const f = fakePlatform([
    (r) => r.url.includes("/v2/golive/list") ? { text: JSON.stringify({ Status: 1200, Result: { since: 0, list: r.url.includes("p=1")
      ? [{ Id: 199696, Status: 2, HandsCount: 86, GameName: "Cup", BlackName: "A", WhiteName: "B" },
         { Id: 5, Status: 2, HandsCount: 40, GameName: "Live one", BlackName: "C", WhiteName: "D" }] : [] } }) } : undefined,
    (r) => r.url.includes("/v2/golive/dtl/") && r.url.includes("id=199696")
      ? { text: JSON.stringify({ Status: 1200, Result: { live: { Status: 3, GameName: "Cup", GameResult: "白中盘胜",
          Content: "(;SZ[19]RE[W+R]" + ";B[pd];W[dd]".repeat(5) + ")" } } }) } : undefined,
    (r) => r.url.includes("/v2/golive/dtl/") && r.url.includes("id=5")
      ? { text: JSON.stringify({ Status: 1200, Result: { live: { Status: 2, GameName: "Live one", Content: "(;SZ[19]" + ";B[pd];W[dd]".repeat(21) + ")" } } }) } : undefined,
  ]);
  const y = new Yike(new Hub(f.platform));
  const r = await y.watchlist({});
  assert.deepEqual(r.games.map((g: any) => [g.id, g.moves, g.finished]), [["5", 42, false]]);
  assert.deepEqual(r.recent.map((g: any) => [g.id, g.moves, g.finished]), [["199696", 10, true]]);
  assert.equal(r.total, 1);
});
