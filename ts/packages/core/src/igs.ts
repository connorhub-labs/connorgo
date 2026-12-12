/**
 * IGS / Pandanet over the classic telnet protocol in 'client' mode. Port of igs.py.
 * Every line starts with a numeric code: 1 = prompt, 7 = game list, 9 = info, 15 = game/move lines, 27 = who list,
 * 5 = error, 49 = stone removal, 20 = score. Commands are serialised; a command's output is everything up to the next
 * prompt ("1 N"). Observed and own games push "15" lines at any time. Watching works as guest.
 */
import type { Adapter, Hub } from "./hub";
import type { SocketConn } from "./platform";
import { Deferred, errText, latin1, Mutex, pyInt, pyRound, pyStr, same, Signal, sleep, withTimeout, type Json } from "./util";

export const IGS_HOST = "igs.joyjoy.net";
export const IGS_PORT = 6969;
const LET = "ABCDEFGHJKLMNOPQRST";

// [^\]]* then trim(), rather than \s*([^\]]*?)\s*, so a crafted line can't make the match slow
const GAMELINE = /^7 \[\s*(\d+)\]\s+(\S+) \[([^\]]*)\] vs\.\s+(\S+) \[([^\]]*)\] \(\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?[\d.]+)\s+(-?\d+)\s+(\w+)\)\s*\(\s*(\d+)\)/;
/** IGS's overtime is Canadian: this many stones in each period */
const IGS_BYO_STONES = 25;
const GAMEHDR =/^15 Game (\d+) I: (\S+) \((-?\d+) (-?\d+) (-?\d+)\) vs (\S+) \((-?\d+) (-?\d+) (-?\d+)\)/;
const MOVELINE = /^15\s+(\d+)\((B|W)\): (.+)$/;
const MATCHDESC = /Match\[(\d+)x\d+\] in (\d+) minutes requested with (\S+) as (White|Black)/;
const RESULT = /^9 \{Game (\d+): (\S+) vs (\S+) : (.+)\}/;
/** after our own drop, IGS holds a game for us 5 minutes (and the opponent may 'load' it): a little more than that */
const RECONNECT_HOLD_MS = 6 * 60_000;
/** IGS's information lines (code 5, like its errors) around a match request that aren't failures */
export const IGS_MATCH_INFO = /^(setting you open for matches|requesting match|match \[\d+x\d+\] in \d+ minutes requested)/i;

/** "... Use <match bob B 19 10 10> or <decline bob> to respond." -> [command, name]; also the "nmatch" form that
 *  PandaEgg / GoPanda / glGo send (handicap and nigiri). A linear scan, no regex. */
export function matchRequest(line: string): [string, string] | null {
  for (let i = line.indexOf("Use <"); i >= 0; i = line.indexOf("Use <", i + 1)) {
    const s = i + 5;
    const kw = line.startsWith("match ", s) ? 6 : line.startsWith("nmatch ", s) ? 7 : 0;
    if (!kw) continue;
    const gt = line.indexOf(">", s + kw);
    if (gt < 0) return null;                        // no '>' after this one: none after the later ones either
    if (gt > s + kw && line.startsWith("> or <decline ", gt)) {
      const a = gt + 14, b = line.indexOf(">", a);
      const name = b < 0 ? "" : line.slice(a, b);
      if (name && !/\s/.test(name) && line.startsWith("> to respond", b)) return [line.slice(s, gt), name];
    }
    i = Math.max(i, gt - 5);                        // the next try starts after this '>'
  }
  return null;
}

/** "28 Undo in game 207: alice vs bob:  N15" (what watchers get) -> [game, point or ""] */
export function watchedUndo(line: string): [number, string] | null {
  const m = /^28 Undo in game (\d+):(.*)$/.exec(line);
  if (!m) return null;
  const last = (m[2].trim().split(/\s+/).pop() ?? "").replace(/[().]/g, "");
  return [parseInt(m[1], 10), /^[A-HJ-T]\d{1,2}$/i.test(last) ? last.toUpperCase() : ""];
}

export function coordToXy(c: string, size: number): [number, number] | null {
  const m = /^([A-HJ-T])(\d+)$/.exec(c.trim().toUpperCase());
  if (!m) return null;
  return [LET.indexOf(m[1]), size - parseInt(m[2], 10)];
}

export const xyToCoord = (x: number, y: number, size: number) => `${LET[x]}${size - y}`;

export function igsRankVal(r: string | null | undefined): number {
  let s = (r || "").trim();
  while (s && "*?+ ".includes(s[s.length - 1])) s = s.slice(0, -1);
  const m = /^(\d+)([kdp])$/.exec(s);
  if (!m) return -50;
  const n = parseInt(m[1], 10);
  return m[2] === "p" ? 20 + n : m[2] === "d" ? n : -n;
}

export function handicapPoints(size: number, n: number): number[][] {
  if (n < 2) return [];
  const e = size >= 13 ? 3 : 2;
  const lo = e, hi = size - 1 - e, mid = Math.floor(size / 2);
  const pts = [[hi, lo], [lo, hi], [hi, hi], [lo, lo]];       // top-right, bottom-left, bottom-right, top-left
  const extra = n >= 5 && n % 2 === 1 ? [[mid, mid]] : [];
  const sides = [[lo, mid], [hi, mid], [mid, lo], [mid, hi]];
  let out = pts.slice(0, Math.min(n, 4));
  if (n >= 6) out = out.concat(sides.slice(0, 2));
  if (n >= 8) out = out.concat(sides.slice(2));
  out = out.concat(extra);
  return out.slice(0, n).map((p) => [...p]);
}

const isDigits = (s: string) => /^\d+$/.test(s);

/** Seconds before reconnect attempt n (0 = the first). IGS forfeits a game whose player is away for 5 minutes, so
 *  while a game of ours is in play the tries stay short (2, 5, 10, 20, then every 30 s); otherwise 5 s doubling to 5 min. */
export function retryDelay(attempt: number, live: boolean): number {
  if (live) return [2, 5, 10, 20, 30][Math.min(Math.max(attempt, 0), 4)];
  return Math.min(5 * 2 ** Math.min(Math.max(attempt, 0), 10), 300);
}

class LoginFailed extends Error {}

interface IgsGame {
  moves: Map<number, [string, string]>;
  removed: Map<string, [number, number]>;    // a set of points, kept in the order they were marked
  phase: string;
  white?: string; black?: string;
  wtime?: [number, number]; btime?: [number, number];
  /** the clocks as they stood when the game ended (kept from then on) */
  final?: { black: Json; white: Json };
  /** we accepted the score (sent 'done'); a stone changed afterwards undoes it, as on IGS */
  accepted?: boolean;
  clock_ts?: number; loaded?: boolean; result?: string;
  chat?: Json[];
  undo?: Json | null;
  /** an undo was declined: IGS then refuses any more undos in this game */
  noundo?: boolean;
  /** IGS put the game away (a player left): 'load' continues it */
  adjourned?: boolean;
  /** IGS's handicap / komi / colours (set from the ranks) were put in the chat once */
  termsNoted?: boolean;
  /** when something last happened in the game (ms), for the check that it's still going */
  seen?: number;
}

/** "match bob W 19 10 10" -> [color, size, minutes, byo]; "nmatch bob N 2 19 600 300 25 0 0 0" (colour B/W/N for
 *  nigiri, handicap, size, main and byo-yomi in seconds, stones per period) the same, in minutes. */
function matchParams(cmd: string): [string, number, number, number] | null {
  const p = cmd.trim().split(/\s+/);
  if (p[0] === "nmatch" && p.length >= 8)
    return [p[2], parseInt(p[4], 10) || 19, pyRound((parseInt(p[5], 10) || 600) / 60), Math.max(1, pyRound((parseInt(p[6], 10) || 600) / 60))];
  if (p[0] !== "match" || p.length < 6) return null;
  return [p[2], parseInt(p[3], 10) || 19, parseInt(p[4], 10) || 10, parseInt(p[5], 10) || 10];
}

/** What a match request asks for, from the command that answers it ("match bob B 19 1 10": we'd play Black). The
 *  "Match[19x19] in 10 minutes requested with bob as White." line before it isn't always there or in that form. */
export function matchDesc(cmd: string): string {
  const p = matchParams(cmd);
  if (!p) return "";
  const c = p[0].toUpperCase();
  if (cmd.trim().startsWith("nmatch")) {
    const q = cmd.trim().split(/\s+/), hc = parseInt(q[3], 10) || 0, stones = parseInt(q[7], 10) || 0;
    const byo = stones > 0 ? `${stones} stones / ${p[3]} min` : `${p[3]} min byo-yomi`;
    return [`${p[1]}×${p[1]}`, `${p[2]} min`, byo, hc > 1 ? `handicap ${hc}` : "",
            c === "N" ? "Nigiri (random)" : `you play ${c === "W" ? "White" : "Black"}`].filter(Boolean).join(", ");
  }
  return `${p[1]}×${p[1]}, ${p[2]} min, you play ${c === "W" ? "White" : "Black"}`;
}

/** IGS passes on plain ASCII only (anything else arrives garbled): accents come off, other characters become "?". */
export function igsAscii(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]/g, "?");
}

/** One command line as IGS gets it: control characters (CR, LF, tab, DEL, …) and anything latin-1 has no byte for
 *  become "?", so nothing typed can end the line early and add a command of its own. */
export function igsLine(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]|[^\x00-\xff]/g, "?");
}

/** Text from IGS is read byte for byte (latin-1); another client may have sent UTF-8: read it as that when it is. */
export function igsText(s: string): string {
  if (!/[\x80-\xff]/.test(s) || /[^\x00-\xff]/.test(s)) return s;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(latin1.encode(s)); } catch { return s; }
}

/** The same two players (either colour: a game picked up again keeps its colours, but don't rely on it). */
export function samePlayers(a: Json, b: Json): boolean {
  return Boolean(a?.white && a?.black && b?.white && b?.black)
    && ((a.white === b.white && a.black === b.black) || (a.white === b.black && a.black === b.white));
}

/** One games-list line, without storing it. */
export function gameline(line: string): Json {
  const m = GAMELINE.exec(line);
  if (!m) return null;
  return { id: parseInt(m[1], 10), white: m[2], wrank: m[3].trim(), black: m[4], brank: m[5].trim(),
           moves: parseInt(m[6], 10), size: parseInt(m[7], 10), handicap: parseInt(m[8], 10),
           komi: parseFloat(m[9]), byo: parseInt(m[10], 10), flags: m[11], observers: parseInt(m[12], 10) };
}

/** "stored" output: the adjourned games as "white-black" pairs; the ones with this player -> [white, black] */
export function storedGames(lines: string[], me: string): [string, string][] {
  const out: [string, string][] = [];
  for (const line of lines) {
    if (/^1 \d+$/.test(line)) continue;
    for (const tok of line.replace(/^\d+ /, "").split(/\s+/)) {
      const m = /^([A-Za-z0-9_]{1,20})-([A-Za-z0-9_]{1,20})$/.exec(tok);
      if (m && (m[1] === me || m[2] === me) && m[1] !== m[2]) out.push([m[1], m[2]]);
    }
  }
  return out;
}

