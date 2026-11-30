/**
 * PlayOK (playok.com), experimental and watch-only: ConnorGo connects as a guest, the way PlayOK's own web page does,
 * lists the tables where two people are playing and shows a table's game live. No account, no playing.
 *
 * How the page talks to PlayOK (go.js):
 *   GET https://www.playok.com/en/go/ (cookies kguest=1, kbeta=go) sets the cookie "kt" and carries window.ap/window.ge
 *   wss://x.playok.com:17003/ws/  (Origin https://www.playok.com, Cookie kt=…)
 *   Frames are lines of JSON {"i":[ints],"s":[strings]}; i[0] is the message type.
 *     -> [1721] + [session, lang, …]   hello; the session for a guest is "+|<ap>|<ge>"
 *     <- [71, 4, 3, (table, flag, seat1, seat2)…] + (description, player1, player2)…   every table
 *     <- [70, table, flag, seat1, seat2] + [description, player1, player2]               one table changed
 *     <- [27, 3, 0, (flags, table, rating)…] + names…   /  [25, flags, table, rating] + [name]   players
 *     -> [72, table] watch a table, [73, table] leave it, [] every 30 s, [2] answers [1]
 *        A connection follows one table at a time: after joining another, the first one's moves stop coming. So opening
 *        a table leaves the one opened before (opening it again rejoins it and gets the whole game again).
 *     <- [91, table, move…] the whole game, [92, table, move…] new moves, [89, table, …] settings ("bs" = board size)
 *     <- [-1] + ["login-1"]   the same guest connected from somewhere else (every guest on one home internet connection
 *        gets the same guest name): this one is closed. ConnorGo then steps aside until this device is used again.
 *   A move v: colour v%2 (0 black), (v>>1)%2 = 1 for a stone taken off, p = v>>2: x = p%19, y = ⌊p/19⌋%19;
 *   p 400 is a pass, p 484 isn't a board point.
 */
import type { Adapter, Hub } from "./hub";
import type { WebSocketConn } from "./platform";
import { HttpSession } from "./session";
import { errText, isObj, Signal, sleep, type Json } from "./util";

const PAGE = "https://www.playok.com/en/go/";
const WS = "wss://x.playok.com:17003/ws/";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";
const PASS = 400, NOT_A_POINT = 484;

export interface PlayokTable { desc: string; black: string; white: string; flag: number }

/** "15+5m, 19" -> {time: "15+5m", size: 19}; anything after the size (", x") is ignored. */
export function parseDesc(desc: string): { time: string; size: number | null } {
  const parts = desc.split(",").map((s) => s.trim());
  const size = parts.length > 1 && /^\d+$/.test(parts[1]) ? Number(parts[1]) : null;
  return { time: parts[0] || "", size };
}

/** PlayOK's move list -> stones placed before the game proper (handicap) and the moves, as ConnorGo has them. */
export function decodeMoves(vals: number[], size: number): { initial: { black: number[][]; white: number[][] }; first: "black" | "white"; moves: number[][] } {
  const placed: [number, number, number][] = [];     // [colour, x, y]; x = -1 for a pass
  for (const v of vals) {
    if (!Number.isInteger(v) || v < 0) continue;
    const p = v >> 2, col = v % 2;
    if (p === NOT_A_POINT) continue;
    if (p === PASS) { placed.push([col, -1, -1]); continue; }
    if ((v >> 1) % 2 === 1) continue;                  // a stone taken off: the board works captures out itself
    const x = p % 19, y = Math.floor(p / 19) % 19;
    if (x >= size || y >= size) continue;
    placed.push([col, x, y]);
  }
  const initial = { black: [] as number[][], white: [] as number[][] };
  let i = 0;
  // handicap: black's stones put down one after another before white's first move
  if (placed.length > 1 && placed[0][0] === 0 && placed[1][0] === 0) {
    while (i < placed.length && placed[i][0] === 0 && placed[i][1] >= 0) { initial.black.push([placed[i][1], placed[i][2]]); i++; }
  }
  const rest = placed.slice(i);
  const first = rest.length ? (rest[0][0] === 0 ? "black" : "white") : (initial.black.length ? "white" : "black");
  return { initial, first, moves: rest.map(([, x, y]) => [x, y]) };
}

export function pokFrame(i: number[], s?: string[]): string {
  return JSON.stringify(s && s.length ? { i, s } : { i });
}

export class PlayOK implements Adapter {
  readonly name = "playok";
  readonly label = "PlayOK";
  overview: Json[] = [];
  ws: WebSocketConn | null = null;
  connected = false;
  error: string | null = null;
  tables = new Map<number, PlayokTable>();
  ratings = new Map<string, number>();
  watching = new Map<number, { vals: number[]; size: number | null; got: boolean; black?: string; white?: string }>();
  private waiters = new Map<number, (() => void)[]>();
  elsewhere = false;
  private kicked = false;
  private kick = new Signal();
  private stopped = false;
  private ping: ReturnType<typeof setInterval> | null = null;

  constructor(private hub: Hub, private base = { page: PAGE, ws: WS }) {}

