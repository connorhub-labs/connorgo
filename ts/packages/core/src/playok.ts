/**
 * PlayOK (playok.com), experimental. Without a login ConnorGo connects as a guest, the way PlayOK's own web page does,
 * lists the tables where two people are playing and shows a table's game live. With a saved login it also plays:
 * PlayOK games happen at tables, so "posting a game" opens a table and sits at it, and "accepting" sits at someone's.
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
 *
 * Playing (signed in): POST /en/login.phtml?js=1 (username, pw) answers {"ksession": …}; the hello then carries that
 * session instead of "+|ap|ge". <- [18,…] + [name, …], [33, rating].
 *   -> [71] open a new table (we become its operator) <- [73, t, flags, …] + [description, seat 1, seat 2]
 *   -> [82, t, value] + [option]   ttype (0 public, 2 private), gtype (1 rated, 0 not), bs (board), tg (minutes),
 *                                  tm (Canadian byo-yomi: 25 stones in tm minutes), ud (1 = no undo)
 *   <- [89, t, values…] + [names…]  the table's options ("op:<name>" names the operator)
 *   -> [95, t, 0] + [name] invite someone; they get [75, t] + [text, from]; -> [72, t] accepts (joins), [74, t] + [from] declines
 *   -> [83, t, seat] sit (seat 0 or 1), [84, t, seat] stand, [85, t] start (both seated players), [73, t] leave the table
 *   <- [88, t, my flags (4 = seated), table flags (1 game on, 4 awaiting opponent, 8 waiting for start), my seat]
 *   <- [90, t, n, seat to move (-1 = over), result, blocks (n ints), then a players table]: see parse90
 *   -> [92, t, 0, point, tenths of a second used]   point = x + 19y, 400 pass; while counting: a point marks a group
 *        dead or alive, 400 "done", 441 "continue the game"; when asked to agree: 1 yes, 0 no
 *   -> [93, t, 1, 2, …] ask for an undo, [93, t, 2, 2, …] allow it, [93, t, 3, 2, …] refuse, [93, t, 4, …] resign
 *   <- [93, t, 2] + [""] the opponent asks for an undo, [93, t, 0] the request is over
 *   -> [81, t] + [text] chat, <- [81, t] + [line] ("+ …" from PlayOK: joins, passes, the count, "you cannot use chat yet")
 *   <- [95, t] + ["go", sgf] the game record once it ends (RE[…] has the result)
 *   Seat 0 plays Black unless the colours are swapped (flag 2 in block 3 of [90]).
 */
import type { Adapter, Hub } from "./hub";
import type { WebSocketConn } from "./platform";
import { HttpSession } from "./session";
import { resultCode } from "./sgf";
import { redact } from "./gamelog";
import { errText, isObj, Signal, sleep, type Json } from "./util";

const PAGE = "https://www.playok.com/en/go/";
const now = () => Date.now() / 1000;
const WS = "wss://x.playok.com:17003/ws/";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";
const LOGIN = "https://www.playok.com/en/login.phtml?js=1";
const PASS = 400, NOT_A_POINT = 484, CONTINUE = 441;
/** The game and byo-yomi times PlayOK's table settings offer (minutes). */
export const POK_GAME_MIN = [1, 2, 3, 5, 7, 10, 15, 20, 30, 60];
export const POK_BYO_MIN = [1, 2, 3, 5, 7, 10, 20];
// i18n: the result line of a PlayOK table that closed before any move was played
const POK_NO_GAME = "The table closed before the game started";
// i18n: under a finished PlayOK game: PlayOK freed our seat after it (start wasn't pressed in its countdown)
const POK_SEAT_FREED = "PlayOK freed your seat after the game (start wasn't pressed in time). Rematch sits you down again.";
// i18n: under a finished PlayOK game: the opponent's seat is empty
const POK_OPP_LEFT = "Your opponent's seat is empty: they left the table, or PlayOK freed it.";
// i18n: Rematch at PlayOK: sitting down again
const POK_RM_SEATING = "Rematch: taking your seat again…";
// i18n: Rematch at PlayOK: we're seated and pressed start, the opponent isn't seated
const POK_RM_NO_OPP = "Rematch: start pressed. Waiting for your opponent to sit down again.";
// i18n: Rematch at PlayOK: start pressed, the opponent must press it too
const POK_RM_WAITING = "Rematch: start pressed. Your opponent must press start too, within PlayOK's countdown (a few seconds).";
// i18n: Rematch at PlayOK failed: our seat
const POK_RM_SEAT_LOST = "Rematch didn't start: PlayOK didn't give your seat back. Press Rematch to try again, or open a new table.";
// i18n: Rematch at PlayOK failed: nobody pressed start in time
const POK_RM_TIMEOUT = "Rematch didn't start: your opponent didn't press start in time (or left). Press Rematch to try again.";
// i18n: Rematch at PlayOK: both seats are taken by others
const POK_RM_TAKEN = "Both seats at this table are taken now";
// i18n: the answer to Rematch at PlayOK
const POK_RM_NOTE = "PlayOK starts it when your opponent presses start too, within its countdown";

/** One of PlayOK's rooms, from its room list ([32]): "#200 chengdu (32)", "#100 bogart (full)". `token` is the first
 *  word, which the page's own room menu sends back as "/join <token>". */
export interface PokRoom { token: string; num: number; name: string; count: number | null; full: boolean }

/** The room list's lines -> rooms ("-", the page's own "no room" entry, and lines without a number are skipped). */
export function parseRooms(text: string): PokRoom[] {
  const out: PokRoom[] = [];
  for (const raw of String(text ?? "").split("\n")) {
    const l = raw.trim();
    if (!l || l === "-") continue;
    const token = l.split(" ")[0];
    const num = Number(/\d+/.exec(token)?.[0] ?? NaN);
    if (!Number.isFinite(num)) continue;
    const paren = /\(([^)]*)\)\s*$/.exec(l)?.[1]?.trim() ?? "";
    const name = l.slice(token.length).replace(/\([^)]*\)\s*$/, "").trim();
    out.push({ token, num, name, count: /^\d+$/.test(paren) ? Number(paren) : null, full: /full/i.test(paren) });
  }
  return out;
}

/** PlayOK's [90] table state, as far as ConnorGo needs it. */
export interface Pok90 { turn: number; result: number; swapped: boolean; undoOff: boolean; phase: number; dead: number[][];
                         seats: Record<number, number[]>; stones: [number, number] }

/** [90, t, n, seat to move, result, blocks…, players table]. Blocks: [1, time, x] / [2, time, x, y] clock, [3, flags]
 *  (1 = no undo now, 2 = colours swapped), [5, phase (0 play, 1 marking dead stones, 2 agreeing), n, …], [6, n, …]
 *  the dead stones (a bit per point, two ints per row), [7, a, b] stones left in each seat's byo-yomi period (-1 = still
 *  in main time; the seconds are then the period's). Players table: c, c value types, then c values a seat
 *  (type 1 = points / prisoners, 2 = seconds left). */
export function parse90(b: number[], size: number): Pok90 | null {
  if (b.length < 5 || b.length < b[2] + 4) return null;
  const end = 3 + b[2];
  const out: Pok90 = { turn: b[3], result: b[4], swapped: false, undoOff: false, phase: 0, dead: [], seats: {}, stones: [-1, -1] };
  let c = 5;
  while (c < end) {
    const k = b[c];
    if (k === 1) c += 3;
    else if (k === 2) c += 4;
    else if (k === 3) { const f = b[c + 1] ?? 0; out.undoOff = (f & 1) !== 0; out.swapped = (f & 2) !== 0; c += 2; }
    else if (k === 7) { out.stones = [b[c + 1] ?? -1, b[c + 2] ?? -1]; c += 3; }
    else if (k === 6) {
      const d = b[c + 1] ?? 0, words = b.slice(c + 2, c + 2 + d);
      for (let y = 0; y < words.length >> 1; y++) {
        const row = words[2 * y] + 32768 * words[2 * y + 1];
        for (let x = 0; x < size; x++) if (row & (1 << x)) out.dead.push([x, y]);
      }
      c += 2 + d;
    } else if (k === 5) { out.phase = b[c + 1] ?? 0; c += 3 + (b[c + 2] ?? 0); }
    else break;
  }
  const n = b[end] ?? 0, e = end + 1;
  if (n > 0) {
    const types = b.slice(e, e + n);
    for (let row = 0, g = e + n; g + n <= b.length; row++, g += n)
      out.seats[row] = types.map((_, j) => b[g + j]);
    (out as Json).types = types;
  }
  return out;
}

