/**
 * Playing Tygem's KataGo AI. Port of tygem_ai.py: a WebSocket to the AI server, the account's login (mode 1), then GTP
 * in PK_GTP_REQ (222) / PK_GTP_RSP (223). Like the Tygem app, ConnorGo keeps the board, the clock and the scoring,
 * and sends the result (GAME_DONE_IND, 114) at the end.
 */
import type { WebSocketConn } from "./platform";
import type { Hub } from "./hub";
import { cat, utf8 } from "./bytes";
import { addCrc, be, loginBody, PacketSplitter, pongValue, u32 } from "./tygem";
import { Deferred, errText, Mutex, sleep, withTimeout, type Json } from "./util";

export const AI_URL = "ws://121.189.9.18:12430";
const LETTERS = "ABCDEFGHJKLMNOPQRST";
const WIN: Record<string, number> = { black: 0, white: 1, draw: 2, black_resign: 3, white_resign: 4, black_time: 7, white_time: 8 };
export const LEVELS = Array.from({ length: 18 }, (_, i) => i);   // Tygem grades 0 = 18k ... 17 = 1k
const TIMES: Record<string, [number, number, number]> = { "5m": [300, 30, 3], "10m": [600, 30, 3], "20m": [1200, 30, 3], "30m": [1800, 60, 3], byo: [0, 10, 3] };

export const gradeRank = (g: number) => (g < 18 ? `${18 - g}k` : `${g - 17}d`);

function* neighbours(x: number, y: number, n: number): Generator<[number, number]> {
  if (x > 0) yield [x - 1, y];
  if (x < n - 1) yield [x + 1, y];
  if (y > 0) yield [x, y - 1];
  if (y < n - 1) yield [x, y + 1];
}
const k = (x: number, y: number) => `${x},${y}`;

/** A Go board with captures, ko and suicide, and territory scoring (Tygem's Korean rules). */
export class Board {
  b: number[][];
  caps: Record<number, number> = { 1: 0, 2: 0 };    // stones captured BY colour
  ko: [number, number] | null = null;
  constructor(public n: number) { this.b = Array.from({ length: n }, () => new Array(n).fill(0)); }

  copy(): Board {
    const t = new Board(this.n);
    t.b = this.b.map((r) => [...r]); t.ko = this.ko; t.caps = { ...this.caps };
    return t;
  }

  group(x: number, y: number): [Map<string, [number, number]>, Set<string>] {
    const c = this.b[y][x];
    const seen = new Map<string, [number, number]>([[k(x, y), [x, y]]]), libs = new Set<string>();
    const st: [number, number][] = [[x, y]];
    while (st.length) {
      const [px, py] = st.pop()!;
      for (const [nx, ny] of neighbours(px, py, this.n)) {
        const v = this.b[ny][nx];
        if (v === 0) libs.add(k(nx, ny));
        else if (v === c && !seen.has(k(nx, ny))) { seen.set(k(nx, ny), [nx, ny]); st.push([nx, ny]); }
      }
    }
    return [seen, libs];
  }

  /** Place a stone; returns an error string or null. */
  play(x: number, y: number, c: number): string | null {
    x = Math.trunc(Number(x)); y = Math.trunc(Number(y)); c = Number(c);   // numbers only, never property names
    if (!(x >= 0 && x < this.n && y >= 0 && y < this.n)) return "off the board";
    if (this.b[y][x]) return "that point is taken";
    if (this.ko && this.ko[0] === x && this.ko[1] === y) return "ko — you can't retake yet";
    this.b[y][x] = c;
    const opp = 3 - c;
    const taken: [number, number][] = [];
    for (const [nx, ny] of neighbours(x, y, this.n)) {
      if (this.b[ny][nx] === opp) {
        const [g, libs] = this.group(nx, ny);
        if (!libs.size) for (const [gx, gy] of g.values()) { taken.push([gx, gy]); this.b[gy][gx] = 0; }
      }
    }
    const [g, libs] = this.group(x, y);
    if (!libs.size) { this.b[y][x] = 0; return "suicide isn't allowed"; }
    this.caps[c] += taken.length;
    this.ko = taken.length === 1 && g.size === 1 && libs.size === 1 ? taken[0] : null;
    return null;
  }