  status(): Json {
    const st: Json = { label: this.label, connected: this.connected, user: null, error: this.error, signed_in: false,
                       note: this.connected ? "watching as a guest (ConnorGo only watches on PlayOK)" : undefined };
    if (this.elsewhere) st.elsewhere = true;
    return st;
  }

  /** This device is being used: connect again, and the other device steps aside. */
  async takeBack() { this.elsewhere = false; this.kick.set(); }

  async start() { this.stopped = false; void this.run(); }
  async stop() { this.stopped = true; this.ws?.close(); if (this.ping) clearInterval(this.ping); this.kick.set(); }
  async relogin() { /* no account on PlayOK */ }

  private async run() {
    let wait = 5;
    while (!this.stopped) {
      try {
        await this.connect();
        wait = 5;
        await new Promise<void>((res) => this.ws!.onClose(() => res()));
      } catch (e) {
        this.error = `couldn't connect: ${errText(e)}`;
        this.hub.platform.log.warn(`PlayOK connection: ${errText(e)}`);
      }
      this.connected = false;
      if (this.ping) { clearInterval(this.ping); this.ping = null; }
      this.ws = null;
      if (this.stopped) break;
      this.kick.clear();
      if (this.kicked) {
        // another device on this internet connection is watching PlayOK: wait until this one is used again
        this.kicked = false;
        this.elsewhere = true;
        this.error = "Watching PlayOK on another device (PlayOK gives every device at home the same guest name)";
        await this.hub.broadcast(this.hub.status());
        while (!this.stopped && !(await this.kick.wait(3600000))) { /* keep waiting */ }
        this.elsewhere = false;
        wait = 5;
        continue;
      }
      await this.hub.broadcast(this.hub.status());
      await this.kick.wait(wait * 1000);
      wait = Math.min(120, wait * 2);
    }
  }

  async connect() {
    const s = new HttpSession(this.hub.platform.http, { "User-Agent": UA });
    s.jar.take(["kguest=1", "kbeta=go"]);
    const r = await s.get(this.base.page);
    if (r.status !== 200) throw new Error(`PlayOK answered ${r.status}`);
    const ap = /window\.ap\s*=\s*(\d+)/.exec(r.text)?.[1] ?? "";
    const ge = /window\.ge\s*=\s*(\d+)/.exec(r.text)?.[1] ?? "";
    const ws = await this.hub.platform.ws.connect(this.base.ws, { Origin: "https://www.playok.com", "User-Agent": UA, Cookie: s.jar.header() });
    this.ws = ws;
    ws.onMessage((t) => { for (const line of t.split("\n")) this.onLine(line); });
    this.tables.clear();
    ws.send(pokFrame([1721], [`+|${ap}|${ge}`, "en", "b", "", UA, `/${Date.now()}/1`, "w", "1200x900 1", `ref:${PAGE}`, "ver:263"]));
    this.ping = setInterval(() => { try { this.ws?.send(pokFrame([])); } catch { /* the close handler reconnects */ } }, 30000);
    this.connected = true;
    this.error = null;
    for (const t of this.watching.keys()) ws.send(pokFrame([72, t]));      // back to the tables being watched
    await this.hub.broadcast(this.hub.status());
  }

