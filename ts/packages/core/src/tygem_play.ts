/**
 * Playing people on Tygem (room-server protocol). Port of tygem_play.py; see its docstring for the message flow:
 * player lists (WHO), challenges (INVITE), the host's room (CREATE / JOIN), settings (MATCH_REQ / MATCH_RSP / MATCH_IND),
 * moves (MOVE_EX / MOVE / PASS), clocks (TIME), resigning (LOSE / DONE) and counting (STORE_INFO / USER_IND / DONE).
 * Tygem allows one session per account: while this one is on, the Tygem app can't sign in with the same account.
 */
import type { WebSocketConn } from "./platform";
import type { Hub } from "./hub";
import { cat, hex, utf8 } from "./bytes";
import { addCrc, be, loginBody, PacketSplitter, parseMatch, pongValue, RESULTS, textSc, tygemRank, tygemText, u16, u32, u32le } from "./tygem";
import { Board } from "./tygem_ai";
import { Deferred, errText, Mutex, sleep, withTimeout, type Json } from "./util";

export const PLAY_URL = "ws://ga-ph1bmfwk-intl.tencentcloudga024.cn:12420";   // Global (tygem.ts SERVERS[3]; was 101.33.79.65)
const P = { PING: 77, PONG: 78, LOGIN_REQ: 165, LOGIN_RSP: 152, SINFO: 88, WHO_REQ: 20, WHO_RSP: 21, WHO_EVENT: 22,
  USER_WHO_REQ: 29, USER_WHO_RSP: 30, INVITE_REQ: 67, INVITE_RSP: 68, CREATE_REQ: 54, CREATE_RSP: 55, JOIN_REQ: 56,
  JOIN_RSP: 57, UNJOIN_REQ: 61, MATCH_REQ: 69, MATCH_RSP: 70, MATCH_IND: 113, MOVE: 104, MOVE_EX: 124, PASS: 105,
  DEAD_REQ: 106, DEAD_RSP: 107, LOSE: 112, DONE: 114, TIME: 125, USER_IND: 123, STORE_INFO: 131, USERINFO_REQ: 145, USERINFO_RSP: 146,
  TALK_GAME: 97, SERVER_NOTIFY: 27, LOGIN_KEY: 153, CREATE_INTEGRAL: 71, COUNTING_REQ: 246, COUNTING_RSP: 247,
  BLOCK_IND: 129, JOIN_INFO: 32, GAMES_REQ: 17, JOIN_INTEGRAL: 58, IMMEDIATE_IND: 220 };
// The Tygem client also sends these, which Gobana leaves out on purpose (client-only; research/TYGEM.md):
// 217 PK_DB_NOTIFY_IND (sign-in: AUTOMATCH_SETUP and USERNUMBER, auto-match options and event counts), 83
// PK_SERVER_INFO_REQ (the server list for its server picker), 149 PK_GET_FRIENDLIST_REQ (its friends list), 198
// PK_GET_NEGITYPE_REQ (the host's settings dialog asks which game-money stakes the two players may bet, to fill its
// stake box; Gobana offers no stakes).
// cmd 58 is PK_GAME_JOIN_INTEGRAL. With working servers ("integral" mode) the Tygem client doesn't send its JOIN_REQ
// straight to the room's server: it sends the same body (lobby room number, bok, master key, password) as 58 to the
// main server, and when the main server sends the 58 back it sends that body on as JOIN_REQ (56), which goes to the
// room's working server. CREATE_REQ goes the same way as 71 (Gobana's CREATE_REQ to the main server works as is).
/** Rooms numbered 5000 and up live on a "working" server of the room server: room n is room n % 5000 on worker
 *  floor(n / 5000). The room server tells us the workers (PK_SERVER_NOTIFY_IND, type WORKINGINFO). */
const MODE_GAMEROOMNO = 5000;
const WORKINGINFO = 11;
/** packets whose body starts with the room number */
const ROOM_CMDS = new Set([56, 57, 61, 69, 70, 97, 101, 102, 103, 104, 105, 106, 107, 112, 113, 114, 123, 124, 125, 129, 131, 246, 247]);
/** where the room number sits in the body: first, except the settings packets (after both players' ids) */
const roomAt = (cmd: number) => (cmd === 69 || cmd === 70 ? 32 : 0);

/** A second connection to one working server, for rooms on it. Signs in with the room server's login key. */
class WorkerLink {
  ws: WebSocketConn | null = null;
  key = 0;
  ready: Deferred<void> | null = null;
  private pending: [number, Uint8Array][] = [];
  constructor(private s: PlaySession, public idx: number, public url: string) {}

  async start() {
    if (this.ready) return this.ready.promise;
    this.ready = new Deferred<void>();
    const ready = this.ready;
    try {
      const ws = await withTimeout(this.s.platformWs(this.url), 10000, "Tygem's game server didn't answer");
      this.ws = ws;
      const split = new PacketSplitter();
      let queue: Promise<void> = Promise.resolve();
      ws.onMessage(() => ws.close());
      ws.onClose(() => { this.ws = null; this.ready = null; ready.reject(new Error("Tygem's game server closed the connection")); this.s.linkClosed(this); });
      if (!ws.onBinary || !ws.sendBinary) throw new Error("this device can't send binary WebSocket messages");
      ws.onBinary((data) => {
        for (const pk of split.push(data)) queue = queue.then(() => this.onPacket(pk).catch((e) => this.s.log(`Tygem worker ${this.idx} packet ${pk[3]}: ${errText(e)}`)));
      });
      // PK_LOGIN_KEY: key[4] id[15] rsvd enc[4]; the answer carries this connection's own key in enc
      this.sendRaw(P.LOGIN_KEY, cat(this.s.loginKey, pad(utf8(this.s.loginId), 15), new Uint8Array(5)));
      await withTimeout(ready.promise, 10000, "Tygem's game server didn't sign us in");
    } catch (e) { this.ws?.close(); throw e; }
  }

  sendRaw(cmd: number, body: Uint8Array) {
    if (!this.ws?.sendBinary) throw new Error("Not connected to Tygem's game server");
    this.ws.sendBinary(addCrc(cat(be([4 + body.length, 2], [19, 1], [cmd, 1]), body), this.key));
  }

  async send(cmd: number, body: Uint8Array) {
    if (this.ws && this.key) { this.sendRaw(cmd, body); return; }
    this.pending.push([cmd, body]);
    await this.start();
  }

  async onPacket(d: Uint8Array) {
    const cmd = d[3];
    this.s.o.hub.gamelog.writeActions({ server: this.s.o.name, op: "tygem_in", worker: this.idx, cmd, hex: hex(d.slice(4, 120)) });
    if (cmd === P.LOGIN_KEY) {
      this.key = u32le(d, 24);
      for (const [c, b] of this.pending.splice(0)) this.sendRaw(c, b);
      this.ready?.resolve();
      return;
    }
    if (cmd === P.PING) { this.sendRaw(P.PONG, be([pongValue(u32(d, 4)), 4])); return; }
    const at = 4 + roomAt(cmd);
    if (ROOM_CMDS.has(cmd) && d.length >= at + 2) {  // working-server room number -> the room server's
      const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
      v.setUint16(at, this.idx * MODE_GAMEROOMNO + (v.getUint16(at) % MODE_GAMEROOMNO));
    }
    await this.s.onPacket(cmd, d);
  }

  close() { this.ws?.close(); }
}
const POS_GAMEJOIN = 2;
const POS_FOR_SIZE: Record<number, number> = { 19: 1, 13: 12, 9: 10 };
const SIZE_FOR_POS: Record<number, number> = { 1: 19, 12: 13, 10: 9 };
/** The Tygem client's invitation kinds Gobana can't take (Gcn.INVITEPOS_*): 11 = an 11×11 room game; 101-104 are
 *  Tygem's separate "Go Server" games (9-line, score, omok, renju), played in another game service. */
const POS_OTHER: Record<number, string> = { 11: "an 11×11 game", 100: "a Go Server game", 101: "a 9-line Go Server game",
  102: "a Go Server score game", 103: "an omok game", 104: "a renju game" };
/** INVITE_RSP answers (Mcn): 0 = no, 1 = yes, 10 = playing, 11 = REJECT_OTHERINVITE (the Tygem app: "… is currently
 *  negotiating another game"), 12 = REJECT_SETUP (doesn't take requests). (19 = REJECT_TIMEOUT exists, but no client
 *  sends it: the Tygem client's request box running out answers 0, the same as No.) */
const RSP = { NO: 0, YES: 1, ONDAEKUK: 10, OTHERINVITE: 11, SETUP: 12 };
const LINE_SETUP: Record<number, number> = { 9: 2, 13: 8, 19: 0 };
const TIMES: Record<string, [number, number, number]> = { live: [600, 30, 3], live_fast: [300, 30, 3], blitz: [60, 20, 3], correspondence: [3600, 60, 3] };
const WIN: Record<string, number> = { black: 0, white: 1, draw: 2, black_resign: 3, white_resign: 4, black_halt: 5, white_halt: 6, black_time: 7, white_time: 8 };
/** a halted game (a player's connection dropped): Tygem's room state STOP, its 3 minutes to come back, and the
 *  number of drops in one game that loses it at once */
const STATE_STOP = 6, HALT_SECONDS = 180, HALT_DROPS = 3;
const CHILD_DAEKUK_RESTART = 240;
const CHILD_WITHDRAW_REQ = 193, CHILD_WITHDRAW_RSP = 194, CHILD_EQUAL_REQ = 195, CHILD_EQUAL_RSP = 196, CHILD_RESULT_RSP = 198;
/** What a game against a person offers on the page. */
export const TYGEM_CAPS = { undo: true, draw: true, count: true, chat: true };
const TYPE_PROCESS = 170;
const START_DEADSTONE = 1, WHITE_RESULT = 4, BLACK_RESULT = 5, SHOW_AUTOGEGA = 8;
/** The Tygem client's agree box ("Would you agree on the result?") closes after 20 s and then answers no. */
export const AGREE_SECONDS = 20;
/** The Tygem client's challenge box closes after 7 s and then answers no (the same code as tapping No). */
export const INVITE_BOX_SECONDS = 7;
/** how long Gobana lets the person answer a request to us (the requesting Tygem client keeps it 15 s) */
export const REQUEST_WAIT_S = 14;
/** how long Gobana lets the person answer a host's game settings before saying no */
export const OFFER_WAIT_S = 120;
/** the Tygem client's box for a request to count closes (as no) after this long (MB_PROGRESSTIMEOUT7) */
export const COUNT_BOX_SECONDS = 7;
/** the move a request to count may come from: 10 on 9×9, 100 on every other board (the client's SUSUN_ENABLE_GEGA_9
 *  and SUSUN_ENABLE_GEGA; 13×13 isn't special) */
export const countAskMin = (n: number) => (n === 9 ? 10 : 100);
/** PK_COUNTING_REQ: action 2 = count a game in a room (the server counts from its own record). */
const COUNT_ACTION = 2;
/** board codes in PK_COUNTING_RSP (19 × 19, index 19·x + y) */
const CB_BLACK_DEAD = 3, CB_WHITE_DEAD = 4;

/** Clock words are little-endian on the wire (the Tygem client swaps them, HTONL, before writing). */
const le32 = (v: number) => { const o = new Uint8Array(4); new DataView(o.buffer).setUint32(0, v >>> 0, true); return o; };

/** The clock this module reads (tests freeze it). Seconds. */
let clockFn = () => Date.now() / 1000;
export const setClock = (fn: () => number) => { clockFn = fn; };
const now = () => clockFn();

const pad = (b: Uint8Array | null, n: number) => { const o = new Uint8Array(n); if (b) o.set(b.slice(0, n)); return o; };
export const fmtG = (x: number) => String(Number(x.toPrecision(6)));
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
function includes(hay: Uint8Array, needle: Uint8Array): boolean {
  if (!needle.length) return true;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}
const rstripNul = (b: Uint8Array) => { let e = b.length; while (e && b[e - 1] === 0) e--; return b.slice(0, e); };

export function encTime(seconds: number, periods: number, inByo: boolean, black: boolean): number {
  const s = Math.max(0, Math.trunc(seconds));
  let w = (((Math.floor(s / 3600) & 31) << 24) | (Math.floor((s % 3600) / 60) << 16) | ((s % 60) << 8) | (periods & 255)) >>> 0;
  if (inByo) w = (w | (1 << 29)) >>> 0;
  if (black) w = (w | (1 << 30)) >>> 0;
  return w;
}

/** -> [seconds, periods, in byo-yomi, is black] */
export function decTime(w: number): [number, number, boolean, boolean] {
  const v = w & ((1 << 29) - 1);
  return [((v >> 24) & 31) * 3600 + ((v >> 16) & 255) * 60 + ((v >> 8) & 255), v & 255, Boolean(w & (1 << 29)), Boolean(w & (1 << 30))];
}

/** A player as the server names them: raw id bytes (15), grade, login nick, text code. */
export class Person {
  raw: Uint8Array;
  constructor(raw: Uint8Array, public geuk: number, public nick: string, public scode: number) { this.raw = pad(raw, 15); }
  /** id[15] geuk nick[10] rsvd sCode (the layout used by invites, passes, resigns ...) */
  block(): Uint8Array { return cat(this.raw, Uint8Array.from([this.geuk]), pad(utf8(this.nick), 10), Uint8Array.from([0, this.scode])); }
}

export function parsePerson(d: Uint8Array, p: number): [Person, string] {
  return [new Person(d.slice(p, p + 15), d[p + 15], tygemText(d.slice(p + 16, p + 26)), d[p + 27]), textSc(d.slice(p, p + 15), d[p + 27])];
}

/** One player's clock: main time, then byo-yomi periods (or Fischer / absolute). */
export class Clock {
  periods: number;
  start: number | null = null;
  readonly limited: boolean;
  constructor(public main: number, public per: number, public cnt: number, public fischer = 0) { this.periods = cnt; this.limited = main > 0 || per > 0; }

  /** [seconds left in main or the current period, periods left, out of time, in byo-yomi] */
  left(at?: number): [number, number, boolean, boolean] {
    if (this.final) return this.final;
    let used = this.start ? (at ?? now()) - this.start : 0;
    if (this.main > 0 || this.fischer) {
      if (used <= this.main) return [this.main - used, this.periods, false, false];
      used -= this.main;
      if (this.fischer || !this.per) return [0, 0, true, false];
    }
    if (!this.per) return [0, 0, true, false];
    const lost = Math.floor(used / this.per);
    if (lost >= this.periods) return [0, 0, true, true];
    return [this.per - (used - lost * this.per), this.periods - lost, false, true];
  }

  /** the clock as it stood when the game ended (or ran out): it shows that from then on, not the time at the turn's
   *  start (round 31: after a loss on time the loser's clock showed 1:00 again) */
  final: [number, number, boolean, boolean] | null = null;

  run() { this.start = now(); }

  /** The game is over: keep the clock as it stands now; out of time (`out`) shows 0:00. */
  freeze(out = false) {
    const l = this.left();
    this.start = null;
    if (!this.limited) return;                                         // (no time limit: nothing to keep)
    this.final = out || l[2] ? [0, 0, true, l[3] || Boolean(this.per)] : l;
  }

  stop(): boolean {
    if (!this.start) return true;
    const [left, periods, out, byo] = this.left();
    this.start = null;
    if (out) { this.final = [0, 0, true, byo]; return false; }
    if (byo) { this.main = 0; this.periods = periods; }
    else this.main = left + (this.fischer === 1 ? this.per : 0);
    return true;
  }

  word(black: boolean): number {
    const [left, periods, , byo] = this.left();
    return encTime(left, periods, byo, black);
  }
}

/** A working server's domain[64] from WORKINGINFO: the text up to the first 0, if it's a plain host name. */
export function workerDomain(b: Uint8Array): string {
  const end = b.indexOf(0);
  const s = String.fromCharCode(...b.slice(0, end < 0 ? b.length : end)).trim();
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,62}[A-Za-z0-9])?$/.test(s) && s.includes(".") ? s : "";
}