  /** Territory + prisoners (+ komi for White). dead: stones marked dead. deadPoints: whether the points the dead
   *  stones stood on count as territory (usual Korean / Japanese counting); Tygem's own count of a game with a person
   *  counts a dead stone once, as a prisoner only (false). */
  score(dead: Iterable<[number, number]>, komi: number, deadPoints = true): Json {
    const b = this.b.map((r) => [...r]);
    const pris = { ...this.caps };
    const deadAt = new Set<string>();
    for (const [dx, dy] of dead) { const x = Math.trunc(Number(dx)), y = Math.trunc(Number(dy)); const c = Number(b[y]?.[x]); if (c) { pris[3 - c] += 1; b[y][x] = 0; deadAt.add(k(x, y)); } }
    const terr: Record<number, number> = { 1: 0, 2: 0 };
    const seen = new Set<string>();
    for (let y = 0; y < this.n; y++) for (let x = 0; x < this.n; x++) {
      if (b[y][x] || seen.has(k(x, y))) continue;
      const region = new Set([k(x, y)]), border = new Set<number>(), st: [number, number][] = [[x, y]];
      while (st.length) {
        const [px, py] = st.pop()!;
        for (const [nx, ny] of neighbours(px, py, this.n)) {
          const v = b[ny][nx];
          if (v) border.add(v);
          else if (!region.has(k(nx, ny))) { region.add(k(nx, ny)); st.push([nx, ny]); }
        }
      }
      for (const r of region) seen.add(r);
      if (border.size === 1) terr[[...border][0]] += region.size - (deadPoints ? 0 : [...region].filter((r) => deadAt.has(r)).length);
    }
    return { black: terr[1] + pris[1], white: terr[2] + pris[2] + komi,
             black_terr: terr[1], white_terr: terr[2], black_pris: pris[1], white_pris: pris[2] };
  }
}

export const gtpVertex = (x: number, y: number, n: number) => (x < 0 ? "pass" : `${LETTERS[x]}${n - y}`);

export function parseVertex(s: string, n: number): [number, number] | null {
  const v = s.trim().toUpperCase();
  if (v === "PASS") return [-1, -1];
  if (v === "RESIGN") return null;
  const col = LETTERS.indexOf(v[0]);
  const row = Number(v.slice(1));
  if (col < 0 || !Number.isInteger(row) || v.length < 2) throw new Error(`not a vertex: ${s}`);
  return [col, n - row];
}

/** What an AI game needs from the Tygem adapter. */
export interface AIOwner {
  hub: Hub;
  name: string;
  readCred(): Promise<[string, string] | null>;
  pushMove(a: AIGame, x: number, y: number): Promise<void>;
  pushGame(a: AIGame): Promise<void>;
  notice(text: string): Promise<void>;
}

const now = () => Date.now() / 1000;
const fmtG = (x: number) => String(Number(x.toPrecision(6)));

/** A queue whose get() waits (like asyncio.Queue). */
class Queue<T> {
  private items: T[] = [];
  private waiters: ((v: T) => void)[] = [];
  put(v: T) { const w = this.waiters.shift(); if (w) w(v); else this.items.push(v); }
  get(): Promise<T> { return this.items.length ? Promise.resolve(this.items.shift()!) : new Promise((r) => this.waiters.push(r)); }
  clear() { this.items = []; }
}

/** One game against Tygem's KataGo, with its own connection to the AI server. */
export class AIGame {
  me: string;
  ai: string;
  komi = 6.5;
  board: Board;
  moves: number[][] = [];
  phase = "starting";
  removed = new Map<string, [number, number]>();
  outcome = ""; winner: string | null = null; score: Json = null;
  tc: [number, number, number];
  mainLeft: number; periodsLeft: number;
  turnStart: number | null = null;
  ws: WebSocketConn | null = null;
  key = 0;
  error: string | null = null;
  finishedAt: number | null = null;
  /** my clock as it stood when the game ended */
  finalClock: Json | null = null;
  started = now();
  private rsp = new Queue<string | null>();
  private lock = new Mutex();
  private moveLock = new Mutex();
  private clockTimer: ReturnType<typeof setTimeout> | null = null;
  private loginWait: Deferred<[number, number]> | null = null;

  constructor(private o: AIOwner, public id: string, public n: number, public level: number, myColor: string, public timeKey: string) {
    this.me = myColor;
    this.ai = myColor === "black" ? "white" : "black";
    this.board = new Board(n);
    this.tc = TIMES[timeKey] ?? TIMES["10m"];
    this.mainLeft = this.tc[0]; this.periodsLeft = this.tc[2];
  }