  onLine(line: string) {
    if (!line.trim()) return;
    let d: Json;
    try { d = JSON.parse(line); } catch { return; }
    if (!isObj(d) || !Array.isArray(d.i) || !d.i.length) return;
    const i: number[] = d.i, s: string[] = Array.isArray(d.s) ? d.s : [];
    switch (i[0]) {
      case 1: this.ws?.send(pokFrame([2])); break;
      case -1:                                            // signed in from somewhere else: this connection is over
        if (s[0] === "login-1") { this.kicked = true; this.ws?.close(); }
        break;
      case 71: {                                          // every table: stride ints, stride strings
        const ni = i[1], ns = i[2];
        if (!(ni >= 4) || !(ns >= 3)) break;
        for (let k = 3, j = 0; k + ni <= i.length; k += ni, j += ns) this.setTable(i[k], i[k + 1], s[j] ?? "", s[j + 1] ?? "", s[j + 2] ?? "");
        break;
      }
      case 70: if (i.length >= 3) this.setTable(i[1], i[2], s[0] ?? "", s[1] ?? "", s[2] ?? ""); break;
      case 27: {
        const n = i[1];
        if (!(n >= 3)) break;
        for (let k = 3, j = 0; k + n <= i.length; k += n, j++) if (s[j]) this.ratings.set(s[j], i[k + 2]);
        break;
      }
      case 25: if (s[0] && i.length >= 4) this.ratings.set(s[0], i[3]); break;
      case 89: {                                          // table settings: names in s, values in i[2…]
        const w = this.watching.get(i[1]);
        const k = s.indexOf("bs");
        if (w && k >= 0 && Number.isInteger(i[2 + k])) w.size = i[2 + k];
        break;
      }
      case 91: case 92: {
        const t = i[1], w = this.watching.get(t);
        if (!w) break;
        const size = w.size || parseDesc(this.tables.get(t)?.desc ?? "").size || 19;
        const before = decodeMoves(w.vals, size);
        w.vals = i[0] === 91 ? i.slice(2) : w.vals.concat(i.slice(2));
        w.got = true;
        for (const f of this.waiters.get(t) || []) f();
        this.waiters.delete(t);
        const after = decodeMoves(w.vals, size);
        const extends_ = i[0] === 92 && after.moves.length >= before.moves.length && before.first === after.first
          && after.initial.black.length === before.initial.black.length
          && before.moves.every((m, k) => m[0] === after.moves[k][0] && m[1] === after.moves[k][1]);
        if (extends_) {                                   // new moves on the end: send them one by one, like other servers
          for (const [x, y] of after.moves.slice(before.moves.length))
            void this.hub.broadcast({ ev: "move", server: this.name, game_id: String(t), x, y });
        } else void this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(t) });
        break;
      }
    }
  }

  private setTable(t: number, flag: number, desc: string, p1: string, p2: string) {
    if (!Number.isInteger(t)) return;
    if (!desc && !p1 && !p2) { this.tables.delete(t); return; }
    this.tables.set(t, { desc, black: p1, white: p2, flag });
  }

  private player(name: string) {
    const r = this.ratings.get(name);
    return { id: name || null, name: name || null, rank: r ? String(r) : "" };
  }

  norm(t: number): Json {
    const tb = this.tables.get(t) || { desc: "", black: "", white: "", flag: 0 };
    const w = this.watching.get(t);
    if (w) {                       // PlayOK clears a seat when a player steps away: keep the names for the open game
      if (tb.black) w.black = tb.black;
      if (tb.white) w.white = tb.white;
    }
    const black = tb.black || w?.black || "", white = tb.white || w?.white || "";
    const { time, size: dsize } = parseDesc(tb.desc);
    const size = w?.size || dsize || 19;
    const { initial, first, moves } = decodeMoves(w?.vals || [], size);
    return {
      server: this.name, id: String(t), name: `Table #${t}`, width: size, height: size,
      black: this.player(black), white: this.player(white), initial, initial_player: first,
      handicap: initial.black.length, free_handicap: initial.black.length > 0, komi: null, rules: "",
      moves, phase: "play", removed: [], outcome: "", winner: null, clock: null, speed: "live", time,
      me: null, url: PAGE, can_mark: false,
    };
  }

  watchlist(m: Json): Json {
    if (Number(m.from ?? 0) > 0) return { total: 0, games: [] };
    const want = String(m.size ?? "all");
    const out: (Json & { _r: number })[] = [];
    for (const [t, tb] of this.tables) {
      if (!tb.black || !tb.white) continue;                // only tables where a game can be going on
      const { time, size } = parseDesc(tb.desc);
      const sz = size ? `${size}x${size}` : "";
      if (want === "other") { if ([9, 13, 19].includes(size ?? 0)) continue; }
      else if (want !== "all" && sz !== want) continue;
      const rb = this.ratings.get(tb.black) || 0, rw = this.ratings.get(tb.white) || 0;
      out.push({ id: String(t), size: sz, moves: null, _r: Math.max(rb, rw),
                 black: this.player(tb.black), white: this.player(tb.white),
                 bot: false, ranked: true, handicap: 0, stage: time });
    }
    out.sort((a, b) => b._r - a._r);
    for (const g of out) delete (g as Json)._r;
    return { total: out.length, games: out };
  }

  async act(op: string, m: Json): Promise<Json> {
    switch (op) {
      case "watchlist": return this.watchlist(m);
      case "games": case "seeks": case "bots": return [];
      case "open": {
        if (this.elsewhere) throw new Error("PlayOK is being watched on another device: tap Use it here");
        if (!this.connected || !this.ws) throw new Error(this.error || "PlayOK is not connected");
        const t = Number(m.game_id);
        if (!Number.isInteger(t)) throw new Error("no such table");
        for (const o of [...this.watching.keys()]) {    // one table at a time (see the top of this file)
          if (o === t) continue;
          this.watching.delete(o);
          try { this.ws.send(pokFrame([73, o])); } catch { /* the connection is going anyway */ }
        }
        if (!this.watching.has(t)) {
          const tb = this.tables.get(t);
          this.watching.set(t, { vals: [], size: null, got: false, black: tb?.black, white: tb?.white });
        }
        const w = this.watching.get(t)!;
        if (!w.got) {
          const got = new Promise<void>((res) => { const l = this.waiters.get(t) || []; l.push(res); this.waiters.set(t, l); });
          this.ws.send(pokFrame([72, t]));
          const ok = await Promise.race([got.then(() => true), sleep(10000).then(() => false)]);
          if (!ok) { this.watching.delete(t); this.waiters.delete(t); throw new Error("PlayOK didn't send that table's game"); }
        }
        return this.norm(t);
      }
      case "close": {
        const t = Number(m.game_id);
        if (this.watching.delete(t)) try { this.ws?.send(pokFrame([73, t])); } catch { /* gone anyway */ }
        return null;
      }
    }
    throw new Error("ConnorGo only watches games on PlayOK");
  }
}