/** What the play session needs from the Tygem adapter. */
export interface PlayOwner {
  hub: Hub;
  name: string;
  readCred(): Promise<[string, string] | null>;
  setAccount(ok: boolean, error: string | null): void;
  seeksMsg(): Json;
  refreshOverview(): Promise<void>;
  normHuman(g: HumanGame): Json;
  notice(text: string): Promise<void>;
  /** the Global room server's address now (tygem.ts SERVERS: it follows Tygem's config.js); PLAY_URL without one */
  playUrl?(): string;
  /** it didn't answer: read Tygem's config.js again; true when the address changed */
  refreshServers?(): Promise<boolean>;
}

/** Tygem's handicap points (the Tygem client's own table for 19×19: 2 = top right and bottom left, then the other
 *  corners, the centre, the sides); smaller boards use the same pattern on their own star points. */
const HCAP19: number[][] = [[3, 15], [15, 3], [3, 3], [15, 15], [3, 9], [15, 9], [9, 3], [9, 15]];
export function tygemHandicapPoints(n: number, h: number): number[][] {
  if (h < 2 || h > 9) return [];
  const e = n >= 13 ? 3 : 2, c = (n - 1) / 2, f = n - 1 - e;
  const map = (v: number) => v === 3 ? e : v === 9 ? c : f;
  let pts = HCAP19.slice(0, 4);
  if (h === 5) pts = [...pts, [9, 9]];
  else if (h === 6) pts = HCAP19.slice(0, 6);
  else if (h === 7) pts = [...HCAP19.slice(0, 6), [9, 9]];
  else if (h === 8) pts = HCAP19.slice(0, 8);
  else if (h === 9) pts = [...HCAP19, [9, 9]];
  else pts = pts.slice(0, h);
  return pts.map(([x, y]) => [map(x), map(y)]);
}

/** Tygem's count as a score: margin = Black's territory + White's dead − White's territory − Black's dead, minus the
 *  even-game komi (gongje, tenths) or plus the handicap game's dum, as the Tygem client works it out. */
export function tygemCountScore(bZip: number, wZip: number, bDead: number, wDead: number, k: { gongje: number; dum: number }): Json {
  const zip10 = 10 * (bZip + wDead + k.dum - (wZip + bDead)) - k.gongje;
  const komi = k.gongje ? k.gongje / 10 : -k.dum;
  return { black: bZip + wDead + k.dum, white: wZip + bDead + k.gongje / 10, black_terr: bZip, white_terr: wZip,
           black_pris: wDead, white_pris: bDead, komi, margin: zip10 / 10, source: "tygem" };
}

/** "B+2.5", "W+0.5", "a draw" */
export function fmtResult(s: Json): string {
  const d = Math.round((s.black - s.white) * 10) / 10;
  return d > 0 ? `B+${fmtG(d)}` : d < 0 ? `W+${fmtG(-d)}` : "a draw";
}

/** Gobana's own guess at the dead stones, for when Tygem's count doesn't come: a group is dead when, counting its
 *  own colour as open space, the area it sits in is walled in by the other colour alone, small (under half the
 *  board) and holds only a few of its stones. The person checks and corrects it before accepting. */
export function estimateDead(board: Board): [number, number][] {
  const n = board.n, b = board.b, seen = new Set<string>(), out: [number, number][] = [];
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const c = b[y][x];
    if (!c || seen.has(`${x},${y}`)) continue;
    const area = new Set([`${x},${y}`]), stones: [number, number][] = [], border = new Set<number>(), st: [number, number][] = [[x, y]];
    while (st.length) {
      const [px, py] = st.pop()!;
      if (b[py][px] === c) stones.push([px, py]);
      for (const [nx, ny] of [[px - 1, py], [px + 1, py], [px, py - 1], [px, py + 1]]) {
        if (nx < 0 || ny < 0 || nx >= n || ny >= n) continue;
        const v = b[ny][nx], key = `${nx},${ny}`;
        if (v !== 0 && v !== c) border.add(v);
        else if (!area.has(key)) { area.add(key); st.push([nx, ny]); }
      }
    }
    for (const [sx, sy] of stones) seen.add(`${sx},${sy}`);
    if (border.size === 1 && area.size * 2 < n * n && stones.length <= 6 && stones.length * 4 <= area.size) out.push(...stones);
  }
  return out.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
}

export class HumanGame {
  id: string;
  opp_color: string;
  owner: number;
  n: number;
  board: Board;
  moves: number[][] = [];
  phase = "play";
  removed = new Map<string, [number, number]>();
  outcome = ""; winner: string | null = null; score: Json = null;
  clocks: Record<string, Clock>;
  komi: number;
  /** handicap stones (Black's, placed before the game; White then moves first) */
  hcap: number;
  stones: number[][];
  resultMine: boolean | null = null; resultPartner: boolean | null = null;
  doneSent = false;
  /** the game stands still: one player's connection dropped (Tygem's "halt"); dropped = it was ours */
  halted = false;
  dropped = false;
  /** when our connection dropped (seconds): Tygem holds the game HALT_SECONDS from then */
  droppedAt = 0;
  /** the game's undo setting (Tygem's "back allow"): off = "Undo impossible" */
  undoAllowed = false;
  /** rejoining the room: its record is played back, our own moves included */
  replaying = false;
  sending = false;
  started = now();
  /** chat lines, and the open undo / draw / count request ({role, by, state}) */
  chat: Json[] = [];
  undo: Json | null = null;
  draw: Json | null = null;
  count: Json | null = null;
  private undoApplied = false;
  /** the last gibo line number seen or sent (the first move is 2, so it starts at 1) */
  seq = 1;
  private watchTimer: ReturnType<typeof setInterval> | null;

  constructor(private s: PlaySession, public room: number, public m: Json, public me: string, public opp: Person, public host: boolean) {
    this.id = `r${room}`;
    this.opp_color = me === "black" ? "white" : "black";
    this.owner = host ? 0 : 1;
    this.n = m.boardsize || 19;
    this.hcap = m.rule > 1 && m.rule <= 9 ? m.rule : 0;
    this.stones = tygemHandicapPoints(this.n, this.hcap);
    this.board = this.freshBoard();
    const fis = m.fischer ?? 0;
    this.clocks = { black: new Clock(m.time, m.sec, m.seccnt, fis), white: new Clock(m.time, m.sec, m.seccnt, fis) };
    this.komi = m.komi ?? 6.5;
    this.undoAllowed = m.backallow === 1;
    this.runClock();
    this.watchTimer = setInterval(() => void this.clockTick(), 1000);
  }

  private timers = new Set<ReturnType<typeof setTimeout>>();

  /** Run fn after ms unless the game is stopped first (stopWatch). */
  private later(ms: number, fn: () => Promise<void>) {
    const t = setTimeout(() => { this.timers.delete(t); void fn().catch(() => {}); }, ms);
    this.timers.add(t);
  }