  // ---------- connection ----------
  private async send(cmd: number, body: Uint8Array = new Uint8Array()) {
    if (!this.ws?.sendBinary) throw new Error("Tygem's AI server isn't connected");
    this.ws.sendBinary(addCrc(cat(be([4 + body.length, 2], [19, 1], [cmd, 1]), body), this.key));
  }

  async connect() {
    const cred = await this.o.readCred();
    if (!cred) throw new Error("Save your Tygem login first (Me → Manage logins)");
    const ws = await withTimeout(this.o.hub.platform.ws.connect(AI_URL, { Origin: "http://localhost" }), 10000, "Tygem's AI server didn't answer");
    if (!ws.onBinary || !ws.sendBinary) throw new Error("this device can't send binary WebSocket messages");
    this.ws = ws;
    this.loginWait = new Deferred<[number, number]>();
    const split = new PacketSplitter();
    ws.onBinary((data) => {
      for (const pk of split.push(data)) {
        const cmd = pk[3];
        if (cmd === 152) {
          this.key = new DataView(pk.buffer, pk.byteOffset).getUint32(8, true);
          this.loginWait?.resolve([pk[4], pk[5]]);
        } else if (cmd === 223) {
          const ln = new DataView(pk.buffer, pk.byteOffset).getUint16(4, true);
          const txt = new TextDecoder().decode(pk.slice(6, 6 + ln)).trim();
          this.o.hub.gamelog.raw(this.o.name, this.id, "in", { gtp: txt });
          this.rsp.put(txt);
        } else if (cmd === 77) {
          void this.send(78, be([pongValue(u32(pk, 4)), 4])).catch(() => {});
        }
      }
    });
    ws.onMessage(() => ws.close());
    ws.onClose(() => {
      this.rsp.put(null);
      this.loginWait?.reject(new Error("Tygem's AI server closed the connection"));
      if (["play", "starting", "stone removal"].includes(this.phase)) {
        this.error = "Tygem's AI server closed the connection";
        void this.finish(null, "AI disconnected", 0, false);
      }
    });
    await this.send(165, loginBody(cred[0], cred[1], 1));
    const [ok, reason] = await withTimeout(this.loginWait.promise, 10000, "Tygem's AI server didn't answer the login");
    if (ok !== 1) throw new Error(`Tygem's AI server refused the login (reason ${reason})`);
  }

  gtp(text: string, timeoutMs = 60000): Promise<string> {
    return this.lock.run(async () => {
      this.rsp.clear();
      const b = utf8(text + "\n\n");
      this.o.hub.gamelog.raw(this.o.name, this.id, "out", { gtp: text });
      const len = new Uint8Array(2);
      new DataView(len.buffer).setUint16(0, b.length, true);
      await this.send(222, cat(len, b));
      const r = await withTimeout(this.rsp.get(), timeoutMs, "Tygem's AI didn't answer in time");
      if (r === null) throw new Error("Tygem's AI server disconnected");
      return r;
    });
  }

  async close() {
    try { this.ws?.close(); } catch { /* gone */ }
  }

  // ---------- game flow ----------
  async start() {
    await this.connect();
    let r = await this.gtp(`boardsize ${this.n} ${this.level}`);
    if (!r.startsWith("=")) throw new Error(this.gtpError(r));
    r = await this.gtp(`komi ${this.komi}`);
    if (!r.startsWith("=")) throw new Error(this.gtpError(r));
    this.phase = "play";
    if (this.ai === "black") void this.aiTurn();
    else this.startMyClock();
  }

  gtpError(r: string): string {
    const t = r.replace(/^[?= ]+/, "").trim();
    if (t.includes("item is none")) return "Tygem says your account has no AI games left (\"item is none\")";
    if (t.includes("no cash")) return "Tygem says this needs Tygem cash";
    if (t.includes("not available")) return "Tygem's AI isn't available right now";
    return "Tygem's AI: " + (t || "error");
  }

  toMove() { return this.moves.length % 2 === 0 ? "black" : "white"; }

  playMine(x: number, y: number) {
    return this.moveLock.run(() => this.doPlayMine(x, y));   // a second tap waits, then sees the first move
  }