/** 'seek config_list' -> the time settings IGS's automatch offers ("63 CONFIG_LIST <n> <main s> <byo s> <stones>") */
export function seekConfigs(lines: string[]): { id: number; main: number; period: number; stones: number }[] {
  const out: { id: number; main: number; period: number; stones: number }[] = [];
  for (const line of lines) {
    const m = /^63 CONFIG_LIST (\d+) (\d+) (\d+) (\d+)/.exec(line);
    if (m) out.push({ id: +m[1], main: +m[2], period: +m[3], stones: +m[4] });
  }
  return out;
}

/** Automatch "opponent within n ranks" -> the strength fields of 'seek entry' (as qGo sends them; unverified) */
const SEEK_RANGE: Record<number, string> = { 1: "1 1 0", 2: "2 2 0", 5: "5 5 0", 9: "9 9 0" };

/** 'who' rows, two players per line split by '|': Info flags (may be blank) | observing | playing | Name | Idle | Rank.
 *  -> name -> { name, rank, idle, info, playing: game number or null } */
export function parseWho(lines: string[]): Map<string, { name: string; rank: string; idle: string; info: string; playing: number | null }> {
  const out = new Map<string, { name: string; rank: string; idle: string; info: string; playing: number | null }>();
  for (const line of lines) {
    if (!line.startsWith("27 ") || line.includes("Name") || line.includes("Players")) continue;
    for (const half of line.slice(3).split("|")) {
      const parts = half.split(/\s+/).filter(Boolean);
      if (parts.length < 5) continue;
      const rank = parts[parts.length - 1], idle = parts[parts.length - 2], name = parts[parts.length - 3], playing = parts[parts.length - 4];
      out.set(name.toLowerCase(), { name, rank, idle, info: parts.length >= 6 ? parts[0] : "", playing: /^\d+$/.test(playing) ? Number(playing) : null });
    }
  }
  return out;
}

/** 'stats <name>' ("9 Rating:  5k*  1234", "9 Wins:  20", "9 Info:  text", …) -> the player-card fields IGS gives.
 *  null when IGS doesn't know the player. */
export function parseStats(lines: string[]): Json {
  const out: Json = {};
  let found = false;
  for (const line of lines) {
    if (line.startsWith("5 ")) return null;
    const m = /^9 ([A-Za-z ()]+?):(.*)$/.exec(line);
    if (!m || !/^\s/.test(m[2])) continue;
    const k = m[1].trim(), v = m[2].trim();
    if (k === "Player") { found = true; out.name = v.split(/\s+/)[0]; }
    else if (k === "Rating") { const r = v.split(/\s+/)[0]; if (r) out.rank = r === "0" ? "NR" : r; }
    else if (k === "Wins" && isDigits(v)) out.wins = parseInt(v, 10);
    else if (k === "Losses" && isDigits(v)) out.losses = parseInt(v, 10);
    else if (k === "Country" && v && v !== "-") out.country = v;
    else if (k === "Info" && v && !/^(<none>|-|none)$/i.test(v)) out.about = igsText(v).slice(0, 500);
    else if (k === "Idle Time" && /on server/i.test(v)) out.online = true;
    else if (/^Last Access/i.test(k) && v) out.last_seen = v;
  }
  return found ? out : null;
}

/** IGS's error for a move typed when we're no longer in the game (the "move" is then read as a command) */
// i18n
const NOT_IN_GAME = "IGS says you're not in this game any more: it ended or was put away while you were offline. Gobana is checking what happened.";

const newGame = (): IgsGame => ({ moves: new Map(), removed: new Map(), phase: "play" });

export class IGS implements Adapter {
  readonly name = "igs";
  readonly label = "IGS";
  conn: SocketConn | null = null;
  connected = false;
  user: Json = null;
  guest = true;
  error: string | null = null;
  info = new Map<number, Json>();       // game number -> parsed games-list entry
  games = new Map<number, IgsGame>();   // game number -> state
  watching = new Set<number>();
  mine = new Set<number>();
  requests = new Map<string, { cmd: string; desc: string }>();   // opponent -> match request
  players: Json[] = [];
  overview: Json[] = [];
  looking = false;                      // our 'toggle looking' flag: shows '!' to other players
  /** IGS automatch ('seek'): the time settings it offers, and our entry while searching */
  seekConfigs: { id: number; main: number; period: number; stones: number }[] = [];
  seeking: Json | null = null;
  current: number | null = null;
  private rawGid: number | null = null;
  private lastDesc = "";
  /** the game the next "19 *name*: text" line belongs to (IGS sends "51 Say in game N" first) */
  private sayGame: number | null = null;
  /** match settings we offered, per opponent, until the game is created */
  private offered = new Map<string, [string, number, number, number]>();
  /** match settings per game, for a rematch: [color, size, minutes, byo-yomi minutes] */
  params = new Map<number, [string, number, number, number]>();
  /** adjourned games with us in them that IGS keeps ('stored'), by opponent: [white, black] */
  stored = new Map<string, [string, string]>();
  /** games being checked (still going, adjourned or over) */
  private checking = new Set<number>();
  /** our unfinished games from before a sign-in again (relogin forgets 'mine', as the account may have changed) */
  private recheck = new Set<number>();
  private lock = new Mutex();
  private collect: string[] | null = null;
  private prompt: Deferred<boolean> | null = null;
  private stopped = false;
  private loginChanged = false;
  private kick = new Signal();
  // reading: raw text until signed in, then lines
  private raw = "";
  private rawWake: (() => void) | null = null;
  private lineMode = false;
  private pending = "";
  private lineQueue: Promise<void> = Promise.resolve();
  private closedWhy: string | null = null;
  /** Stepped aside: the account signed in on another device. IGS doesn't say so; it just drops the older session. */
  elsewhere = false;
  private signedInAt = 0;
  /** the 10-s beat (watchdog, "ayt"), and how many beats apart "ayt" goes while a game of ours is in play */
  beatMs = 10000;
  aytLiveBeats = 2;
  /** the last connection dropped while a game of ours was going (IGS then holds it for us 5 minutes) */
  dropBefore = false;
  /** games we've already tried to 'load' ourselves after coming back */
  private autoLoaded = new Set<number>();
  private drops: number[] = [];

  constructor(private hub: Hub) {}

  status(): Json {
    const st: Json = { label: this.label, connected: this.connected, user: this.user, error: this.error,
                       signed_in: Boolean(this.user) && !this.guest };
    if (this.connected && this.guest) st.note = "watching as guest — save an IGS login to play";
    if (this.connected && !this.guest) {
      // handicap: 'nmatch' challenges; automatch: IGS's 'seek', when it sent its time settings
      st.play_caps = { handicap: true, automatch: this.seekConfigs.length > 0 };
      st.automatch = Boolean(this.seeking);
      st.seek_configs = this.seekConfigs.map((c) => ({ ...c }));
    }
    if (this.elsewhere) st.elsewhere = true;
    return st;
  }

  async takeBack() { this.elsewhere = false; this.drops = []; await this.relogin(); }

  /** Dropped soon after signing in, twice within 10 minutes: another device is using this account. Unless this one is
   *  the device in use (its page was on screen lately), step aside instead of throwing the other one off in turn. */
  private displaced(): boolean {
    const t = Date.now();
    if (this.guest || !this.signedInAt || t - this.signedInAt > 120_000) return false;
    this.drops = this.drops.filter((d) => t - d < 600_000);
    this.drops.push(t);
    return this.drops.length >= 2 && !this.hub.inUse();
  }

  async start() { this.stopped = false; void this.run(); }

  async stop() { this.stopped = true; this.kick.set(); this.conn?.close(); }

  async relogin() {
    // games still going are looked at again once signed in (same account: picked up, or shown as over)
    for (const gid of this.mine) if (this.games.get(gid)?.phase !== "finished") this.recheck.add(gid);
    this.mine.clear(); this.requests.clear(); this.overview = []; this.stored.clear();
    this.loginChanged = true;         // reconnect straight away (the Python one waited out its backoff)
    this.conn?.close();
    this.kick.set();
  }

  // ---------- connection ----------
  private write(text: string, utf8 = false) {
    this.conn?.write(utf8 ? new TextEncoder().encode(text) : latin1.encode(text));
  }

  private onData(d: Uint8Array) {
    const text = latin1.decode(d);
    if (!this.lineMode) { this.raw += text; this.rawWake?.(); return; }
    this.feedLines(text);
  }

  private feedLines(text: string) {
    this.pending += text.replaceAll("\r", "");
    const parts = this.pending.split("\n");
    this.pending = parts.pop()!;
    for (const line of parts) {
      this.lineQueue = this.lineQueue.then(async () => {
        try { await this.onLine(line); } catch (e) { this.hub.platform.log.error(`IGS line ${JSON.stringify(line.slice(0, 120))}`, e); }
      });
    }
  }

