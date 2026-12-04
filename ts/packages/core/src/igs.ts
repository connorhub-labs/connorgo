/**
 * IGS / Pandanet over the classic telnet protocol in 'client' mode. Port of igs.py.
 * Every line starts with a numeric code: 1 = prompt, 7 = game list, 9 = info, 15 = game/move lines, 27 = who list,
 * 5 = error, 49 = stone removal, 20 = score. Commands are serialised; a command's output is everything up to the next
 * prompt ("1 N"). Observed and own games push "15" lines at any time. Watching works as guest.
 */
import type { Adapter, Hub } from "./hub";
import type { SocketConn } from "./platform";
import { Deferred, errText, latin1, Mutex, pyInt, pyStr, same, Signal, withTimeout, type Json } from "./util";

export const IGS_HOST = "igs.joyjoy.net";
export const IGS_PORT = 6969;
const LET = "ABCDEFGHJKLMNOPQRST";

// [^\]]* then trim(), rather than \s*([^\]]*?)\s*, so a crafted line can't make the match slow
const GAMELINE = /^7 \[\s*(\d+)\]\s+(\S+) \[([^\]]*)\] vs\.\s+(\S+) \[([^\]]*)\] \(\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?[\d.]+)\s+(-?\d+)\s+(\w+)\)\s*\(\s*(\d+)\)/;
const GAMEHDR = /^15 Game (\d+) I: (\S+) \((-?\d+) (-?\d+) (-?\d+)\) vs (\S+) \((-?\d+) (-?\d+) (-?\d+)\)/;
const MOVELINE = /^15\s+(\d+)\((B|W)\): (.+)$/;
const MATCHDESC = /Match\[(\d+)x\d+\] in (\d+) minutes requested with (\S+) as (White|Black)/;
const RESULT = /^9 \{Game (\d+): (\S+) vs (\S+) : (.+)\}/;