  private async doPlayMine(x: number, y: number) {
    if (this.phase !== "play") throw new Error("The game isn't in play");
    if (this.toMove() !== this.me) throw new Error("It's the AI's turn");
    const c = this.me === "black" ? 1 : 2;
    if (x >= 0) { const err = this.board.copy().play(x, y, c); if (err) throw new Error(err); }
    if (!this.stopMyClock()) throw new Error("Your time ran out");
    let r: string;
    try {
      r = await this.gtp(`play ${this.me[0]} ${gtpVertex(x, y, this.n)}`);
    } catch (e) {
      if (this.phase === "play") {
        this.error = `lost touch with Tygem's AI (${errText(e)})`;
        await this.finish(null, "AI stopped answering", 0, false);
      }
      throw new Error("Tygem's AI stopped answering — the game was ended without a result");
    }
    if (!r.startsWith("=")) { this.startMyClock(); throw new Error(this.gtpError(r)); }
    if (x >= 0) this.board.play(x, y, c); else this.board.ko = null;
    this.moves.push([x, y]);
    await this.o.pushMove(this, x, y);
    void this.aiTurn();
  }

  async aiTurn() {
    let r: string;
    try {
      r = await this.gtp(`genmove ${this.ai[0]}`, 120000);
    } catch (e) {
      if (this.phase === "play") { this.error = errText(e); await this.finish(null, "AI disconnected", 0, false); }
      return;
    }
    if (this.phase !== "play") return;
    if (!r.startsWith("=")) {
      this.error = this.gtpError(r);
      await this.o.notice(this.error);
      await this.finish(null, "AI error", 0, false);
      return;
    }
    let v: [number, number] | null;
    try { v = parseVertex(r.slice(1), this.n); } catch {
      this.error = `Tygem's AI sent a move ConnorGo couldn't read (${JSON.stringify(r.slice(0, 40))})`;
      await this.finish(null, "AI error", 0, false);
      return;
    }
    if (v === null) { await this.finish(this.me, "resignation"); return; }   // the AI resigned
    const [x, y] = v;
    const c = this.ai === "black" ? 1 : 2;
    if (x >= 0) {
      const err = this.board.play(x, y, c);
      if (err) {
        this.o.hub.platform.log.warn(`Tygem AI move ${r} rejected locally: ${err}`);
        this.error = "ConnorGo's board and Tygem's AI disagree";
        await this.finish(null, "board out of sync", 0, false);
        return;
      }
    } else this.board.ko = null;
    this.moves.push([x, y]);
    this.startMyClock();
    await this.o.pushMove(this, x, y);
    if (x < 0) {                    // like the Tygem app: when the AI passes, the game goes to counting
      this.phase = "stone removal";
      this.stopTimer();
      await this.o.pushGame(this);
    }
  }

  // ---------- my clock ----------
  startMyClock() {
    this.turnStart = now();
    this.stopTimer();
    const atMove = this.moves.length;
    const tick = async () => {
      if (!(this.phase === "play" && this.moves.length === atMove && this.turnStart)) return;
      const [left, , out] = this.remaining();
      if (out) { this.turnStart = null; await this.finish(this.ai, "time"); return; }
      this.clockTimer = setTimeout(() => void tick(), Math.min(Math.max(left, 0.05), 1.0) * 1000);
    };
    void tick();
  }

  stopTimer() {
    if (this.clockTimer) clearTimeout(this.clockTimer);
    this.clockTimer = null;
  }

  /** [left in main time or the current period, periods left, ran out, still in main time] after this turn's use. */
  remaining(at?: number): [number, number, boolean, boolean] {
    const [, per] = this.tc;
    let used = this.turnStart ? (at ?? now()) - this.turnStart : 0;
    const m = this.mainLeft, p = this.periodsLeft;
    if (m > 0) {
      if (used <= m) return [m - used, p, false, true];
      used -= m;
    }
    if (!per) return [0, 0, true, false];
    const lost = Math.floor(used / per);       // each period that runs out completely is gone
    if (lost >= p) return [0, 0, true, false];
    return [per - (used - lost * per), p - lost, false, false];
  }

  /** My move is in: settle the clock. False if I had already run out. */
  stopMyClock(): boolean {
    if (!this.turnStart) return true;
    const [left, periods, out, inMain] = this.remaining();
    this.stopTimer();
    this.turnStart = null;
    if (out) { void this.finish(this.ai, "time"); return false; }
    if (inMain) this.mainLeft = left;
    else { this.mainLeft = 0; this.periodsLeft = periods; }   // the period resets after a move made in time
    return true;
  }