  async readUntil(pats: string[], timeoutMs = 15000): Promise<[string, string]> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      if (this.closedWhy !== null) throw new Error("closed");
      for (const p of pats) {
        if (this.raw.includes(p)) { const buf = this.raw; this.raw = ""; return [p, buf]; }
      }
      const left = end - Date.now();
      if (left <= 0) throw new Error(`waiting for ${JSON.stringify(pats)}`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, Math.min(left, 1000));
        function done() { clearTimeout(t); resolve(); }
        this.rawWake = () => { this.rawWake = null; done(); };
      });
    }
  }

  async login() {
    const cred = await this.hub.loginFor(this.name);
    await this.readUntil(["Login:"]);
    if (cred) {
      // no control characters in the login: a line break there would start a command of its own
      const noCtl = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, "");
      this.write(noCtl(cred[0]) + "\r\n", true);
      // in client mode IGS asks for the password with a bare "1 1" prompt
      let [p] = await this.readUntil(["Password:", "1 1", "#>", "1 5", "Invalid"]);
      if (p === "Password:" || p === "1 1") {
        this.write(noCtl(cred[1]) + "\r\n", true);
        [p] = await this.readUntil(["#>", "1 5", "Invalid password", "Login:"]);
        if (p === "Invalid password" || p === "Login:") {
          this.error = "IGS login failed: wrong password";
          throw new LoginFailed("bad password");
        }
      }
      this.user = { id: cred[0], username: cred[0] };
      this.guest = false;
      this.error = null;
    } else {
      this.write("guest\r\n");
      await this.readUntil(["#>", "1 5"]);
      this.user = null; this.guest = true;
      this.error = null;
    }
  }

  /** Every 10 s. "Are you there": every 4 minutes, and every 20 s while a game of ours is in play — a short network
   *  drop can leave the connection "open" with no close (round 27); cmd() drops it when IGS doesn't answer within its
   *  wait, and the connection loop reconnects. Then the watchdog (games that ended without a line we understood). */
  beatTick(beat: number) {
    if (beat % 24 === 0 || (this.liveGame() && beat % this.aytLiveBeats === 0)) this.cmd("ayt", 8000).catch(() => {});
    void this.watchdog().catch(() => {});
  }

  /** A game of ours still in play (not over, not adjourned): IGS forfeits it if we stay away 5 minutes. */
  liveGame(): boolean {
    return [...this.mine, ...this.recheck].some((gid) => { const g = this.games.get(gid); return !!g && g.phase !== "finished" && !g.adjourned; });
  }

  async run() {
    let attempt = 0;
    while (!this.stopped) {
      let keep: ReturnType<typeof setInterval> | null = null;
      try {
        this.raw = ""; this.pending = ""; this.lineMode = false; this.closedWhy = null; this.loginChanged = false;
        const conn = await this.hub.platform.sockets.connect(IGS_HOST, IGS_PORT, { timeoutMs: 20000 });
        this.conn = conn;
        const closed = new Promise<void>((resolve) => conn.onClose((why) => { this.closedWhy = why; this.rawWake?.(); resolve(); }));
        conn.onData((d) => this.onData(d));
        await this.login();
        this.lineMode = true;
        const rest = this.raw; this.raw = "";
        if (rest) this.feedLines(rest);
        await this.cmd("toggle client true");
        await this.cmd("toggle quiet true");
        if (!this.guest) {
          await this.cmd("toggle newundo on");      // without it the opponent can't ask us for an undo
          await this.cmd("toggle nmatch on");       // match requests with handicap / nigiri (PandaEgg, GoPanda, glGo)
          // automatch: IGS forgets an entry when the connection drops; its time settings are asked for again
          this.seeking = null;
          await this.cmd("toggle seek on");
          this.seekConfigs = seekConfigs(await this.cmd("seek config_list"));
          // open = others can ask us for a match; off while the person only watches (not taking games on IGS)
          // (open too while a request of ours waits, after a reconnect as well: else accepting it fails)
          const open = this.wantOpen();
          await this.cmd(`toggle open ${open ? "true" : "false"}`);
          if (!this.hub.available(this.name)) this.looking = false;
          if (this.looking) await this.cmd("toggle looking true");
        }
        // only now: a request sent before client mode is on would get output we can't read
        this.connected = true;
        this.signedInAt = this.guest ? 0 : Date.now();
        attempt = 0;
        await this.hub.broadcast(this.hub.status());
        for (const g of [...this.watching]) if (!this.mine.has(g)) await this.cmd(`observe ${g}`);
        // our games: still going (picked up again), adjourned (Resume), or over while we were away
        if (!this.guest) void this.afterSignIn().catch((e) => this.hub.platform.log.warn(`IGS: checking games after signing in: ${errText(e)}`));
        let beat = 0;
        keep = setInterval(() => this.beatTick(++beat), this.beatMs);
        await closed;
      } catch (e) {
        this.hub.platform.log.warn(`IGS connection: ${errText(e)}`);
        // keep "wrong password" rather than a generic connection error (the Python version lost it)
        if (!(e instanceof LoginFailed)) this.error = `connection: ${errText(e)}`.slice(0, 200);
      }
      if (keep) clearInterval(keep);
      this.connected = false;
      this.seeking = null;              // IGS drops an automatch entry with the connection
      this.conn?.close();
      this.prompt?.resolve(false);
      await this.hub.broadcast(this.hub.status());
      if (this.stopped) break;
      if (this.loginChanged) { this.loginChanged = false; continue; }
      if (this.displaced()) {
        // wait until this device is used again (take_back) or the login is saved, not a timer
        this.elsewhere = true; this.drops = [];
        this.error = "In use on another device (IGS allows one sign-in at a time)";
        await this.hub.broadcast(this.hub.status());
        this.kick.clear();
        while (!this.stopped && !(await this.kick.wait(3600000))) { /* keep waiting */ }
        this.elsewhere = false;
        continue;
      }
      this.signedInAt = 0;
      // our connection dropped with a game of ours going: IGS holds it for us for 5 minutes once we're back
      this.dropBefore = this.liveGame();
      this.kick.clear();
      await this.kick.wait(retryDelay(attempt++, this.liveGame()) * 1000);
    }
  }

  /** Send a command and return its output lines (up to the next prompt). gid: the game it's for, for the log. */
  cmd(text: string, timeoutMs = 12000, gid?: number): Promise<string[]> {
    if (gid !== undefined) this.hub.gamelog.raw(this.name, gid, "out", { cmd: text });
    else {
      for (const g of this.hub.gamelog.mineOf(this.name))
        if (new RegExp(`\\b${String(g).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text))
          this.hub.gamelog.raw(this.name, g, "out", { cmd: text });
    }
    return this.lock.run(async () => {
      if (!this.conn || this.closedWhy !== null) throw new Error("IGS is not connected");
      this.collect = [];
      const prompt = (this.prompt = new Deferred<boolean>());
      this.write(igsLine(text) + "\r\n");
      try {
        await withTimeout(prompt.promise, timeoutMs);
      } catch {
        // keep the slot a little longer: the reply (and its prompt) may still come, and a late prompt would
        // otherwise end the NEXT command and hand it this one's output
        try { await withTimeout(prompt.promise, 10000); } catch {
          // still nothing: the connection is stuck. Drop it; the connection loop reconnects with a clean slate
          this.hub.platform.log.warn(`IGS ${JSON.stringify(text.split(" ")[0] || "")} got no reply in ${(timeoutMs + 10000) / 1000}s: reconnecting`);
          this.conn?.close();
        }
      }
      const out = this.collect;
      this.collect = null;
      return out;
    });
  }

  private errOf(out: string[]): string | null {
    const e = out.find((l) => l.startsWith("5 "));
    return e === undefined ? null : e.slice(2);
  }

  /** The text as IGS can carry it (plain ASCII); nothing left worth sending is an error. */
  private asciiOnly(text: string): string {
    const safe = igsAscii(text);
    if (safe !== text && !/[A-Za-z0-9]/.test(safe)) throw new Error("IGS only carries plain English letters, digits and punctuation — nothing in this message would arrive");
    return safe;
  }

  /** IGS's answer to a match request. An adjourned game with that player blocks a new one (IGS may say so in a
   *  plain info line, not as an error): say so instead of leaving the challenge to vanish. */
  /** players we challenged while not taking games on IGS: sending a match request makes IGS set us open for matches
   *  ("Setting you open for matches."), so we set it back once the request is settled */
  private openForChallenge = new Set<string>();
  /** how long a challenge of ours keeps us open at most (IGS has no answer for a request nobody looks at). It used to
   *  be 2 minutes: a request accepted later met "That player is currently not accepting matches" (round 42) */
  openForChallengeMs = 15 * 60_000;
  /** IGS's open flag as it should be: taking games, or a request of ours waiting to be accepted */
  private wantOpen(): boolean { return this.hub.available(this.name) || this.openForChallenge.size > 0; }

  /** A match request of ours went out. Not taking games here: IGS has opened us; close again when it's settled. */
  private challengeSent(opp: string) {
    if (this.hub.available(this.name)) return;       // taking games: open is how it should be
    this.openForChallenge.add(opp);
    const t = setTimeout(() => { void this.challengeSettled(opp).catch(() => {}); }, this.openForChallengeMs);
    (t as { unref?: () => void }).unref?.();
  }

  /** That request is over (a game with them started, they declined, or the time is up): not open any more, unless
   *  another one of ours is still waiting or the person now takes games on IGS. */
  private async challengeSettled(opp: string) {
    if (!this.openForChallenge.delete(opp) || this.openForChallenge.size || this.hub.available(this.name) || !this.connected) return;
    await this.cmd("toggle open false").catch(() => {});
  }

  private matchFail(opp: string, out: string[]) {
    // IGS also uses its error code (5) for plain information around a match request ("Setting you open for
    // matches." when it opens you to send it, "Requesting match …"): those aren't failures; the invitation went out
    const e = out.filter((l) => l.startsWith("5 ")).map((l) => l.slice(2)).find((t) => !IGS_MATCH_INFO.test(t.trim())) ?? null;
    const adj = out.find((l) => /adjourn|stored game/i.test(l));
    if (adj) {
      void this.loadStored().catch(() => {});
      throw new Error(`You have an adjourned IGS game with ${opp} — Resume it from Home first (IGS: ${adj.replace(/^\d+ /, "").trim()})`);
    }
    if (e !== null) throw new Error(e.trim());
  }

  /** A move, pass, resign or done only goes to a game we're still playing. */
  private stillIn(gid: number) {
    const g = this.games.get(gid);
    if (!g || !this.mine.has(gid)) throw new Error("You're not playing in that IGS game");
    if (g.adjourned) throw new Error("This game is adjourned — Resume it first (both players need to be online)");
    if (g.phase === "finished") throw new Error("This game is over");
  }

  /** IGS's answer to a move: its errors in plain words, and a look at the game when IGS doesn't think we're in it. */
  private gameFail(gid: number, out: string[]) {
    const e = this.errOf(out);
    if (e === null) return;
    const t = e.trim();
    if (/unknown command|not (playing|in a game)|no game/i.test(t)) {
      void this.verify(gid, true).catch(() => {});
      throw new Error(NOT_IN_GAME);
    }
    if (/not your (turn|move)/i.test(t)) {
      // Gobana's idea of whose move it is was off (a handicap it didn't see?): read the game again
      void this.fetchInfo(gid).catch(() => {});
      throw new Error("It's not your turn on IGS — the board is being read again");
    }
    throw new Error(t);
  }

  // ---------- incoming ----------
  async onLine(line: string): Promise<void> {
    if (line.startsWith("1 ") && isDigits(line.slice(2).trim())) {
      this.prompt?.resolve(true);
      return;
    }
    if (this.collect !== null) this.collect.push(line);
    if (line.startsWith("15 ") || line.includes("{Game ") || line.startsWith("9 ")) {
      const mg = GAMEHDR.exec(line) || /Game (\d+)/.exec(line);
      const gid = mg ? parseInt(mg[1], 10) : this.rawGid;
      if (mg) this.rawGid = gid;
      if (gid !== null) this.hub.gamelog.raw(this.name, gid, "in", { line });
    }
    let m = GAMEHDR.exec(line);
    if (m) {
      const gid = parseInt(m[1], 10);
      const had = this.games.get(gid);
      if (had && had.white && had.black && (had.white !== m[2] || had.black !== m[6])) {
        // IGS gives a finished game's number to the next game: this is someone else's game now, not ours
        this.games.set(gid, newGame());
        this.info.delete(gid);
        if (this.mine.has(gid)) { this.mine.delete(gid); this.refreshOverview(); }
      }
      if (!this.games.has(gid)) this.games.set(gid, newGame());
      const g = this.games.get(gid)!;
      g.white = m[2]; g.black = m[6];
      g.seen = Date.now();
      g.wtime = [parseInt(m[4], 10), parseInt(m[5], 10)];
      g.btime = [parseInt(m[8], 10), parseInt(m[9], 10)];
      g.clock_ts = Date.now() / 1000;
      this.current = gid;
      if (this.user && (this.user.username === g.white || this.user.username === g.black) && !this.mine.has(gid)) {
        this.mine.add(gid);
        this.watching.add(gid);
        this.loadedAgain(gid);
        void this.fetchInfo(gid).catch(() => {});
        // a game with someone we challenged: that request is settled
        const opp = g.black === this.user.username ? g.white : g.black;
        if (opp && this.openForChallenge.has(opp)) void this.challengeSettled(opp).catch(() => {});
      }
      await this.flushEarlyChat(gid);
      return;
    }
    m = MOVELINE.exec(line);
    if (m && this.current !== null && this.games.has(this.current)) {
      const gid = this.current;
      const g = this.games.get(gid)!;
      const n = parseInt(m[1], 10), color = m[2], rest = m[3].trim();
      const isNew = !g.moves.has(n);
      g.moves.set(n, [color, rest]);
      g.seen = Date.now();
      if (isNew && g.adjourned) { g.adjourned = false; if (g.loaded) await this.pushGame(gid); }
      if (isNew && g.undo) { g.undo = null; await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null }); }
      if (isNew && g.loaded && this.watching.has(gid)) {
        const size = this.size(gid);
        const parts = rest.split(/\s+/).filter(Boolean);
        const xy = parts.length ? coordToXy(parts[0], size) : null;
        if (parts.length && parts[0].toLowerCase().startsWith("handicap")) await this.pushGame(gid);
        else {
          await this.hub.broadcast({ ev: "move", server: this.name, game_id: gid, x: xy ? xy[0] : -1, y: xy ? xy[1] : -1 });
          await this.hub.broadcast({ ev: "clock", server: this.name, game_id: gid, clock: this.clock(gid) });
        }
        this.refreshOverview();
      } else if (isNew && this.mine.has(gid)) {
        // my game, not open on the page: whose move it is still changes Home (and the "your move" notification,
        // gobana-reports#31); IGS keeps sending a player's moves after the page closes the game
        this.refreshOverview();
      }
      return;
    }
    m = /^49 Game (\d+) (\S+) is removing @ (\S+)/.exec(line);
    if (m) {
      const gid = parseInt(m[1], 10);
      const g = this.games.get(gid);
      if (g) {
        g.phase = "stone removal";
        const xy = coordToXy(m[3], this.size(gid));
        if (xy) { const k = xy.join(","); if (g.removed.has(k)) g.removed.delete(k); else g.removed.set(k, xy); }
        g.accepted = false;                // a stone changed: IGS wants 'done' again
        await this.hub.broadcast({ ev: "removed", server: this.name, game_id: gid, removed: [...g.removed.values()].map((p) => [...p]) });   // (the page: a changed set undoes "accepted")
      }
      return;
    }
    if (line.startsWith("9 You can check your score")) {
      const playing = [...this.mine].filter((gid) => this.games.get(gid)?.phase === "play");
      const cur = this.current;
      // with several games going, only the one whose moves just arrived
      const target = playing.length === 1 ? playing : cur !== null && playing.includes(cur) ? [cur] : [];
      for (const gid of target) {
        this.games.get(gid)!.phase = "stone removal";
        await this.pushGame(gid);
      }
      return;
    }
    // with 'toggle quiet' on, IGS doesn't announce results ({Game N: ...}); the players still get these lines
    m = /^9 (\S+) has (resigned the game|run out of time)/.exec(line);
    if (m) {
      const who = m[1], how = m[2].includes("resign") ? "Resign" : "Time";
      const cands = [...this.mine].filter((gid) => {
        const g = this.games.get(gid);
        return g && g.phase !== "finished" && (who === g.black || who === g.white);
      });
      const cur = this.current;
      if (cands.length === 1 || (cur !== null && cands.includes(cur))) await this.finish(cands.length === 1 ? cands[0] : cur!, who, how);
      else if (cands.length) void this.settleResult(cands, who, how);   // ask IGS which one is gone
      return;
    }
    m = RESULT.exec(line);
    if (m && /adjourn/i.test(m[4])) {
      // "{Game 12: opp vs chris : has adjourned.}": put away, not over
      const gid = parseInt(m[1], 10);
      if (this.mine.has(gid) && this.games.has(gid)) await this.adjourn(gid);
      return;
    }
    if (m) {
      const g = this.games.get(parseInt(m[1], 10));
      if (g) {
        g.phase = "finished";
        g.result = m[4];
        this.freezeClock(parseInt(m[1], 10));
        await this.pushGame(parseInt(m[1], 10));
        this.refreshOverview();
      }
      return;
    }
    // the count after both players typed 'done' (with 'toggle quiet' on, the {Game N: ...} result line doesn't come)
    m = /^20 (\S+) \(W:O\):\s*(-?[\d.]+) to (\S+) \(B:#\):\s*(-?[\d.]+)/.exec(line);
    if (m) {
      const [wn, ws, bn, bs] = [m[1], parseFloat(m[2]), m[3], parseFloat(m[4])];
      const gid = [...this.mine].find((id) => { const g = this.games.get(id); return g && g.white === wn && g.black === bn && g.phase !== "finished"; });
      if (gid !== undefined) {
        const g = this.games.get(gid)!;
        const d = Math.round((ws - bs) * 10) / 10;
        g.phase = "finished";
        g.result = d > 0 ? `W+${d}` : d < 0 ? `B+${-d}` : "Jigo";
        this.freezeClock(gid);
        await this.pushGame(gid);
        this.refreshOverview();
      }
      return;
    }
    m = /^51 Say in game (\d+)/.exec(line);
    if (m) { this.sayGame = parseInt(m[1], 10); this.hub.gamelog.raw(this.name, this.sayGame, "in", { line }); return; }
    const say = igsSay(line);
    if (say) {
      const gid = this.sayGame ?? this.gameOf(say[1]) ?? this.onlyGame();
      this.sayGame = null;
      // in the game's log too (its Connection log), so what reached us can be checked
      if (gid !== null) this.hub.gamelog.raw(this.name, gid, "in", { line });
      if (this.autoHi(say[1], say[2])) return;
      if (gid !== null && this.games.has(gid)) await this.addChat(gid, say[1], igsText(say[2]));
      else {
        // a line at the very start of a game (the Pandanet app says "Hi!" as soon as the game starts), before its
        // game is set up here: kept, and put in the game's chat when the game's header comes
        this.earlyChat.push({ gid, who: say[1], text: igsText(say[2]), at: Date.now() });
        if (this.earlyChat.length > 20) this.earlyChat.shift();
      }
      return;
    }
    // a private message ("tell"): 24 *name*: text
    const tell = igsTell(line);
    if (tell) {
      await this.hub.broadcast({ ev: "pm", server: this.name, from: tell[0], text: igsText(tell[1]).slice(0, 1000), at: Date.now() });
      return;
    }
    if (line.startsWith("9 ") && /adjourn/i.test(line)) {
      const gm = /Game (\d+)/.exec(line);
      let gid = gm ? parseInt(gm[1], 10) : null;
      if (gid === null || !this.mine.has(gid)) gid = this.gameNamed(line);
      if (gid !== null && this.games.get(gid)?.phase !== "finished") await this.adjourn(gid);
      else if (!this.guest) void this.loadStored().catch(() => {});   // "you have adjourned games": see which
      return;
    }
    if (line.startsWith("9 ") && /lost (?:(?:his|her|their|the) )?connection|disconnect|connection (?:was |has been )?lost|has left the game/i.test(line)) {
      const gid = this.gameNamed(line) ?? (/opponent/i.test(line) ? this.onlyGame() : null);
      if (gid !== null) {
        const g = this.games.get(gid)!;
        const opp = g.black === this.user?.username ? g.white : g.black;
        await this.hub.broadcast({ ev: "notice", server: this.name,
          text: `${opp ?? "Your opponent"} left the game (lost the connection to IGS). If they don't come back, IGS ends or adjourns the game — Gobana will show which.` });
        await this.addChat(gid, "", `${opp ?? "Your opponent"} lost the connection to IGS`);
        g.seen = Date.now() - 45000;   // check on the game soon (the watchdog looks after a minute of quiet)
      }
      return;
    }
    m = /^24 \*SYSTEM\*: (\S+) requests undo\./.exec(line);
    if (m) {
      const gid = this.gameOf(m[1]);
      if (gid !== null) {
        const g = this.games.get(gid)!;
        g.undo = { by: m[1], role: m[1] === g.black ? "black" : "white", state: "asked" };
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: g.undo });
      }
      return;
    }
    const wu = watchedUndo(line);
    if (wu) {
      // a game we watch: its last move came off (the move played instead has the same number, so it must go now)
      const [gid, pt] = wu, g = this.games.get(gid);
      if (g && this.undoLast(gid, pt)) {
        g.undo = null;
        if (g.loaded && this.watching.has(gid)) await this.pushGame(gid);
        if (this.mine.has(gid)) this.refreshOverview();
      }
      return;
    }
    m = /^28 (\S+) undid the last move(?: \((\S+?)\))?/.exec(line);
    if (m) {
      const gid = this.gameOf(m[1]);
      if (gid !== null) {
        const g = this.games.get(gid)!;
        this.undoLast(gid, (m[2] ?? "").toUpperCase());
        g.undo = null;
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null, accepted: true });
        await this.pushGame(gid);
        this.refreshOverview();
      }
      return;
    }
    m = /^9 (\S+) declines undo\./.exec(line);
    if (m) {
      const gid = this.gameOf(m[1]);
      if (gid !== null) {
        const g = this.games.get(gid)!;
        g.undo = null; g.noundo = true;
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null, declined: true });
        await this.pushGame(gid);
        if (m[1] !== this.user?.username)
          await this.hub.broadcast({ ev: "notice", server: this.name, text: `${m[1]} declined the undo — IGS allows no more undos in this game` });
      }
      return;
    }
    m = /^9 Increase (\S+)'s time by (\d+) minute/.exec(line);
    if (m) {
      const gid = this.gameOf(m[1]);
      if (gid !== null) {
        // the clock shows it now, not only after the next move's header
        const g = this.games.get(gid)!, add = parseInt(m[2], 10) * 60;
        const t = m[1] === g.white ? g.wtime : m[1] === g.black ? g.btime : undefined;
        if (t) { t[0] += add; await this.hub.broadcast({ ev: "clock", server: this.name, game_id: gid, clock: this.clock(gid) }); }
        await this.addChat(gid, "", `${m[2]} min added to ${m[1]}'s clock`);
      }
      return;
    }
    if (line.startsWith("63 ")) {
      // automatch ('seek'): paired (the game then starts like any match), cancelled, or refused
      const [, what = "", ...rest] = line.split(/\s+/);
      if (what === "CONFIG_LIST" && this.collect === null) {
        const c = seekConfigs([line])[0];
        if (c && !this.seekConfigs.some((x) => x.id === c.id)) this.seekConfigs.push(c);
      } else if (["OPPONENT_FOUND", "ENTRY_CANCEL", "ERROR"].includes(what) && this.seeking) {
        this.seeking = null;
        await this.hub.broadcast({ ev: "automatch", server: this.name, on: false });
        if (what === "ERROR" && this.collect === null)
          await this.hub.broadcast({ ev: "notice", server: this.name, text: "IGS: " + rest.join(" ") });
      }
      return;
    }
    m = /^9 (\S+) withdraws the match offer/.exec(line);
    if (m) {
      if (this.requests.delete(m[1])) await this.hub.broadcast(this.seeksMsg());
      return;
    }
    m = /^9 (\S+) declines your request for a match/.exec(line);
    if (m) {
      this.offered.delete(m[1]);
      await this.challengeSettled(m[1]);
      await this.hub.broadcast({ ev: "notice", server: this.name, text: `${m[1]} declined your IGS match request` });
      return;
    }
    m = MATCHDESC.exec(line);
    if (m) {
      this.lastDesc = `${m[1]}×${m[1]}, ${m[2]} min, you play ${m[4] === "White" ? "Black" : "White"}`;
      return;
    }
    const req = matchRequest(line);
    if (req) {
      const opp = req[1];
      this.requests.set(opp, { cmd: req[0], desc: matchDesc(req[0]) || this.lastDesc });
      await this.hub.broadcast(this.seeksMsg());
      await this.hub.broadcast({ ev: "notice", server: this.name, text: `${opp} wants to play you on IGS — see Play` });
      return;
    }
    m = /^9 Match \[(\d+)\] with (\S+) in \d+ accepted/.exec(line);
    if (m) {
      // our challenge was accepted (the game itself arrives with its first header line): keep the settings for a rematch
      const gid = parseInt(m[1], 10), p = this.offered.get(m[2]);
      if (p) this.params.set(gid, p);
      this.offered.delete(m[2]);
      return;
    }
    m = /^9 Creating match \[(\d+)\] with ([^\s.]+)/.exec(line);   // "with bob." : the name without the full stop
    if (m) {
      const gid = parseInt(m[1], 10);
      const p = this.offered.get(m[2]) ?? (this.requests.get(m[2]) ? matchParams(this.requests.get(m[2])!.cmd) : null);
      if (p) this.params.set(gid, p);
      this.offered.delete(m[2]);
      this.requests.delete(m[2]);
      this.mine.add(gid);
      this.watching.add(gid);
      void this.fetchInfo(gid).catch(() => {});
      if (this.looking) void this.setLooking(false).catch(() => {});
      if (this.seeking) { this.seeking = null; await this.hub.broadcast({ ev: "automatch", server: this.name, on: false }); }
      await this.hub.broadcast(this.seeksMsg());
      return;
    }
    if (line.startsWith("5 ") && this.collect === null)
      await this.hub.broadcast({ ev: "notice", server: this.name, text: "IGS: " + line.slice(2).trim() });
  }

  /** Our unfinished game with this player in it (or the current one if there are several). */
  gameOf(player: string): number | null {
    const cands = [...this.mine].filter((gid) => {
      const g = this.games.get(gid);
      return g && g.phase !== "finished" && (g.black === player || g.white === player);
    });
    if (cands.length === 1) return cands[0];
    if (this.current !== null && cands.includes(this.current)) return this.current;
    return cands.length ? cands[cands.length - 1] : null;
  }

  /** Take the last move off a game. pt: the point IGS says was undone, when it says; then only if that is the last
   *  move (the same undo reported twice doesn't take two moves off). */
  private undoLast(gid: number, pt: string): boolean {
    const g = this.games.get(gid);
    if (!g || !g.moves.size) return false;
    const n = Math.max(...g.moves.keys());
    const last = (g.moves.get(n)![1].split(/\s+/)[0] || "").toUpperCase();
    if (pt && /^[A-HJ-T]\d{1,2}$/.test(last) && last !== pt) return false;
    g.moves.delete(n);
    return true;
  }

  /** Our unfinished game whose opponent is named in this line. */
  private gameNamed(line: string): number | null {
    const words = new Set(line.split(/[^A-Za-z0-9_]+/));
    for (const gid of this.mine) {
      const g = this.games.get(gid);
      if (!g || g.phase === "finished") continue;
      const opp = g.black === this.user?.username ? g.white : g.black;
      if (opp && words.has(opp)) return gid;
    }
    return null;
  }

  /** Our only unfinished game, if there's exactly one. */
  private onlyGame(): number | null {
    const live = [...this.mine].filter((gid) => { const g = this.games.get(gid); return g && g.phase !== "finished"; });
    return live.length === 1 ? live[0] : null;
  }

  /** A "Hi!" in our own name: Gobana never sends one (the Pandanet app greets with "say Hi!" when a game starts,
   *  which is the opponent's line and shows like any other). */
  private autoHi(who: string, text: string): boolean {
    return text.trim() === "Hi!" && !!this.user && who === this.user.username;
  }

  /** "say" lines that came before their game was set up here (kept for a minute) */
  private earlyChat: { gid: number | null; who: string; text: string; at: number }[] = [];

  /** The game's header is here: its early lines go into its chat. */
  private async flushEarlyChat(gid: number) {
    const g = this.games.get(gid);
    if (!g || !this.earlyChat.length) return;
    const now = Date.now();
    const mine = (e: { gid: number | null; who: string }) => e.gid === gid || (e.gid === null && (e.who === g.black || e.who === g.white));
    const keep: typeof this.earlyChat = [];
    for (const e of this.earlyChat) {
      if (now - e.at > 60000) continue;
      if (mine(e)) await this.addChat(gid, e.who, e.text);
      else keep.push(e);
    }
    this.earlyChat = keep;
  }

  /** IGS put one of our games away: show it as adjourned, with Resume ('load'). */
  async adjourn(gid: number) {
    const g = this.games.get(gid);
    if (!g || g.adjourned) return;
    g.adjourned = true;
    const opp = g.black === this.user?.username ? g.white : g.black;
    if (opp && g.white && g.black) this.stored.set(opp, [g.white, g.black]);
    await this.pushGame(gid);
    this.refreshOverview();
    await this.hub.broadcast({ ev: "notice", server: this.name,
      text: `Your IGS game with ${opp ?? "your opponent"} was adjourned — Resume it (Home or the game) once you're both online` });
  }

  /** A game with us in it started: if we have an unfinished game with the same two players, it's that one going on
   *  under a new number ('load' after an adjournment, or after a drop IGS held the game for), and it takes the old
   *  entry's place — whether or not IGS told us the old one was adjourned (after a drop it often doesn't). IGS plays
   *  one game at a time per player, so the same two players can't have two games going. */
  private loadedAgain(gid: number) {
    const g = this.games.get(gid)!;
    const opp = g.black === this.user?.username ? g.white : g.black;
    if (!opp) return;
    this.stored.delete(opp);
    for (const old of [...this.mine]) {
      const o = this.games.get(old);
      if (old !== gid && o && o.phase !== "finished" && samePlayers(o, g)) this.continueAs(old, gid);
    }
  }

  /** Game `old` goes on as `nid`: the chat comes along, an open view moves over (ev game_continued), and the old
   *  number is closed as "continued" — not over, and not in Completed. */
  private continueAs(old: number, nid: number) {
    const o = this.games.get(old), n = this.games.get(nid);
    if (!o || !n || old === nid) return;
    if (o.chat?.length) {
      const have = new Set((n.chat || []).map((l: Json) => `${l.user}\u0000${l.text}`));
      n.chat = [...o.chat.filter((l: Json) => !have.has(`${l.user}\u0000${l.text}`)), ...(n.chat || [])];
    }
    this.mine.add(nid); this.watching.add(nid);
    o.adjourned = false; o.phase = "finished"; o.result = "continued";
    this.mine.delete(old);
    this.watching.delete(old);
    if (this.current === old) this.current = nid;
    const opp = o.black === this.user?.username ? o.white : o.black;
    void (async () => {
      // first the move of the open view, then the old game's end (or the page would play the game-over sound)
      await this.hub.broadcast({ ev: "game_continued", server: this.name, old_id: old, game_id: nid });
      await this.pushGame(old).catch(() => {});
      this.refreshOverview();
      await this.hub.broadcast({ ev: "notice", server: this.name, text: `Your IGS game with ${opp} goes on (IGS restarted it as game ${nid}) — it's on Home` });
    })().catch(() => {});
  }

  /** After signing in (a restart, or back from a dropped connection): find our games again. Still going: picked up
   *  (moves and all). Adjourned: Resume. Over while we were away: shown as over, not as "Your move". */
  async afterSignIn() {
    const me = this.user?.username;
    if (!me || this.guest) return;
    for (const gid of this.recheck) {
      const g = this.games.get(gid);
      if (g && (g.white === me || g.black === me)) this.mine.add(gid);
    }
    this.recheck.clear();
    // a game we're in that this device doesn't know about (it restarted)
    for (const line of await this.cmd("games", 20000)) {
      const e = gameline(line);
      if (e && (e.white === me || e.black === me) && !this.mine.has(e.id)) {
        if (this.games.get(e.id)?.white && (this.games.get(e.id)!.white !== e.white || this.games.get(e.id)!.black !== e.black)) this.games.delete(e.id);
        if (!this.games.has(e.id)) this.games.set(e.id, newGame());
        const g = this.games.get(e.id)!;
        g.white = e.white; g.black = e.black; g.seen = Date.now();
        this.info.set(e.id, e);
        this.mine.add(e.id); this.watching.add(e.id);
        this.loadedAgain(e.id);
        await this.fetchInfo(e.id).catch(() => {});
      }
    }
    await this.loadStored().catch(() => {});
    for (const gid of [...this.mine]) {
      const g = this.games.get(gid);
      if (g && g.phase !== "finished") await this.verify(gid, true).catch(() => {});
    }
    this.refreshOverview();
  }

  /** IGS's adjourned games with us in them. */
  async loadStored() {
    const me = this.user?.username;
    if (!me) return;
    const pairs = storedGames(await this.cmd("stored"), me);
    this.stored.clear();
    for (const [w, b] of pairs) this.stored.set(w === me ? b : w, [w, b]);
    this.refreshOverview();
  }

  /** Every 10 s: a game of ours where nothing has happened for a minute (their move) is checked with IGS, so a game
   *  that ended without a line we understood doesn't wait forever; an adjourned one every time (the opponent's
   *  'load' restarts it under a new number, and IGS doesn't always tell us: our clock would run unseen). */
  async watchdog() {
    if (!this.connected || this.guest) return;
    const t = Date.now();
    for (const gid of [...this.mine]) {
      const g = this.games.get(gid);
      if (!g || g.phase === "finished" || t - (g.seen ?? t) < (g.adjourned ? 9000 : 60000)) continue;
      g.seen = t;
      await this.verify(gid).catch(() => {});
    }
  }

  /** Is our game still on IGS (with the same players: numbers are reused)? afterDrop: we were away, so read the
   *  moves again too. */
  async verify(gid: number, afterDrop = false) {
    if (this.checking.has(gid)) return;
    this.checking.add(gid);
    try {
      const g = this.games.get(gid);
      if (!g) return;
      let e: Json = null;
      for (const line of await this.cmd(`games ${gid}`)) { const x = gameline(line); if (x && x.id === gid) e = x; }
      if (e && (!g.white || (e.white === g.white && e.black === g.black))) {
        this.info.set(gid, e);
        if (g.adjourned) { g.adjourned = false; await this.pushGame(gid); }
        if (afterDrop) await this.fetchInfo(gid);
        return;
      }
      if (g.phase === "finished") return;
      // gone under this number: the same two players' game under another number is this one, restarted ('load')
      if (await this.followGame(gid)) return;
      const opp = g.black === this.user?.username ? g.white : g.black;
      await this.loadStored().catch(() => {});
      if (opp && this.stored.has(opp)) {
        await this.adjourn(gid);
        // back from our own drop: continue it ourselves (as the Pandanet app does), if they're on; else Resume waits
        if (afterDrop && !this.autoLoaded.has(gid)) {
          this.autoLoaded.add(gid);
          const out = await this.cmd(`load ${opp}`).catch(() => [] as string[]);
          if (this.errOf(out) === null) setTimeout(() => { void this.followGame(gid).catch(() => {}); }, 1500);
        }
        return;
      }
      // Not found and not adjourned. After our own drop IGS holds a game 5 minutes for us, and the opponent's 'load'
      // may still bring it back under a new number: not over yet, keep looking (Resume stays)
      // (afterDrop: checked right after signing in — Gobana itself may have restarted, so it can't know about the
      // drop, but we were away all the same)
      if (this.signedInAt && Date.now() - this.signedInAt < RECONNECT_HOLD_MS && (this.dropBefore || afterDrop)) {
        if (!g.adjourned) await this.adjourn(gid);
        return;
      }
      // gone, and not adjourned: over. IGS sends the result only to players who are online at the time.
      g.phase = "finished";
      g.adjourned = false;
      // i18n
      const unknown = "ended on IGS (Gobana didn't get the result)";
      if (!g.result) g.result = unknown;
      await this.pushGame(gid);
      this.refreshOverview();
      await this.hub.broadcast({ ev: "notice", server: this.name, text: afterDrop
        ? `Your IGS game with ${opp ?? "your opponent"} is over — IGS ended it while you were offline`
        : `Your IGS game with ${opp ?? "your opponent"} is over — IGS ended it without sending the result` });
    } finally {
      this.checking.delete(gid);
    }
  }

  /** Our game is gone under its number: is the same two players' game going on under another one (the opponent's
   *  'load' after our drop restarts it with a new number, and IGS doesn't always send us its first lines)? Then
   *  follow it: the new number is the game, with the moves read again and the chat kept; the old one is closed as
   *  continued. */
  async followGame(gid: number): Promise<number | null> {
    const g = this.games.get(gid);
    if (!g?.white || !g.black) return null;
    let e: Json = null;
    for (const line of await this.cmd("games", 20000).catch(() => [] as string[])) {
      const x = gameline(line);
      if (x && x.id !== gid && x.white === g.white && x.black === g.black) e = x;
    }
    if (!e) return null;
    const nid: number = e.id;
    if (!this.games.has(nid) || this.games.get(nid)!.white !== e.white || this.games.get(nid)!.black !== e.black) this.games.set(nid, newGame());
    const n = this.games.get(nid)!;
    n.white = e.white; n.black = e.black; n.seen = Date.now();
    this.info.set(nid, e);
    this.continueAs(gid, nid);
    await this.fetchInfo(nid).catch(() => {});
    return nid;
  }

  async addChat(gid: number, user: string, text: string) {
    const g = this.games.get(gid)!;
    const line = { user, text, t: Date.now(), mine: Boolean(user) && user === this.user?.username };
    (g.chat ||= []).push(line);
    if (g.chat.length > 200) g.chat.splice(0, g.chat.length - 200);
    await this.hub.broadcast({ ev: "chat", server: this.name, game_id: gid, line });
  }

  // ---------- game state ----------
  /** The game is over: its clocks as they stand now, kept from here on — the player to move's time counted down
   *  (into the overtime if it ran out), the loser on time at 0:00 (round 34: the loser's clock showed 0:53 again). */
  private freezeClock(gid: number) {
    const g = this.games.get(gid);
    if (!g || g.final) return;
    const bs = this.byoSecs(gid), elapsed = Math.max(0, Math.floor(Date.now() / 1000 - (g.clock_ts ?? Date.now() / 1000)));
    const mover = g.moves.size || g.btime ? this.toMove(gid) : null;
    const loser = /^([BW])\+T/i.exec(g.result || "")?.[1] === "B" ? "white" : /^([BW])\+T/i.exec(g.result || "")?.[1] === "W" ? "black" : null;
    const side = (c: "black" | "white") => {
      if (c === loser) return { main: 0, periods: 0, period_time: bs, moves_left: null, out: true };
      let [secs, stones] = (c === "black" ? g.btime : g.wtime) || [0, -1];
      if (c === mover) {
        secs -= elapsed;
        if (stones <= 0 && secs < 0 && bs) { secs += bs; stones = IGS_BYO_STONES; }
      }
      return { main: Math.max(0, secs), periods: 0, period_time: stones > 0 ? bs : 0, moves_left: stones > 0 ? stones : null };
    };
    g.final = { black: side("black"), white: side("white") };
  }

  async finish(gid: number, who: string, how: string) {
    const g = this.games.get(gid)!;
    g.phase = "finished";
    g.result = `${who === g.black ? "W" : "B"}+${how}`;
    this.freezeClock(gid);
    await this.pushGame(gid);
    this.refreshOverview();
  }

  async settleResult(cands: number[], who: string, how: string) {
    for (const gid of cands) {
      let still: boolean;
      try {
        still = (await this.cmd(`games ${gid}`)).some((l) => this.parseGameline(l)?.id === gid);
      } catch { continue; }
      if (!still && this.games.get(gid)?.phase !== "finished") await this.finish(gid, who, how);
    }
  }

  async fetchInfo(gid: number) {
    const own = this.mine.has(gid);
    let e: Json = null;
    // a game that has only just been created may not be in the list yet: look again (without its size and
    // handicap the view would be wrong, e.g. Black to play when IGS gave White the first move)
    for (let i = 0; i < (own ? 3 : 1) && !e; i++) {
      if (i) await sleep(1500);
      for (const line of await this.cmd(`games ${gid}`)) { const x = gameline(line); if (x) { if (x.id === gid) e = x; else this.info.set(x.id, x); } }
    }
    const g0 = this.games.get(gid);
    if (e && own && g0?.white && g0.black && (e.white !== g0.white || e.black !== g0.black)) {
      // that number is someone else's game now (IGS reuses them): ours is over or adjourned
      if (g0.phase !== "finished") await this.verify(gid);
      return;
    }
    if (e) this.info.set(gid, e);
    await this.cmd(`moves ${gid}`);
    const g = this.games.get(gid);
    if (g) {
      g.loaded = true;
      if (own) this.noteTerms(gid);
      await this.pushGame(gid);
    }
    this.refreshOverview();
  }

  /** IGS sets handicap, komi and colours from the ranks when they differ (its handicap and komi commands are off):
   *  say so in the game's chat once, so both players see the same terms. */
  private noteTerms(gid: number) {
    const g = this.games.get(gid)!, e = this.info.get(gid);
    if (!e || g.termsNoted || !this.user) return;
    g.termsNoted = true;
    const parts: string[] = [];
    if (e.handicap > 1) parts.push(`handicap ${e.handicap}`);
    if (e.komi < 0) parts.push(`reverse komi: Black gets ${-e.komi} points`);
    const me = this.user.username, mine = g.black === me ? "B" : g.white === me ? "W" : null;
    const asked = this.params.get(gid)?.[0]?.toUpperCase();
    const colour = mine && asked && asked !== "N" && asked !== mine ? `you play ${mine === "B" ? "Black" : "White"}` : "";
    if (!parts.length && !colour) return;
    const line = { user: "", t: Date.now(), mine: false,
                   text: `IGS set ${[...parts, colour].filter(Boolean).join(", ")} (${e.brank || "?"} vs ${e.wrank || "?"})` };
    (g.chat ||= []).push(line);   // goes out with the game itself, just after
  }

  parseGameline(line: string): Json {
    const e = gameline(line);
    if (e) this.info.set(e.id, e);
    return e;
  }

  size(gid: number): number {
    return (this.info.get(gid) || {}).size ?? 19;
  }

  orderedMoves(gid: number): [number[][], number[][]] {
    const g = this.games.get(gid)!;
    const size = this.size(gid);
    const initBlack: number[][] = [], moves: number[][] = [];
    for (const n of [...g.moves.keys()].sort((a, b) => a - b)) {
      const [, rest] = g.moves.get(n)!;
      const parts = rest.split(/\s+/).filter(Boolean);
      if (parts.length && parts[0].toLowerCase() === "handicap") {
        const hc = parts.length > 1 && isDigits(parts[1]) ? parseInt(parts[1], 10) : 0;
        initBlack.push(...handicapPoints(size, hc));
        continue;
      }
      const xy = parts.length ? coordToXy(parts[0], size) : null;
      moves.push(xy ? [...xy] : [-1, -1]);
    }
    return [initBlack, moves];
  }

  toMove(gid: number): string {
    const g = this.games.get(gid)!;
    if (!g.moves.size) return (this.info.get(gid) || {}).handicap ? "white" : "black";
    const last = g.moves.get(Math.max(...g.moves.keys()))![0];
    return last === "B" ? "white" : "black";
  }

  /** IGS's overtime (Canadian byo-yomi): its length in seconds (from the game list's "By" minutes), 0 if unknown. */
  private byoSecs(gid: number): number {
    const e = this.info.get(gid);
    return e && e.byo > 0 ? e.byo * 60 : 0;
  }

  clock(gid: number): Json {
    const g = this.games.get(gid)!;
    if (g.phase === "finished" && g.final) return { to_move: null, black: g.final.black, white: g.final.white, elapsed: 0, last_move: null, paused: false };
    const bs = this.byoSecs(gid);
    // A player's time comes only with the header after a move: (secs, -1) in the main time, (secs, stones) in overtime.
    // So with the overtime's length known, a clock in the main time carries it, and the page rolls into it when the
    // main time runs out (round 34: a player thinking past their main time showed 0:00 for the whole 10 minutes)
    const side = (t?: [number, number]) => {
      const [secs, stones] = t || [0, -1];
      if (stones > 0) return { main: secs, periods: 0, period_time: bs, moves_left: stones };
      return bs ? { main: secs, periods: 1, period_time: bs, moves_left: null, stones: IGS_BYO_STONES }
        : { main: secs, periods: 0, period_time: 0, moves_left: null };
    };
    const now = Date.now() / 1000;
    const c: Json = { to_move: g.phase === "play" ? this.toMove(gid) : null, black: side(g.btime), white: side(g.wtime),
                      elapsed: Math.max(0, now - (g.clock_ts ?? now)), last_move: 1, paused: false };
    if (g.adjourned) { c.adjourned = true; c.paused = true; }
    return c;
  }

  norm(gid: number): Json {
    const g = this.games.get(gid)!;
    const e = this.info.get(gid);
    const size = e?.size ?? 19;
    const [initBlack, moves] = this.orderedMoves(gid);
    let me: string | null = null;
    if (this.user && !this.guest) me = g.black === this.user.username ? "black" : g.white === this.user.username ? "white" : null;
    const res = g.result || "";
    const low = res.toLowerCase();
    let winner: string | null = null;
    if (res.includes("W+") || low.startsWith("white")) winner = "white";
    else if (res.includes("B+") || low.startsWith("black")) winner = "black";
    if (low.includes("resigns")) winner = low.startsWith("black") ? "white" : "black";
    return {
      server: this.name, id: gid, name: null, width: size, height: size,
      black: { id: g.black ?? null, name: g.black ?? null, rank: e?.brank ?? "" },
      white: { id: g.white ?? null, name: g.white ?? null, rank: e?.wrank ?? "" },
      initial: { black: initBlack, white: [] }, initial_player: initBlack.length ? "white" : "black",
      handicap: e?.handicap ?? 0, free_handicap: false, komi: e?.komi ?? null, rules: "japanese",
      moves, phase: g.phase, removed: [...g.removed.values()].map((p) => [...p]),
      outcome: res, winner, clock: this.clock(gid), speed: "live",
      time: e ? `${pyStr(e.byo)} min byo-yomi` : "", me, url: "", can_mark: true,
      caps: { undo: !g.noundo, chat: true, add_time: true, rematch: true }, chat: (g.chat || []).slice(-100), undo: g.undo ?? null,
      ...(g.phase === "stone removal" && g.accepted ? { accepted: true } : {}),
    };
  }

  async pushGame(gid: number) {
    await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
  }

  refreshOverview() {
    const games: Json[] = [];
    const opps = new Set<string>();
    for (const gid of this.mine) {
      const g = this.games.get(gid);
      if (!g || g.phase === "finished") continue;
      const n = this.norm(gid);
      const me = n.me;
      if (!me) continue;
      const opp = n[me === "black" ? "white" : "black"];
      if (opp.name) opps.add(opp.name);
      const e: Json = { server: this.name, id: gid, size: `${n.width}x${n.width}`, opponent: opp.name, opponent_rank: opp.rank,
                        color: me, my_turn: g.phase === "play" && !g.adjourned && this.toMove(gid) === me, phase: g.phase,
                        speed: "live", moves: n.moves.length };
      // Resume on Home: 'load' with the opponent (the page sends it back as the "timestamp", as for KGS)
      if (g.adjourned) { e.adjourned = true; e.timestamp = opp.name; }
      games.push(e);
    }
    // adjourned games IGS keeps that this device has no game for (it restarted since)
    const me = this.user?.username;
    for (const [opp, [, b]] of this.stored) {
      if (opps.has(opp)) continue;
      games.push({ server: this.name, id: `adj:${opp}`, size: "", opponent: opp, opponent_rank: "", color: b === me ? "black" : "white",
                   my_turn: false, phase: "play", speed: "live", moves: 0, adjourned: true, timestamp: opp });
    }
    if (!same(games, this.overview)) {
      this.overview = games;
      void this.hub.broadcast({ ev: "games", server: this.name, games });
    }
  }

  seeksMsg(): Json {
    const out: Json[] = [...this.requests].map(([opp, r]) => ({
      id: opp, user: opp, rank: "", size: r.desc || r.cmd, width: null, ranked: true, handicap: 0, rules: "",
      speed: "live", time: r.cmd, mine: false, request: true, name: "wants to play you" }));
    if (this.looking)
      out.push({ id: "looking", user: (this.user || {}).username ?? "you", rank: "", size: "looking", width: null, ranked: false,
                 handicap: 0, rules: "", speed: "live", mine: true,
                 time: "You're marked as looking for a game (!) — challenges will show here" });
    for (const p of this.players)
      out.push({ id: "player:" + p.name, user: p.name, rank: p.rank, size: "challenge", width: null, ranked: false, handicap: 0,
                 rules: "", speed: "live", time: `idle ${p.idle}` + (p.looking ? " · looking for a game" : ""),
                 mine: false, player: true, name: "", looking: p.looking ?? false });
    return { ev: "seeks", server: this.name, seeks: out };
  }

  botsMsg(): Json {
    return { ev: "bots", server: this.name, bots: [] };
  }

  /** Everyone online who accepts match requests and isn't in a game, from 'who'. */
  async loadPlayers() {
    const out: Json[] = [];
    for (const line of await this.cmd("who", 20000)) {
      if (!line.startsWith("27 ") || line.includes("Name") || line.includes("Players")) continue;
      for (const half of line.slice(3).split("|")) {
        const parts = half.split(/\s+/).filter(Boolean);
        if (parts.length < 5) continue;
        const rank = parts[parts.length - 1], idle = parts[parts.length - 2], name = parts[parts.length - 3], playing = parts[parts.length - 4];
        const info = parts.length >= 6 ? parts[0] : "";
        if (info.includes("X") || playing !== "--") continue;          // closed to matches, or already playing
        if (["guest", "livegw", "observ", "zz0", "staff", "admin", "isfadm", "nhadmin", "vmachine"].some((p) => name.toLowerCase().startsWith(p))) continue;
        if (this.user && name === this.user.username) continue;
        out.push({ name, rank, idle, looking: info.includes("!") });
      }
    }
    out.sort((a, b) => (Number(!a.looking) - Number(!b.looking)) || (igsRankVal(b.rank) - igsRankVal(a.rank)));
    this.players = out.slice(0, 600);
  }

  async profile(): Promise<Json> {
    const out: Json = { extra: [], url: "https://www.pandanet-igs.com/" };
    for (const line of await this.cmd(`stats ${this.user.username}`)) {
      const m = /^9 ([A-Za-z ()]+?):(.*)$/.exec(line);
      if (!m || !/^\s/.test(m[2])) continue;
      const k = m[1].trim(), v = m[2].trim();
      if (k === "Rating") out.rank = v.split(/\s+/)[0];
      else if (k === "Rated Games") out.extra.push(["Rated games", v]);
      else if (k === "Wins") out.wins = isDigits(v) ? parseInt(v, 10) : v;
      else if (k === "Losses") out.losses = isDigits(v) ? parseInt(v, 10) : v;
      else if (k === "Country" && v !== "-" && v !== "") out.extra.push(["Country", v]);
    }
    if (out.rank === "NR" || out.rank === "0") out.rank = "NR (not ranked yet)";
    return out;
  }

  /** A player's card: rank, wins/losses, info line and country from 'stats'; online and the game they're playing
   *  (with its number, for Watch) from 'who'. IGS has no rank graph or game history over telnet. */
  async playerInfo(name: string): Promise<Json> {
    // i18n
    const NO_PLAYER = "No such player on IGS";
    if (!/^[A-Za-z0-9_]{1,20}$/.test(name)) throw new Error(NO_PLAYER);
    const st = parseStats(await this.cmd(`stats ${name}`));
    if (!st) throw new Error(NO_PLAYER);
    const out: Json = { name: st.name || name, id: st.name || name };
    for (const k of ["rank", "country", "about", "wins", "losses", "last_seen"]) if (st[k] !== undefined) out[k] = st[k];
    const p = parseWho(await this.cmd("who", 20000)).get(name.toLowerCase());
    out.online = Boolean(p) || st.online === true;
    if (p?.rank && !out.rank) out.rank = p.rank;
    if (p && p.playing !== null) {
      const gid = p.playing;
      let e: Json = this.info.get(gid) ?? null;
      if (!e || (e.white.toLowerCase() !== name.toLowerCase() && e.black.toLowerCase() !== name.toLowerCase())) {
        e = null;
        for (const line of await this.cmd(`games ${gid}`).catch(() => [] as string[])) { const x = this.parseGameline(line); if (x?.id === gid) e = x; }
      }
      const white = e && e.white.toLowerCase() === name.toLowerCase();
      out.playing = [{ game_id: gid, opponent: e ? (white ? e.black : e.white) : "",
                       ...(e ? { opponent_rank: white ? e.brank : e.wrank } : {}) }];
    }
    return out;
  }

  /** Taking games on IGS switched on or off: IGS's own flag, so match requests stop at the server. */
  async setAvailable(on: boolean) {
    if (this.guest || !this.connected) return;
    // (not taking games, but a request of ours still waits: stay open until it's settled, or it can't be accepted)
    await this.cmd(`toggle open ${on || this.openForChallenge.size ? "true" : "false"}`);
    if (!on && this.looking) await this.setLooking(false).catch(() => {});
    if (!on && this.requests.size) { this.requests.clear(); await this.hub.broadcast(this.seeksMsg()); }
  }

  async setLooking(on: boolean) {
    const err = this.errOf(await this.cmd(`toggle looking ${on ? "true" : "false"}`));
    if (err !== null) throw new Error(err.trim());
    this.looking = on;
    await this.hub.broadcast(this.seeksMsg());
  }

  // ---------- actions ----------
  async act(op: string, m: Json): Promise<Json> {
    if (!this.connected) throw new Error(this.error || "IGS is not connected");
    if (["move", "pass", "resign", "mark_dead", "accept_score", "accept_seek", "create_seek", "automatch_start"].includes(op) && this.guest)
      throw new Error("IGS guests can only watch — save an IGS login to play");
    const fail = (out: string[], dflt?: string) => { const e = this.errOf(out); if (e !== null) throw new Error(e.trim() || dflt || ""); };
    switch (op) {
      case "open": {
        const gid = pyInt(m.game_id);
        const own = this.mine.has(gid) ? this.games.get(gid) : undefined;
        // ours but over or put away: show what we have (IGS may have given the number to someone else's game)
        if (own && (own.phase === "finished" || own.adjourned)) { this.watching.add(gid); await this.pushGame(gid); return null; }
        if (!this.mine.has(gid)) fail(await this.cmd(`observe ${gid}`, 12000, gid), "IGS wouldn't let you watch that game");
        this.watching.add(gid);
        if (!this.games.has(gid)) this.games.set(gid, newGame());
        void this.fetchInfo(gid).catch(() => {});
        return null;
      }
      case "close": {
        const gid = pyInt(m.game_id);
        this.watching.delete(gid);
        if (!this.mine.has(gid)) { await this.cmd(`unobserve ${gid}`); this.games.delete(gid); }
        return null;
      }
      case "move": case "pass": case "mark_dead": {
        const gid = pyInt(m.game_id);
        this.stillIn(gid);
        const text = op === "pass" ? "pass" : xyToCoord(pyInt(m.x), pyInt(m.y), this.size(gid));
        this.gameFail(gid, await this.cmd(this.mine.size > 1 ? `${text} ${gid}` : text, 12000, gid));
        return null;
      }
      case "resign": case "accept_score": {
        const gid = pyInt(m.game_id);
        this.stillIn(gid);
        const word = op === "resign" ? "resign" : "done";
        this.gameFail(gid, await this.cmd(this.mine.size > 1 ? `${word} ${gid}` : word, 12000, gid));
        // accepted: the scoring panel says so until the result comes or a stone changes (round 34: it looked the same)
        const g = this.games.get(gid);
        if (op === "accept_score" && g && g.phase === "stone removal") { g.accepted = true; await this.pushGame(gid); }
        return null;
      }
      case "resume": {
        // an adjourned game: 'load' it (both players must be online). From Home the opponent comes as "timestamp".
        const gid = m.game_id !== undefined && m.game_id !== null && /^\d+$/.test(String(m.game_id)) ? pyInt(m.game_id) : null;
        const g = gid !== null ? this.games.get(gid) : undefined;
        const me = this.user?.username;
        const opp = String(m.timestamp ?? (g ? (g.black === me ? g.white : g.black) : "") ?? "");
        if (!/^[A-Za-z0-9_]{1,20}$/.test(opp)) throw new Error("Couldn't tell whose game to continue");
        const pair = this.stored.get(opp) ?? (g?.white && g.black ? [g.white, g.black] as [string, string] : null);
        // the opponent may have restarted it already ('load' from their side): then it's going on under a new number
        if (gid !== null) { const moved = await this.followGame(gid); if (moved !== null) return { game_id: moved }; }
        let out = await this.cmd(`load ${opp}`);
        if (this.errOf(out) !== null && pair) out = await this.cmd(`load ${pair[0]}-${pair[1]}`);
        const err = this.errOf(out);
        if (err !== null) {
          if (gid !== null) { const moved = await this.followGame(gid); if (moved !== null) return { game_id: moved }; }
          throw new Error(/not (logged|on)|isn't on|not online/i.test(err) ? `${opp} isn't on IGS right now — the game goes on when you're both online` : err.trim());
        }
        // the game comes back under a new number with its first lines
        for (let i = 0; i < 20; i++) {
          const now = [...this.mine].find((id) => { const x = this.games.get(id); return x && x.phase !== "finished" && !x.adjourned && (x.black === opp || x.white === opp); });
          if (now !== undefined) return { game_id: now };
          await sleep(250);
        }
        // its first lines didn't come: look it up
        if (gid !== null) { const moved = await this.followGame(gid); if (moved !== null) return { game_id: moved }; }
        return {};
      }
      case "reject_score":
        throw new Error("On IGS, tap stones to toggle them dead or alive, then Accept");
      case "undo_request": {
        const gid = pyInt(m.game_id), g = this.games.get(gid);
        if (!g || g.phase !== "play" || !this.mine.has(gid)) throw new Error("You can only ask for an undo in a game you're playing");
        if (g.noundo) throw new Error("An undo was declined earlier, so IGS allows no more undos in this game");
        fail(await this.cmd("undoplease", 12000, gid));
        g.undo = { by: this.user?.username ?? null, role: this.user?.username === g.black ? "black" : "white", state: "asked" };
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: g.undo });
        return null;
      }
      case "undo_accept": {
        const gid = pyInt(m.game_id), g = this.games.get(gid);
        if (!g?.undo || g.undo.by === this.user?.username) throw new Error("No undo request to answer");
        fail(await this.cmd("undo", 12000, gid));
        return null;
      }
      case "undo_decline": {
        const gid = pyInt(m.game_id), g = this.games.get(gid);
        if (!g?.undo) return null;
        fail(await this.cmd("noundo", 12000, gid));
        // answered: the request is over here (else the Allow / Decline card stays, and Ask for undo never comes back)
        g.undo = null;
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null });
        return null;
      }
      case "chat": {
        const gid = pyInt(m.game_id), g = this.games.get(gid);
        const text = String(m.text ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 300);
        if (!text) throw new Error("Nothing to send");
        if (!g || !this.mine.has(gid)) throw new Error("On IGS you can only talk to your opponent in your own game");
        if (g.phase === "finished") throw new Error("The game is over, so IGS won't pass on the message");
        const safe = this.asciiOnly(text);
        // 'say' has no game number: it goes to the opponent of the game we're playing
        fail(await this.cmd(`say ${safe}`, 12000, gid));
        await this.addChat(gid, this.user?.username ?? "me", safe);   // IGS doesn't echo our own line
        return safe === text ? null : { sent: safe };
      }
      case "add_time": {
        const gid = pyInt(m.game_id), g = this.games.get(gid);
        if (!g || g.phase !== "play" || !this.mine.has(gid)) throw new Error("Time can only be added while you're playing");
        const mins = Math.max(1, Math.min(60, Math.round(pyInt(m.seconds, 60) / 60)));
        fail(await this.cmd(`addtime ${mins}`, 12000, gid));
        return null;
      }
      case "rematch": {
        const gid = pyInt(m.game_id), g = this.games.get(gid);
        if (!g || g.phase !== "finished" || !this.mine.has(gid)) throw new Error("Rematch is for a finished game you played");
        const me = this.user?.username;
        const opp = g.black === me ? g.white : g.black;
        if (!opp) throw new Error("Couldn't tell who your opponent was");
        const [, size, mins, byo] = this.params.get(gid) ?? ["B", this.size(gid), 10, 10];
        const color = g.black === me ? "W" : "B";                  // ask for the other colour (IGS may still decide by rank)
        this.offered.set(opp, [color, size, mins, byo]);
        this.matchFail(opp, await this.cmd(`match ${opp} ${color} ${size} ${mins} ${byo}`));
        this.challengeSent(opp);
        const e = this.info.get(gid);
        // when the ranks differ IGS gives the weaker player Black whatever was asked
        return e && e.brank !== e.wrank && igsRankVal(e.brank) !== igsRankVal(e.wrank)
          ? { sent: true, note: "IGS keeps the weaker player on Black when the ranks differ, so the colours may stay the same" } : { sent: true };
      }
      case "games":
        this.refreshOverview();
        return this.overview;
      case "seeks":
        await this.loadPlayers();
        return this.seeksMsg().seeks;
      case "bots":
        return [];
      case "accept_seek": {
        if (m.challenge_id === undefined) throw new Error("'challenge_id'");
        const sid = String(m.challenge_id);
        if (sid.startsWith("player:")) {
          const opp = sid.slice(sid.indexOf(":") + 1);
          if (!/^[A-Za-z0-9_.-]{1,20}$/.test(opp)) throw new Error("That isn't a valid IGS player name");
          const size = pyInt(m.size, 19);
          const mins = ({ blitz: 1, live_fast: 5, live: 10, correspondence: 30 } as Json)[m.time ?? "live"] ?? 10;
          const hc = Math.max(0, Math.min(9, pyInt(m.handicap, 0)));
          if (hc >= 2) {
            // a handicap game: 'nmatch' (times in seconds; 10 min Canadian byo-yomi, 25 stones; colour N = nigiri)
            const nc = ({ black: "B", white: "W" } as Json)[m.color] ?? "N";
            this.offered.set(opp, [nc, size, mins, 10]);
            this.matchFail(opp, await this.cmd(`nmatch ${opp} ${nc} ${hc} ${size} ${mins * 60} 600 25 0 0 0`));
            this.challengeSent(opp);
            return { sent: true };
          }
          const color = ({ black: "B", white: "W" } as Json)[m.color] ?? "B";
          this.offered.set(opp, [color, size, mins, 10]);
          this.matchFail(opp, await this.cmd(`match ${opp} ${color} ${size} ${mins} 10`));
          this.challengeSent(opp);
          return { sent: true };
        }
        const r = this.requests.get(sid);
        if (!r) throw new Error("that request has gone");
        this.matchFail(sid, await this.cmd(r.cmd));
        return {};
      }
      case "cancel_seek": {
        if (m.challenge_id === undefined) throw new Error("'challenge_id'");
        const sid = String(m.challenge_id);
        if (sid === "looking") { await this.setLooking(false); return null; }
        if (this.requests.has(sid)) {
          await this.cmd(`decline ${sid}`);
          this.requests.delete(sid);
          await this.hub.broadcast(this.seeksMsg());
        }
        return null;
      }
      case "presence": {
        // everyone online, from 'who' (playing or not)
        const names = (Array.isArray(m.names) ? m.names : []).map((x: unknown) => String(x).trim()).filter(Boolean).slice(0, 60);
        const who = parseWho(await this.cmd("who", 20000));
        const out: Json = {};
        for (const n of names) {
          const p = who.get(n.toLowerCase());
          // the game column is the game's number while they play: contact cards offer Watch with it
          out[n] = p ? { online: true, playing: p.playing !== null, rank: p.rank, ...(p.playing !== null ? { game_id: p.playing } : {}) } : { online: false };
        }
        return out;
      }
      case "player_info":
        return this.playerInfo(String(m.name ?? m.id ?? "").trim());
      case "automatch_start": {
        // IGS's automatch ('seek entry <time setting> 19 <strength range>'); the game starts like any match
        const cfg = this.seekConfigs.find((c) => c.id === pyInt(m.config, -1)) ?? this.seekConfigs[0];
        if (!cfg) throw new Error("IGS didn't send its automatch settings — try again after signing in again");
        const rr = [1, 2, 5, 9].find((n) => n >= pyInt(m.rank_range, 2)) ?? 9;
        // a search already running is replaced (the page's Update search, gobana-reports#15): cancelled first
        const was = !!this.seeking;
        if (this.seeking) await this.cmd("seek entry_cancel").catch(() => []);
        this.seeking = null;
        const off = async () => { if (was) await this.hub.broadcast({ ev: "automatch", server: this.name, on: false }); };
        const out = await this.cmd(`seek entry ${cfg.id} 19 ${SEEK_RANGE[rr]}`).catch(async (e) => { await off(); throw e; });
        const bad = out.find((l) => /^63 ERROR/.test(l))?.replace(/^63 ERROR\s*/, "") ?? this.errOf(out);
        if (bad !== null && bad !== undefined) { await off(); throw new Error(bad.trim() || "IGS refused the automatch"); }
        if (out.some((l) => l.startsWith("63 OPPONENT_FOUND"))) { await off(); return { searching: false }; }   // paired at once
        this.seeking = { config: cfg.id, rank_range: rr };
        await this.hub.broadcast({ ev: "automatch", server: this.name, on: true, prefs: this.seeking });
        return { searching: true };
      }
      case "automatch_stop":
        if (this.seeking) await this.cmd("seek entry_cancel");
        this.seeking = null;
        await this.hub.broadcast({ ev: "automatch", server: this.name, on: false });
        return null;
      case "pm": {
        const name = String(m.name ?? "").trim(), text = String(m.text ?? "").replace(/[\s\x00-\x1f\x7f]+/g, " ").trim().slice(0, 240);
        if (!/^[A-Za-z0-9_.-]{1,20}$/.test(name)) throw new Error("That isn't a valid IGS player name");
        if (!text) throw new Error("Nothing to send");
        const safe = this.asciiOnly(text);
        fail(await this.cmd(`tell ${name} ${safe}`));
        return safe === text ? null : { sent: safe };
      }
      case "create_seek":
        // IGS has no open-game board: 'looking' puts a ! by your name so others know to challenge you
        await this.setLooking(true);
        return { looking: true };
      case "watchlist":
        return this.watchlist(m);
    }
    throw new Error(`${op} isn't available on IGS yet`);
  }

  async watchlist(m: Json): Promise<Json> {
    const size = String(m.size ?? "all");
    const rows: (Json & { _r: number })[] = [];
    for (const line of await this.cmd("games", 15000)) {
      const e = this.parseGameline(line);
      if (!e) continue;
      const sz = `${e.size}x${e.size}`;
      if (size !== "all" && (size !== "other" ? sz !== size : [9, 13, 19].includes(e.size))) continue;
      rows.push({ id: e.id, name: null, size: sz, black: { name: e.black, rank: e.brank }, white: { name: e.white, rank: e.wrank },
                  moves: e.moves, bot: false, ranked: (e.brank + e.wrank).includes("*"), handicap: e.handicap,
                  stage: e.observers ? `${e.observers} watching` : "", _r: Math.max(igsRankVal(e.brank), igsRankVal(e.wrank)) });
    }
    rows.sort((a, b) => b._r - a._r);
    for (const r of rows) delete r._r;
    const start = pyInt(m.from, 0);
    return { total: rows.length, games: rows.slice(start, start + pyInt(m.limit, 50)) };
  }
}

/** "24 *name*: text" (someone's tell, not the system's) -> [name, text]. */
export function igsTell(line: string): [string, string] | null {
  if (!line.startsWith("24 *")) return null;
  const end = line.indexOf("*:", 4);
  if (end <= 4) return null;
  const name = line.slice(4, end);
  if (/\s/.test(name) || name === "SYSTEM") return null;
  return [name, line.slice(end + 2).replace(/^ /, "")];
}

/** "19 *name*: text" -> [line, name, text] (indexOf, no backtracking regex). */
export function igsSay(line: string): [string, string, string] | null {
  if (!line.startsWith("19 *")) return null;
  const end = line.indexOf("*:", 4);
  if (end <= 4) return null;
  const name = line.slice(4, end);
  if (/\s/.test(name)) return null;
  let text = line.slice(end + 2);
  if (text.startsWith(" ")) text = text.slice(1);
  return [line, name, text];
}