/** RE[B+Resign] -> {winner: "black", outcome: "B+Resign"} (the form every server gives: "W+Time", "B+12.5") */
export function pokResult(re: string): { winner: "black" | "white" | null; outcome: string } {
  const m = /^([BW])\+(.*)$/.exec(re.trim());
  if (!m) return { winner: null, outcome: /^(0|Draw|Jigo)$/i.test(re.trim()) ? "draw" : re.trim() };
  const how = m[2];
  const words = /^R/i.test(how) ? "resignation" : /^T/i.test(how) ? "time" : /^F/i.test(how) ? "forfeit"
    : /^[\d.]+$/.test(how) ? `${how} points` : how;
  const winner = m[1] === "B" ? "black" : "white";
  return { winner, outcome: resultCode(winner, words) };
}

/** How a game ended, from PlayOK's own table lines ("player #1 resigns", "player #2 wins"): the winner's seat (0 = #1)
 *  and how. Null if the lines don't say who won. A bare "wins" (the other player left the started game) is a forfeit. */
export function pokEndLine(lines: string): { winnerSeat: number; how: string } | null {
  const res = /player #([12]) resigns/i.exec(lines), win = /player #([12]) wins/i.exec(lines);
  const how = res ? "resignation" : /\btime\b/i.test(lines) ? "time" : "forfeit";
  if (res) return { winnerSeat: 2 - Number(res[1]), how };             // #1 resigns -> seat 1 wins
  if (win) return { winnerSeat: Number(win[1]) - 1, how };
  return null;
}

/** The table we're sitting at (or have opened), when signed in. */
interface MyTable {
  t: number; desc: string; names: [string, string]; opts: Record<string, number>; operator: string;
  va: number; z: number; seat: number; vals: number[]; state: Pok90 | null; stateAt: number;
  request: { kind: number; mine: boolean } | null; re: string | null; komi: number | null; chat: Json[];
  /** press start whenever the table waits for it (until its first game starts): PlayOK unseats a seated player who
   *  doesn't press within its countdown, and asks again each time someone sits down */
  startWanted: boolean; invited: string | null; started: boolean;
  /** the seat we sat in, when we last pressed start, and when PlayOK last took our seat */
  wantSeat?: number; startAt?: number; lostAt?: number;
  /** which game at this table (1, then 2 after a rematch…): part of the game id; and whether one has been played here */
  gameNo?: number; hadGame?: boolean;
  /** the game's own id (table + start time) and the side we played in it (kept after PlayOK unseats us at its end) */
  gameId?: string; playedAs?: "black" | "white";
  /** when the invitation last went out, and whether it was sent again by itself (once) when the player came online */
  invitedAt?: number; autoResent?: boolean;
  /** the current game has begun (PlayOK's game-on flag, or a new game's clock running) and not ended yet */
  gameOn?: boolean;
  /** the id of the game before this one at the table (this one is its rematch) */
  prevId?: string;
  /** PlayOK's own end-of-game line ("player #1 resigns"), and a game record that came before the final state */
  endLine?: string; pendingRe?: string;
  /** a Rematch we asked for: taking our seat again, waiting for the opponent to press start, or failed (with why) */
  rematch?: { state: "seating" | "waiting" | "failed"; at: number; why?: string; retried?: boolean };
}

/** A game's id at one of our tables when we don't know when it started: the table number, "-2", "-3" for rematches. */
export function pokGameId(t: number, gameNo = 1): string { return gameNo > 1 ? `${t}-${gameNo}` : String(t); }
/** A game's id: its table and when it started ("128-ttlb8w"). Table numbers alone aren't unique — PlayOK gives the
 *  same number to a later table (round 29: a new #128 replaced the earlier #128's game in Completed), and a rematch
 *  reuses its table — so the start time makes every game its own. Titles and links keep the table number. */