  clock(): Json {
    const tm = this.phase === "play" ? this.toMove() : null;
    const [, per] = this.tc;
    // in byo-yomi: a period's time and the periods after it, marked byo so the page shows the periods left ("0:18 ×2");
    // over: as it stood at the end (0:00 after a loss on time)
    const mine = this.finalClock ? { period_time: per, ...this.finalClock }
      : this.mainLeft > 0 ? { main: this.mainLeft, periods: this.periodsLeft, period_time: per }
      : { main: per, periods: Math.max(this.periodsLeft - 1, 0), period_time: per, byo: true };
    const elapsed = this.turnStart && tm === this.me ? now() - this.turnStart : 0;
    return { to_move: tm, elapsed, last_move: tm === this.me ? 1 : null, paused: false, [this.me]: mine, [this.ai]: { text: "AI — no clock" } };
  }

  // ---------- the end ----------
  async resign() {
    if (this.phase !== "play" && this.phase !== "stone removal") throw new Error("The game is over");
    if (this.phase === "play" && !this.stopMyClock()) return;
    await this.finish(this.ai, "resignation");
  }

  toggleDead(x: number, y: number) {
    if (this.phase !== "stone removal") throw new Error("Not counting yet");
    if (!(x >= 0 && x < this.n && y >= 0 && y < this.n)) throw new Error("That point isn't on the board");
    if (!this.board.b[y][x]) throw new Error("Tap a stone");
    const [g] = this.board.group(x, y);
    if (this.removed.has(k(x, y))) for (const key of g.keys()) this.removed.delete(key);
    else for (const [key, p] of g) this.removed.set(key, p);
  }

  removedSorted(): number[][] {
    return [...this.removed.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((p) => [...p]);
  }

  async acceptScore() {
    if (this.phase !== "stone removal") throw new Error("Not counting yet");
    const s = this.board.score(this.removed.values(), this.komi);
    this.score = s;
    const diff = s.black - s.white;
    if (diff === 0) await this.finish(null, "draw", 0);
    else await this.finish(diff > 0 ? "black" : "white", `${fmtG(Math.abs(diff))} points`, Math.abs(diff));
  }

  async finish(winner: string | null, how: string, margin = 0, report = true) {
    if (this.phase === "finished") return;
    this.finishedAt = now();
    const was = this.phase;
    this.phase = "finished";
    this.winner = winner; this.outcome = how;
    // my clock as it stood at the end, kept from now on: out of time at 0:00 (round 44: it showed the 1:00 it had when
    // the turn began), or what was left when I resigned during my turn
    if (how === "time" && winner === this.ai) this.finalClock = { main: 0, periods: 0, out: true };
    else if (this.turnStart) {
      const [left, periods, out, inMain] = this.remaining();
      this.finalClock = out ? { main: 0, periods: 0, out: true } : inMain ? { main: left, periods: this.periodsLeft } : { main: left, periods: Math.max(periods - 1, 0), byo: true };
    }
    this.turnStart = null;
    this.stopTimer();
    if (report && (was === "play" || was === "stone removal")) {
      try { await this.report(winner, how, margin); } catch (e) { this.o.hub.platform.log.info(`Tygem AI result report: ${errText(e)}`); }
    }
    await this.o.pushGame(this);
    await sleep(1000);
    await this.close();
  }

  /** GAME_DONE_IND (114) to the AI server, as the Tygem app sends it. */
  reportBody(winner: string | null, how: string, margin: number): Uint8Array {
    const code = how === "resignation" ? WIN[`${winner}_resign`] : how === "time" ? WIN[`${winner}_time`]
               : winner === null ? WIN.draw : WIN[winner];
    const owner = winner === this.me ? 0 : 1;
    const name = new Uint8Array(15);
    name.set(utf8("AI_KataGo"));
    return cat(be([0, 2], [owner, 1], [1, 1]), name,
               be([this.level, 1], [code, 1], [0, 1], [Math.trunc(margin * 10), 2], [this.moves.length, 2], [0, 1], [0, 1], [0, 4], [0, 4]));
  }

  async report(winner: string | null, how: string, margin: number) {
    await this.send(114, this.reportBody(winner, how, margin));
    try {
      const r = await withTimeout(this.rsp.get(), 3000, "quiet");
      if (r) this.o.hub.platform.log.info(`Tygem AI after result: ${r}`);
    } catch { /* no answer is normal */ }
  }

  timeText(): string {
    const [main, per, cnt] = this.tc;
    return (main ? `${Math.floor(main / 60)} min + ` : "") + `${cnt}×${per}s`;
  }
}