  /** Stop the clock watch and any pending fallbacks (the game is over or gone). */
  stopWatch() {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  // ---------- helpers ----------
  /** who played move i (0-based): Black first, or White first after handicap stones */
  colourAt(i: number) { return (i % 2 === 0) === (this.hcap === 0) ? "black" : "white"; }
  toMove() { return this.colourAt(this.moves.length); }
  freshBoard() { const b = new Board(this.n); for (const [x, y] of this.stones) b.b[y][x] = 1; return b; }
  lastTwoPasses() { return this.moves.length >= 2 && this.moves[this.moves.length - 1][0] < 0 && this.moves[this.moves.length - 2][0] < 0; }
  /** Run the clock of the player to move. As on Tygem, the clocks only start once the first move is on the board,
   *  and they stand still while the game is halted (a player's connection dropped). */
  runClock() {
    for (const c of Object.values(this.clocks)) if (c.start) c.stop();
    if (this.moves.length >= 1 && !this.halted && this.phase === "play") this.clocks[this.toMove()].run();
  }
  removedSorted(): number[][] { return [...this.removed.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((p) => [...p]); }

  clockMsg(): Json {
    const tm = this.phase === "play" ? this.toMove() : null;
    // last_move only while that clock runs: the page counts down from it (not before the first move, nor in a halt)
    // paused: the clocks stand still in a game that goes on (a halt, counting), not in a finished one
    const out: Json = { to_move: tm, elapsed: 0, last_move: tm && this.clocks[tm].start ? 1 : null,
                        paused: this.phase === "stone removal" || (this.phase === "play" && this.halted) };
    for (const c of ["black", "white"]) {
      const ck = this.clocks[c];
      const [left, periods, gone, byo] = ck.left();
      // byo: `main` is what's left of the current period, `periods` the ones after it (the page shows "0:17 ×3")
      out[c] = gone && ck.final ? { main: 0, periods: 0, period_time: ck.per, out: true }
        : byo ? { main: left, periods: Math.max(periods - 1, 0), period_time: ck.per, byo: true }
                   : { main: left, periods: ck.per && !ck.fischer ? ck.periods : 0, period_time: !ck.fischer ? ck.per : 0 };
    }
    return out;
  }

  // ---------- sending ----------
  async sendTime() {
    const mine = this.clocks[this.me].word(this.me === "black");
    const theirs = this.clocks[this.opp_color].word(this.opp_color === "black");
    await this.s.send(P.TIME, cat(be([this.room, 2], [this.owner, 1], [1, 1]), le32(mine), le32(theirs)));
  }

  async play(x: number, y: number) {
    if (this.phase !== "play") throw new Error("The game isn't in play");
    if (this.halted) throw new Error(this.dropped ? "Reconnecting to Tygem — the game is paused until you're back in the room"
                                                  : `The game is paused until ${this.opp.nick} is back`);
    // (no check of Gobana's own clock: Tygem decides a time loss, and its clock may differ by a few seconds)
    if (this.sending) throw new Error("Your last move is still being sent");
    if (this.toMove() !== this.me) throw new Error("It's your opponent's turn");
    this.sending = true;              // claim the turn before any network wait, so a second tap can't send too
    try { await this.doPlay(x, y); } finally { this.sending = false; }
  }

  private async doPlay(x: number, y: number) {
    const c = this.me === "black" ? 1 : 2;
    if (x >= 0) { const err = this.board.copy().play(x, y, c); if (err) throw new Error(err); }
    const wasRunning = !!this.clocks[this.me].start;
    this.clocks[this.me].stop();
    const seq = this.seq + 1;
    try {
      if (x >= 0) {
        const data = ((c === 1 ? 0 : 1) << 15) | 1024 | ((x & 31) << 5) | (y & 31);
        // as the Tygem client does: the number of moves so far, and the next gibo line number
        await this.s.send(P.MOVE_EX, be([this.room, 2], [data, 2], [this.s.unique.get(this.room) ?? 0, 4], [this.moves.length, 2], [seq, 2]));
      } else {
        await this.s.send(P.MOVE, cat(be([this.room, 2], [this.owner, 1], [1, 1], [this.s.unique.get(this.room) ?? 0, 4], [this.moves.length, 2], [0, 2]),
                                      utf8(`SKI 0 ${seq}\n`), new Uint8Array(1)));
      }
      this.seq = seq;
    } catch (e) {
      if (wasRunning) this.clocks[this.me].run();     // nothing went out: it's still your turn
      throw e;
    }
    if (x >= 0) this.board.play(x, y, c);
    else {
      try { await this.s.send(P.PASS, this.cvn(this.opp)); }
      catch (e) { this.s.log(`Tygem game ${this.room}: pass notice not sent: ${errText(e)}`); }
      this.board.ko = null;
    }
    this.moves.push([x, y]);
    this.runClock();
    await this.sendTime();
    await this.s.push(this);
    if (this.lastTwoPasses()) await this.startCounting();
  }

  cvn(who: Person, response = 0, subcmd = 0, zipcnt = 0, broad = 1): Uint8Array {
    return cat(be([this.room, 2], [this.owner, 1], [broad, 1]), who.block(), be([response, 1], [subcmd, 1], [zipcnt, 2]));
  }

  async resign() {
    if (this.phase !== "play" && this.phase !== "stone removal") throw new Error("The game is over");
    await this.s.send(P.LOSE, this.cvn(this.opp));
    this.phase = "ending";
    await this.s.push(this);
    this.fallbackDone(this.opp_color, "resignation", 10000);
  }

  /** If the other client never reports the result, report it ourselves (as the Tygem app does). */
  fallbackDone(winner: string, how: string, afterMs: number) {
    this.later(afterMs, async () => { if (this.phase !== "finished") await this.sendDone(winner, how); });
  }

  async sendDone(winner: string | null, how: string, margin = 0) {
    if (this.doneSent) return;
    this.doneSent = true;
    try {
      const code = how === "resignation" ? WIN[`${winner}_resign`] : how === "time" ? WIN[`${winner}_time`]
                 : how === "disconnection" ? WIN[`${winner}_halt`]
                 : winner === null ? WIN.draw : WIN[winner];
      const w = winner === this.me ? this.s.me! : this.opp;
      const wt = this.clocks.white.word(false), bt = this.clocks.black.word(true);
      await this.s.send(P.DONE, cat(be([this.room, 2], [this.owner, 1], [1, 1]), w.raw, Uint8Array.from([w.geuk]),
        be([code, 1], [0, 1], [Math.round(margin * 10), 2], [this.moves.length, 2], [w.scode, 1], [0, 1]), le32(wt), le32(bt)));
    } catch (e) {
      this.doneSent = false;          // didn't go out: a later notice or the fallback can try again
      throw e;
    }
  }

  // ---------- requests: undo, draw, counting; chat ----------
  private colourNo(c: string) { return c === "black" ? 1 : 2; }
  private mineReq() { return { role: this.me, by: this.s.me?.nick ?? null, state: "asked" }; }
  private theirReq() { return { role: this.opp_color, by: this.opp.nick, state: "asked" }; }
  private async userInd(subcmd: number, response = 0) { await this.s.send(P.USER_IND, this.cvn(this.opp, response, subcmd, 0, 0)); }

  /** Take back moves until one of colour col is gone (Tygem's WIT), then rebuild the board. */
  takeBack(col: string) {
    while (this.moves.length) {
      const i = this.moves.length - 1;
      this.moves.pop();
      if (this.colourAt(i) === col) break;
    }
    this.board = this.freshBoard();
    this.moves.forEach(([x, y], i) => { if (x >= 0) this.board.play(x, y, this.colourAt(i) === "black" ? 1 : 2); else this.board.ko = null; });
    this.runClock();
  }

  /** The WIT line that tells the other client and the server's record which moves come off; sent before taking them
   *  back. Like every gibo line it takes the next line number (so numbers keep counting up after an undo). */
  private async sendWit(col: string) {
    const seq = this.seq + 1;
    await this.s.send(P.MOVE, cat(be([this.room, 2], [this.owner, 1], [1, 1], [this.s.unique.get(this.room) ?? 0, 4], [this.moves.length, 2], [0, 2]),
                                  utf8(`WIT 0 ${seq} ${this.colourNo(col)} \n`), new Uint8Array(1)));
    this.seq = seq;
  }

  async requestUndo() {
    if (this.phase !== "play") throw new Error("The game isn't in play");
    if (!this.undoAllowed) throw new Error("This game was set up with undo off (Tygem's \"Undo impossible\")");
    if (!this.moves.some((_, i) => this.colourAt(i) === this.me)) throw new Error("You haven't played a move yet");
    if (this.undo) throw new Error("There's already an undo request open");
    await this.userInd(CHILD_WITHDRAW_REQ);
    this.undo = this.mineReq(); this.undoApplied = false;
    await this.s.ev(this, "undo", { undo: this.undo });
  }

  async answerUndo(yes: boolean) {
    if (!this.undo || this.undo.role === this.me) throw new Error("No undo request to answer");
    await this.userInd(CHILD_WITHDRAW_RSP, yes ? 1 : 0);
    this.undo = null;
    await this.s.ev(this, "undo", { undo: null });
    if (yes) {                       // the one who allows it takes the moves back and tells everyone (as the Tygem app does)
      try { await this.sendWit(this.opp_color); } catch (e) { this.s.log(`Tygem game ${this.room}: WIT not sent: ${errText(e)}`); }
      this.takeBack(this.opp_color);
      await this.sendTime().catch(() => {});
      await this.s.push(this);
    }
  }

  /** The opponent answered our undo request. On a yes their client sends the WIT; if it doesn't come, apply it ourselves. */
  async onUndoAnswer(yes: boolean) {
    if (!this.undo || this.undo.role !== this.me) return;
    if (!yes) { this.undo = null; await this.s.ev(this, "undo", { undo: null, declined: true }); await this.s.notice(`${this.opp.nick} declined the undo`); return; }
    this.later(2500, async () => {
      if (this.undo?.role === this.me && !this.undoApplied) { await this.sendWit(this.me).catch(() => {}); await this.applyWit(this.me); }
    });
  }

  async applyWit(col: string) {
    if (this.phase !== "play") return;
    if (col === this.me && this.undo?.role === this.me) {
      this.undoApplied = true; this.undo = null;
      await this.s.ev(this, "undo", { undo: null, accepted: true });
      await this.s.notice(`${this.opp.nick} allowed the undo`);
    }
    this.takeBack(col);
    await this.s.push(this);
  }

  async requestDraw() {
    if (this.phase !== "play") throw new Error("The game isn't in play");
    if (this.draw) throw new Error("There's already a draw offer open");
    await this.userInd(CHILD_EQUAL_REQ);
    this.draw = this.mineReq();
    await this.s.ev(this, "draw", { draw: this.draw });
  }

  async answerDraw(yes: boolean) {
    if (!this.draw || this.draw.role === this.me) throw new Error("No draw offer to answer");
    await this.userInd(CHILD_EQUAL_RSP, yes ? 1 : 0);
    this.draw = null;
    await this.s.ev(this, "draw", { draw: null });
    if (yes) this.later(10000, async () => { if (this.phase !== "finished") await this.sendDone(null, ""); });   // the one who asked reports it
  }

  async onDrawAnswer(yes: boolean) {
    if (!this.draw || this.draw.role !== this.me) return;
    this.draw = null;
    await this.s.ev(this, "draw", { draw: null, declined: !yes });
    if (yes) { this.phase = "ending"; await this.sendDone(null, ""); await this.s.push(this); }
  }

  /** Ask to count, by the Tygem client's rules (its ID_GAME_GEGA): only on your own turn, only from move 10 on 9×9
   *  (100 on other boards: SUSUN_ENABLE_GEGA_9 / SUSUN_ENABLE_GEGA), and one request at a time. The other app shows a
   *  box for 7 s and always answers (a box that runs out says no), so a request with no answer is over after a while. */
  async requestCount() {
    if (this.phase !== "play") throw new Error("The game isn't in play");
    if (this.count?.role === this.me) throw new Error("You've already asked — wait for the answer, or withdraw the request");
    if (this.count) throw new Error(`${this.opp.nick} has asked to count — answer that first`);
    if (this.toMove() !== this.me) throw new Error("On Tygem you can ask to count only on your own turn");
    const enough = countAskMin(this.n);
    if (this.moves.length < enough && !this.lastTwoPasses()) throw new Error(`Tygem counts only after ${enough} moves on ${this.n}×${this.n} (or two passes in a row)`);
    await this.s.send(P.DEAD_REQ, this.cvn(this.opp));
    const req: Json = { ...this.mineReq(), since: Date.now() };
    this.count = req;
    await this.s.ev(this, "count", { count: this.count });
    this.later(this.s.countAnswerMs, async () => {
      if (this.count !== req) return;
      this.count = null;
      await this.s.ev(this, "count", { count: null, timed_out: true });
      await this.s.notice(`${this.opp.nick}'s app didn't answer the request to count (its box gives ${COUNT_BOX_SECONDS} seconds) — you can ask again`);
    });
  }

  /** Withdraw our request to count. Tygem has no packet for that: the request just isn't shown here any more (if
   *  their yes still comes, counting starts, as it does in their app). */
  async cancelCount() {
    if (!this.count || this.count.role !== this.me) throw new Error("No request of yours to withdraw");
    this.count = null;
    await this.s.ev(this, "count", { count: null });
  }

  /** Their request to count (DEAD_REQ). As the Tygem client: if ours is open too, the host's request stands (the
   *  host ignores theirs); the other one drops its own and answers theirs. */
  async onCountRequest() {
    if (this.phase !== "play") return;
    if (this.count?.role === this.me) {
      if (this.host) return;                             // ours stands; theirs gets our answer to it from their side
      this.count = null;
    }
    this.count = this.theirReq();
    await this.s.ev(this, "count", { count: this.count });
  }

  async answerCount(yes: boolean) {
    if (!this.count || this.count.role === this.me) throw new Error("Nothing to answer");
    await this.s.send(P.DEAD_RSP, this.cvn(this.opp, yes ? 1 : 0));
    this.count = null;
    await this.s.ev(this, "count", { count: null });
    if (yes) await this.startCounting();
  }

  async onCountAnswer(yes: boolean) {
    const was = this.count?.role === this.me ? this.count : null;
    if (was) this.count = null;
    if (was) await this.s.ev(this, "count", { count: null, declined: !yes });
    // (a yes after we stopped waiting still starts counting: their app has started it)
    if (yes) { if (!was) await this.s.notice(`${this.opp.nick} agreed to count`); await this.startCounting(); }
    else if (was) await this.s.notice(`${this.opp.nick} wants to keep playing`);
  }

  async rejectScore(why = "You didn't accept the count — play continues") {
    if (this.phase !== "stone removal") throw new Error("Not counting");
    // as the Tygem client's No: its result progress with 0, then the answer to the other player
    try { await this.process(this.me === "white" ? WHITE_RESULT : BLACK_RESULT, 0); } catch (e) { this.s.log(`Tygem game ${this.room}: ${errText(e)}`); }
    await this.userInd(CHILD_RESULT_RSP, 0);
    await this.backToPlay(why);
  }

  async sendChat(text: string) {
    const me = this.s.me!;
    const body = utf8(String(me.scode).slice(-1) + text);
    if ([...text].some((ch) => ch.charCodeAt(0) > 0x7f) && [0, 1, 2, 4, 5, 6].includes(me.scode))
      throw new Error("Gobana can send Tygem chat in English letters only for now");
    const o = this.opp;
    await this.s.send(P.TALK_GAME, cat(be([this.room, 2], [this.owner, 1], [1, 1]), o.raw, Uint8Array.from([o.geuk]),
      me.raw, Uint8Array.from([me.geuk]), pad(utf8(me.nick), 10), Uint8Array.from([0, me.scode]), pad(utf8(o.nick), 10),
      Uint8Array.from([0, o.scode]), be([0, 4], [body.length + 1, 2], [0, 1], [0, 1]), body, new Uint8Array(1)));
    await this.addChat({ user: me.nick, text, mine: true, t: Date.now() });
  }

  async addChat(line: Json) {
    this.chat.push(line);
    if (this.chat.length > 200) this.chat.splice(0, this.chat.length - 200);
    await this.s.ev(this, "chat", { line });
  }

  // ---------- counting ----------
  // How the Tygem client counts: after two passes (or an agreed count request) the host announces it (STORE_INFO
  // START_DEADSTONE, SHOW_AUTOGEGA), and EACH client asks the server to count the position (PK_COUNTING_REQ). The
  // server counts from its own game record and answers with the territory, the dead stones and a board map of them
  // (PK_COUNTING_RSP). Both players see that count with a Yes / No box that closes (as No) after 20 s; when both say
  // yes, both clients report it (DONE_IND) and the first to reach the server is the result. Gobana does the same:
  // it shows Tygem's count with its dead stones marked, and reports nothing else. Only if the server's count doesn't
  // come does it fall back to its own estimate, which the person checks before accepting.

  /** Tygem's count of this position (from PK_COUNTING_RSP): the count both players agree to */
  tygemCount: Json | null = null;
  /** the dead stones in Tygem's count ("x,y") */
  tygemDead = new Set<string>();
  /** when we asked the server to count (seconds; 0 = not waiting) */
  countAsked = 0;
  /** when the time to agree runs out (seconds; 0 = not running) */
  agreeBy = 0;
  private countReq = 0;

  async startCounting() {
    if (this.phase !== "play") return;
    this.phase = "stone removal";
    for (const c of Object.values(this.clocks)) c.stop();
    this.resultMine = this.resultPartner = null;
    this.score = null; this.tygemCount = null; this.tygemDead = new Set(); this.removed = new Map(); this.agreeBy = 0;
    if (this.host) { await this.process(START_DEADSTONE, 1); await this.process(SHOW_AUTOGEGA, 1); }
    await this.askTygemCount();
    await this.s.push(this);
  }

  /** Tygem's own komi for its count: an even game has the fixed 6.5 (7.5 with Chinese rules) taken from Black's
   *  side ("gongje", in tenths); a handicap game has dum points added to Black's. */
  countKomi(): { gongje: number; dum: number } {
    const rule = this.m.rule ?? 0;
    return rule === 0 ? { gongje: this.m.china ? 75 : 65, dum: 0 } : { gongje: 0, dum: this.m.dum ?? 0 };
  }

  /** PK_COUNTING_REQ: room, client mode, module 1, action, board size, rule, komi byte, our board id, an empty board
   *  (the server uses its own record), 3 reserved bytes, no SGF. */
  async askTygemCount() {
    const { gongje, dum } = this.countKomi();
    const rule = this.m.rule ?? 0;
    this.countReq = (this.countReq + 1) & 0xff;
    const id = ((this.room & 0xffff) << 8) | this.countReq;
    this.countAsked = now();
    try {
      await this.s.send(P.COUNTING_REQ, cat(be([this.room, 2], [0, 1], [1, 1], [COUNT_ACTION, 1], [this.n, 1], [rule, 1], [rule === 0 ? gongje : dum, 1], [id, 4]),
                                            new Uint8Array(361 + 3), be([0, 4])));
    } catch (e) {
      this.s.log(`Tygem game ${this.room}: count request not sent: ${errText(e)}`);
      await this.countFailed();
      return;
    }
    const asked = this.countAsked;
    this.later(this.s.countWaitMs, async () => {
      if (this.phase === "stone removal" && this.countAsked === asked && !this.tygemCount) await this.countFailed();
    });
  }

  /** PK_COUNTING_RSP: room, error, mode, action, size, rule, komi, Chinese rule, 3 reserved, then (signed 16-bit)
   *  White's territory, Black's territory, White's dead, Black's dead, White's and Black's captures, our board id,
   *  and a 19 × 19 board map (index 19·x + y) where 3 = a dead black stone and 4 = a dead white stone. The dead
   *  counts include the captures, and a dead stone counts once (its point isn't counted as territory). */
  async onCountRsp(d: Uint8Array) {
    if (this.phase !== "stone removal" || this.resultMine || d.length < 32) return;
    const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const err = d[6];
    if (err !== 0) { this.s.log(`Tygem game ${this.room}: Tygem couldn't count (error ${err})`); await this.countFailed(); return; }
    const wZip = v.getInt16(16), bZip = v.getInt16(18), wDead = v.getInt16(20), bDead = v.getInt16(22);
    const dead = new Map<string, [number, number]>();
    let odd = 0;
    if (d.length >= 32 + 361) {
      for (let x = 0; x < this.n; x++) for (let y = 0; y < this.n; y++) {
        const code = d[32 + 19 * x + y];
        if (code !== CB_BLACK_DEAD && code !== CB_WHITE_DEAD) continue;
        if (this.board.b[y][x] === (code === CB_BLACK_DEAD ? 1 : 2)) dead.set(`${x},${y}`, [x, y]);
        else odd++;
      }
    }
    if (odd) this.s.log(`Tygem game ${this.room}: ${odd} dead stones in Tygem's count aren't on Gobana's board`);
    this.tygemCount = tygemCountScore(bZip, wZip, bDead, wDead, this.countKomi());
    this.tygemDead = new Set(dead.keys());
    this.removed = dead;
    this.score = this.tygemCount;
    this.countAsked = 0;
    this.startAgreeTime();
    await this.s.push(this);
  }

  /** Tygem's count didn't come: mark what Gobana thinks is dead, for the person to check before accepting. */
  async countFailed() {
    if (this.phase !== "stone removal" || this.tygemCount || this.resultMine) return;
    this.countAsked = 0;
    this.removed = new Map(estimateDead(this.board).map((p) => [`${p[0]},${p[1]}`, p] as [string, [number, number]]));
    this.score = null;
    this.startAgreeTime();
    await this.s.notice("Tygem didn't send its count, so Gobana marked the stones it thinks are dead. Check them (tap a stone to change it) before you accept: Accept reports the score your marks give");
    await this.s.push(this);
  }

  /** The person has as long as the Tygem app's agree box: then it's a no, and play continues. */
  private startAgreeTime() {
    this.agreeBy = now() + AGREE_SECONDS;
    const by = this.agreeBy;
    this.later(this.s.agreeWaitMs, async () => {
      if (this.phase !== "stone removal" || this.agreeBy !== by) return;
      // i18n
      const why = `You didn't accept within ${AGREE_SECONDS} seconds, so (as in the Tygem app) that counts as no — play continues`;
      if (!this.resultMine) await this.rejectScore(why);
      else if (!this.resultPartner) await this.s.notice(`${this.opp.nick} hasn't answered the count yet. If they don't agree, play continues`);
    });
  }

  /** The score Gobana would report from the current marks (Tygem's way: a dead stone counts once). */
  marksScore(): Json { return this.board.score(this.removed.values(), this.komi, false); }

  /** Do the marks match Tygem's count? */
  marksMatchTygem(): boolean {
    return this.removed.size === this.tygemDead.size && [...this.removed.keys()].every((k) => this.tygemDead.has(k));
  }

  async process(progress: number, result: number) {
    const white = this.me === "white";
    const mine = this.clocks[this.me].word(!white), theirs = this.clocks[this.opp_color].word(white);
    const [wt, bt] = white ? [mine, theirs] : [theirs, mine];
    await this.s.send(P.STORE_INFO, cat(be([this.room, 2], [TYPE_PROCESS, 1], [1, 1]),
                                        be([progress, 1], [white ? 2 : 1, 1], [result, 1], [0, 1]), le32(wt), le32(bt)));
  }

  toggleDead(x: number, y: number) {
    if (this.phase !== "stone removal") throw new Error("Not counting yet");
    if (!(x >= 0 && x < this.n && y >= 0 && y < this.n)) throw new Error("That point isn't on the board");
    if (this.resultMine) throw new Error("You've already accepted this count — reject it first to change the dead stones");
    if (!this.board.b[y][x]) throw new Error("Tap a stone");
    const [g] = this.board.group(x, y);
    if (this.removed.has(`${x},${y}`)) for (const key of g.keys()) this.removed.delete(key);
    else for (const [key, p] of g) this.removed.set(key, p);
  }

  async acceptScore() {
    if (this.phase !== "stone removal") throw new Error("Not counting yet");
    if (this.resultMine) return;
    if (!this.tygemCount && this.countAsked) throw new Error("Tygem is still counting — wait a moment");
    if (this.tygemCount && !this.marksMatchTygem()) {
      // the other player's app agrees to Tygem's count and reports it: Gobana never reports a different one
      throw new Error(`Your marks aren't Tygem's count, and Tygem's count is what both players agree to: tap the stones back to match it, or tap Don't accept to play on. Tygem's count: ${fmtResult(this.tygemCount)}`);
    }
    const score = this.tygemCount ?? this.marksScore();
    this.score = score;
    this.resultMine = true;
    try {
      await this.process(this.me === "white" ? WHITE_RESULT : BLACK_RESULT, 1);
      await this.s.send(P.USER_IND, this.cvn(this.opp, 1, CHILD_RESULT_RSP, 0, 0));
    } catch (e) { this.resultMine = null; throw e; }
    await this.checkBoth();
  }

  /** Both players agreed: report the agreed count (the other client usually reports first; then that's it). A result
   *  is only ever reported after both said yes, and only the count both saw. */
  async checkBoth() {
    if (this.resultMine && this.resultPartner && this.phase === "stone removal" && this.score) {
      await sleep(this.s.checkBothDelayMs);   // usually the other client's DONE_IND arrives first; it decides
      if (this.phase === "stone removal" && this.resultMine && this.resultPartner && this.score) {
        const s = this.score;
        const diff = Math.round((s.black - s.white) * 10) / 10;
        await this.sendDone(diff === 0 ? null : diff > 0 ? "black" : "white", "score", Math.abs(diff));
      }
    }
  }

  async backToPlay(why: string) {
    // as the Tygem client going back to the game (RemoveDeadStoneReturnDaekuk): SHOW_AUTOGEGA off
    if (this.phase === "stone removal") {
      try { await this.process(SHOW_AUTOGEGA, 0); } catch (e) { this.s.log(`Tygem game ${this.room}: ${errText(e)}`); }
    }
    this.phase = "play";
    this.count = null;
    this.removed = new Map();
    this.score = null; this.tygemCount = null; this.tygemDead = new Set(); this.countAsked = 0; this.agreeBy = 0;
    this.resultMine = this.resultPartner = null;
    this.runClock();
    await this.s.notice(why);
    await this.s.push(this);
  }

  /** Report the opponent's time loss (3 s grace for lag). */
  async clockTick() {
    if (!["play", "stone removal", "ending"].includes(this.phase)) { this.stopWatch(); return; }
    if (this.phase !== "play" || this.halted) return;
    // Our own turn: TIME every second while our clock runs, as the Tygem client does (its board clock's
    // BE_LOCALTIME -> SCMD_GameTimeInd; capture 2026-12-04: once a second through the app's own turn, none on the
    // other's). The other app sets our clock from it (RCMD_GameTimeInd -> SetDaekukTime). Not while a move is going out.
    if (this.toMove() === this.me && this.clocks[this.me].start && !this.sending && this.s.timeEverySecond) {
      await this.sendTime().catch((e) => this.s.log(`Tygem game ${this.room}: TIME not sent: ${errText(e)}`));
      return;
    }
    const ck = this.clocks[this.opp_color];
    if (this.toMove() === this.opp_color && ck.start && !this.timeCheck) {
      const [, , out] = ck.left(now() - 3);
      if (!out) return;
      // Their time is up. If their app has dropped off Tygem (no room-leave reaches us when a phone just goes
      // offline), Tygem treats that as a drop with its 3 minutes to come back, not as a loss on time: ask first.
      this.timeCheck = true;
      try {
        const online = await this.s.isOnline(this.opp).catch(() => null);
        if (this.phase !== "play" || this.halted || this.toMove() !== this.opp_color) return;
        if (online === false) {
          this.s.log(`Tygem game ${this.room}: ${this.opp.nick}'s time ran out while they're offline — halting as for a drop`);
          await this.onOppLeft(true);
          return;
        }
        this.phase = "ending";
        await this.sendDone(this.me, "time").catch(() => {});
        void this.s.push(this);
      } finally { this.timeCheck = false; }
    }
  }
  private timeCheck = false;

  // ---------- receiving ----------
  /** col 1 = black, 2 = white; seq = the gibo line number (first move = 2; an undo also takes a number); x < 0 = pass */
  async onMove(seq: number, col: number, x: number, y: number) {
    if (this.phase !== "play" && this.phase !== "stone removal") return;
    const colour = col === 1 ? "black" : "white";
    if (colour === this.me && !this.replaying) return;   // our own move echoed (when rejoining, the room's record counts)
    if (seq && seq <= this.seq) return;            // a repeat
    if (seq) this.seq = seq;
    if (this.phase === "stone removal") await this.backToPlay("Your opponent played on — counting cancelled");
    if (this.undo && this.undo.role === this.me) { this.undo = null; await this.s.ev(this, "undo", { undo: null }); }
    this.clocks[colour].stop();
    if (x >= 0) {
      const err = this.board.play(x, y, col);
      if (err) {
        // Gobana's board and Tygem's disagree: playing on would show a wrong board and count it wrong
        this.s.log(`Tygem game ${this.room}: opponent move ${x},${y} rejected locally: ${err}`);
        await this.s.notice("Gobana lost track of this Tygem board — please finish the game in the Tygem app");
        this.phase = "finished"; this.outcome = "board out of sync — see the Tygem app"; this.winner = null;
        this.stopWatch();
        await this.s.push(this);
        return;
      }
    } else this.board.ko = null;
    this.moves.push([x, y]);
    this.runClock();
    await this.s.push(this);
    if (this.lastTwoPasses() && !this.replaying) await this.startCounting();
  }

  /** TIME_IND from the opponent: their clock (we keep our own). As in the Tygem client, the first word's Black bit
   *  says which word is whose: set = Black's then White's, clear = White's then Black's. */
  onTime(w1: number, w2: number) {
    const t = now();
    const firstBlack = decTime(w1)[3];
    for (const [w, colour] of [[w1, firstBlack ? "black" : "white"], [w2, firstBlack ? "white" : "black"]] as [number, string][]) {
      const [secs, periods, byo] = decTime(w);
      if (colour === this.me) continue;
      const c = this.clocks[colour];
      if (byo) { c.main = 0; c.periods = Math.max(periods, 1); if (c.start) c.start = t - Math.max(0, c.per - secs); }
      else { c.main = secs; if (c.start) c.start = t; }
    }
  }

  async onDone(response: number, zipcnt: number) {
    let [winner, how] = RESULTS[response] ?? [null, ""];
    if (response === 0 || response === 1) how = zipcnt ? `${fmtG(zipcnt / 10)} points` : "points";
    if (response === 9) {
      // WINCODE_DRAWALL: Tygem's "Invalid" game, e.g. resigned before its minimum number of moves
      const enough = ({ 9: 10, 13: 50 } as Json)[this.n] ?? 100;
      // i18n
      const voided = ["Tygem voided the game (too few moves)", "Tygem voided the game"];
      how = voided[this.moves.length < enough ? 0 : 1];
    }
    // Tygem's count is the result; drop Gobana's own breakdown if it came out differently, and say so: the marks
    // that counted were the other player's (Tygem doesn't pass dead-stone marks between the players)
    if ((response === 0 || response === 1) && this.score) {
      const mineDiff = this.score.black - this.score.white, theirs = (response === 0 ? 1 : -1) * zipcnt / 10;
      if (Math.abs(mineDiff - theirs) > 0.01) {
        this.score = null;
        const tygemSays = `${theirs > 0 ? "B" : "W"}+${fmtG(Math.abs(theirs))}`;
        const marksSay = mineDiff ? `${mineDiff > 0 ? "B" : "W"}+${fmtG(Math.abs(mineDiff))}` : "0";
        if (this.phase === "stone removal" || this.phase === "ending")
          await this.s.notice(`Tygem's count (${tygemSays}) isn't what your marks gave (${marksSay}) — the marks made by ${this.opp.nick} were counted`);
      }
    }
    this.phase = "finished"; this.winner = winner; this.outcome = how || (winner ? "" : "draw");
    this.undo = this.draw = this.count = null;
    // the clocks stay as they were at the end: the loser on time at 0:00
    const timeLoser = how === "time" && winner ? (winner === "black" ? "white" : "black") : null;
    for (const [col, c] of Object.entries(this.clocks)) c.freeze(col === timeLoser);
    this.stopWatch();
    await this.s.push(this);
    // leave the finished game's room: while we're in it Tygem shows us as watching it and greys out challenges
    this.s.leaveSoon();
  }

  // ---------- a dropped connection (Tygem's "halt") ----------
  // When a player's connection drops, the one who stays stops the game (BLOCK_IND, state STOP) and gives the other
  // 3 minutes (the third drop in a game loses at once); then it reports a win by disconnection. The one who dropped
  // signs in again; the server tells it about the halted game (GAME_JOIN_INFO), it joins the room again (JOIN_REQ with
  // the "master key" flag), and once back it asks the other to go on (USER_IND CHILD_DAEKUK_RESTART). The other answers
  // with BLOCK_IND in a playing state and both clocks, and the game continues.

  /** The opponent left the game room during the game (their app closed or lost its connection) or came back. */
  oppGone = false;
  oppDrops = 0;
  private haltSeq = 0;
  async onOppLeft(left: boolean) {
    if (left === this.oppGone || !["play", "stone removal"].includes(this.phase)) return;
    this.oppGone = left;
    if (left) {
      await this.addChat({ user: "", text: `${this.opp.nick} left the game room`, mine: false, t: Date.now() });
      if (this.phase !== "play") { await this.s.notice(`${this.opp.nick} left the game (connection lost)`); return; }
      this.oppDrops++;
      this.halted = true; this.dropped = false;
      this.runClock();
      const seq = ++this.haltSeq;
      try { await this.sendBlock(STATE_STOP, 1); } catch (e) { this.s.log(`Tygem game ${this.room}: halt not sent: ${errText(e)}`); }
      if (this.oppDrops >= HALT_DROPS) {
        await this.s.notice(`${this.opp.nick}'s connection dropped a third time — on Tygem that loses the game`);   // HALT_DROPS
        this.phase = "ending"; await this.sendDone(this.me, "disconnection").catch(() => {}); await this.s.push(this);
        return;
      }
      await this.s.notice(`${this.opp.nick} left the game (connection lost). The clocks are stopped: Tygem gives them ${HALT_SECONDS / 60} minutes to come back, then you win by disconnection`);
      await this.s.push(this);
      this.later(this.s.haltMs, async () => {
        if (this.haltSeq !== seq || !this.halted || this.dropped || this.phase !== "play") return;
        this.phase = "ending"; await this.sendDone(this.me, "disconnection").catch(() => {}); await this.s.push(this);
      });
    } else {
      await this.addChat({ user: "", text: `${this.opp.nick} is back`, mine: false, t: Date.now() });
      // they ask to go on (CHILD_DAEKUK_RESTART) once their app has the game again; if that never comes, go on anyway
      const seq = ++this.haltSeq;
      this.later(this.s.restartWaitMs, async () => { if (this.haltSeq === seq && this.halted && !this.dropped) await this.onOppRestart(); });
    }
  }

  /** Tygem's playing state for this many moves (opening / middle game / endgame), as in BLOCK_IND. */
  playState(): number { const n = this.moves.length + 1; return n < 51 ? 1 : n < 151 ? 2 : 3; }

  /** PK_GAME_BLOCK_IND: room, state, broadcast, my clock word, theirs (little-endian), progress mode, colour, reserved */
  async sendBlock(state: number, progmode: number) {
    const mine = this.clocks[this.me].word(this.me === "black"), theirs = this.clocks[this.opp_color].word(this.opp_color === "black");
    const colour = state === STATE_STOP ? (this.opp_color === "black" ? 1 : 2) : 0;
    await this.s.send(P.BLOCK_IND, cat(be([this.room, 2], [state, 1], [1, 1]), le32(mine), le32(theirs), be([progmode, 1], [colour, 1], [0, 2])));
  }

  /** The opponent is back and asks to go on: resume with both clocks (we are the one who stayed). */
  async onOppRestart() {
    if (!this.halted || this.dropped || this.phase !== "play") return;
    this.haltSeq++;
    this.halted = false; this.oppGone = false;
    try { await this.sendBlock(this.playState(), 0); } catch (e) { this.s.log(`Tygem game ${this.room}: resume not sent: ${errText(e)}`); }
    this.runClock();
    await this.s.notice(`${this.opp.nick} is back — the game goes on`);
    await this.s.push(this);
  }

  /** BLOCK_IND from the other side: STOP = they halted the game (our connection had dropped); a playing state = go on,
   *  with both clocks as Tygem has them (the first word's Black bit says whose word comes first). */
  async onBlock(state: number, w1: number, w2: number) {
    if (this.phase !== "play") return;
    if (state === STATE_STOP) { if (!this.halted) { this.halted = true; this.runClock(); await this.s.push(this); } return; }
    if (state < 1 || state > 3 || !this.halted) return;
    const was = this.dropped;
    this.haltSeq++;
    this.halted = false; this.dropped = false; this.replaying = false;
    const firstBlack = decTime(w1)[3], t = now();
    const byoLeft: Record<string, number> = {};
    for (const [w, colour] of [[w1, firstBlack ? "black" : "white"], [w2, firstBlack ? "white" : "black"]] as [number, string][]) {
      const [secs, periods, byo] = decTime(w), c = this.clocks[colour];
      c.start = null;
      if (byo) { c.main = 0; c.periods = Math.max(periods, 1); byoLeft[colour] = secs; } else c.main = secs;
    }
    this.runClock();
    const tm = this.clocks[this.toMove()];
    if (tm.start && this.toMove() in byoLeft) tm.start = t - Math.max(0, tm.per - byoLeft[this.toMove()]);
    if (was) await this.s.notice(`Back in your Tygem game with ${this.opp.nick} — it goes on`);
    await this.s.push(this);
  }

  /** Our connection dropped: the game stands still until we're back in the room. */
  async markDropped() {
    if (this.phase !== "play" && this.phase !== "stone removal") return;
    if (!this.dropped) this.droppedAt = now();
    this.halted = true; this.dropped = true;
    this.runClock();
    await this.s.push(this).catch(() => {});
  }

  /** Back in the room after a drop: once the room's record has come in, ask the other player to go on. */
  async afterRejoin() {
    await sleep(this.s.restartDelayMs);
    this.replaying = false;
    if (this.phase !== "play" && this.phase !== "stone removal") return;
    await this.userInd(CHILD_DAEKUK_RESTART, 1);
    await this.s.notice(`Back in the game room — waiting for ${this.opp.nick}'s app to go on`);
  }

  /** The opponent resigned: the winner reports the result. */
  async onLose() {
    if (this.phase === "finished") return;
    this.phase = "ending";
    await this.sendDone(this.me, "resignation");
    await this.s.push(this);
  }
}

export class PlaySession {
  ws: WebSocketConn | null = null;
  key = 0;
  ready: Deferred<boolean> | null = null;
  running = false;
  me: Person | null = null;
  meId = "";
  users = new Map<string, Json>();
  requests = new Map<string, Json>();
  offers = new Map<string, Json>();
  /** players looked up by id (find) who may not be in the room's player list */
  found = new Map<string, Person>();
  /** working servers (index -> ws url) and our connections to them */
  workers = new Map<number, string>();
  links = new Map<number, WorkerLink>();
  loginKey = new Uint8Array(4);
  loginId = "";
  /** room -> the colour we accepted in the host's settings */
  agreedColour = new Map<number, string>();
  fixedSize = 19;
  outgoing = new Map<string, Json>();
  fixed: string | null = null;
  pendingSettings = new Map<number, Json>();
  unique = new Map<number, number>();
  hostRooms = new Set<number>();
  /** finished games' rooms we've left */
  leftRooms = new Set<number>();
  joined = new Map<number, Deferred<boolean>>();
  games = new Map<number, HumanGame>();
  lastUse = now();
  error: string | null = null;
  infoWait: Deferred<Uint8Array> | null = null;
  findWait: Deferred<Uint8Array> | null = null;
  creating: string | null = null;
  creatingT = 0;
  checkBothDelayMs = 1500;
  /** how long Tygem's count may take before Gobana falls back to its own marks */
  countWaitMs = 10000;
  /** how long our request to count waits for an answer (their box answers within 7 s; this allows for the network) */
  countAnswerMs = 15000;
  /** when the agree time is over (the 20 s, plus a second for the other app's answer to arrive) */
  agreeWaitMs = (AGREE_SECONDS + 1) * 1000;
  offerWaitMs = 20000;
  /** how long both accepting may go without the game starting before we say it didn't */
  startWaitMs = 25000;
  /** room -> when its last game started */
  startedAt = new Map<number, number>();
  /** a halted game: how long the other player has to come back; how long to wait for their "go on" after they're back;
   *  how long after rejoining we ask to go on; reconnect attempts after our own drop */
  haltMs = HALT_SECONDS * 1000;
  restartWaitMs = 10000;
  restartDelayMs = 2000;
  reconnectTries = 30;
  reconnectDelayMs = 5000;
  /** rooms we're joining again after a drop */
  rejoining = new Set<number>();
  /** rooms we're back in since our last drop (a second JOIN_REQ for one of them gets a refusal that means nothing) */
  backIn = new Set<number>();
  /** rooms we went back into without having their game (Gobana restarted): the game comes from the room's record */
  rejoinNew = new Set<number>();
  private reconnecting = false;
  private closing = false;
  /** stay signed in even when idle (set by the adapter: the person takes games on Tygem) */
  keepOnline: () => boolean = () => false;
  private findLock = new Mutex();
  private idleTimer: ReturnType<typeof setInterval> | null = null;

  constructor(readonly o: PlayOwner) {}

  get online(): boolean { return this.ws !== null && this.me !== null; }
  log(m: string) { this.o.hub.platform.log.info(m); }

  // ---------- connection ----------
  async ensure() {
    this.lastUse = now();
    if (this.online) return;
    if (!this.running) {
      this.error = null;
      this.ready = new Deferred<boolean>();
      void this.run();
    }
    try { await withTimeout(this.ready!.promise, 15000, "timeout"); }
    catch (e) { throw errText(e) === "timeout" ? new Error("Tygem didn't sign you in") : e; }
  }

  platformWs(url: string) { return this.o.hub.platform.ws.connect(url, { Origin: "http://localhost" }); }
  linkClosed(l: WorkerLink) {
    if (this.links.get(l.idx) !== l) return;
    this.links.delete(l.idx);
    if (this.online && !this.closing) void this.workerDropped(l.idx).catch((e) => this.log(`Tygem worker ${l.idx}: ${errText(e)}`));
  }

  async send(cmd: number, body: Uint8Array = new Uint8Array()) {
    const at = roomAt(cmd);
    if (ROOM_CMDS.has(cmd) && body.length >= at + 2 && ((body[at] << 8) | body[at + 1]) >= MODE_GAMEROOMNO) {
      // a room on a working server: its own connection, its own room number
      const room = (body[at] << 8) | body[at + 1], idx = Math.floor(room / MODE_GAMEROOMNO);
      const url = this.workers.get(idx);
      if (!url) throw new Error(`That Tygem room is on a server Gobana doesn't know (${idx})`);
      let l = this.links.get(idx);
      if (!l) { l = new WorkerLink(this, idx, url); this.links.set(idx, l); }
      const b = body.slice();
      b[at] = ((room % MODE_GAMEROOMNO) >> 8) & 255; b[at + 1] = (room % MODE_GAMEROOMNO) & 255;
      this.o.hub.gamelog.writeActions({ server: this.o.name, op: "tygem_out", worker: idx, cmd, hex: hex(b.slice(0, 240)) });
      await l.send(cmd, b);
      return;
    }
    if (cmd === P.LOGIN_REQ) this.o.hub.gamelog.writeActions({ server: this.o.name, op: "tygem_out", cmd, hex: "(login: not logged)" });
    else if (cmd !== P.PONG) this.o.hub.gamelog.writeActions({ server: this.o.name, op: "tygem_out", cmd, hex: hex(body.slice(0, 240)) });
    if (!this.ws?.sendBinary) throw new Error("Not connected to Tygem");
    this.ws.sendBinary(addCrc(cat(be([4 + body.length, 2], [19, 1], [cmd, 1]), body), this.key));
  }

  async run() {
    this.running = true;
    const cred = await this.o.readCred();
    try {
      if (!cred) throw new Error("Save your Tygem login first (Me → Manage logins)");
      const ws = await withTimeout(this.o.hub.platform.ws.connect(this.o.playUrl?.() ?? PLAY_URL, { Origin: "http://localhost" }), 10000, "Tygem didn't answer");
      if (!ws.onBinary || !ws.sendBinary) throw new Error("this device can't send binary WebSocket messages");
      this.ws = ws; this.key = 0;
      const split = new PacketSplitter();
      let queue: Promise<void> = Promise.resolve();
      const closed = new Promise<string>((r) => ws.onClose(r));
      ws.onMessage(() => ws.close());
      ws.onBinary((data) => {
        for (const pk of split.push(data)) {
          queue = queue.then(async () => {
            try { await this.onPacket(pk[3], pk); } catch (e) { this.o.hub.platform.log.error(`Tygem play packet ${pk[3]}`, e); }
          });
        }
      });
      await this.send(P.LOGIN_REQ, loginBody(cred[0], cred[1]));
      this.idleTimer = setInterval(() => {
        const busy = [...this.games.values()].some((g) => ["play", "stone removal", "ending"].includes(g.phase));
        // taking games on Tygem: stay signed in, so the Tygem app sees us online and can challenge us
        if (!busy && !this.outgoing.size && !this.keepOnline() && now() - this.lastUse > 20 * 60) { this.log("Tygem play session idle: signing out"); ws.close(); }
      }, 60000);
      await closed;
      await queue;
    } catch (e) {
      this.error = errText(e);
      this.log(`Tygem play session: ${this.error}`);
      if (!this.ws) await this.o.refreshServers?.().catch(() => false);   // (never connected: the server may have moved)
    } finally {
      if (this.idleTimer) clearInterval(this.idleTimer);
      this.ws = null; this.me = null; this.running = false;
      this.ready?.reject(new Error(this.error || "Tygem closed the connection"));
      for (const l of this.links.values()) l.close();     // the game servers' connections belong to this sign-in
      this.links.clear();
      this.rejoining.clear();
      this.backIn.clear();
      let dropped = 0;
      for (const g of this.games.values()) {
        if (g.phase === "ending") {
          // waiting for the result: Tygem records it either way
          g.phase = "finished"; g.outcome = "connection lost — see the Tygem app for the result"; g.winner = null;
          g.stopWatch();
          await this.push(g).catch(() => {});
        } else if (g.phase === "play" || g.phase === "stone removal") { await g.markDropped(); dropped++; }
      }
      if (dropped && !this.closing) {
        await this.notice(`Lost the connection to Tygem during your game — reconnecting. Tygem keeps the game for ${HALT_SECONDS / 60} minutes`).catch(() => {});
        void this.reconnect();
      }
      await this.o.hub.broadcast(this.o.seeksMsg());
    }
  }

  async close() {
    this.closing = true;
    // requests to us still open: answered before we go, so the other side isn't left waiting on them
    if (this.online) await this.closeRequests(RSP.SETUP).catch(() => {});
    this.ws?.close();
  }

  /** Sign in again after a drop during a game, then go back into its room (Tygem holds a halted game 3 minutes). */
  async reconnect() {
    if (this.reconnecting) return;
    this.reconnecting = true;
    try {
      for (let i = 0; i < this.reconnectTries && !this.online && !this.closing; i++) {
        try { await this.ensure(); } catch (e) { this.log(`Tygem reconnect ${i + 1}: ${errText(e)}`); await sleep(this.reconnectDelayMs); }
      }
      const dropped = [...this.games.values()].filter((g) => g.dropped && (g.phase === "play" || g.phase === "stone removal"));
      if (!this.online) {
        // still offline: the game isn't over on Tygem until its hold time has run out, so it stays paused until then
        for (const g of dropped) this.giveUpLater(g);
        if (dropped.length) await this.notice("Couldn't get back to Tygem yet — the game stays paused; Gobana goes back into it when Tygem is reachable (or open the Tygem app)");
        return;
      }
      // the server normally says which game is halted (GAME_JOIN_INFO) right after sign-in, and that already takes us
      // back in; go back ourselves only into rooms that hasn't covered (a second JOIN_REQ is refused, which means nothing)
      await sleep(this.restartDelayMs);
      for (const g of dropped) if (g.dropped && !this.backIn.has(g.room)) await this.rejoin(g.room);
    } finally { this.reconnecting = false; }
  }

  /** send TIME every second through our own turn, as the Tygem client does (off only in tests that record every packet) */
  timeEverySecond = true;
  /** how long the main server may take to send our PK_GAME_JOIN_INTEGRAL (58) back before we send JOIN_REQ directly */
  joinIntegralMs = 3000;
  private joinWait = new Map<number, ReturnType<typeof setTimeout>>();

  /** Enter a game room as the Tygem client does: room, 0, master key (1 = back into our own game after a drop), no
   *  password. With working servers known, first 58 to the main server, then its answer on as JOIN_REQ (onPacket). */
  async joinRoom(room: number, masterkey: number) {
    const body = cat(be([room, 2], [0, 1], [masterkey, 1]), new Uint8Array(12));
    if (!this.workers.size) { await this.send(P.JOIN_REQ, body); return; }
    const old = this.joinWait.get(room);
    if (old) clearTimeout(old);
    // no answer to the 58: join directly (how Gobana joined before, which Tygem takes too)
    const t = setTimeout(() => {
      if (this.joinWait.get(room) !== t) return;
      this.joinWait.delete(room);
      this.log(`Tygem room ${room}: no answer to JOIN_INTEGRAL — joining directly`);
      void this.send(P.JOIN_REQ, body).catch((e) => this.joinNotSent(room, e));
    }, this.joinIntegralMs);
    (t as { unref?: () => void }).unref?.();
    this.joinWait.set(room, t);
    try { await this.send(P.JOIN_INTEGRAL, body); }
    catch (e) { clearTimeout(t); this.joinWait.delete(room); throw e; }
  }

  /** The main server sent our 58 back: send it on as JOIN_REQ (to the room's working server). */
  private async onJoinIntegral(d: Uint8Array) {
    const room = d.length >= 6 ? u16(d, 4) : 0, t = this.joinWait.get(room);
    if (!t) return;                    // already joined directly
    clearTimeout(t);
    this.joinWait.delete(room);
    await this.send(P.JOIN_REQ, pad(d.slice(4, 4 + 16), 16)).catch((e) => this.joinNotSent(room, e));
  }

  private joinNotSent(room: number, e: unknown) {
    this.log(`Tygem room ${room}: JOIN_REQ not sent: ${errText(e)}`);
    if (this.rejoining.has(room)) { this.rejoining.delete(room); void this.rejoinFailed(room, "Gobana couldn't reach its game server").catch(() => {}); }
  }

  /** JOIN_REQ again for a room whose game we're in: room, 0, the "master key" flag 1, no password. */
  async rejoin(room: number) {
    if (this.rejoining.has(room) || this.backIn.has(room)) return;
    this.rejoining.add(room);
    for (let i = 0; i < 5; i++) {
      try { await this.joinRoom(room, 1); return; }
      catch (e) { this.log(`Tygem room ${room}: rejoin not sent: ${errText(e)}`); await sleep(1000); }   // e.g. its game server not known yet
    }
    this.rejoining.delete(room);
    await this.rejoinFailed(room, "Gobana couldn't reach its game server");
  }

  /** how long between tries to get back into a room that refused us, while Tygem still holds the game */
  rejoinRetryMs = 10000;
  private retryNoticed = new Set<number>();
  /** Getting back into the room failed. A game is only over when Tygem says so: while Tygem still holds it (its 3
   *  minutes from our drop), keep it paused and try again; only after that is it given up (Tygem has decided it). */
  async rejoinFailed(room: number, why: string) {
    const g = this.games.get(room);
    if (!g || !g.dropped || (g.phase !== "play" && g.phase !== "stone removal")) {
      await this.notice(`Couldn't get back into the Tygem game in room ${room} (${why}) — see the Tygem app`);
      return;
    }
    if (now() < g.droppedAt + this.haltMs / 1000) {
      this.log(`Tygem room ${room}: rejoin refused (${why}); trying again`);
      if (!this.retryNoticed.has(room)) {
        this.retryNoticed.add(room);
        await this.notice(`Couldn't get back into the Tygem game yet (${why}) — trying again; the game stays paused`);
      }
      const t = setTimeout(() => {
        if (this.online && g.dropped && this.games.get(room) === g && !this.backIn.has(room)) void this.rejoin(room).catch(() => {});
      }, this.rejoinRetryMs);
      (t as { unref?: () => void }).unref?.();
      this.giveUpLater(g);
      return;
    }
    await this.giveUp(g);
  }

  /** Once Tygem's hold time after our drop has run out without our getting back in, Tygem has ended the game. */
  private giveUpLater(g: HumanGame) {
    const at = g.droppedAt, ms = Math.max(0, (at + this.haltMs / 1000 - now()) * 1000) + 5000;
    const t = setTimeout(() => {
      if (g.dropped && g.droppedAt === at && this.games.get(g.room) === g && !this.backIn.has(g.room)) void this.giveUp(g).catch(() => {});
    }, ms);
    (t as { unref?: () => void }).unref?.();
  }

  private async giveUp(g: HumanGame) {
    if (!g.dropped || (g.phase !== "play" && g.phase !== "stone removal")) return;
    g.phase = "finished"; g.outcome = `couldn't get back within Tygem's ${HALT_SECONDS / 60} minutes — see the Tygem app for the result`;
    g.winner = null; g.halted = false; g.dropped = false;
    g.stopWatch();
    this.retryNoticed.delete(g.room);
    await this.push(g).catch(() => {});
    await this.notice(`Couldn't get back into the Tygem game in room ${g.room} within Tygem's ${HALT_SECONDS / 60} minutes — see the Tygem app for its result`);
  }

  /** A game room's game server dropped while the main connection stayed: go back into the room. */
  private async workerDropped(idx: number) {
    for (const g of this.games.values()) {
      if (Math.floor(g.room / MODE_GAMEROOMNO) !== idx || (g.phase !== "play" && g.phase !== "stone removal")) continue;
      this.backIn.delete(g.room);
      await g.markDropped();
      if (this.online) { await sleep(this.restartDelayMs); await this.rejoin(g.room); }
    }
  }

  /** FIND_REQ 163 (id[15] geuk) -> FIND_RSP 72: is this player online, and where. */
  find(uid: string): Promise<Json> {
    return this.findLock.run(async () => {           // replies don't say whom they're about: one lookup at a time
      this.findWait = new Deferred<Uint8Array>();
      await this.send(163, cat(pad(utf8(uid), 15), new Uint8Array(1)));
      let d: Uint8Array;
      try { d = await withTimeout(this.findWait.promise, 8000, "Tygem didn't answer"); } finally { this.findWait = null; }
      const nick = tygemText(d.slice(20, 30));
      if (nick && d[19]) this.found.set(uid, new Person(d.slice(4, 19), d[19], nick, d[31]));
      return { id: textSc(d.slice(4, 19), d[31]), rank: tygemRank(d[19]), nick, pos: d[32], hex: hex(d.slice(4, 80)) };
    });
  }

  /** how long to wait for the server's answer on whether a player is still signed in */
  onlineCheckMs = 4000;
  /** Is this player still signed in to Tygem, as far as its server knows (FIND_REQ by their id)? null: no answer. */
  isOnline(p: Person): Promise<boolean | null> {
    return this.findLock.run(async () => {
      this.findWait = new Deferred<Uint8Array>();
      try {
        await this.send(163, cat(pad(p.raw, 15), new Uint8Array(1)));
        const d = await withTimeout(this.findWait.promise, this.onlineCheckMs, "timeout");
        return !!(tygemText(d.slice(20, 30)) && d[19]);
      } catch { return null; } finally { this.findWait = null; }
    });
  }

  /** The opponent dropped off the player list during a game: if the server says they're gone, halt as for a drop. */
  async checkOppGone(g: HumanGame) {
    const on = await this.isOnline(g.opp);
    this.log(`Tygem game ${g.room}: ${g.opp.nick} left the player list; online: ${on}`);
    if (on === false && g.phase === "play" && !g.oppGone) await g.onOppLeft(true);
  }

  /** USERINFO_RSP for my account over this session (the profile while we're online). */
  async userinfo(): Promise<Uint8Array> {
    this.infoWait = new Deferred<Uint8Array>();
    await this.send(P.USERINFO_REQ, cat(pad(utf8(this.me!.nick), 15), new Uint8Array(1)));
    return withTimeout(this.infoWait.promise, 10000, "Tygem didn't answer");
  }

  // ---------- packets ----------
  async onPacket(cmd: number, d: Uint8Array) {
    if (![P.PING, P.WHO_EVENT, P.WHO_RSP, P.USER_WHO_RSP, 18, 19].includes(cmd))   // (18/19: the lobby's game list)
      this.o.hub.gamelog.writeActions({ server: this.o.name, op: "tygem_in", cmd, hex: hex(d.slice(4, 240)) });
    if (cmd === P.LOGIN_RSP) {
      if (d[4] !== 1) {
        this.error = d[5] === 255 ? "you're signed in to Tygem somewhere else (the Tygem app?) — Tygem allows one sign-in"
                                  : `Tygem refused the login (reason ${d[5]})`;
        this.ws?.close();
        return;
      }
      this.key = u32le(d, 8);
      this.loginKey = d.slice(8, 12);
      this.loginId = (await this.o.readCred())?.[0] ?? "";
      this.o.setAccount(true, null);
      // as the Tygem client does first after signing in: ask for the lobby's game list (entering the lobby)
      await this.send(P.GAMES_REQ);
    } else if (cmd === P.JOIN_INFO) {
      // after sign-in: "you have a game in room n" (1 = halted, our connection had dropped): go back into it
      const room = d.length >= 6 ? u16(d, 4) : 0, info = d.length >= 7 ? d[6] : 0;
      this.log(`Tygem: join info room ${room} (${info})`);
      if (room && info === 1) {
        const g = this.games.get(room);
        if (!g || g.phase === "finished") await this.notice(`Tygem has a game of yours in room ${room} that was interrupted — going back into it`);
        else await g.markDropped();
        await this.rejoin(room);
      }
    } else if (cmd === P.JOIN_INTEGRAL) {
      await this.onJoinIntegral(d);
    } else if (cmd === P.IMMEDIATE_IND) {
      await this.onImmediate(d);
    } else if (cmd === P.PING) {
      await this.send(P.PONG, be([pongValue(u32(d, 4)), 4]));
    } else if (cmd === P.SINFO && this.me === null) {
      const cred = await this.o.readCred();
      await this.send(P.USERINFO_REQ, cat(pad(utf8(cred ? cred[0] : ""), 15), new Uint8Array(1)));
    } else if (cmd === P.USERINFO_RSP) {
      const nick = tygemText(d.slice(20, 30));
      if (this.me === null) {
        this.me = new Person(d.slice(4, 19), d[19], nick, d[31]);
        this.meId = tygemText(d.slice(4, 19));
        await this.send(P.WHO_REQ);
        // type 1 = a grade range (the plain WHO list only has the first 100 people)
        await this.send(P.USER_WHO_REQ, Uint8Array.from([0, 1, Math.max(0, this.me.geuk - 6), Math.min(40, this.me.geuk + 6)]));
        this.ready?.resolve(true);
      }
      this.infoWait?.resolve(d);
    } else if (cmd === P.WHO_RSP || cmd === P.WHO_EVENT || cmd === P.USER_WHO_RSP) {
      const n = u16(d, 4);
      let q = 8 + (cmd === P.USER_WHO_RSP ? 4 : 0);
      for (let i = 0; i < n; i++) {
        if (q + 20 > d.length) break;
        if (d[q] === 0 && q + 56 <= d.length) {
          const e = d.slice(q, q + 56);
          const nick = tygemText(e.slice(20, 30));
          const person = new Person(e.slice(4, 19), e[19], nick, e[31]);
          this.users.set(nick, { nick, name: textSc(e.slice(4, 19), e[31]), geuk: e[19], rank: tygemRank(e[19]),
                                 win: u32(e, 36), lose: u32(e, 40), pos: e[53], platform: e[54], person });
          q += 56;
        } else {
          const raw = pad(d.slice(q + 4, q + 19), 15);
          for (const [k, u] of [...this.users]) if (eq(u.person.raw, raw)) this.users.delete(k);
          // our opponent signed off during the game (their app died without leaving the room): ask the server whether
          // they're really gone, and if so halt the game as for a drop (not awaited: the answer comes through this queue)
          for (const g of this.games.values())
            if (g.phase === "play" && !g.oppGone && eq(pad(g.opp.raw, 15), raw)) void this.checkOppGone(g).catch(() => {});
          q += 20;
        }
      }
      if (cmd !== P.WHO_EVENT) await this.o.hub.broadcast(this.o.seeksMsg());
    } else if (cmd === 72) {
      this.findWait?.resolve(d);
    } else if (cmd === P.SERVER_NOTIFY) {
      // type, value, size u16, then for WORKINGINFO: count, 3 bytes, entries of idx u8, x u8, port u16, ip[4], domain flag,
      // 3 bytes, domain[64]; the game port is port + 100
      if (d[4] === WORKINGINFO && d.length >= 12) {
        const n = d[8];
        for (let i = 0, p = 12; i < n && p + 12 <= d.length; i++, p += 76) {
          const port = u16(d, p + 2) + 100, ip = `${d[p + 4]}.${d[p + 5]}.${d[p + 6]}.${d[p + 7]}`;
          // with the domain flag, the server's accelerator name (as the room servers' own: their addresses no longer
          // take connections — gobana-reports#26); otherwise its address
          const dom = d[p + 8] && p + 76 <= d.length ? workerDomain(d.slice(p + 12, p + 76)) : "";
          this.workers.set(d[p], `ws://${dom || ip}:${port}`);
        }
        this.log(`Tygem working servers: ${[...this.workers].map(([k, v]) => `${k}=${v}`).join(", ")}`);
      }
    } else if (cmd === P.INVITE_REQ) {
      await this.onInvite(d);
    } else if (cmd === P.INVITE_RSP) {
      await this.onInviteRsp(d);
    } else if (cmd === P.CREATE_RSP) {
      const room = d.length >= 6 ? u16(d, 4) : 0, bok = d.length >= 7 ? d[6] : 0, uid = d.length >= 12 ? u32(d, 8) : 0;
      const who = this.creating;
      this.creating = null;                          // the room is for this player
      if (bok !== 1) { await this.notice("Tygem couldn't create the game room"); this.fixed = null; return; }
      this.unique.set(room, uid);
      this.hostRooms.add(room);
      const opp = this.outgoing.get(who || this.fixed || "");
      if (!opp) { await this.send(P.UNJOIN_REQ, be([room, 2], [0, 1], [0, 1])); return; }
      // an older room set up for the same player is replaced by this one (and says nothing more)
      for (const [r, o] of [...this.pendingSettings]) {
        if (o.person.nick !== opp.person.nick || r === room) continue;
        this.pendingSettings.delete(r);
        await this.send(P.UNJOIN_REQ, be([r, 2], [0, 1], [0, 1])).catch(() => {});
      }
      this.pendingSettings.set(room, opp);
      this.joined.set(room, new Deferred<boolean>());
      await this.send(101, be([room, 2], [0, 1], [0, 1]));          // GAME_WHO_REQ: who is in my room
      await this.send(P.INVITE_REQ, this.inviteBody(opp.person, POS_GAMEJOIN, room));
      void this.offerSettingsSoon(room);
    } else if (cmd === P.JOIN_RSP) {
      const room = u16(d, 4), bok = d[6];
      if (this.rejoining.has(room) || (this.backIn.has(room) && bok !== 1)) {    // back into our game's room after a drop
        this.rejoining.delete(room);
        if (bok !== 1) {
          // already back in (an extra JOIN_REQ crossed with the first one's answer): that refusal says nothing
          if (this.backIn.has(room)) { this.log(`Tygem room ${room}: extra rejoin refused (${bok}) — already back in`); return; }
          await this.rejoinFailed(room, `Tygem said ${bok}`);
          return;
        }
        this.backIn.add(room);
        this.retryNoticed.delete(room);
        this.unique.set(room, u32(d, 4 + 4 + 15 + 1 + 10 + 2));
        this.leftRooms.delete(room);
        const g = this.games.get(room);
        if (g && g.phase !== "finished") g.replaying = true;   // the room's record comes again: take our own moves from it too
        else this.rejoinNew.add(room);                 // a game Gobana didn't have (it restarted): built from the room's record
        await this.send(101, be([room, 2], [0, 1], [0, 1]));
        const back = async () => {
          let h = this.games.get(room);
          for (let i = 0; i < 30 && (!h || h.phase === "finished"); i++) { await sleep(100); h = this.games.get(room); }
          if (h && h.phase !== "finished") await h.afterRejoin();
        };
        void back().catch((e) => this.log(`Tygem room ${room}: restart not sent: ${errText(e)}`));
        return;
      }
      if (bok === 1) {
        this.unique.set(room, u32(d, 4 + 4 + 15 + 1 + 10 + 2));
        await this.send(101, be([room, 2], [0, 1], [0, 1]));
      } else {
        // seen with players in the Tygem Pro app: their room is on another Tygem server, so the number points elsewhere
        await this.notice(bok === 2 ? "Couldn't join their game room — they're probably on a different Tygem server (the Tygem Pro app uses its own). Players in Tygem Lite or the Tygem website can play you."
                                    : `Couldn't join the game room (code ${bok})`);
        this.fixed = null;
      }
    } else if (cmd === 102 || cmd === 103) {         // GAME_WHO_RSP / _EVENT_RSP
      const room = u16(d, 4);
      const out = this.pendingSettings.get(room), ev = this.joined.get(room);
      if (out && ev && includes(d, rstripNul(out.person.raw))) {
        if (d.length > 12 && d[12] === 1 && cmd === 103) {     // entry mode 1: they left my room
          this.pendingSettings.delete(room);
          this.outgoing.delete(out.person.nick);
          this.fixed = null;
          await this.notice(`${out.person.nick} left the game room`);
          await this.send(P.UNJOIN_REQ, be([room, 2], [0, 1], [0, 1]));
          await this.o.hub.broadcast(this.o.seeksMsg());
        } else ev.resolve(true);
      }
      // a game going on in this room: the opponent leaving (or coming back) is all the other side hears when their app dies
      const g = this.games.get(room);
      if (cmd === 103 && g && d.length > 12 && includes(d, rstripNul(g.opp.raw))) await g.onOppLeft(d[12] === 1);
    } else if (cmd === P.MATCH_REQ) await this.onMatchReq(d);
    else if (cmd === P.MATCH_RSP) await this.onMatchRsp(d);
    else if (cmd === P.MATCH_IND) await this.onMatchInd(d);
    else {
      const room = d.length >= 6 ? u16(d, 4) : -1;
      const g = this.games.get(room);
      if (!g) return;
      if (cmd === P.MOVE_EX) {
        // the gibo number is what the Tygem client itself goes by (first move = 2)
        const data = u16(d, 6), cnt = u16(d, 12), seq = u16(d, 14);
        await g.onMove(seq || (cnt + 2), data >> 15 ? 2 : 1, (data >> 5) & 31, data & 31);
      } else if (cmd === P.MOVE) {
        const nul = d.indexOf(0, 16);
        const text = String.fromCharCode(...d.slice(16, nul < 0 ? d.length : nul));
        for (const line of text.split(/\r\n|\r|\n/)) {
          const parts = line.split(/\s+/).filter(Boolean);
          if (parts.length >= 6 && parts[0] === "STO") await g.onMove(parseInt(parts[2], 10), parseInt(parts[3], 10), parseInt(parts[4], 10), parseInt(parts[5], 10));
          // (when rejoining, the room's record also has our own lines: who sent a line is in its owner byte)
          else if (parts.length >= 3 && parts[0] === "SKI" && (d[6] !== g.owner || g.replaying))
            await g.onMove(parseInt(parts[2], 10), (d[6] === g.owner ? g.me : g.opp_color) === "black" ? 1 : 2, -1, -1);
          else if (parts.length >= 4 && parts[0] === "WIT" && (d[6] !== g.owner || g.replaying)) {
            const n = parseInt(parts[2], 10);
            if (g.replaying && n && n <= g.seq) continue;      // already applied before the drop
            if (n) g.seq = n;
            await g.applyWit(parts[3] === "1" ? "black" : "white");
          }
        }
      } else if (cmd === P.TIME) {
        if (d[6] !== g.owner && d.length >= 16) { g.onTime(u32le(d, 8), u32le(d, 12)); await this.push(g, true); }
      } else if (cmd === P.LOSE) {
        if (d[6] !== g.owner) await g.onLose();
      } else if (cmd === P.DONE) {
        const p = 8 + 15;
        await g.onDone(d[p + 1], u16(d, p + 3));
        await this.o.refreshOverview();
      } else if (cmd === P.DEAD_REQ) {
        if (d[6] !== g.owner) {
          const enough = countAskMin(g.n);                  // Tygem's own minimum moves before counting
          const ok = g.phase === "play" && (g.lastTwoPasses() || g.moves.length >= enough);
          if (ok) await g.onCountRequest();
          else {
            await this.send(P.DEAD_RSP, g.cvn(g.opp, 0));
            await this.notice(`${g.opp.nick} asked to count — too early for Tygem (${enough} moves), so Gobana said not yet`);
          }
        }
      } else if (cmd === P.DEAD_RSP) {
        if (d[6] !== g.owner) await g.onCountAnswer(d[36] === 1);
      } else if (cmd === P.USER_IND) {
        if (d[6] === g.owner) return;
        const response = d[36], subcmd = d[37];
        if (subcmd === CHILD_RESULT_RSP) {
          if (response === 1) { g.resultPartner = true; await g.checkBoth(); }
          // Their no (their app's 20 s box also says no when it runs out). Their app leaves counting only once it has
          // BOTH answers (ShowAfterBoth_ResultConfirm), so ours must go too, or it stays in counting and ignores every
          // later request to count.
          else if (g.phase === "stone removal" && !g.resultMine) await g.rejectScore(`${g.opp.nick} didn't agree with the count — play continues`);
          else if (g.phase === "stone removal") await g.backToPlay(`${g.opp.nick} didn't agree with the count — play continues`);
          // (otherwise we said no first and are back in play already: their no just closes it on their side)
        } else if (subcmd === CHILD_WITHDRAW_REQ || subcmd === CHILD_EQUAL_REQ) {
          if (g.phase !== "play") { await this.send(P.USER_IND, g.cvn(g.opp, 0, subcmd + 1, 0, 0)); return; }
          const req = { role: g.opp_color, by: g.opp.nick, state: "asked" };
          if (subcmd === CHILD_WITHDRAW_REQ) { g.undo = req; await this.ev(g, "undo", { undo: req }); }
          else { g.draw = req; await this.ev(g, "draw", { draw: req }); }
        } else if (subcmd === CHILD_DAEKUK_RESTART) await g.onOppRestart();   // back after a drop: "let's go on"
        else if (subcmd === CHILD_WITHDRAW_RSP) await g.onUndoAnswer(response === 1);
        else if (subcmd === CHILD_EQUAL_RSP) await g.onDrawAnswer(response === 1);
      } else if (cmd === P.TALK_GAME) {
        // room, owner, flag, receiver id[15] geuk, sender id[15] geuk nick[10] x sCode, receiver nick[10] x sCode,
        // colour u32, text length u16, 2 bytes, text (its first character is the sender's text code)
        if (d.length < 72) return;
        const sender = d.slice(24, 39), scode = d[51], n = u16(d, 68);
        if (this.me && eq(pad(sender, 15), this.me.raw)) return;       // our own line coming back
        const text = textSc(d.slice(72, 72 + n), scode).slice(1);
        if (text) await g.addChat({ user: tygemText(d.slice(40, 50)), text, mine: false, t: Date.now() });
      } else if (cmd === P.COUNTING_RSP) {
        await g.onCountRsp(d);
      } else if (cmd === P.BLOCK_IND) {
        // room, state, broadcast, two clock words (little-endian), progress mode, colour
        if (d.length >= 16) await g.onBlock(d[6], u32le(d, 8), u32le(d, 12));
      } else if (cmd === P.STORE_INFO) {
        if (d[6] === TYPE_PROCESS && d.length >= 20) {
          const progress = d[8], result = d[10];
          if (progress === START_DEADSTONE && g.phase === "play") await g.startCounting();
          else if ((progress === WHITE_RESULT || progress === BLACK_RESULT) && (progress === WHITE_RESULT) !== (g.me === "white") && result === 1) {
            g.resultPartner = true;
            await g.checkBoth();
          }
        }
      }
    }
  }

  // ---------- challenges ----------
  inviteBody(to: Person, pos: number, room = 0): Uint8Array {
    const me = this.me!;
    return cat(to.raw, Uint8Array.from([to.geuk]), pad(utf8(to.nick), 10), Uint8Array.from([0, to.scode]),
               me.raw, Uint8Array.from([me.geuk]), pad(utf8(me.nick), 10), Uint8Array.from([0, me.scode]),
               be([pos, 1], [0, 1], [room, 2], [0, 4], [0, 4], [0, 4], [15, 1], [0, 1], [0, 2]));
  }

  parseInvite(d: Uint8Array): [Person, Person, string, number, number, number] {
    const [to] = parsePerson(d, 4);
    const [frm, frmName] = parsePerson(d, 32);
    return [to, frm, frmName, d[60], d[61], u16(d, 62)];
  }

  async challenge(nick: string, settings: Json) {
    await this.ensure();
    let u = this.users.get(nick);
    if (!u) {                          // not in this room's list: look the account up by name
      await this.find(nick).catch(() => null);
      const p = this.found.get(nick);
      if (!p) throw new Error(`${nick} isn't online on Tygem (or isn't in the player list any more)`);
      u = { nick: p.nick, person: p };
    }
    if ([...this.games.values()].some((g) => ["play", "stone removal", "ending"].includes(g.phase))) throw new Error("Finish your current Tygem game first");
    const size = settings.size ?? 19;
    if (!(size in POS_FOR_SIZE)) throw new Error("Tygem games are 19×19, 13×13 or 9×9");
    this.outgoing.set(u.person.nick, { person: u.person, settings, t: now() });
    await this.send(P.INVITE_REQ, this.inviteBody(u.person, POS_FOR_SIZE[size]));
    await this.o.hub.broadcast(this.o.seeksMsg());
  }

  async onInvite(d: Uint8Array) {
    const [, frm, name, pos, , room] = this.parseInvite(d);
    if (pos === POS_GAMEJOIN) {           // "join my room": only from someone whose challenge we just accepted
      if (this.fixed === frm.nick) await this.leaveFinished();
      if (this.fixed === frm.nick) await this.joinRoom(room, 0);
      return;
    }
    const declined = (text: string) => {
      this.o.hub.declined?.unshift({ server: "tygem", from: frm.nick, text, at: Date.now() });
      if (this.o.hub.declined) this.o.hub.declined.length = Math.min(this.o.hub.declined.length, 20);
    };
    if (!(pos in SIZE_FOR_POS)) {
      // A kind of game Gobana can't play (the Tygem app's "9-Line Request" is a Go Server game, pos 101). This used
      // to answer REJECT_OTHERINVITE, which the Tygem app shows as "… is currently negotiating another game": the
      // honest answer is REJECT_SETUP ("doesn't take these requests"), and Gobana says what came in.
      await this.send(P.INVITE_RSP, this.rspBody(frm, pos, room, RSP.SETUP));
      const what = POS_OTHER[pos] ?? `a kind of game Gobana doesn't know (${pos})`;
      declined(what);
      await this.notice(`${frm.nick} asked for ${what}, which Gobana can't play — Tygem told them you don't take that kind of request. A regular game request (9×9, 13×13 or 19×19) works`);
      return;
    }
    if ([...this.games.values()].some((g) => ["play", "stone removal", "ending"].includes(g.phase))) {
      await this.send(P.INVITE_RSP, this.rspBody(frm, pos, room, RSP.ONDAEKUK));
      return;
    }
    if (this.o.hub.available?.("tygem") === false) {          // not taking games on Tygem: its own "doesn't take challenges" answer
      await this.send(P.INVITE_RSP, this.rspBody(frm, pos, room, RSP.SETUP));
      declined(`${SIZE_FOR_POS[pos]}×${SIZE_FOR_POS[pos]}`);
      return;
    }
    const old = this.requests.get(frm.nick);
    if (old?.timer) clearTimeout(old.timer);
    const r: Json = { person: frm, pos, room, t: now(), name, rank: tygemRank(frm.geuk) };
    // Every request gets an answer: one not answered while the Tygem app still waits for it (15 s, its TIME_WAITREQ)
    // is closed the way the Tygem client closes a request box that ran out: INVITE_RSP 0 (REJECT_BUTTON, as No).
    r.timer = setTimeout(() => {
      if (this.requests.get(frm.nick) !== r) return;
      this.requests.delete(frm.nick);
      void this.send(P.INVITE_RSP, this.rspBody(frm, pos, room, RSP.NO)).catch(() => {});
      void this.inviteGone(frm.nick).catch(() => {});
      void this.notice(`${frm.nick}'s game request ran out (Tygem keeps it for ${REQUEST_WAIT_S} seconds)`).catch(() => {});
      void this.o.hub.broadcast(this.o.seeksMsg()).catch(() => {});
    }, this.requestWaitMs);
    (r.timer as { unref?: () => void }).unref?.();
    this.requests.set(frm.nick, r);
    await this.notice(`${frm.nick} (${tygemRank(frm.geuk)}) wants to play you (${SIZE_FOR_POS[pos]}×${SIZE_FOR_POS[pos]}) — answer in the Play tab within ${REQUEST_WAIT_S} seconds`);
    // the page's invitation card (Accept / Decline with a countdown), as for other servers' invitations; the notice
    // above is its toast
    await this.o.hub.broadcast({ ev: "invite", server: this.o.name, from: frm.nick, challenge_id: "req:" + frm.nick, direct: true,
                                 text: `${SIZE_FOR_POS[pos]}×${SIZE_FOR_POS[pos]} · ${tygemRank(frm.geuk)}`, secs: Math.round(this.requestWaitMs / 1000),
                                 silent: true, accepted: "Accepted ✓ — their game settings come next" });
    await this.o.hub.broadcast(this.o.seeksMsg());
  }

  /** The request is over (answered, ran out, closed): its card goes from the page. */
  inviteGone(nick: string) {
    return this.o.hub.broadcast({ ev: "invite_gone", server: this.o.name, challenge_id: "req:" + nick });
  }

  /** PK_GAME_IMMEDIATE_IND (220) from the server: its auto-match ("search the lobby") offers us as the partner for
   *  someone's automatic matching (m_Type 0 = offer, m_PlayType 4 = 19×19 / 5 = 9×9). The Tygem client shows a 5 s
   *  box and answers with the same packet: m_Type 1, m_Response 1 / 0, m_bAutoReject (1 when its settings refuse game
   *  invitations), m_RecvID := m_SendID (the partner), everything else as it came. Gobana can't follow an
   *  auto-match through, so it says no at once, as the client does with game invitations turned off.
   *  Body: Type, PlayType, Response, bAutoReject, RecvID[15] (at 4), RecvBDRank, RecvNick[10], …, SendID[15] at 52. */
  async onImmediate(d: Uint8Array) {
    const body = d.slice(4);
    if (body.length < 67 || body[0] !== 0) return;          // only the server's offers
    const partner = tygemText(body.slice(52, 67));
    body[0] = 1; body[2] = 0; body[3] = 1;
    body.set(body.slice(52, 67), 4);
    await this.send(P.IMMEDIATE_IND, body);
    this.log(`Tygem: auto-match offer with ${partner} (play type ${body[1]}) declined`);
    this.o.hub.declined?.unshift({ server: "tygem", from: partner, text: "Tygem auto-match", at: Date.now() });
    if (this.o.hub.declined) this.o.hub.declined.length = Math.min(this.o.hub.declined.length, 20);
  }

  /** how long an incoming request can be answered: the Tygem app forgets its request after 15 s (TIME_WAITREQ), so a
   *  later yes would go nowhere */
  requestWaitMs = REQUEST_WAIT_S * 1000;

  /** Close every open request to us with an answer (signing out, or starting another game). */
  async closeRequests(response: number) {
    for (const [nick, r] of [...this.requests]) {
      this.requests.delete(nick);
      if (r.timer) clearTimeout(r.timer);
      await this.send(P.INVITE_RSP, this.rspBody(r.person, r.pos, r.room, response)).catch(() => {});
      await this.inviteGone(nick).catch(() => {});
    }
  }

  rspBody(to: Person, pos: number, room: number, response: number): Uint8Array {
    const body = this.inviteBody(to, pos, room);
    body[57] = response;
    return body;
  }

  async answer(nick: string, accept: boolean) {
    const r = this.requests.get(nick);
    this.requests.delete(nick);
    if (!r) { await this.inviteGone(nick).catch(() => {}); throw new Error("That request has expired"); }
    if (r.timer) clearTimeout(r.timer);
    await this.inviteGone(nick).catch(() => {});
    if (accept && now() - r.t > REQUEST_WAIT_S) {
      // the Tygem app has given up on it: close it as a run-out box does (0), don't accept it
      await this.send(P.INVITE_RSP, this.rspBody(r.person, r.pos, r.room, RSP.NO)).catch(() => {});
      await this.o.hub.broadcast(this.o.seeksMsg());
      throw new Error("That request has expired");
    }
    if (accept) {
      this.fixed = nick;
      this.fixedSize = SIZE_FOR_POS[r.pos] ?? 19;
    }
    await this.send(P.INVITE_RSP, this.rspBody(r.person, r.pos, r.room, accept ? RSP.YES : RSP.NO));
    await this.o.hub.broadcast(this.o.seeksMsg());
  }

  async onInviteRsp(d: Uint8Array) {
    const [, frm, , , response] = this.parseInvite(d);
    const out = this.outgoing.get(frm.nick);
    if (!out) return;
    if (response !== 1) {
      this.outgoing.delete(frm.nick);
      // The Tygem app's Yes / No box for a challenge closes after about 7 seconds and then sends the same answer as
      // No. A "no" that late is that (the challenge is over on their side too): say so, rather than "declined".
      if ((response === 0 && now() - out.t >= INVITE_BOX_SECONDS - 1.5) || response === 19) {
        await this.notice(`${frm.nick} didn't answer in time (Tygem gives about ${INVITE_BOX_SECONDS} seconds)`);
        await this.o.hub.broadcast(this.o.seeksMsg());
        return;
      }
      const why = ({ 0: "declined", 10: "is already playing", 11: "is busy with another request", 12: "doesn't take challenges",
        13: "doesn't accept those settings", 14: "has blocked you", 19: "didn't answer", 15: "can't play: the game needs a fee", 20: "isn't on Tygem's Global server right now (the Tygem Pro app and Tygem's other servers can't be reached from here)", 21: "can't take more games right now" } as Json)[response] ?? `said no (${response})`;
      await this.notice(`${frm.nick} ${why}`);
      await this.o.hub.broadcast(this.o.seeksMsg());
      return;
    }
    if (this.creating && this.creating !== frm.nick && now() - this.creatingT < 30) {
      this.outgoing.delete(frm.nick);
      await this.notice(`${frm.nick} also accepted, but you're already starting a game with ${this.creating}`);
      return;
    }
    this.fixed = this.creating = frm.nick;
    this.creatingT = now();
    // challenges to us still waiting for an answer: we're starting another game now, so say no to them first (an
    // open incoming request kept our own accepted challenge from getting its room)
    // (REJECT_OTHERINVITE is the truth here: we are negotiating another game)
    await this.closeRequests(RSP.OTHERINVITE);
    await this.leaveFinished();       // Tygem won't make a new room while we're still in a finished game's room
    const size = out.settings.size ?? 19;
    const setup = LINE_SETUP[size] ?? 0;
    const userdef = ((0 | (setup << 8)) << 16) >>> 0;
    await this.send(P.CREATE_REQ, cat(Uint8Array.from([0, setup]), new Uint8Array(12), Uint8Array.from([0, 255]), be([0, 2]),
                                      Uint8Array.from([0, 0, 0, 0]), be([0, 2], [userdef, 4]), Uint8Array.from([0, 0, size, 0])));
    // no room within a few seconds: say so and clear it, so this accepted challenge doesn't block the next ones
    const nick = frm.nick, t0 = this.creatingT;
    const t = setTimeout(() => {
      if (this.creating !== nick || this.creatingT !== t0) return;
      this.creating = null;
      if (this.fixed === nick) this.fixed = null;
      this.outgoing.delete(nick);
      void this.notice(`${nick} accepted, but Tygem didn't open a game room — send the challenge again`).catch(() => {});
      void this.o.hub.broadcast(this.o.seeksMsg()).catch(() => {});
    }, this.createWaitMs);
    (t as { unref?: () => void }).unref?.();
  }
  createWaitMs = 10000;

  /** A game still being played in this room (room numbers come round again, so a finished one doesn't count). */
  liveGame(room: number) { const g = this.games.get(room); return !!g && g.phase !== "finished"; }

  /** Leave finished games' rooms a moment after the result (the other client may still be sending its DONE). */
  leaveSoonMs = 3000;
  leaveSoon() {
    const t = setTimeout(() => { void this.leaveFinished(); }, this.leaveSoonMs);
    (t as { unref?: () => void }).unref?.();
  }

  /** Leave the rooms of finished games (the game stays in the list). */
  async leaveFinished() {
    for (const [room, g] of this.games) {
      if (g.phase !== "finished" || this.leftRooms.has(room)) continue;
      this.leftRooms.add(room);
      try { await this.send(P.UNJOIN_REQ, be([room, 2], [0, 1], [0, 1])); } catch (e) { this.log(`Tygem room ${room}: not left: ${errText(e)}`); }
    }
  }

  /** As the room's host, send the settings once the other player is in; give up (and leave) if they never agree. */
  async offerSettingsSoon(room: number) {
    const ev = this.joined.get(room);
    try { await withTimeout(ev!.promise, this.offerWaitMs, "never joined"); } catch { this.log(`Tygem room ${room}: partner never joined`); }
    for (const wait of [30, 60]) {
      if (this.liveGame(room) || !this.pendingSettings.has(room)) return;
      await this.sendMatchReq(room);
      for (let i = 0; i < wait; i++) {
        await sleep(1000);
        if (this.liveGame(room) || !this.pendingSettings.has(room)) return;
      }
    }
    const out = this.pendingSettings.get(room);
    this.pendingSettings.delete(room);
    await this.send(P.UNJOIN_REQ, be([room, 2], [0, 1], [0, 1]));
    if (!out) return;
    // only about the room being set up: not if a game with this player is going on (an older room's leftover)
    const playing = [...this.games.values()].some((g) => g.opp.nick === out.person.nick && g.phase !== "finished");
    if (playing) return;
    if (this.fixed === out.person.nick) this.fixed = null;
    this.outgoing.delete(out.person.nick);
    await this.notice(`${out.person.nick} didn't start the game — room closed`);
    await this.o.hub.broadcast(this.o.seeksMsg());
  }

  matchBody(room: number, sender: Person, receiver: Person, st: Json, response = 0): Uint8Array {
    const [main, per, cnt] = TIMES[st.time ?? "live"] ?? TIMES.live;
    const color = st.color ?? "automatic";
    // dolsel in the settings (MATCH_REQ / MATCH_RSP) and MATCH_IND: 1 = the packet's sender plays WHITE, 0 = Black,
    // 2 = by lot. From the Tygem client: its settings text is "White: sender vs Black: receiver" when dolsel is 1, and
    // MATCH_IND's GetWhite() is the room's host when dolsel != 0. (Confirmed live 2026-12-04: the Tygem app hosting
    // as White sent 1.) Until then Gobana read 1 as "the sender plays Black".
    if (!("_dolsel" in st)) st._dolsel = color === "black" ? 0 : color === "white" ? 1 : (Math.random() < 0.5 ? 0 : 1);   // pick once
    const dolsel = st._dolsel;
    const kind = st.ranked ? 0 : 1;                  // UPDOWN (rated) / FRIEND
    return cat(receiver.raw, Uint8Array.from([receiver.geuk]), sender.raw, Uint8Array.from([sender.geuk]),
               be([room, 2], [main, 2], [per, 1], [cnt, 1], [0, 1], [0, 1], [dolsel, 1], [0, 1], [kind, 1], [response, 1]),
               be([0, 4], [0, 4]), new Uint8Array(8),
               pad(utf8(receiver.nick), 10), Uint8Array.from([0, receiver.scode]),
               pad(utf8(sender.nick), 10), Uint8Array.from([0, sender.scode]),
               be([0, 2], [0, 2], [0, 1], [15, 1], [15, 1], [0, 1], [0, 2], [0, 2], [0, 1], [0, 1], [0, 1], [0, 1], [0, 4]));
  }

  async sendMatchReq(room: number) {
    const out = this.pendingSettings.get(room);
    if (!out || out.modifies) return;               // after a counter-offer, only answer theirs
    await this.send(P.MATCH_REQ, this.matchBody(room, this.me!, out.person, out.settings));
  }

  parseQcn(d: Uint8Array): Json {
    let p = 4;
    const m: Json = { recv_raw: d.slice(p, p + 15), r_geuk: d[p + 15], send_raw: d.slice(p + 16, p + 31), s_geuk: d[p + 31] };
    p += 32;
    Object.assign(m, { room: u16(d, p), time: u16(d, p + 2), sec: d[p + 4], seccnt: d[p + 5], rule: d[p + 6], dum: d[p + 7],
                       dolsel: d[p + 8], back: d[p + 9], kind: d[p + 10], response: d[p + 11] });
    p += 12 + 8 + 8;
    m.r_nick = tygemText(d.slice(p, p + 10)); m.r_scode = d[p + 11]; p += 12;
    m.s_nick = tygemText(d.slice(p, p + 10)); m.s_scode = d[p + 11]; p += 12;
    m.fischer = p + 4 < d.length ? d[p + 4] : 0;
    return m;
  }

  /** how long a host's settings offer can be answered here before Gobana says no to it */
  offerAnswerMs = OFFER_WAIT_S * 1000;

  /** The host offers settings: show them as a card (Accept / Decline, with how long is left) and let the person decide. */
  async onMatchReq(d: Uint8Array) {
    const m = this.parseQcn(d);
    if (this.fixed !== m.s_nick) return;
    if (m.response === 3) {                          // host gave up
      const o = this.offers.get(m.s_nick);
      if (o?.timer) clearTimeout(o.timer);
      this.offers.delete(m.s_nick);
      this.fixed = null;
      await this.offerGone(m.s_nick);
      await this.notice(`${m.s_nick} cancelled the game`);
      await this.send(P.UNJOIN_REQ, be([m.room, 2], [0, 1], [0, 1]));
      await this.o.hub.broadcast(this.o.seeksMsg());
      return;
    }
    const size = this.fixedSize;
    // dolsel 1 = the host (the sender) plays White, so we (the receiver) play Black; handicap stones are Black's
    const mine = m.dolsel === 1 ? "black" : m.dolsel === 0 ? "white" : null;
    const colour = mine === "black" ? "you play Black" : mine === "white" ? "you play White" : "colours by lot";
    const stonesFor = mine === "black" ? " for you" : mine === "white" ? ` for ${m.s_nick}` : "";
    const extra = m.rule > 1 ? `${m.rule} handicap stones${stonesFor}${m.rule > 9 ? " (Gobana plays 2 to 9: Accept asks for an even game instead)" : ""}` : `komi ${fmtG(6.5 - m.dum)}`;
    const text = `${size}×${size} · ${Math.floor(m.time / 60)} min + ${m.seccnt}×${m.sec}s · ${m.kind === 0 ? "rated" : "friendly"} · ${colour} · ${extra}`;
    const old = this.offers.get(m.s_nick);
    if (old?.timer) clearTimeout(old.timer);
    const o: Json = { d: d.slice(), t: now(), text, room: m.room };
    // not answered in time: say no (MATCH_RSP 0 and leave the room), as when it's declined
    o.timer = setTimeout(() => { void this.expireOffer(m.s_nick, o); }, this.offerAnswerMs);
    (o.timer as { unref?: () => void }).unref?.();
    this.offers.set(m.s_nick, o);
    await this.notice(`${m.s_nick}'s game settings: ${text} — Accept or Decline in the Play tab`);
    // the page's card, in the same place as the request was (whatever server Play shows)
    await this.o.hub.broadcast({ ev: "invite", server: this.o.name, from: m.s_nick, challenge_id: "set:" + m.s_nick, direct: true,
                                 kind: "settings", text, secs: Math.round(this.offerAnswerMs / 1000), silent: true,
                                 accepted: "Accepted ✓ — the game starts when Tygem opens it" });
    await this.o.hub.broadcast(this.o.seeksMsg());
  }

  /** The settings offer is over (answered, expired, withdrawn): its card goes from the page. */
  offerGone(nick: string) {
    return this.o.hub.broadcast({ ev: "invite_gone", server: this.o.name, challenge_id: "set:" + nick });
  }

  async expireOffer(nick: string, o: Json) {
    if (this.offers.get(nick) !== o) return;          // answered (or replaced) already
    await this.answerOffer(nick, false).catch(() => {});
    await this.notice(`${nick}'s game settings weren't answered in time — Gobana said no and left the room`).catch(() => {});
  }

  async answerOffer(nick: string, accept: boolean) {
    const off = this.offers.get(nick);
    this.offers.delete(nick);
    await this.offerGone(nick).catch(() => {});
    if (!off) throw new Error("Those settings are no longer on offer");
    if (off.timer) clearTimeout(off.timer);
    const d: Uint8Array = off.d;
    const m = this.parseQcn(d);
    // more than 9 handicap stones: accepting sends the settings back without the stones, at komi 6.5
    // (the Tygem app's "change the conditions" answer; the host's app shows them to accept)
    const even = accept && m.rule > 9;
    const body = d.slice(4);
    // swap sender and receiver: id+geuk blocks and nick blocks, flip the colour, response 1
    body.set(d.slice(4 + 16, 4 + 32), 0); body.set(d.slice(4, 4 + 16), 16);
    const nickAt = 32 + 12 + 8 + 8;
    const rBlk = body.slice(nickAt, nickAt + 12), sBlk = body.slice(nickAt + 12, nickAt + 24);
    body.set(sBlk, nickAt); body.set(rBlk, nickAt + 12);
    const dsAt = 32 + 2 + 2 + 4;
    if (body[dsAt] === 0 || body[dsAt] === 1) {
      body[dsAt] ^= 1;
      // the colour we agreed to (our answer's dolsel is from our side: 1 = we, now the sender, play White). Kept for
      // the start notice, in case its colour doesn't come the way we read it.
      if (accept) this.agreedColour.set(m.room, body[dsAt] === 1 ? "white" : "black");
    }
    body[dsAt + 3] = accept ? (even ? 2 : 1) : 0;
    if (even) { body[dsAt - 2] = 0; body[dsAt - 1] = 0; }       // no handicap stones, komi 6.5
    await this.send(P.MATCH_RSP, body);
    if (even) await this.notice(`Asked ${nick} for an even game (no handicap stones, komi 6.5) — waiting for them to agree`);
    if (!accept) { this.fixed = null; await this.send(P.UNJOIN_REQ, be([m.room, 2], [0, 1], [0, 1])); }
    else if (!even) this.watchStart(m.room, nick, off.text);
    await this.o.hub.broadcast(this.o.seeksMsg());
  }

  /** Both players said yes: the game should start (MATCH_IND) within seconds. If it doesn't, Tygem turned the
   *  settings down without a word (seen with 19×19, 1 min + 3×20s): say so and close the room, not wait forever. */
  watchStart(room: number, nick: string, terms: string) {
    const t0 = now();
    const timer = setTimeout(() => {
      void (async () => {
        if ((this.startedAt.get(room) ?? 0) >= t0) return;
        this.log(`Tygem room ${room}: no game ${this.startWaitMs / 1000}s after both accepted (${terms})`);
        this.pendingSettings.delete(room);
        this.outgoing.delete(nick);
        this.agreedColour.delete(room);
        if (this.fixed === nick) this.fixed = null;
        await this.notice(`Tygem didn't start the game with ${nick} (${terms}). It may not allow that clock on this board size — try another time setting`);
        try { await this.send(P.UNJOIN_REQ, be([room, 2], [0, 1], [0, 1])); } catch { /* gone already */ }
        await this.o.hub.broadcast(this.o.seeksMsg());
      })().catch((e) => this.log(`Tygem room ${room}: start check: ${errText(e)}`));
    }, this.startWaitMs);
    (timer as { unref?: () => void }).unref?.();
  }

  async onMatchRsp(d: Uint8Array) {
    const m = this.parseQcn(d);
    const room = m.room;
    const out = this.pendingSettings.get(room);
    if (!out) return;
    if (m.response === 2 && (out.modifies ?? 0) < 3) {
      // MATCH_RSP_MODIFY: they changed the conditions. Take theirs and offer them back (the Tygem app's "retry").
      // Their dolsel is from their side (1 = they, the sender, play White): ours is the other one.
      out.modifies = (out.modifies ?? 0) + 1;
      const st = out.settings;
      st._dolsel = m.dolsel === 0 || m.dolsel === 1 ? 1 - m.dolsel : m.dolsel;
      st._time = [m.time, m.sec, m.seccnt];
      st.ranked = m.kind === 0;
      const b = d.slice(4);
      b.set(d.slice(4 + 16, 4 + 32), 0); b.set(d.slice(4, 4 + 16), 16);
      b.set(d.slice(4 + 72, 4 + 84), 60); b.set(d.slice(4 + 60, 4 + 72), 72);
      b[40] = st._dolsel;
      b[43] = 2;
      this.log(`Tygem room ${room}: ${out.person.nick} changed the settings; offering them back`);
      await this.send(P.MATCH_REQ, b);
      return;
    }
    if (m.response !== 1) {
      this.pendingSettings.delete(room);
      this.outgoing.delete(out.person.nick);
      this.fixed = null;
      await this.notice(`${out.person.nick} didn't agree to the game settings`);
      await this.send(P.UNJOIN_REQ, be([room, 2], [0, 1], [0, 1]));
      await this.o.hub.broadcast(this.o.seeksMsg());
      return;
    }
    // MATCH_IND: sender = host (me), receiver = partner; dolsel as in our settings (1 = the host plays White)
    const st = out.settings;
    const size = st.size ?? 19;
    const [main, per, cnt] = st._time ?? TIMES[st.time ?? "live"] ?? TIMES.live;
    const dolsel = st._dolsel ?? 0;
    const kind = st.ranked ? 0 : 1;
    const rcv: Person = out.person, snd = this.me!;
    this.watchStart(room, rcv.nick, `${size}×${size}, ${Math.floor(main / 60)} min + ${cnt}×${per}s`);
    await this.send(P.MATCH_IND, cat(be([room, 2], [0, 1], [1, 1]), rcv.raw, Uint8Array.from([rcv.geuk]), snd.raw, Uint8Array.from([snd.geuk]),
      be([main, 2], [per, 1], [cnt, 1], [0, 1], [0, 1], [dolsel, 1], [0, 1], [1, 1], [kind, 1], [0, 1], [0, 1]),
      be([0, 4], [0, 4]), Uint8Array.from([0, 0, 0, 0]),
      pad(utf8(rcv.nick), 10), Uint8Array.from([0, rcv.scode]), pad(utf8(snd.nick), 10), Uint8Array.from([0, snd.scode]),
      be([0, 2], [0, 2], [0, 4], [0, 1], [15, 1], [15, 1], [size, 1], [0, 2], [0, 2], [0, 1], [0, 1], [0, 1], [0, 1], [0, 4])));
  }

  async onMatchInd(d: Uint8Array) {
    const m = parseMatch(d);
    const room = m.room;
    const had = this.games.get(room);
    if (had && had.phase !== "finished") return;
    const me = this.me!.nick;
    if (me !== m.r_nick && me !== m.s_nick) return;
    if (m.rule > 9) {
      this.fixed = null; this.agreedColour.delete(room); this.pendingSettings.delete(room);
      await this.notice(`The Tygem game in room ${room} has ${m.rule} handicap stones, more than Gobana can play — please play it in the Tygem app`);
      return;
    }
    const iAmSender = m.s_nick === me;
    const senderWhite = m.dolsel === 1;
    const myColor = this.agreedColour.get(room) ?? (iAmSender === senderWhite ? "white" : "black");
    this.agreedColour.delete(room);
    const oppNick = iAmSender ? m.r_nick : m.s_nick;
    const off = iAmSender ? 8 : 8 + 16;
    const opp = new Person(d.slice(off, off + 15), d[off + 15], oppNick, 0);
    const out = this.outgoing.get(oppNick);
    this.outgoing.delete(oppNick);
    if (out) opp.scode = out.person.scode;
    else { const u = this.users.get(oppNick); if (u) opp.scode = u.person.scode; }
    m.backallow = d.length > 47 ? d[47] : 0;      // after the colour byte: undo allowed (1) or "Undo impossible" (0)
    m.fischer = d.length > 99 ? d[96] : 0;
    m.boardsize = d.length > 99 ? d[99] : 19;
    if (![9, 13, 19].includes(m.boardsize)) m.boardsize = ((this.pendingSettings.get(room) || {}).settings || {}).size ?? 19;
    if (![0, 1, 2].includes(m.fischer)) m.fischer = 0;
    this.pendingSettings.delete(room);
    // an older room set up for the same player is over now: no "room closed" notice about it later
    for (const [r, o] of [...this.pendingSettings]) if (o.person.nick === oppNick) this.pendingSettings.delete(r);
    this.fixed = null;
    const rebuilt = this.rejoinNew.delete(room);
    // the room's host sends MATCH_IND (its sender), so a game rebuilt after a restart knows who hosts
    const g = new HumanGame(this, room, m, myColor, opp, this.hostRooms.has(room) || (rebuilt && iAmSender));
    if (rebuilt) { g.replaying = true; g.halted = true; g.dropped = true; }
    this.games.set(room, g);
    this.startedAt.set(room, now());
    this.leftRooms.delete(room);
    await this.o.hub.broadcast(this.o.seeksMsg());
    await this.push(g);
    await this.o.refreshOverview();
  }

  // ---------- to the page ----------
  async push(g: HumanGame, clockOnly = false) {
    if (clockOnly) { await this.o.hub.broadcast({ ev: "clock", server: this.o.name, game_id: g.id, clock: g.clockMsg() }); return; }
    await this.o.hub.broadcast({ ev: "game", server: this.o.name, game: this.o.normHuman(g) });
    await this.o.refreshOverview();
  }

  notice(text: string) { return this.o.notice(text); }

  /** an event about one game (undo, draw, count, chat) */
  ev(g: HumanGame, kind: string, body: Json) { return this.o.hub.broadcast({ ev: kind, server: this.o.name, game_id: g.id, ...body }); }

  seeks(): Json[] {
    const out: Json[] = [];
    const t = now();
    for (const [nick, r] of [...this.requests]) {
      if (t - r.t > REQUEST_WAIT_S + 2) continue;      // (its timer answers and removes it)
      out.push({ id: "req:" + nick, user: nick, rank: r.rank, request: true, size: `${SIZE_FOR_POS[r.pos]}×${SIZE_FOR_POS[r.pos]}`, time: "", width: SIZE_FOR_POS[r.pos] });
    }
    for (const [nick, o] of [...this.offers]) {
      if (t - o.t > 120) { if (!o.expiring) { o.expiring = true; void this.expireOffer(nick, o); } continue; }
      out.push({ id: "set:" + nick, user: nick, rank: "", request: true, offer: true, size: o.text, time: "", width: null });
    }
    for (const [nick, o] of [...this.outgoing]) {
      if (t - o.t > 90) { this.outgoing.delete(nick); continue; }
      const st = o.settings;
      out.push({ id: "out:" + nick, user: `Waiting for ${nick} to answer…`, rank: "", mine: true,
                 size: `${st.size ?? 19}×${st.size ?? 19}`, time: "challenge sent", width: st.size ?? 19 });
    }
    const myname = this.me ? this.me.nick : "";
    const mine = this.me ? this.me.geuk : 10;
    // nearest ranks first, people waiting for a game before people playing
    const users = [...this.users].sort(([, a], [, b]) =>
      (Math.abs(a.geuk - mine) - Math.abs(b.geuk - mine)) || (Number(a.pos !== 0) - Number(b.pos !== 0)) || (b.geuk - a.geuk));
    for (const [nick, u] of users) {
      if (nick === myname) continue;
      const state = ({ 0: "waiting", 1: "playing" } as Json)[u.pos] ?? "busy";
      out.push({ id: nick, user: nick + (u.name && u.name !== nick ? ` (${u.name})` : ""), rank: u.rank, player: true,
                 looking: u.pos === 0, time: `${u.win}–${u.lose} · ${state}`, width: null });
    }
    return out;
  }
}