/** "... Use <match bob B 19 10 10> or <decline bob> to respond." -> [command, name]; a linear scan, no regex. */
export function matchRequest(line: string): [string, string] | null {
  for (let i = line.indexOf("Use <match "); i >= 0; i = line.indexOf("Use <match ", i + 1)) {
    const gt = line.indexOf(">", i + 11);
    if (gt < 0) return null;                        // no '>' after this one: none after the later ones either
    if (gt > i + 11 && line.startsWith("> or <decline ", gt)) {
      const a = gt + 14, b = line.indexOf(">", a);
      const name = b < 0 ? "" : line.slice(a, b);
      if (name && !/\s/.test(name) && line.startsWith("> to respond", b)) return [line.slice(i + 5, gt), name];
    }
    i = Math.max(i, gt - 11);                       // the next try starts after this '>'
  }
  return null;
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

class LoginFailed extends Error {}

interface IgsGame {
  moves: Map<number, [string, string]>;
  removed: Map<string, [number, number]>;    // a set of points, kept in the order they were marked
  phase: string;
  white?: string; black?: string;
  wtime?: [number, number]; btime?: [number, number];
  clock_ts?: number; loaded?: boolean; result?: string;
  chat?: Json[];
  undo?: Json | null;
  /** an undo was declined: IGS then refuses any more undos in this game */
  noundo?: boolean;
}

/** "match bob W 19 10 10" -> [color, size, minutes, byo] */
function matchParams(cmd: string): [string, number, number, number] | null {
  const p = cmd.trim().split(/\s+/);
  if (p[0] !== "match" || p.length < 6) return null;
  return [p[2], parseInt(p[3], 10) || 19, parseInt(p[4], 10) || 10, parseInt(p[5], 10) || 10];
}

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
  current: number | null = null;
  private rawGid: number | null = null;
  private lastDesc = "";
  /** the game the next "19 *name*: text" line belongs to (IGS sends "51 Say in game N" first) */
  private sayGame: number | null = null;
  /** match settings we offered, per opponent, until the game is created */
  private offered = new Map<string, [string, number, number, number]>();
  /** match settings per game, for a rematch: [color, size, minutes, byo-yomi minutes] */
  params = new Map<number, [string, number, number, number]>();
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
  private drops: number[] = [];

  constructor(private hub: Hub) {}

  status(): Json {
    const st: Json = { label: this.label, connected: this.connected, user: this.user, error: this.error,
                       signed_in: Boolean(this.user) && !this.guest };
    if (this.connected && this.guest) st.note = "watching as guest — save an IGS login to play";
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
    this.mine.clear(); this.requests.clear(); this.overview = [];
    this.loginChanged = true;          // reconnect straight away (the Python one waited out its backoff)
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
      this.write(cred[0] + "\r\n", true);
      // in client mode IGS asks for the password with a bare "1 1" prompt
      let [p] = await this.readUntil(["Password:", "1 1", "#>", "1 5", "Invalid"]);
      if (p === "Password:" || p === "1 1") {
        this.write(cred[1] + "\r\n", true);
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

  async run() {
    let backoff = 5;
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
          // open = others can ask us for a match; off while the person only watches (not taking games on IGS)
          const open = this.hub.available(this.name);
          await this.cmd(`toggle open ${open ? "true" : "false"}`);
          if (!open) this.looking = false;
          if (this.looking) await this.cmd("toggle looking true");
        }
        // only now: a request sent before client mode is on would get output we can't read
        this.connected = true;
        this.signedInAt = this.guest ? 0 : Date.now();
        backoff = 5;
        await this.hub.broadcast(this.hub.status());
        for (const g of [...this.watching]) await this.cmd(`observe ${g}`);
        keep = setInterval(() => { this.cmd("ayt").catch(() => {}); }, 240000);
        await closed;
      } catch (e) {
        this.hub.platform.log.warn(`IGS connection: ${errText(e)}`);
        // keep "wrong password" rather than a generic connection error (the Python version lost it)
        if (!(e instanceof LoginFailed)) this.error = `connection: ${errText(e)}`.slice(0, 200);
      }
      if (keep) clearInterval(keep);
      this.connected = false;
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
      this.kick.clear();
      await this.kick.wait(backoff * 1000);
      backoff = Math.min(backoff * 2, 300);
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
      this.write(text + "\r\n");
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
      if (!this.games.has(gid)) this.games.set(gid, newGame());
      const g = this.games.get(gid)!;
      g.white = m[2]; g.black = m[6];
      g.wtime = [parseInt(m[4], 10), parseInt(m[5], 10)];
      g.btime = [parseInt(m[8], 10), parseInt(m[9], 10)];
      g.clock_ts = Date.now() / 1000;
      this.current = gid;
      if (this.user && (this.user.username === g.white || this.user.username === g.black) && !this.mine.has(gid)) {
        this.mine.add(gid);
        this.watching.add(gid);
        void this.fetchInfo(gid).catch(() => {});
      }
      return;
    }
    m = MOVELINE.exec(line);
    if (m && this.current !== null && this.games.has(this.current)) {
      const gid = this.current;
      const g = this.games.get(gid)!;
      const n = parseInt(m[1], 10), color = m[2], rest = m[3].trim();
      const isNew = !g.moves.has(n);
      g.moves.set(n, [color, rest]);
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
        await this.hub.broadcast({ ev: "removed", server: this.name, game_id: gid, removed: [...g.removed.values()].map((p) => [...p]) });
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
    if (m) {
      const g = this.games.get(parseInt(m[1], 10));
      if (g) {
        g.phase = "finished";
        g.result = m[4];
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
        await this.pushGame(gid);
        this.refreshOverview();
      }
      return;
    }
    m = /^51 Say in game (\d+)/.exec(line);
    if (m) { this.sayGame = parseInt(m[1], 10); return; }
    const say = igsSay(line);
    if (say) {
      const gid = this.sayGame ?? this.gameOf(say[1]);
      this.sayGame = null;
      if (gid !== null && this.games.has(gid)) await this.addChat(gid, say[1], say[2]);
      return;
    }
    // a private message ("tell"): 24 *name*: text
    const tell = igsTell(line);
    if (tell) {
      await this.hub.broadcast({ ev: "pm", server: this.name, from: tell[0], text: tell[1].slice(0, 1000), at: Date.now() });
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
    m = /^28 (\S+) undid the last move/.exec(line);
    if (m) {
      const gid = this.gameOf(m[1]);
      if (gid !== null) {
        const g = this.games.get(gid)!;
        if (g.moves.size) g.moves.delete(Math.max(...g.moves.keys()));
        g.undo = null;
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null });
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
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null });
        await this.pushGame(gid);
        if (m[1] !== this.user?.username)
          await this.hub.broadcast({ ev: "notice", server: this.name, text: `${m[1]} declined the undo — IGS allows no more undos in this game` });
      }
      return;
    }
    m = /^9 Increase (\S+)'s time by (\d+) minute/.exec(line);
    if (m) {
      const gid = this.gameOf(m[1]);
      if (gid !== null) await this.addChat(gid, "", `${m[2]} min added to ${m[1]}'s clock`);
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
      this.requests.set(opp, { cmd: req[0], desc: this.lastDesc });
      await this.hub.broadcast(this.seeksMsg());
      await this.hub.broadcast({ ev: "notice", server: this.name, text: `${opp} wants to play you on IGS` });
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

  async addChat(gid: number, user: string, text: string) {
    const g = this.games.get(gid)!;
    const line = { user, text, t: Date.now(), mine: Boolean(user) && user === this.user?.username };
    (g.chat ||= []).push(line);
    if (g.chat.length > 200) g.chat.splice(0, g.chat.length - 200);
    await this.hub.broadcast({ ev: "chat", server: this.name, game_id: gid, line });
  }

  // ---------- game state ----------
  async finish(gid: number, who: string, how: string) {
    const g = this.games.get(gid)!;
    g.phase = "finished";
    g.result = `${who === g.black ? "W" : "B"}+${how}`;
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
    for (const line of await this.cmd(`games ${gid}`)) this.parseGameline(line);
    await this.cmd(`moves ${gid}`);
    const g = this.games.get(gid);
    if (g) {
      g.loaded = true;
      await this.pushGame(gid);
    }
    this.refreshOverview();
  }

  parseGameline(line: string): Json {
    const m = GAMELINE.exec(line);
    if (!m) return null;
    const e = { id: parseInt(m[1], 10), white: m[2], wrank: m[3].trim(), black: m[4], brank: m[5].trim(),
                moves: parseInt(m[6], 10), size: parseInt(m[7], 10), handicap: parseInt(m[8], 10),
                komi: parseFloat(m[9]), byo: parseInt(m[10], 10), flags: m[11], observers: parseInt(m[12], 10) };
    this.info.set(e.id, e);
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

  clock(gid: number): Json {
    const g = this.games.get(gid)!;
    const side = (t?: [number, number]) => {
      const [secs, stones] = t || [0, -1];
      return { main: secs, periods: 0, period_time: 0, moves_left: stones > 0 ? stones : null };
    };
    const now = Date.now() / 1000;
    return { to_move: g.phase === "play" ? this.toMove(gid) : null, black: side(g.btime), white: side(g.wtime),
             elapsed: Math.max(0, now - (g.clock_ts ?? now)), last_move: 1, paused: false };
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
    };
  }

  async pushGame(gid: number) {
    await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
  }

  refreshOverview() {
    const games: Json[] = [];
    for (const gid of this.mine) {
      const g = this.games.get(gid);
      if (!g || g.phase === "finished") continue;
      const n = this.norm(gid);
      const me = n.me;
      if (!me) continue;
      const opp = n[me === "black" ? "white" : "black"];
      games.push({ server: this.name, id: gid, size: `${n.width}x${n.width}`, opponent: opp.name, opponent_rank: opp.rank,
                   color: me, my_turn: g.phase === "play" && this.toMove(gid) === me, phase: g.phase,
                   speed: "live", moves: n.moves.length });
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

  /** Taking games on IGS switched on or off: IGS's own flag, so match requests stop at the server. */
  async setAvailable(on: boolean) {
    if (this.guest || !this.connected) return;
    await this.cmd(`toggle open ${on ? "true" : "false"}`);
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
    if (["move", "pass", "resign", "mark_dead", "accept_score", "accept_seek", "create_seek"].includes(op) && this.guest)
      throw new Error("IGS guests can only watch — save an IGS login to play");
    const fail = (out: string[], dflt?: string) => { const e = this.errOf(out); if (e !== null) throw new Error(e.trim() || dflt || ""); };
    switch (op) {
      case "open": {
        const gid = pyInt(m.game_id);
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
        const text = op === "pass" ? "pass" : xyToCoord(pyInt(m.x), pyInt(m.y), this.size(gid));
        fail(await this.cmd(this.mine.size > 1 ? `${text} ${gid}` : text, 12000, gid));
        return null;
      }
      case "resign": case "accept_score": {
        const gid = pyInt(m.game_id);
        const word = op === "resign" ? "resign" : "done";
        fail(await this.cmd(this.mine.size > 1 ? `${word} ${gid}` : word, 12000, gid));
        return null;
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
        return null;
      }
      case "chat": {
        const gid = pyInt(m.game_id), g = this.games.get(gid);
        const text = String(m.text ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 300);
        if (!text) throw new Error("Nothing to send");
        if (!g || !this.mine.has(gid)) throw new Error("On IGS you can only talk to your opponent in your own game");
        if (g.phase === "finished") throw new Error("The game is over, so IGS won't pass on the message");
        // 'say' has no game number: it goes to the opponent of the game we're playing
        fail(await this.cmd(`say ${text}`, 12000, gid));
        await this.addChat(gid, this.user?.username ?? "me", text);   // IGS doesn't echo our own line
        return null;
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
        fail(await this.cmd(`match ${opp} ${color} ${size} ${mins} ${byo}`));
        return { sent: true };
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
          const color = ({ black: "B", white: "W" } as Json)[m.color] ?? "B";
          this.offered.set(opp, [color, size, mins, 10]);
          fail(await this.cmd(`match ${opp} ${color} ${size} ${mins} 10`));
          return { sent: true };
        }
        const r = this.requests.get(sid);
        if (!r) throw new Error("that request has gone");
        fail(await this.cmd(r.cmd));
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
        const on = new Map<string, Json>();
        for (const line of await this.cmd("who", 20000)) {
          if (!line.startsWith("27 ") || line.includes("Name") || line.includes("Players")) continue;
          for (const half of line.slice(3).split("|")) {
            const parts = half.split(/\s+/).filter(Boolean);
            if (parts.length < 5) continue;
            const rank = parts[parts.length - 1], name = parts[parts.length - 3], playing = parts[parts.length - 4];
            // the game column is the game's number while they play: contact cards offer Watch with it
            on.set(name.toLowerCase(), { online: true, playing: playing !== "--", rank,
                                         ...(/^\d+$/.test(playing) ? { game_id: Number(playing) } : {}) });
          }
        }
        const out: Json = {};
        for (const n of names) out[n] = on.get(n.toLowerCase()) ?? { online: false };
        return out;
      }
      case "pm": {
        const name = String(m.name ?? "").trim(), text = String(m.text ?? "").replace(/\s+/g, " ").trim().slice(0, 240);
        if (!/^[A-Za-z0-9_.-]{1,20}$/.test(name)) throw new Error("That isn't a valid IGS player name");
        if (!text) throw new Error("Nothing to send");
        fail(await this.cmd(`tell ${name} ${text}`));
        return null;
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