function pokId(m: MyTable): string { return m.gameId ?? pokGameId(m.t, m.gameNo); }
/** The table of a game id ("113-2" -> 113). */
export function pokTable(id: Json): number { return parseInt(String(id ?? ""), 10); }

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
  user: { username: string; rank: string } | null = null;
  rating: number | null = null;
  my: MyTable | null = null;
  invites = new Map<number, { from: string; text: string }>();
  /** PlayOK's saved preferences for this account, as the page's settings dialog keeps them: noi = ignore invitations,
   *  nop = ignore private messages, prb = private messages from buddies only, snd = sounds (go.js, Settings). */
  prefs: string | null = null;
  private opened: ((t: number) => void)[] = [];
  /** how long to wait for PlayOK to put us at a table (tests shorten it) */
  openWaitMs = 10000;
  /** the least time between two automatic presses of start (the same flags can come twice) */
  startGapMs = 1000;
  /** PlayOK's rooms (its room list, [32]) and the number of the one this connection is in (null until it says) */
  rooms: PokRoom[] = [];
  room: number | null = null;
  private roomWaiters: (() => void)[] = [];
  private tablesWaiters: (() => void)[] = [];
  private kicked = false;
  /** watching as a guest and another device at home took the shared guest name: waiting until this device watches again */
  parked = false;
  private kick = new Signal();
  private stopped = false;
  private ping: ReturnType<typeof setInterval> | null = null;

  constructor(private hub: Hub, private base = { page: PAGE, ws: WS }) {}

  status(): Json {
    const st: Json = { label: this.label, connected: this.connected, user: this.user, error: this.error, signed_in: Boolean(this.user),
                       note: this.connected && !this.user ? "watching as a guest — save a PlayOK login to play" : undefined };
    if (this.elsewhere) st.elsewhere = true;
    if (this.parked) st.note = "paused while another device at home watches PlayOK — opening it here connects again";
    return st;
  }

  /** This device is being used: connect again, and the other device steps aside. */
  async takeBack() { this.elsewhere = false; this.kick.set(); }

  /** Parked as a guest: connect again now that this device watches PlayOK, and wait (a little) for it. */
  private async unpark() {
    if (!this.parked) return;
    this.kick.set();
    for (let i = 0; i < 40 && !this.connected && !this.stopped; i++) await sleep(250);
  }

  async start() { this.stopped = false; void this.run(); }
  async stop() {
    this.stopped = true; this.ws?.close(); if (this.ping) clearInterval(this.ping); this.kick.set();
    if (this.rematchTimer) { clearTimeout(this.rematchTimer); this.rematchTimer = null; }
  }
  /** A login was saved or removed: connect again with it. */
  async relogin() { this.user = null; this.ws?.close(); this.kick.set(); }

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
      if (this.kicked && !this.user) {
        // as a guest: another device at home is watching PlayOK under the same guest name. Nothing of the person's is
        // in use elsewhere, so no "in use on another device" card: wait quietly, and connect again when this device
        // watches PlayOK (the watch list or a table opened here) or a login is saved
        this.kicked = false;
        this.parked = true;
        this.error = null;
        await this.hub.broadcast(this.hub.status());
        while (!this.stopped && !(await this.kick.wait(3600000))) { /* keep waiting */ }
        this.parked = false;
        wait = 5;
        continue;
      }
      if (this.kicked) {
        // another device is signed in with this account: wait until this one is used again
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
    let session = `+|${ap}|${ge}`, loginError: string | null = null;
    this.hasLogin = false; this.user = null;
    const cred = await this.hub.loginFor(this.name);
    if (cred) {
      const lr = await s.request("POST", LOGIN, { form: { username: cred[0], pw: cred[1] },
        headers: { Referer: "https://www.playok.com/en/login.phtml", Origin: "https://www.playok.com" } });
      let ks: Json = null;
      try { ks = JSON.parse(lr.text).ksession; } catch { /* not JSON: the login page again */ }
      if (typeof ks === "string" && ks) { session = ks; s.jar.take([`ksession=${ks}`]); this.hasLogin = true; }
      else loginError = "PlayOK didn't accept the saved login — watching as a guest";
    }
    const ws = await this.hub.platform.ws.connect(this.base.ws, { Origin: "https://www.playok.com", "User-Agent": UA, Cookie: s.jar.header() });
    this.ws = ws;
    ws.onMessage((t) => { for (const line of t.split("\n")) this.onLine(line); });
    this.tables.clear();
    ws.send(pokFrame([1721], [session, "en", "b", "", UA, `/${Date.now()}/1`, "w", "1200x900 1", `ref:${PAGE}`, "ver:263"]));
    this.ping = setInterval(() => { try { this.ws?.send(pokFrame([])); } catch { /* the close handler reconnects */ } }, 30000);
    this.connected = true;
    this.error = loginError;
    if (this.my) ws.send(pokFrame([72, this.my.t]));                       // back to our table (PlayOK keeps the seat)
    else for (const t of this.watching.keys()) ws.send(pokFrame([72, t]));  // back to the tables being watched
    await this.hub.broadcast(this.hub.status());
  }

  onLine(line: string) {
    if (!line.trim()) return;
    let d: Json;
    try { d = JSON.parse(line); } catch { return; }
    if (!isObj(d) || !Array.isArray(d.i) || !d.i.length) return;
    const i: number[] = d.i, s: string[] = Array.isArray(d.s) ? d.s : [];
    const ours = this.ourFrame(i);
    if (ours !== undefined) this.logFrame(ours, "in", s.length ? { i, s } : { i });
    switch (i[0]) {
      case 1: this.ws?.send(pokFrame([2])); break;
      case 18:                                            // who we are: a guest name, or the account
        if (s[0] && !/^\+|^guest/i.test(s[0]) && this.sessionIsAccount()) {
          this.user = { username: s[0], rank: this.rating != null ? String(this.rating) : "" };
          void this.hub.broadcast(this.hub.status());
        }
        break;
      case 33: if (i.length >= 2) { this.rating = i[1]; if (this.user) this.user.rank = String(i[1]); } break;
      case 75: if (i.length >= 2 && s.length >= 2) void this.onInvite(i[1], s[0], s[1]); break;
      case 23:                                            // our saved preferences ("noi=1&nop=0&prb=0&snd=1&…")
        if (typeof s[0] === "string") { this.prefs = s[0]; void this.syncInvites(); }
        break;
      case -1:                                            // signed in from somewhere else: this connection is over
        if (s[0] === "login-1") { this.kicked = true; this.ws?.close(); }
        break;
      case 71: {                                          // every table: stride ints, stride strings
        const ni = i[1], ns = i[2];
        if (!(ni >= 4) || !(ns >= 3)) break;
        for (let k = 3, j = 0; k + ni <= i.length; k += ni, j += ns) this.setTable(i[k], i[k + 1], s[j] ?? "", s[j + 1] ?? "", s[j + 2] ?? "");
        for (const f of this.tablesWaiters.splice(0)) f();
        break;
      }
      case 32: {                                          // the room list (go.js: "rooms"): i[1] = the room we're in
        const lines = String(s[0] ?? "").split("\n");
        this.rooms = parseRooms(s[0] ?? "");
        const cur = parseRooms(lines[i[1]] ?? "")[0];
        const was = this.room;
        if (cur) this.room = cur.num;
        if (was !== null && this.room !== was) this.tables.clear();   // another room: its own tables follow
        for (const f of this.roomWaiters.splice(0)) f();
        break;
      }
      case 30:                                            // entering a room: the page clears its table list here
        this.tables.clear();
        break;
      case 52:                                            // PlayOK's message box (go.js shows s[0] as a dialog)
        if (s[0]) {
          this.hub.platform.log.info(`PlayOK message: ${String(s[0]).slice(0, 300)}`);
          if (this.openNotes) this.openNotes.push(String(s[0]).trim().slice(0, 300));
        }
        break;
      case 70:
        if (i.length >= 3) {
          this.setTable(i[1], i[2], s[0] ?? "", s[1] ?? "", s[2] ?? "");
          const my = this.my;
          if (my && i[1] === my.t && (s[1] || s[2])) {
            // (after a game its players' names stay on it when a seat empties; the note under it says whose)
            const over = my.started && !(my.z & 1);
            my.names = over ? [s[1] || my.names[0], s[2] || my.names[1]] : [s[1] ?? "", s[2] ?? ""];
            my.desc = s[0] || my.desc;
          }
          if (my && i[1] === my.t && my.started && !(my.z & 1)) void this.pushGame();   // (whose seat is empty: the note)
          this.seeksSoon();
        }
        break;
      case 72: if (i.length === 2) { this.tables.delete(i[1]); this.seeksSoon(); } break;   // a table closed
      case 27: {
        const n = i[1];
        if (!(n >= 3)) break;
        for (let k = 3, j = 0; k + n <= i.length; k += n, j++) if (s[j]) { this.ratings.set(s[j], i[k + 2]); this.onPlayerSeen(s[j]); }
        break;
      }
      case 25: if (s[0] && i.length >= 4) { this.ratings.set(s[0], i[3]); this.onPlayerSeen(s[0]); } break;
      case 73: if (i.length >= 2) this.onJoined(i[1], s); break;
      case 88: if (this.my && i[1] === this.my.t && i.length >= 5) void this.onTableFlags(i[2], i[3], i[4]); break;
      case 90: if (this.my && i[1] === this.my.t) void this.onState(i); break;
      case 93: if (this.my && i[1] === this.my.t) void this.onRequest(i[2] ?? 0); break;
      case 81: if (this.my && i[1] === this.my.t && s[0]) void this.onChat(s[0]); break;
      case 95: if (this.my && i[1] === this.my.t && s.length >= 2) void this.onRecord(s[1]); break;
      case 89: {                                          // table settings: names in s, values in i[2…]
        if (this.my && i[1] === this.my.t) {
          for (let k = 0; k < s.length; k++) {
            if (s[k].startsWith("op:")) this.my.operator = s[k].slice(3);
            else if (Number.isInteger(i[2 + k])) this.my.opts[s[k]] = i[2 + k];
          }
        }
        const w = this.watching.get(i[1]);
        const k = s.indexOf("bs");
        if (w && k >= 0 && Number.isInteger(i[2 + k])) w.size = i[2 + k];
        break;
      }
      default: this.onOther(i, s); break;
      case 91: case 92: {
        const t = i[1];
        if (this.my && t === this.my.t) { void this.onMoves(i[0] === 91, i.slice(2)); break; }
        const w = this.watching.get(t);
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

  /** Every frame for our own tables (each way, with the seat and start flags), newest last — in memory only, capped:
   *  the game's Connection log (round 25: PlayOK games had none). Frames before PlayOK names the table go to `opening`. */
  private frameLogs = new Map<number, Json[]>();
  private openingLog: Json[] | null = null;
  static FRAME_LOG_MAX = 400;
  logFrame(t: number | null, dir: string, data: Json) {
    const d = new Date();
    const p2 = (n: number) => String(n).padStart(2, "0");
    const rec = { iso: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`,
                  dir, data: redact(data) };
    const list = t === null ? this.openingLog : (this.frameLogs.get(t) ?? (this.frameLogs.set(t, []), this.frameLogs.get(t)!));
    if (!list) return;
    list.push(rec);
    if (list.length > PlayOK.FRAME_LOG_MAX) list.splice(0, list.length - PlayOK.FRAME_LOG_MAX);
    if (t !== null && this.frameLogs.size > 20) this.frameLogs.delete(this.frameLogs.keys().next().value!);
  }
  /** The Connection log of one of our tables (the hub asks this before the game log on disk). */
  framesFor(gid: Json): Json[] | null {
    // no game named (call('connection_log', {server: 'playok'})): our table now, else the one we were at last
    const t = gid === undefined || gid === null || gid === "" ? (this.my?.t ?? [...this.frameLogs.keys()].pop() ?? NaN) : pokTable(gid);
    return Number.isInteger(t) && this.frameLogs.has(t) ? [...this.frameLogs.get(t)!] : null;
  }
  /** The table a Connection log without a game id is about (see framesFor). */
  lastTable(): number | null { return this.my?.t ?? [...this.frameLogs.keys()].pop() ?? null; }
  /** Is this incoming frame about our table (or, while one is being opened, about anything but the room's lists)? */
  private ourFrame(i: number[]): number | null | undefined {
    if (this.my && i.length >= 2 && i[0] >= 70 && i[0] !== 71 && i[1] === this.my.t) return this.my.t;
    if (this.my && (i[0] === 52 || i[0] === 75)) return this.my.t;
    if (this.openingLog && ![71, 70, 27, 25, 1].includes(i[0])) return null;
    return undefined;
  }

  /** Frame types ConnorGo doesn't handle, logged once per type for the whole run (not on every connect: dozens of lines
   *  each time, round 27), and every one while a table is being opened. */
  private otherSeen = new Set<number>();
  /** while opening a table: the text of frames we don't know, PlayOK's likely reason when no table comes */
  private openNotes: string[] | null = null;
  private onOther(i: number[], s: string[]) {
    const t = i[0];
    const text = s.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim().slice(0, 200));
    if (this.openNotes) {
      this.openNotes.push(...text);
      this.hub.platform.log.info(`PlayOK while opening a table: ${JSON.stringify({ i: i.slice(0, 40), s: text.slice(0, 10) })}`);
    } else if (!this.otherSeen.has(t)) {
      this.otherSeen.add(t);
      this.hub.platform.log.info(`PlayOK frame ConnorGo doesn't use: ${JSON.stringify({ i: i.slice(0, 40), s: text.slice(0, 10) })}`);
    }
  }

  /** The room ConnorGo is in, as PlayOK numbers its tables (#100–199 is one room): "#100–199", or "" if unknown. */
  roomRange(): string {
    let lo = this.room !== null && this.room >= 100 ? Math.floor(this.room / 100) * 100 : null;
    if (lo === null) {
      const ts = [...this.tables.keys()].filter((t) => t >= 100);
      if (!ts.length) return "";
      lo = Math.floor(Math.min(...ts) / 100) * 100;
    }
    const r = this.rooms.find((x) => x.num === lo);
    return `#${lo}–${lo + 99}${r?.name ? ` (${r.name})` : ""}`;
  }

  /** Move to another room the way the page's room menu does ([20] + ["/join #200"]) and wait for PlayOK to say we're in
   *  it, and for its tables. */
  async joinRoom(r: PokRoom) {
    if (this.room === r.num) return;
    if (this.my && (this.my.z & 1) && this.my.seat >= 0) throw new Error("Your game at this table is still going: finish it (or resign) first");
    const inRoom = new Promise<void>((res) => {
      const check = () => { if (this.room === r.num) res(); else this.roomWaiters.push(check); };
      this.roomWaiters.push(check);
    });
    const tables = new Promise<void>((res) => this.tablesWaiters.push(res));
    this.send([20], [`/join ${r.token}`]);
    const ok = await Promise.race([inRoom.then(() => true), sleep(this.openWaitMs).then(() => false)]);
    if (!ok) throw new Error(`PlayOK didn't move ConnorGo to the room ${r.token} ${r.name}`.trim());
    await Promise.race([tables, sleep(Math.min(3000, this.openWaitMs))]);       // its tables (if any) come next
    this.hub.platform.log.info(`PlayOK: in room ${r.token} ${r.name}`);
  }

  /** A room with space for a new table: ours unless PlayOK lists it as full (the page's own guests land in one with
   *  space the same way). Null if the room list hasn't come or every room is full. */
  roomWithSpace(exclude: number | null = null): PokRoom | null {
    const cur = this.rooms.find((x) => x.num === this.room);
    if (cur && !cur.full && cur.num !== exclude) return cur;
    return this.rooms.find((x) => !x.full && x.num !== exclude && x.num !== this.room) ?? null;
  }

  /** Signed in (rather than a guest): the hello carried our session. */
  private sessionIsAccount(): boolean { return this.hasLogin; }
  private hasLogin = false;

  private seeksTimer: ReturnType<typeof setTimeout> | null = null;
  private seeksSoon() {
    if (!this.user || this.seeksTimer) return;
    this.seeksTimer = setTimeout(() => { this.seeksTimer = null; void this.hub.broadcast(this.seeksMsg()); }, 1500);
  }

  private onJoined(t: number, s: string[]) {
    const fresh: MyTable = { t, desc: s[0] ?? "", names: [s[1] ?? "", s[2] ?? ""], opts: {}, operator: "", va: 0, z: 0, seat: -1,
      vals: [], state: null, stateAt: now(), request: null, re: null, komi: null, chat: [], startWanted: false, invited: null, started: false };
    if (this.my && this.my.t === t) { this.my.desc = fresh.desc; this.my.names = fresh.names; }   // back after a reconnect
    else if (this.wantTable) this.my = fresh;
    else return;                                          // a table opened for watching
    for (const f of this.opened.splice(0)) f(t);
  }
  private wantTable = false;

  private size(): number {
    const m = this.my;
    return (m && (m.opts.bs || parseDesc(m.desc).size)) || 19;
  }

  private async onTableFlags(va: number, z: number, seat: number) {
    const m = this.my!;
    const wasOn = (m.z & 1) !== 0, wasSeated = m.seat >= 0;
    m.va = va; m.z = z; m.seat = (va & 4) ? seat : -1;
    if (m.seat >= 0) m.wantSeat = m.seat;
    const tb = this.tables.get(m.t);
    if (tb) m.names = [tb.black || m.names[0], tb.white || m.names[1]];
    // the table waits for start (flag 8) and we haven't pressed it (our flag 8; go.js's start button shows exactly
    // then): press it now, every time — PlayOK runs a short countdown and unseats whoever hasn't pressed, and asks again
    // whenever someone sits down (live test: pressing only the first time lost us the seat on the guest's second try)
    if (m.startWanted && m.seat >= 0 && (z & 8) && !(va & 8) && !(z & 1) && !(z & 16) && now() - (m.startAt ?? 0) >= this.startGapMs / 1000) {
      m.startAt = now();
      try { this.send([85, m.t]); } catch { /* the reconnect puts us back at the table */ }
    }
    if (z & 1) this.beginGame(m);                                    // (once per game: also begun by its running clock)
    if (wasOn && !(z & 1)) m.gameOn = false;                          // the game is over
    if ((z & 1) && m.seat >= 0) m.playedAs = this.colorOf(m.seat);
    // PlayOK took our seat while the table was waiting for its game: sit again once; a second time, close the table
    if (wasSeated && m.seat < 0 && m.startWanted && !m.started && !(z & 1)) await this.onUnseated(m);
    // …or while a Rematch waits: sit again once, then say it didn't work (the finished game stays on screen)
    else if (wasSeated && m.seat < 0 && m.rematch && m.rematch.state !== "failed" && !(z & 1)) {
      if (!m.rematch.retried) { m.rematch.retried = true; m.rematch.state = "seating"; this.sitAgain(m); }
      else this.rematchFailed(m, POK_RM_SEAT_LOST);
    }
    if (m.rematch?.state === "seating" && m.seat >= 0) m.rematch.state = "waiting";
    await this.pushGame();
    await this.hub.broadcast(this.seeksMsg());
    this.refreshOverview();
  }

  /** A game begins at our table — when PlayOK says so (its game-on flag), or when a new game's clock runs after the last
   *  game ended (a rematch: its state can come before the flag, and wiping it then left the board with no turn, so
   *  taps did nothing — round 30). Once per game. A game counts from here, not from its first move. A rematch is its
   *  own game: its own id (Completed keeps both), and no chat, moves or record from the game before. */
  private beginGame(m: MyTable, keepState = false) {
    if (m.gameOn) return;
    m.gameOn = true;
    if (m.hadGame) {
      m.gameNo = (m.gameNo ?? 1) + 1;
      m.chat = []; m.vals = [];
      if (!keepState && m.state && m.state.turn === -1) { m.state = null; m.stateAt = now(); }   // (the last game's end)
    }
    let id = `${m.t}-${Math.floor(Date.now() / 1000).toString(36)}`;
    if (id === m.gameId) id += `-${m.gameNo ?? 2}`;                    // (two starts in one second)
    m.prevId = m.hadGame ? pokId(m) : undefined;                       // (the page follows from that game to this one)
    m.gameId = id; m.playedAs = m.seat >= 0 ? this.colorOf(m.seat) : undefined;
    m.started = true; m.hadGame = true; m.startWanted = false;        // the game is on: no more automatic starts
    m.re = null; m.request = null; m.endLine = undefined; m.pendingRe = undefined;
    if (m.rematch) { this.logFrame(m.t, "note", { event: "rematch started" }); m.rematch = undefined; }
    if (this.rematchTimer) { clearTimeout(this.rematchTimer); this.rematchTimer = null; }
  }

  private rematchTimer: ReturnType<typeof setTimeout> | null = null;
  /** how long a Rematch waits for the new game before it says it didn't start */
  rematchWaitMs = 60000;

  private rematchFailed(m: MyTable, why: string) {
    m.rematch = { state: "failed", at: now(), why };
    m.startWanted = false;
    if (this.rematchTimer) { clearTimeout(this.rematchTimer); this.rematchTimer = null; }
    this.logFrame(m.t, "note", { event: "rematch failed", why });
    void this.pushGame();
    void this.hub.broadcast({ ev: "notice", server: this.name, text: why });
  }

  /** Sit down again at our table: the seat we had if it's free, else the free one. False if both are taken. */
  private sitAgain(m: MyTable): boolean {
    const tb = this.tables.get(m.t);
    const taken = (s: number) => { const n = s === 0 ? tb?.black : tb?.white; return Boolean(n) && !/^#\d$/.test(String(n)) && n !== this.user?.username; };
    const pref = m.wantSeat ?? (m.playedAs ? (this.colorOf(0) === m.playedAs ? 0 : 1) : 0);
    const free = [pref, 1 - pref].find((s) => !taken(s));
    if (free === undefined) return false;
    this.send([83, m.t, free]);
    return true;
  }

  /** Our seat at a table still waiting for its game is empty again (live test: seat #1 empty at our own table while
   *  ConnorGo still showed "waiting for …"). Sit down again once; if it happens again within a minute, close the
   *  table and say so, so Play doesn't keep offering a table nobody sits at. */
  private async onUnseated(m: MyTable) {
    const t = m.t, again = m.lostAt !== undefined && now() - m.lostAt < 60;
    m.lostAt = now();
    this.logFrame(t, "note", { event: again ? "seat lost again: closing the table" : "seat lost: sitting down again" });
    if (!again) {
      const names = this.tables.get(t);
      const free = [m.wantSeat ?? 0, 0, 1].find((s) => !(s === 0 ? names?.black : names?.white)) ?? (m.wantSeat ?? 0);
      try { this.send([83, t, free]); return; } catch { /* not connected: close below */ }
    }
    this.my = null;
    try { this.send([73, t]); } catch { /* gone anyway */ }
    this.refreshOverview();
    await this.hub.broadcast(this.seeksMsg());
    await this.hub.broadcast({ ev: "notice", server: this.name, text: `PlayOK took your seat at table #${t}, so ConnorGo closed it — open a new one from Play` });
  }

  private async onState(i: number[]) {
    const m = this.my!;
    const st = parse90(i, this.size());
    if (!st) return;
    // after a game here ended, a running clock is the next game (a rematch), even before PlayOK's game-on flag comes
    const newGame = !m.gameOn && m.hadGame && st.turn !== -1 && (!m.state || m.state.turn === -1) && m.seat >= 0;
    m.state = st; m.stateAt = now();
    if (newGame) this.beginGame(m, true);
    // the game's record came before its final state (a resignation before any move): it's this game's result
    if (st.turn === -1 && m.started && m.pendingRe && !m.re) { m.re = m.pendingRe; m.pendingRe = undefined; }
    if (st.turn !== -1 && m.re && (m.z & 1)) m.re = null;            // a new game: the last one's record is old
    await this.pushGame();
    this.refreshOverview();
  }

  private async onMoves(whole: boolean, vals: number[]) {
    const m = this.my!;
    const before = m.vals.length;
    m.vals = whole ? vals : m.vals.concat(vals);
    // a move played, or the game sent again after a take-back: any undo request is over (ours or theirs) — the whole
    // game goes to the page then, so its undo prompt goes too
    const hadRequest = Boolean(m.request);
    if (hadRequest) m.request = null;
    if (whole || hadRequest || m.vals.length !== before + vals.length) await this.pushGame();
    else {
      const { moves } = decodeMoves(m.vals, this.size());
      const prev = decodeMoves(m.vals.slice(0, before), this.size()).moves.length;
      for (const [x, y] of moves.slice(prev)) await this.hub.broadcast({ ev: "move", server: this.name, game_id: pokId(m), x, y });
    }
  }

  private async onRequest(kind: number) {
    const m = this.my!;
    m.request = kind ? { kind, mine: false } : null;
    await this.pushGame();
  }

  private async onChat(line: string) {
    const m = this.my!;
    const sys = line.startsWith("+ ") || line.startsWith("+");
    const text = sys ? line.replace(/^\+\s?/, "") : line;
    if (sys && /undo the turn declined/.test(text) && m.request) {
      const ours = m.request.mine;
      m.request = null;
      await this.pushGame();                             // (the page's undo card goes)
      if (ours) await this.hub.broadcast({ ev: "notice", server: this.name, text: "PlayOK: your opponent declined the undo" });
    }
    // PlayOK's own word on how the game ended ("player #1 resigns", "player #2 wins"): with no move played and no record,
    // that's still a game (round 30: a resignation at move 0 read as "the table closed before the game started")
    const endWord = sys && m.started && /\b(resigns|wins|time|forfeit)\b/i.test(text);
    if (endWord) m.endLine = m.endLine ? `${m.endLine}\n${text}` : text;
    if (sys && /cannot use chat yet/.test(text))
      await this.hub.broadcast({ ev: "notice", server: this.name, text: "PlayOK: new accounts can't chat yet" });
    const cm = /^([^:\s]+): (.*)$/s.exec(text);
    const entry = sys ? { user: "PlayOK", text, mine: false } : cm ? { user: cm[1], text: cm[2], mine: cm[1] === this.user?.username }
      : { user: "", text, mine: false };
    m.chat.push(entry);
    if (m.chat.length > 200) m.chat.splice(0, m.chat.length - 200);
    if (!sys || !/joins|leaves|table settings|table operator/.test(text))
      await this.hub.broadcast({ ev: "chat", server: this.name, game_id: pokId(m), line: entry });
    if (endWord && m.state?.turn === -1) await this.pushGame();      // (the line came after the final state: the result)
  }

  private async onRecord(sgf: string) {
    const m = this.my!;
    const re = sgfProp(sgf, "RE");
    const km = /KM\[([-\d.]+)\]/.exec(sgf)?.[1];
    if (km) m.komi = Number(km);
    if (m.state && m.state.turn === -1 && m.started) m.re = re;     // the game that just ended (not an old one on joining)
    else if (m.gameOn && re) m.pendingRe = re;                        // (the final state is still to come)
    await this.pushGame();
    this.refreshOverview();
  }

  private async onInvite(t: number, text: string, from: string) {
    this.invites.set(t, { from, text });
    await this.hub.broadcast({ ev: "invite", server: this.name, from, challenge_id: String(t), text: text.replace(/;\s*accept\?\s*$/i, "") });
  }

  private colorOf(seat: number): "black" | "white" {
    const sw = this.my?.state?.swapped ?? false;
    return (sw ? 1 - seat : seat) === 0 ? "black" : "white";
  }

  /** Send our game to the page, once it has started (a table still waiting for players isn't a game yet). */
  private async pushGame() {
    const m = this.my;
    if (m && (m.started || (m.z & 1))) await this.hub.broadcast({ ev: "game", server: this.name, game: this.normMine() });
  }

  /** Our table as a ConnorGo game. */
  normMine(): Json {
    const m = this.my!;
    const size = this.size();
    const st = m.state;
    const { initial, first, moves } = decodeMoves(m.vals, size);
    const seatOf = (c: "black" | "white") => (this.colorOf(0) === c ? 0 : 1);
    const pl = (c: "black" | "white") => this.player(m.names[seatOf(c)] || "");
    // (after the game PlayOK unseats us: we still played it — that colour stays, so the result is ours in Completed)
    const me = m.seat >= 0 ? this.colorOf(m.seat) : (m.started || (m.z & 1)) ? m.playedAs ?? null : null;
    const over = Boolean(st && st.turn === -1 && m.started && !(m.z & 1));
    const phase = over ? "finished" : st && st.phase > 0 && (m.z & 1) ? "stone removal" : "play";
    let winner: Json = null, outcome = "";
    if (over && m.re) ({ winner, outcome } = pokResult(m.re));
    else if (over && st) {
      const r = st.result;
      if (r === 9) outcome = "draw";
      else if (r >= 0 && r < 8) winner = this.colorOf(r);
      else if (r < 0) winner = this.colorOf(1 - (-r - 1));
    }
    // over without a single move and without PlayOK's game record: the table closed (or a player left) before the game
    // began — no result to show (live test: a stranger sat down, the table was closed at once, "Game over. <you> wins")
    // A game PlayOK started and someone resigned (or lost on time) before any move is still a game with a result
    // (round 30); only with no word from PlayOK on how it ended did the table just close.
    const ended = over && !moves.length && !m.re ? pokEndLine(m.endLine ?? "") : null;
    if (ended) { winner = this.colorOf(ended.winnerSeat); outcome = resultCode(winner, ended.how); }
    else if (over && !moves.length && !m.re) { winner = null; outcome = POK_NO_GAME; }
    // under a finished game: a Rematch on its way, or whose seat is empty now
    let finishNote: string | null = null;
    if (over && me) {
      const tb = this.tables.get(m.t);
      const mySeat = seatOf(me), oppName = tb ? (mySeat === 0 ? tb.white : tb.black) : "x";
      const rm = m.rematch;
      // the opponent's seat is empty: the table list says so, or — while a Rematch waits with us seated — PlayOK's
      // table flags say it waits for an opponent (4) rather than for start (8): it freed their seat (round 31: the
      // status kept saying "your opponent must press start" after PlayOK had unseated them)
      const oppGone = !oppName || /^#\d$/.test(oppName) || Boolean(rm && rm.state === "waiting" && m.seat >= 0 && (m.z & 4) && !(m.z & 8));
      finishNote = rm ? (rm.state === "failed" ? rm.why ?? POK_RM_TIMEOUT : rm.state === "seating" ? POK_RM_SEATING : oppGone ? POK_RM_NO_OPP : POK_RM_WAITING)
        : m.seat < 0 ? POK_SEAT_FREED : oppGone ? POK_OPP_LEFT : null;
    }
    const time = (c: "black" | "white") => {
      const v = st?.seats[seatOf(c)], types: number[] = (st as Json)?.types || [];
      const k = types.indexOf(2);
      const left = st ? st.stones[seatOf(c)] : -1;
      const main = v && k >= 0 ? Math.max(0, v[k]) : 0;
      return left > 0 ? { main, moves_left: left } : { main };
    };
    const toMove = st && st.turn >= 0 ? this.colorOf(st.turn) : null;
    const myTurn = me !== null && st !== null && st.turn === m.seat;
    const ud = m.opts.ud === 1;
    const req = m.request;
    return {
      server: this.name, id: pokId(m), name: `Table #${m.t}`, width: size, height: size,
      black: pl("black"), white: pl("white"), initial, initial_player: first,
      handicap: 0, free_handicap: false, komi: m.komi ?? 5.5, rules: "AGA",
      moves, phase, removed: phase === "stone removal" || over ? st?.dead ?? [] : [],
      outcome, winner, speed: "live", time: parseDesc(m.desc).time, ranked: m.opts.gtype === 1,
      clock: { black: time("black"), white: time("white"), to_move: over ? null : toMove, last_move: Boolean(toMove),
               elapsed: now() - m.stateAt },
      me, url: PAGE, can_mark: phase === "stone removal" && myTurn && st!.phase === 1,
      pok_count: phase === "stone removal" ? (myTurn ? (st!.phase === 1 ? "mark" : "agree") : "wait") : null,
      caps: me ? { undo: !ud && !(st?.undoOff), chat: true, rematch: over && (!m.rematch || m.rematch.state === "failed") } : {},
      undo: req && me ? { role: req.mine ? me : (me === "black" ? "white" : "black"), by: req.mine ? this.user?.username : null, state: "asked" } : null,
      chat: m.chat.filter((c) => c.user !== "PlayOK" || !/joins|leaves|table settings|table operator/.test(c.text)),
      waiting: !m.started && !(m.z & 1),
      finish_note: finishNote, rematch: m.rematch ? m.rematch.state : null, rematch_of: m.prevId ?? null,
    };
  }

  /** Our game for Home, once it has started. */
  refreshOverview() {
    const m = this.my;
    let games: Json[] = [];
    if (m && (m.z & 1) && m.seat >= 0) {
      const n = this.normMine();
      const opp = n[n.me === "black" ? "white" : "black"];
      games = [{ server: this.name, id: pokId(m), size: `${n.width}x${n.width}`, opponent: opp.name, opponent_rank: opp.rank,
                 color: n.me, my_turn: n.clock.to_move === n.me, phase: n.phase, speed: "live", moves: n.moves.length }];
    }
    if (JSON.stringify(games) !== JSON.stringify(this.overview)) {
      this.overview = games;
      void this.hub.broadcast({ ev: "games", server: this.name, games });
    }
  }

  /** Tables waiting for an opponent (someone sitting, the other seat free, open to all), and ours. */
  seeksMsg(): Json {
    const seeks: Json[] = [];
    const m = this.my;
    if (m && !(m.z & 1) && !m.started) {
      const { time, size } = parseDesc(m.desc);
      seeks.push({ id: String(m.t), user: m.invited ? `waiting for ${m.invited}` : "Your table", rank: "", mine: true, invited: m.invited ?? undefined,
                   width: size || this.size(), size: `${size || this.size()}x${size || this.size()}`, speed: "live", time,
                   ranked: m.opts.gtype === 1 });
    }
    if (this.user) {
      for (const [t, tb] of this.tables) {
        if (m && t === m.t) continue;
        if (tb.flag === 2 || Boolean(tb.black) === Boolean(tb.white)) continue;    // private, empty or full
        const who = tb.black || tb.white;
        const { time, size } = parseDesc(tb.desc);
        seeks.push({ id: String(t), user: who, rank: this.player(who).rank, mine: false, width: size, size: size ? `${size}x${size}` : "",
                     speed: "live", time, ranked: !/(^|,\s*)x(\s*,|$)/.test(tb.desc) });
      }
    }
    return { ev: "seeks", server: this.name, seeks };
  }

  /** PlayOK's own "ignore invitations" preference follows whether the person is taking games here. The other saved
   *  preferences are sent back unchanged (the page always sends the whole set: [52] + [prefs]). */
  async syncInvites() {
    if (this.prefs === null || !this.user) return;
    const want = this.hub.available?.(this.name) === false ? "1" : "0";
    const pairs = this.prefs.split("&").filter(Boolean).map((p) => { const j = p.indexOf("="); return j < 0 ? [p, ""] : [p.slice(0, j), p.slice(j + 1)]; });
    const cur = pairs.find(([k]) => k === "noi");
    if ((cur?.[1] === "1" || cur?.[1] === "true" ? "1" : "0") === want) return;
    if (cur) cur[1] = want; else pairs.unshift(["noi", want]);
    this.prefs = pairs.map(([k, v]) => `${k}=${v}`).join("&");
    this.send([52], [this.prefs]);
    this.hub.platform.log.info(`PlayOK: ignore invitations ${want === "1" ? "on" : "off"}`);
  }
  async setAvailable() { await this.syncInvites(); }

  private send(i: number[], s?: string[]) {
    if (!this.ws || !this.connected) throw new Error(this.error || "PlayOK is not connected");
    // our table's frames, opening one ([71]) and moving rooms ([20] /join) go in the table's Connection log
    if (this.my && i.length >= 2 && i[1] === this.my.t) this.logFrame(this.my.t, "out", s ? { i, s } : { i });
    else if (this.openingLog && (i[0] === 71 || i[0] === 20 || i[0] === 72)) this.logFrame(null, "out", s ? { i, s } : { i });
    this.ws.send(pokFrame(i, s));
  }

  /** Tenths of a second since the clock last changed (PlayOK's app sends this with each move). */
  private used(): number { return Math.max(0, Math.floor((now() - (this.my?.stateAt ?? now())) * 10)); }

  /** Open (or join) a table and wait until PlayOK puts us there. */
  private async goToTable(frame: number[]): Promise<MyTable> {
    this.wantTable = true;
    const got = new Promise<number>((res) => this.opened.push(res));
    for (const o of [...this.watching.keys()]) { this.watching.delete(o); try { this.send([73, o]); } catch { /* gone */ } }
    this.openNotes = [];
    this.openingLog ??= [];
    let notes: string[] = [];
    try {
      this.send(frame);
      const t = await Promise.race([got, sleep(this.openWaitMs).then(() => -1)]);
      notes = this.openNotes ?? [];
      if (t >= 0 && this.my) return this.my;
    } finally {
      this.wantTable = false;
      this.openNotes = null;
      this.opened.length = 0;
      // what was sent and said while opening (a room move, [71], PlayOK's answer) starts the table's Connection log
      const pre = this.openingLog;
      this.openingLog = null;
      if (pre && this.my) this.frameLogs.set(this.my.t, [...pre, ...(this.frameLogs.get(this.my.t) ?? [])].slice(-PlayOK.FRAME_LOG_MAX));
    }
    // what PlayOK said instead, if it said anything we can show; else the likely reason (live test: our room full)
    if (notes.length) throw new Error(`PlayOK didn't open the table: ${notes.join(" · ").slice(0, 300)}`);
    const room = this.roomRange();
    if (frame[0] === 71)
      throw new Error(room ? `PlayOK didn't open a table and didn't say why — its room for tables ${room} may be full (PlayOK's own page can open one in another room)`
                           : "PlayOK didn't open a table and didn't say why — its room may be full (PlayOK's own page can open one in another room)");
    throw new Error("PlayOK didn't let ConnorGo sit at that table and didn't say why");
  }

  /** The invitation to our private table, again ([95, t, 0] + [name]). A private table isn't in the lobby, so an
   *  invited player who wasn't online the first time can't find it (round 28). At most every 30 s by itself, 3 s by
   *  hand. True if it went out. */
  resendInvite(m: MyTable, auto: boolean): boolean {
    if (!m.invited || m.started || (m.z & 1)) return false;
    if (now() - (m.invitedAt ?? 0) < (auto ? this.reinviteGapS : 3)) return false;
    this.send([95, m.t, 0], [m.invited]);
    m.invitedAt = now();
    return true;
  }
  reinviteGapS = 30;

  /** A player is in the room (PlayOK's player list [27], or one player [25]): the one our table waits for coming
   *  online gets the invitation again, once, by itself. */
  private onPlayerSeen(name: string) {
    const m = this.my;
    if (!m || !m.invited || m.autoResent || m.started || name.toLowerCase() !== m.invited.toLowerCase()) return;
    try {
      if (!this.resendInvite(m, true)) return;
    } catch { return; }
    m.autoResent = true;
    this.logFrame(m.t, "note", { event: `${name} came online: invitation sent again` });
    void this.hub.broadcast({ ev: "notice", server: this.name, text: `PlayOK: ${name} is online now — invitation sent again` });
  }

  private needTable(m: Json): MyTable {
    const t = pokTable(m.game_id ?? m.challenge_id);                 // ("113-2", a rematch at table 113)
    if (!this.my || (Number.isInteger(t) && t !== this.my.t)) throw new Error("That isn't your PlayOK table");
    return this.my;
  }

  async leaveTable() {
    const m = this.my;
    if (!m) return;
    if ((m.z & 1) && m.seat >= 0) throw new Error("Your game at this table is still going: finish it (or resign) first");
    this.my = null;
    try { this.send([73, m.t]); } catch { /* gone anyway */ }
    this.refreshOverview();
    await this.hub.broadcast(this.seeksMsg());
  }

  private async playActs(op: string, m: Json): Promise<Json> {
    if (!this.user) throw new Error("Save a PlayOK login first (Me → Manage logins)");
    switch (op) {
      case "create_seek": {
        if (this.my && (this.my.z & 1) && this.my.seat >= 0) throw new Error("You're already playing at a PlayOK table");
        if (this.my) await this.leaveTable();
        const size = [9, 13, 19].includes(Number(m.size)) ? Number(m.size) : 19;
        const pick = (list: number[], v: number) => list.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));
        const tg = pick(POK_GAME_MIN, Number(m.main_time ?? 900) / 60), tm = pick(POK_BYO_MIN, Number(m.byo_minutes ?? 5));
        const opp = typeof m.opponent === "string" ? m.opponent.trim() : "";
        // a full room takes no new table (live test: bogart, #100–199, full): open it in a room with space, as the page does
        const space = this.roomWithSpace();
        if (this.rooms.length && !space) throw new Error("Every PlayOK room is full right now — try again in a while");
        this.openingLog = [];                              // (a room move below is part of this table's Connection log)
        if (space && space.num !== this.room) {
          try { await this.joinRoom(space); } catch (e) { this.openingLog = null; throw e; }
        }
        let t: MyTable;
        try { t = await this.goToTable([71]); }
        catch (e) {
          // no table and no reason given: try once more in another room with space
          const alt = /didn't say why/.test(errText(e)) ? this.roomWithSpace(this.room) : null;
          if (!alt) throw e;
          await this.joinRoom(alt);
          t = await this.goToTable([71]);
        }
        this.send([82, t.t, opp ? 2 : 0], ["ttype"]);
        this.send([82, t.t, m.rated === false ? 0 : 1], ["gtype"]);
        this.send([82, t.t, size], ["bs"]);
        this.send([82, t.t, tg], ["tg"]);
        this.send([82, t.t, tm], ["tm"]);
        t.desc = `${tg}+${tm}m, ${size}`;
        t.startWanted = true;
        this.send([83, t.t, 0]);
        if (opp) { this.send([95, t.t, 0], [opp]); t.invited = opp; t.invitedAt = now(); }
        await this.hub.broadcast(this.seeksMsg());
        return { challenge_id: String(t.t) };
      }
      case "resend_invite": {
        const t = this.needTable(m);
        if (!t.invited) throw new Error("This table has no invitation to send again");
        if (t.started || (t.z & 1)) throw new Error("The game has started");
        if (!this.resendInvite(t, false)) throw new Error("It was just sent — wait a few seconds");
        return { ok: true, to: t.invited };
      }
      case "cancel_seek": {
        const t = this.needTable(m);
        await this.leaveTable();
        this.logFrame(t.t, "note", { event: "table closed (Cancel)" });
        return { ok: true, closed: String(t.t) };          // (the page's sending / done / failed feedback needs an answer)
      }
      case "accept_seek": {
        const t = Number(m.challenge_id);
        if (!Number.isInteger(t)) throw new Error("no such table");
        if (this.my && this.my.t !== t) {
          if ((this.my.z & 1) && this.my.seat >= 0) throw new Error("You're already playing at a PlayOK table");
          await this.leaveTable();
        }
        this.invites.delete(t);
        const tb = await this.goToTable([72, t]);
        await sleep(800);                                  // the seat names come with the table's first messages
        const seat = !tb.names[0] ? 0 : !tb.names[1] ? 1 : -1;
        if (seat < 0) { await this.leaveTable(); throw new Error("Both seats at that table are taken"); }
        tb.startWanted = true;
        this.send([83, t, seat]);
        return {};                                         // the game opens on its own once both have pressed start
      }
      case "decline_invite": {
        const t = Number(m.challenge_id), inv = this.invites.get(t);
        this.invites.delete(t);
        if (inv) this.send([74, t], [inv.from]);
        return null;
      }
      case "move": case "pass": {
        const t = this.needTable(m);
        const p = op === "pass" || Number(m.x) < 0 ? PASS : Number(m.x) + 19 * Number(m.y);
        this.send([92, t.t, 0, p, this.used()]);
        return null;
      }
      case "resign": { const t = this.needTable(m); this.send([93, t.t, 4, this.used()]); return null; }
      case "undo_request": {
        const t = this.needTable(m);
        this.send([93, t.t, 1, 2, this.used()]);
        t.request = { kind: 2, mine: true };
        await this.pushGame();
        return null;
      }
      case "undo_accept": case "undo_decline": {
        const t = this.needTable(m);
        if (!t.request || t.request.mine) throw new Error("No undo request to answer");
        this.send([93, t.t, op === "undo_accept" ? 2 : 3, 2, this.used()]);
        // answered: the request is over here at once (round 28: Allow / Decline stayed on screen, and with an undo
        // still "asked" the page never offered Ask for undo again — PlayOK doesn't always send [93, t, 0] after it)
        t.request = null;
        await this.pushGame();
        return null;
      }
      case "mark_dead": {
        const t = this.needTable(m);
        if (!this.normMine().can_mark) throw new Error("It's your opponent's turn to mark dead stones");
        this.send([92, t.t, 0, Number(m.x) + 19 * Number(m.y), this.used()]);
        return null;
      }
      case "accept_score": case "reject_score": {
        const t = this.needTable(m);
        const turn = this.normMine().pok_count;
        if (turn === "mark") this.send([92, t.t, 0, op === "accept_score" ? PASS : CONTINUE, this.used()]);
        else if (turn === "agree") this.send([92, t.t, 0, op === "accept_score" ? 1 : 0, this.used()]);
        else throw new Error("Waiting for your opponent");
        return null;
      }
      case "chat": { const t = this.needTable(m); const text = String(m.text ?? "").slice(0, 500); if (text) this.send([81, t.t], [text]); return null; }
      case "rematch": {
        // After a game PlayOK keeps a player seated only if they press start within a few seconds; otherwise it frees
        // the seat. So: take our seat again if it's gone, then press start (and again whenever PlayOK waits for it),
        // and say on the finished game where it stands (round 30: Rematch did nothing once the seat was gone)
        const t = this.needTable(m);
        if (t.z & 1) throw new Error("The game is still going");
        if (!t.hadGame) throw new Error("There's no finished game at this table to rematch");
        t.startWanted = true; t.lostAt = undefined;
        if (t.seat < 0) {
          if (!this.sitAgain(t)) { t.startWanted = false; throw new Error(POK_RM_TAKEN); }
          t.rematch = { state: "seating", at: now() };
        } else {
          t.rematch = { state: "waiting", at: now() };
          t.startAt = now();
          this.send([85, t.t]);
        }
        this.logFrame(t.t, "note", { event: t.rematch.state === "seating" ? "rematch: sitting down again" : "rematch: start pressed" });
        if (this.rematchTimer) clearTimeout(this.rematchTimer);
        this.rematchTimer = setTimeout(() => {
          this.rematchTimer = null;
          if (this.my === t && t.rematch && t.rematch.state !== "failed" && !(t.z & 1)) this.rematchFailed(t, t.seat < 0 ? POK_RM_SEAT_LOST : POK_RM_TIMEOUT);
        }, this.rematchWaitMs);
        await this.pushGame();
        return { ok: true, note: POK_RM_NOTE };
      }
    }
    return undefined;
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

  /** The rooms for the watch list's room menu: "#200 chengdu (32)", the one we're in marked. */
  roomsMsg(): Json[] {
    return this.rooms.map((r) => ({ id: r.token, name: r.name, num: r.num, count: r.count, full: r.full, current: r.num === this.room }));
  }

  /** Games at the tables of the room ConnorGo is in (PlayOK sends a room's tables only to those in it). m.room: a room
   *  to move to first (the room menu), when not playing at a table. */
  async watchlist(m: Json): Promise<Json> {
    const want = typeof m.room === "string" ? m.room : "";
    if (want) {
      const r = this.rooms.find((x) => x.token === want || String(x.num) === want);
      if (!r) throw new Error("PlayOK doesn't list that room");
      if (r.num !== this.room) {
        if (this.my) throw new Error("You're at a PlayOK table: leave it to look at another room");
        for (const o of [...this.watching.keys()]) { this.watching.delete(o); try { this.send([73, o]); } catch { /* gone */ } }
        await this.joinRoom(r);
      }
    }
    return { ...this.tableList(m), rooms: this.roomsMsg() };
  }

  tableList(m: Json): Json {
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
    if (["create_seek", "cancel_seek", "resend_invite", "accept_seek", "decline_invite", "move", "pass", "resign", "undo_request", "undo_accept",
         "undo_decline", "mark_dead", "accept_score", "reject_score", "chat", "rematch"].includes(op)) {
      if (this.elsewhere) throw new Error("PlayOK is in use on another device: tap Use it here");
      return await this.playActs(op, m);
    }
    if (op === "watchlist" || op === "open") await this.unpark();
    switch (op) {
      case "watchlist": return await this.watchlist(m);
      case "games": this.refreshOverview(); return this.overview;
      case "seeks": return this.seeksMsg().seeks;
      case "bots": return [];
      case "open": {
        if (this.elsewhere) throw new Error("PlayOK is being watched on another device: tap Use it here");
        if (!this.connected || !this.ws) throw new Error(this.error || "PlayOK is not connected");
        const t = pokTable(m.game_id);
        if (!Number.isInteger(t)) throw new Error("no such table");
        if (this.my && t === this.my.t) {
          // an earlier game at our table (before a rematch): it's over, and its record is in Completed
          if (String(m.game_id) !== pokId(this.my) && String(m.game_id) !== String(this.my.t)) throw new Error("That game is over — it's in Completed; the table has a new game");
          return this.normMine();
        }
        if (this.my && (this.my.z & 1) && this.my.seat >= 0)
          throw new Error("PlayOK follows one table at a time: finish your game before watching another");
        if (this.my) await this.leaveTable();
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
        const t = pokTable(m.game_id);
        if (this.my && t === this.my.t) {                // leave a finished game's table; a game in play stays
          if (String(m.game_id) !== pokId(this.my) && String(m.game_id) !== String(this.my.t)) return null;   // (an earlier game there: the table is the new one's)
          if (!((this.my.z & 1) && this.my.seat >= 0) && this.my.started) await this.leaveTable();
          return null;
        }
        if (this.watching.delete(t)) try { this.ws?.send(pokFrame([73, t])); } catch { /* gone anyway */ }
        return null;
      }
    }
    throw new Error(`PlayOK: ${op} isn't available`);
  }
}

/** One SGF property value ("RE" -> "B+R"), found with indexOf; null if missing. */
export function sgfProp(sgf: string, key: string): string | null {
  const i = sgf.indexOf(key + "[");
  if (i < 0) return null;
  const j = sgf.indexOf("]", i + key.length + 1);
  return j < 0 ? null : sgf.slice(i + key.length + 1, j);
}
