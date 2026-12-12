/** OGS (online-go.com): REST + its WebSocket. Port of the OGS class in server.py; behaviour must match it. */
import type { Adapter, Hub } from "./hub";
import { Liveness } from "./live";
import type { WebSocketConn } from "./platform";
import { HttpSession, parseJson } from "./session";
import { resultCode, toSnapshot } from "./sgf";
import { challengeBody, decList, enc, errText, isObj, playerIdArg, pyInt, rankStr, sleep, tcStr, withTimeout, type Json } from "./util";

export const OGS_OAUTH = "https://online-go.com/oauth2/";

/** The saved OGS OAuth access token, refreshed when within a few days of expiring (tokens last 30 days). */
export async function ogsToken(hub: Hub, session?: HttpSession): Promise<string | null> {
  const d = await hub.store.readOauth();
  if (!d || !d.access_token) return null;
  if (d.refresh_token && Date.now() / 1000 > (d.expires_at || 0) - 3 * 86400) {
    const s = session ?? new HttpSession(hub.platform.http);
    try {
      const r = await s.request("POST", OGS_OAUTH + "token/", {
        form: { grant_type: "refresh_token", refresh_token: d.refresh_token, client_id: d.client_id } });
      if (r.status === 200) {
        const t = parseJson(r.text) as Json;
        const oldRefresh = d.refresh_token;
        Object.assign(d, { access_token: t.access_token, refresh_token: t.refresh_token ?? oldRefresh,
                           expires_at: Date.now() / 1000 + Number(t.expires_in ?? 2592000) });
        // only if still connected: a "Disconnect" that happened during the refresh must stay disconnected
        const cur = await hub.store.readOauth();
        if (cur && cur.refresh_token === oldRefresh) await hub.store.writeOauth(d);
        else return null;
      } else {
        hub.platform.log.warn(`OGS token refresh failed: ${r.status} ${r.text.slice(0, 200)}`);
      }
    } catch (e) {
      hub.platform.log.warn(`OGS token refresh failed: ${errText(e)}`);
    }
  }
  return d.access_token;
}

type Pending = { resolve: (v: Json) => void; reject: (e: Error) => void };

export const OGS_CAPS = { undo: true, undo_cancel: true, chat: true, pause: true, cancel: true, rematch: true };
const OGS_RULES = ["japanese", "chinese", "aga", "korean", "nz", "ing"];

/** A direct challenge's speed, from its time control (a JSON string or an object in the notification). */
function ogsInviteSpeed(gm: Json, data: Json): string {
  let tc = gm?.time_control ?? data?.time_control;
  if (typeof tc === "string") { try { tc = JSON.parse(tc); } catch { tc = { speed: /correspondence/.test(tc) ? "correspondence" : "" }; } }
  if (tc?.speed) return String(tc.speed);
  const perMove = Number(tc?.time_per_move ?? gm?.time_per_move ?? data?.time_per_move ?? 0);
  return perMove >= 3600 ? "correspondence" : "live";
}

/** A game chat line's body as the page shows it. OGS sends (goban's GameChatLine): a string; {type:"translated", en,
 *  fr, …} (bots' greetings: also seen without "type"), the page picks the language from `texts`; {type:"analysis",
 *  name, from, moves} (a variation someone shared); {type:"review", review_id}. `text` is always a plain string (the
 *  English or first translation, or a description); null for a body with nothing to show. */
export function ogsChatBody(body: unknown): { text: string; texts?: Record<string, string>; kind?: string; vars?: string[] } | null {
  if (body === null || body === undefined) return { text: "" };
  if (typeof body !== "object") return { text: String(body) };
  if (Array.isArray(body)) return null;
  const b = body as Json;
  if (b.type === "analysis") {
    const name = typeof b.name === "string" ? b.name.trim() : "";
    const from = Number.isFinite(Number(b.from)) && b.from !== null && b.from !== "" ? String(Number(b.from)) : "";
    const n = typeof b.moves === "string" ? Math.floor(b.moves.length / 2) : 0;
    // "Variation “name” from move 12 (5 moves)" — the page words it in the reader's language (kind + vars)
    const text = `Variation${name ? ` “${name}”` : ""}${from ? ` from move ${from}` : ""}${n ? ` (${n} move${n === 1 ? "" : "s"})` : ""}`;
    return { text, kind: "variation", vars: [name, from, n ? String(n) : ""] };
  }
  if (b.type === "review") {
    const id = Number(b.review_id);
    if (!Number.isFinite(id) || id <= 0) return null;
    const url = `https://online-go.com/review/${id}`, text = `Review: ${url}`;   // (the page words it: kind + vars)
    return { text, kind: "review", vars: [url] };
  }
  const texts: Record<string, string> = {};
  for (const [k, v] of Object.entries(b)) if (k !== "type" && typeof v === "string" && v.trim()) texts[k] = v;
  const langs = Object.keys(texts);
  if (!langs.length) return null;
  return { text: texts.en ?? texts[langs[0]], texts };
}

/** Is this game row (a player's active or unfinished games) a live game, not correspondence? Rows carry the speed in
 *  time_control_parameters or time_control (a JSON string or an object), or only the time per move. */
export function ogsLiveRow(g: Json): boolean {
  for (const k of ["time_control_parameters", "time_control"]) {
    let tc = g?.[k];
    if (typeof tc === "string") { try { tc = JSON.parse(tc); } catch { tc = null; } }
    if (isObj(tc) && tc.speed) return tc.speed !== "correspondence";
    if (isObj(tc) && typeof tc.time_per_move === "number" && tc.time_per_move > 0) return tc.time_per_move < 3600;
  }
  const perMove = Number(g?.time_per_move ?? 0);
  return perMove > 0 && perMove < 3600;
}

/** The board now (0 empty, 1 black, 2 white) from OGS gamedata: the initial stones, then each move with its captures.
 *  With free handicap placement Black places all the handicap stones first; a pass is a turn. */
export function ogsBoard(g: Json): number[][] {
  const W = pyInt(g?.width ?? 19), H = pyInt(g?.height ?? 19);
  const b: number[][] = Array.from({ length: H }, () => new Array<number>(W).fill(0));
  const on = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H;
  const init = g?.initial_state || {};
  for (const [x, y] of decList(init.black ?? "")) if (on(x, y)) b[y][x] = 1;
  for (const [x, y] of decList(init.white ?? "")) if (on(x, y)) b[y][x] = 2;
  const freeH = g?.free_handicap_placement ? Math.max(0, pyInt(g?.handicap ?? 0, 0)) : 0;
  const first = freeH ? 2 : g?.initial_player === "white" ? 2 : 1;
  const moves: Json[] = Array.isArray(g?.moves) ? g.moves : [];
  moves.forEach((m, i) => {
    if (!Array.isArray(m) || m.length < 2) return;
    const x = Number(m[0]), y = Number(m[1]);
    if (!on(x, y)) return;                                   // a pass
    const c = i < freeH ? 1 : (i - freeH) % 2 === 0 ? first : 3 - first;
    b[y][x] = c;
    for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
      if (on(nx, ny) && b[ny][nx] === 3 - c) { const grp = ogsGroup(b, nx, ny); if (!grp.libs) for (const [px, py] of grp.stones) b[py][px] = 0; }
    }
    const own = ogsGroup(b, x, y);
    if (!own.libs) for (const [px, py] of own.stones) b[py][px] = 0;   // suicide
  });
  return b;
}

/** The stones connected to (x, y) of the same colour, and how many liberties they have. */
export function ogsGroup(b: number[][], x: number, y: number): { stones: [number, number][]; libs: number } {
  const c = b[y]?.[x];
  if (!c) return { stones: [], libs: 0 };
  const seen = new Set<string>([`${x},${y}`]), libs = new Set<string>(), stones: [number, number][] = [];
  const todo: [number, number][] = [[x, y]];
  while (todo.length) {
    const [px, py] = todo.pop()!;
    stones.push([px, py]);
    for (const [nx, ny] of [[px + 1, py], [px - 1, py], [px, py + 1], [px, py - 1]]) {
      const v = b[ny]?.[nx];
      if (v === undefined) continue;
      const k = `${nx},${ny}`;
      if (v === 0) libs.add(k);
      else if (v === c && !seen.has(k)) { seen.add(k); todo.push([nx, ny]); }
    }
  }
  return { stones, libs: libs.size };
}

/** OGS's rating -> rank (rank_utils rating_to_rank: 30 = 1d). */
export function ogsRatingToRank(rating: number): number {
  return Math.log(Math.min(6000, Math.max(100, rating)) / 525) * 23.15;
}

/** OGS's v5-rating-history TSV (a header row, then ended (unix s), rating, deviation, ...) -> [epoch ms, rank value]
 *  oldest first, rank value on the 1d = 0, 1k = -1 scale, at most 300 points (thinned evenly, newest kept). */
export function ogsRatingHistory(tsv: string): Json[] {
  const lines = String(tsv || "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return [];
  const head = lines[0].split("\t").map((h) => h.trim());
  const ie = head.indexOf("ended"), ir = head.indexOf("rating");
  if (ie < 0 || ir < 0) return [];
  let pts: [number, number][] = [];
  for (const l of lines.slice(1)) {
    const c = l.split("\t"), t = parseInt(c[ie], 10), r = parseFloat(c[ir]);
    if (!Number.isFinite(t) || !Number.isFinite(r) || t <= 0) continue;
    pts.push([t * 1000, Math.round((ogsRatingToRank(r) - 30) * 100) / 100]);
  }
  pts.sort((a, b) => a[0] - b[0]);
  if (pts.length > 300) {
    const step = (pts.length - 1) / 299;
    pts = Array.from({ length: 300 }, (_, i) => pts[Math.round(i * step)]);
  }
  return pts;
}

// i18n: the game view's line while OGS has stopped the clock by itself (no player can resume it)
const OGS_PAUSE_WHY = {
  vacation: "On vacation: OGS has paused the clocks",
  weekend: "Weekend: OGS stops this game's clocks until Monday",
  moderator: "Paused by an OGS moderator",
};

export class OGS implements Adapter {
  readonly name = "ogs";
  readonly label = "OGS";
  base = "https://online-go.com";
  wsUrl = "wss://online-go.com/";

  session: HttpSession | null = null;
  ws: WebSocketConn | null = null;
  connected = false;
  user: Json = null;                 // {id, username, ranking}
  jwt = "";
  csrf = "";
  error: string | null = null;
  games = new Map<number, Json>();   // game id -> gamedata (OGS shape)
  watching = new Set<number>();
  seeks = new Map<Json, Json>();      // challenge id -> seek
  bots: Json = {};
  overview: Json[] = [];
  /** per game: chat lines and the open undo request (kept outside gamedata, which OGS replaces wholesale) */
  extra = new Map<number, { chat: Json[]; undo: Json | null; acceptedMarks?: string }>();
  /** direct challenges sent to us, waiting for an answer */
  invites = new Map<number, Json>();
  /** players we asked about (user/monitor) -> online now; and username -> player id */
  private onlineIds = new Map<number, boolean>();
  /** the players user/monitor asks about: sent again on every (re)connect, as the official client does */
  private monitored = new Set<number>();
  /** private-message ids already passed on (OGS repeats recent ones on every connect) */
  private pmSeen = new Set<string>();
  /** a private-message history being loaded (chat/pm/load): the player and what came in so far */
  private pmLoad: { id: number; got: Json[]; last: number } | null = null;
  /** direct challenges we sent, by game id: who to, for "declined" */
  private sentTo = new Map<number, { cid: Json; who: string }>();
  private notesSeen = new Set<string>();
  private idOf = new Map<string, number>();
  private infoOf = new Map<string, Json>();
  /** Players' current OGS ranking (player id -> ranking), the one source every rank shown comes from. Gamedata carries
   *  the ranking at the start of the game, which can be several kyu out of date by now. */
  private rankById = new Map<number, number>();
  private rankAsked = new Map<number, number>();
  /** the overview's active games as OGS sent them, to show again when a current rank comes in */
  private ovRaw: Json[] = [];
  /** automatch search: its uuid and settings, while searching */
  automatch: Json | null = null;
  private reqId = 0;
  private pending = new Map<number, Pending>();
  keepalive = new Map<number, [Json, number]>();   // challenge id -> [game id, until (ms)]
  /** the connection's pulse (see live.ts): probe after quietMs without a message, give the socket up after deadMs */
  quietMs = 12000;
  deadMs = 25000;
  private deadAt = 0;
  private kaCount = new Map<Json, number>();
  /** challenges we sent to one player (or bot): withdrawn under /me/challenges */
  private direct = new Set<Json>();
  private loginGen = 0;
  private tok: string | null = null;
  private stopped = false;
  private loginChanged = false;     // relogin(): reconnect now, without the backoff wait
  private wakeUp: (() => void) | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(private hub: Hub) {}

  status(): Json {
    const st: Json = { label: this.label, connected: this.connected, user: this.user, error: this.error, signed_in: Boolean(this.user) };
    if (this.user) {
      st.play_caps = { handicap: true, komi: true, rules: OGS_RULES, private: true, invite: true, choose: false,
                       custom_time: true, automatch: true, rematch: true, ranked_sizes: [9, 13, 19] };
      st.automatch = Boolean(this.automatch);
    }
    return st;
  }

  // ---------- connection ----------
  async relogin(): Promise<void> {
    this.loginGen++;
    this.loginChanged = true;
    this.overview = [];
    this.ws?.close();
    this.wakeUp?.();
  }

  async start(): Promise<void> {
    this.stopped = false;
    void this.run();
    this.timers.push(setInterval(() => void this.keepaliveTick(), 1000));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.ws?.close();
    this.wakeUp?.();
  }

  async login(): Promise<void> {
    const s = this.session!;
    const cred = await this.hub.loginFor(this.name);
    this.user = null; this.jwt = ""; this.error = null;
    if (cred) {
      const r = await s.request("POST", `${this.base}/api/v0/login`, {
        json: { username: cred[0], password: cred[1] }, headers: { Referer: this.base + "/" } });
      if (r.status !== 200) {
        this.error = `login failed (${r.status}): ${r.text.slice(0, 200)}`;
        this.hub.platform.log.warn(`OGS ${this.error}`);
      }
    }
    const r = await s.get(`${this.base}/api/v1/ui/config`);
    const cfg = parseJson(r.text);
    if (!isObj(cfg)) throw new Error(`OGS config: unexpected reply (${r.status})`);
    this.csrf = cfg.csrf_token || "";
    const u = cfg.user || {};
    const tok = this.tok;
    if ((cred || tok) && u.id && !u.anonymous) {
      this.jwt = cfg.user_jwt || "";
      this.user = { id: u.id, username: u.username, ranking: u.ranking };
      this.learnRank(u.id, u.ranking);
      if (tok && !this.jwt) this.error = "signed in with OGS OAuth, but OGS sent no live-game token — playing may not work";
    } else if (tok) {
      this.error = "OGS didn't accept the saved OAuth sign-in — connect again from Me > Logins";
    } else if (!cred) {
      this.error = "not signed in (no OGS login saved yet)";
    }
  }

  /** Wait ms, or less if relogin()/stop() wakes us. */
  private nap(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() { clearTimeout(t); resolve(); }
      this.wakeUp = () => { this.wakeUp = null; done(); };
    });
  }

  async run(): Promise<void> {
    let backoff = 2;
    while (!this.stopped) {
      let restartNow = false;
      try {
        const hdr: Record<string, string> = { "User-Agent": `Gobana/${this.hub.platform.version}` };
        this.tok = (await this.hub.loginFor(this.name)) || this.hub.modes[this.name] === "watch" ? null : await ogsToken(this.hub);
        if (this.tok) hdr["Authorization"] = `Bearer ${this.tok}`;
        this.session = new HttpSession(this.hub.platform.http, hdr);
        const gen = this.loginGen;
        this.loginChanged = false;
        await this.login();
        const wsHeaders: Record<string, string> = { ...hdr };
        const cookie = this.session.jar.header();
        if (cookie) wsHeaders["Cookie"] = cookie;
        const ws = await this.hub.platform.ws.connect(this.wsUrl, wsHeaders);
        this.ws = ws;
        // messages are handled one at a time, in order (like the Python `async for`)
        let queue: Promise<void> = Promise.resolve();
        const closed = new Promise<string>((resolve) => ws.onClose(resolve));
        // OGS answers net/ping with net/pong: a socket with nothing arriving for 25 s is dead (a short network drop can
        // leave it "open" with no close event), so close it and reconnect
        // (watched only while a live game of ours is in play — OGS sends plenty then; once it's over the pulse stops, so
        // a quiet socket after a game is never taken for a dead one: round 28 saw "OGS: reconnecting…" after a game)
        const pulse = new Liveness({ quietMs: this.quietMs, deadMs: this.deadMs, tickMs: Math.max(5, Math.min(1000, this.quietMs / 4)),
          when: () => Boolean(this.hub.liveGameOn?.(this.name)),
          probe: () => { this.send("net/ping", { client: Date.now(), drift: 0, latency: 0 }).catch(() => {}); },
          dead: () => { this.hub.platform.log.warn(`OGS: nothing from the server for ${this.deadMs / 1000} s — reconnecting`); this.deadAt = Date.now(); ws.close(); } });
        ws.onMessage((text) => {
          pulse.seen();
          queue = queue.then(async () => {
            const msg = parseJson(text);
            if (msg === undefined) return;
            try { await this.onMessage(msg); } catch (e) { this.hub.platform.log.error("OGS message", e); }
          });
        });
        if (gen !== this.loginGen) {
          ws.close();          // the login was changed while this one connected: start over with it
          restartNow = true;
        } else {
          await this.send("authenticate", { jwt: this.jwt, client: "gobana", client_version: this.hub.platform.version,
                                             device_id: "connorgo" });   // (an id, kept from before the rename to Gobana)
          this.connected = true;
          backoff = 2;
          await this.send("seek_graph/connect", { channel: "global" });
          for (const gid of this.watching) await this.send("game/connect", { game_id: gid, chat: true });
          for (const [, [gid]] of this.keepalive) if (gid && !this.watching.has(pyInt(gid))) await this.send("game/connect", { game_id: gid, chat: true });
          await this.monitor();
          await this.hub.broadcast(this.hub.status());
          if (this.user) void this.refreshOverview();
          const pinger = setInterval(() => {
            this.send("net/ping", { client: Date.now(), drift: 0, latency: 0 }).catch(() => {});
          }, 10000);
          this.send("net/ping", { client: Date.now(), drift: 0, latency: 0 }).catch(() => {});
          pulse.start();
          try { await closed; } finally { clearInterval(pinger); pulse.stop(); }
          await queue;
        }
      } catch (e) {
        this.hub.platform.log.warn(`OGS connection: ${errText(e)}`);
        this.error = `connection: ${errText(e)}`.slice(0, 200);
      }
      this.connected = false;
      this.ws = null;
      for (const p of this.pending.values()) p.reject(new Error("OGS connection closed"));
      this.pending.clear();
      if (restartNow) continue;
      await this.hub.broadcast(this.hub.status());
      if (this.stopped) break;
      if (this.loginChanged) { this.loginChanged = false; continue; }
      // OGS drops a live challenge a few seconds after its keepalives stop: come back at once while one is waiting
      if (this.keepalive.size) {
        this.hub.platform.log.info(`OGS reconnecting in 0.5 s: ${this.keepalive.size} live challenge(s) waiting`);
        await this.nap(500);
        continue;
      }
      // a socket found dead (no close frame): straight back; with a live game of ours, never wait long between tries
      // (a phone back from a dead spot shouldn't sit a minute offline with its clock running)
      if (this.deadAt && Date.now() - this.deadAt < 5000) { this.deadAt = 0; await this.nap(300); continue; }
      await this.nap(backoff * 1000);
      backoff = Math.min(backoff * 2, this.hub.liveGameOn?.(this.name) ? 8 : 60);
    }
  }

  private async keepaliveTick(): Promise<void> {
    // Live challenges we created must be kept alive about once a second until accepted.
    const now = Date.now();
    for (const [cid, [gid, until]] of [...this.keepalive]) {
      if (now > until) this.dropKeepalive(cid);
      else if (this.connected) {
        try {
          await this.send("challenge/keepalive", { challenge_id: cid, game_id: gid });
          // one line now and then so a challenge's life can be followed in the log
          const n = (this.kaCount.get(cid) ?? 0) + 1;
          this.kaCount.set(cid, n);
          if (n === 1 || n % 30 === 0) this.hub.platform.log.info(`OGS keepalive ${n} for challenge ${cid}`);
        }
        catch (e) { this.hub.platform.log.info(`OGS keepalive: ${errText(e)}`); }
      }
    }
  }

  /** A live challenge of ours: OGS only keeps it while the challenger is connected to its game (as the official client
   *  does, ChallengeModal active_check) as well as sending challenge/keepalive. */
  private waitForChallenge(cid: Json, gid: Json): void {
    this.keepalive.set(cid, [gid, Date.now() + 900000]);
    this.hub.platform.log.info(`OGS challenge ${cid} (game ${gid}): keepalive started`);
    if (gid) this.send("game/connect", { game_id: gid, chat: true }).catch((e) => this.hub.platform.log.info(`OGS game/connect: ${errText(e)}`));
  }

  /** The game started for real (gamedata or phase "play" for a game we keep a challenge alive for, as the official
   *  ChallengeModal waits for gamedata): stop those keepalives. */
  private challengeGameStarted(gid: Json, why: string): void {
    for (const [cid, [g]] of [...this.keepalive]) if (g !== null && g !== undefined && pyInt(g, -1) === pyInt(gid, -2)) this.dropKeepalive(cid, true, why);
  }

  /** Stop waiting for a challenge. If no game came of it (cancelled, expired) leave its game too, unless the game
   *  is open on a page; a started game stays connected, the player opens it next. */
  private dropKeepalive(cid: Json, started = false, why = ""): void {
    const e = this.keepalive.get(cid);
    if (!e) return;
    this.keepalive.delete(cid);
    this.kaCount.delete(cid);
    const reason = why || (started ? "game started" : Date.now() > e[1] ? "expired" : "cancelled");
    this.hub.platform.log.info(`OGS challenge ${cid} (game ${e[0]}): keepalive stopped, ${reason}`);
    const gid = e[0];
    if (!started && gid && !this.watching.has(pyInt(gid)) && this.connected)
      this.send("game/disconnect", { game_id: gid }).catch(() => {});
  }

  /** A notification we've dealt with: OGS stops showing (and resending) it (notification/delete, as the official client). */
  private deleteNotification(id: Json): void {
    if (id === undefined || id === null || id === "" || !this.connected) return;
    this.send("notification/delete", { notification_id: id }).catch(() => {});
  }

  /** Ask OGS to tell us (user/state) when these players come and go. The message is {user_ids: [...]}. */
  private async monitor(): Promise<void> {
    if (this.monitored.size) await this.send("user/monitor", { user_ids: [...this.monitored] });
  }

  async send(cmd: string, data?: Json, wantReply = false, timeoutMs = 8000): Promise<Json> {
    const ws = this.ws;
    if (!ws) throw new Error("OGS is not connected");
    if (isObj(data) && data.game_id !== undefined && data.game_id !== null)
      this.hub.gamelog.raw(this.name, data.game_id, "out", { cmd, data });
    if (wantReply) {
      const rid = ++this.reqId;
      const p = new Promise<Json>((resolve, reject) => this.pending.set(rid, { resolve, reject }));
      try {
        ws.send(JSON.stringify([cmd, data, rid]));
        return await withTimeout(p, timeoutMs, "OGS didn't answer in time");
      } finally {
        this.pending.delete(rid);
      }
    }
    ws.send(JSON.stringify(data !== undefined ? [cmd, data] : [cmd]));
    return null;
  }

  async history(): Promise<Json[]> {
    if (!this.user) return [];
    const d = await this.rest("GET", `/api/v1/players/${this.user.id}/games/?ended__isnull=false&ordering=-ended&page_size=50`);
    const out: Json[] = [];
    for (const g of d.results || []) {
      const pl = g.players || {};
      const me = (pl.black || {}).id === this.user.id ? "black" : "white";
      const opp = pl[me === "black" ? "white" : "black"] || {};
      const lost = me === "black" ? g.black_lost : g.white_lost;
      const otherLost = me === "black" ? g.white_lost : g.black_lost;
      const res = lost && !otherLost ? "lost" : otherLost && !lost ? "won" : "";
      const tcp = parseJson(g.time_control_parameters || "{}");
      const tc = isObj(tcp) ? tcp : {};
      out.push({ server: this.name, id: g.id, ended: String(g.ended || "").slice(0, 19).replace("T", " "),
                 t: null, color: me, opponent: opp.username, opponent_rank: rankStr(opp.ranking),
                 result: res, size: `${g.width}x${g.height}`,
                 // "W+Resign", "B+12.5" (a cancelled game has no winner and keeps OGS's word)
                 outcome: resultCode(/cancel/i.test(String(g.outcome ?? "")) ? null : res === "won" ? me : res === "lost" ? (me === "black" ? "white" : "black") : null,
                                     g.outcome || ""),
                 moves: null, ranked: g.ranked, speed: tc.speed || "", name: g.name, utc: true });
    }
    return out;
  }

  async profile(): Promise<Json> {
    const d = await this.rest("GET", `/api/v1/players/${this.user.id}/`);
    const ov = (d.ratings || {}).overall || {};
    this.learnRank(this.user.id, d.ranking);
    const out: Json = { username: d.username || this.user.username, rank: rankStr(d.ranking),
                        url: `${this.base}/player/${this.user.id}`, extra: [] };
    if (ov.rating) out.rating = `${Math.round(ov.rating)} ± ${Math.round(ov.deviation || 0)}`;
    if (d.country) out.extra.push(["Country", String(d.country).toUpperCase()]);
    return out;
  }

  async historyGame(gid: Json): Promise<Json> {
    const id = pyInt(gid);
    const r = await this.session!.get(`${this.base}/api/v1/games/${id}/sgf`);
    if (r.status !== 200) throw new Error(`OGS has no record of game ${gid}`);
    return toSnapshot(r.text, this.name, id, this.user?.username, `${this.base}/game/${id}`);
  }

  async rest(method: string, path: string, body?: Json): Promise<Json> {
    if (!this.session) throw new Error("OGS is not connected");
    const r = await this.session.request(method, this.base + path, {
      json: body, headers: { "X-CSRFToken": this.csrf, Referer: this.base + "/" } });
    const txt = r.text;
    let data: Json = txt ? parseJson(txt) : {};
    if (data === undefined) data = { raw: txt.slice(0, 300) };
    if (r.status >= 400) {
      const msg = isObj(data) ? (data.error || data.detail || data.raw || txt.slice(0, 200)) : txt.slice(0, 200);
      throw new Error(`OGS said ${r.status}: ${typeof msg === "string" ? msg : JSON.stringify(msg)}`);
    }
    return data;
  }

  // ---------- incoming ----------
  async onMessage(msg: Json): Promise<void> {
    if (!Array.isArray(msg) || !msg.length) return;
    const head = msg[0];
    if (typeof head === "string" && head.startsWith("game/")) {
      const parts = head.split("/");
      if (parts.length > 2 && /^\d+$/.test(parts[1]))
        this.hub.gamelog.raw(this.name, Number(parts[1]), "in", { ev: head, data: msg.length > 1 ? msg[1] : null });
    }
    if (typeof head === "number") {   // reply to a request
      const p = this.pending.get(head);
      if (p) {
        const err = msg.length > 2 ? msg[2] : null;
        if (err) p.reject(new Error(String(isObj(err) ? (err.message ?? JSON.stringify(err)) : err)));
        else p.resolve(msg.length > 1 ? msg[1] : null);
      }
      return;
    }
    if (typeof head !== "string") return;
    const ev = head, data = msg.length > 1 ? msg[1] : null;
    if (ev === "user/state" && isObj(data)) {
      for (const [k, v] of Object.entries(data)) if (/^\d+$/.test(k)) this.onlineIds.set(Number(k), Boolean(v));
      return;
    }
    if (ev === "private-message" && isObj(data)) {
      const from = isObj(data.from) ? data.from : {}, to = isObj(data.to) ? data.to : {};
      const text = isObj(data.message) ? String(data.message.m ?? "") : String(data.message ?? "");
      if (text && from.username) {
        const mine = this.user && Number(from.id) === Number(this.user.id);
        // OGS sends the recent messages again on every (re)connect: its message id and time let the page tell an
        // old one from a new one; the same id twice in this session isn't passed on at all
        const msg = isObj(data.message) ? data.message : {};
        const id = msg.i !== undefined && msg.i !== null ? String(msg.i).slice(0, 80) : "";
        // the history we asked for (chat/pm/load) goes back with that request, not as news
        const col = this.pmLoad;
        if (col && (Number(from.id) === col.id || Number(to.id) === col.id)) {
          const t = Number(msg.t);
          if (!id || !col.got.some((x) => x.id === id))
            col.got.push({ from: String(from.username), to: String(to.username ?? ""), mine: Boolean(mine), text: text.slice(0, 1000),
                           at: t > 1e9 && t < 1e11 ? t * 1000 : Date.now(), ...(id ? { id } : {}) });
          col.last = Date.now();
          if (id) this.pmSeen.add(id);
          return;
        }
        if (id && this.pmSeen.has(id)) return;
        if (id) { this.pmSeen.add(id); if (this.pmSeen.size > 2000) this.pmSeen.delete(this.pmSeen.values().next().value as string); }
        const t = Number(msg.t);
        await this.hub.broadcast({ ev: "pm", server: this.name, from: String(from.username), to: String(to.username ?? ""), mine: Boolean(mine),
                                   text: text.slice(0, 1000), at: t > 1e9 && t < 1e11 ? t * 1000 : Date.now(), ...(id ? { id } : {}) });
      }
      return;
    }
    if (ev === "seekgraph/global") {
      let changed = false;
      for (const s of data || []) {
        const cid = s.challenge_id;
        if (s.delete || s.game_started) {
          if (s.game_started) this.dropKeepalive(cid, true, "game started (seek graph)");
          changed = this.seeks.delete(cid) || changed;
        } else if (cid) {
          this.seeks.set(cid, s);
          changed = true;
        }
      }
      if (changed) await this.hub.broadcast(this.seeksMsg());
    } else if (ev === "notification" && isObj(data) && data.type === "challenge") {
      // someone challenged us directly
      const cid = pyInt(data.challenge_id ?? data.id?.split?.(":")?.[1], 0);
      this.hub.platform.log.info(`OGS challenge from ${(data.user || {}).id ?? "?"}: challenge ${cid} (challenge_id ${data.challenge_id ?? "none"}, notification ${data.id ?? "?"}, game ${data.game_id ?? "?"})`);
      if (cid && !this.invites.has(cid)) {
        this.invites.set(cid, data);
        const u = data.user || {}, gm = data.game || data;
        const size = gm.width ? `${gm.width}x${gm.height}` : "";
        // (OGS's Rematch is a challenge like any other; the game it came from, when OGS says: the page shows it as a
        // rematch offer on that game's screen — gobana-reports#23)
        const rem = pyInt(gm.rematch_of ?? data.rematch_of, 0);
        await this.hub.broadcast({ ev: "invite", server: this.name, from: u.username ?? data.username ?? "someone",
                                   challenge_id: cid, direct: true, speed: ogsInviteSpeed(gm, data), ...(rem ? { rematch_of: rem } : {}),
                                   text: [size && `${size} game`, gm.ranked ? "ranked" : "free", gm.handicap > 0 ? `${gm.handicap} stones` : ""]
                                     .filter(Boolean).join(", ") });
      }
    } else if (ev === "notification" && isObj(data) && data.type === "delete") {
      // OGS took a notification back: for a challenge, it was withdrawn, expired or answered elsewhere
      for (const [cid, inv] of [...this.invites]) {
        if (inv.id === undefined || String(inv.id) !== String(data.id)) continue;
        this.invites.delete(cid);
        this.hub.platform.log.info(`OGS challenge ${cid} withdrawn (notification ${data.id} deleted)`);
        await this.hub.broadcast({ ev: "invite_gone", server: this.name, challenge_id: cid });
      }
    } else if (ev === "notification" && isObj(data) && data.type === "challengeAccepted") {
      void this.refreshOverview(500);
    } else if (ev === "notification" && isObj(data) && data.type === "gameOfferRejected") {
      // a challenge of ours was declined (the official ChallengeModal matches it by game id, then deletes it)
      const gid = pyInt(data.game_id, 0);
      const sent = this.sentTo.get(gid);
      const nid = String(data.id ?? `g${gid}`);
      if (this.notesSeen.has(nid)) return;          // OGS sends notifications again on reconnect until deleted
      this.notesSeen.add(nid);
      this.hub.platform.log.info(`OGS challenge for game ${gid} declined${data.message ? ` (${String(data.message).slice(0, 100)})` : ""}`);
      if (gid) for (const [cid, [g]] of [...this.keepalive]) if (pyInt(g, -1) === gid) this.dropKeepalive(cid, false, "declined");
      this.deleteNotification(data.id);
      if (sent || gid) {
        this.sentTo.delete(gid);
        const who = sent?.who || (isObj(data.user) ? String(data.user.username ?? "") : "");
        await this.hub.broadcast({ ev: "notice", server: this.name, text: who ? `${who} declined your OGS challenge` : "Your OGS challenge was declined" });
        void this.refreshOverview(500);
      }
    } else if (ev === "automatch/start") {
      this.automatch = null;
      await this.hub.broadcast({ ev: "automatch", server: this.name, on: false, game_id: (data || {}).game_id ?? null });
      void this.refreshOverview(500);
    } else if (ev === "automatch/cancel") {
      if (this.automatch && (!data || !data.uuid || data.uuid === this.automatch.uuid)) {
        this.automatch = null;
        await this.hub.broadcast({ ev: "automatch", server: this.name, on: false });
      }
    } else if (ev === "active-bots") {
      this.bots = data || {};
      await this.hub.broadcast(this.botsMsg());
    } else if (ev === "active_game") {
      void this.refreshOverview(1000);
      // active_game is "an active game, or a change to an existing game": OGS can send it for a challenge's game before
      // anyone accepted. Only a game in play with both players is a start; anything else keeps the challenge alive.
      const d = isObj(data) ? data : {}, gid = d.id;
      for (const [cid, [g]] of [...this.keepalive]) {
        if (g === null || g === undefined || pyInt(g, -1) !== pyInt(gid, -2)) continue;
        const both = Boolean((d.black?.id ?? d.black ?? d.players?.black?.id) && (d.white?.id ?? d.white ?? d.players?.white?.id));
        const started = d.phase === "play" && both;
        this.hub.platform.log.info(`OGS active_game ${gid} (phase ${d.phase ?? "?"}${both ? "" : ", players not set"}) for our challenge ${cid}: ${started ? "started" : "keepalive continues"}`);
        if (started) this.dropKeepalive(cid, true, "game started (active_game in play)");
      }
    } else if (ev.startsWith("game/")) {
      const parts = ev.split("/");
      if (parts.length < 3 || !/^\d+$/.test(parts[1])) return;
      const gid = Number(parts[1]), kind = parts.slice(2).join("/");
      const g = this.games.get(gid);
      if (kind === "gamedata") {
        const old = this.games.get(gid);
        if (old?.clock && !data.clock) data.clock = old.clock;
        this.games.set(gid, data);
        if (isObj(data) && ["play", "stone removal", "finished"].includes(data.phase)) this.challengeGameStarted(gid, `game started (gamedata, phase ${data.phase})`);
        await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
        void this.askRanks([(data?.players?.black || {}).id, (data?.players?.white || {}).id]);
      } else if (kind === "reset-chats") {
        this.ex(gid).chat = [];
      } else if (kind === "chat") {
        // "main" is the game chat; "malkovich" lines are a player's notes for watchers, so only watchers see them
        const line = (data || {}).line || {}, ch = (data || {}).channel ?? "main";
        const mine = Boolean(this.user && line.player_id === this.user.id);
        if (ch === "main" || (ch === "malkovich" && !this.meIn(gid)) || (ch === "malkovich" && mine)) {
          const x = this.ex(gid);
          if (line.chat_id && x.chat.some((l) => l.id === line.chat_id)) return;   // replayed on reconnect
          const body = ogsChatBody(line.body);
          if (!body) { this.hub.platform.log.info(`ogs: chat line ${gid} not shown (body ${JSON.stringify(line.body).slice(0, 200)})`); return; }
          const out = { id: line.chat_id ?? null, user: line.username ?? "", ...body, mine,
                        t: (line.date ?? Date.now() / 1000) * 1000, channel: ch };
          // (a line without an id, replayed: the same player, text and time)
          if (!line.chat_id && line.date && x.chat.some((l) => l.user === out.user && l.text === out.text && l.t === out.t)) return;
          x.chat.push(out);
          if (x.chat.length > 200) x.chat.splice(0, x.chat.length - 200);
          await this.hub.broadcast({ ev: "chat", server: this.name, game_id: gid, line: out });
        }
      } else if (g === undefined) {
        return;
      } else if (kind === "undo_requested") {
        const by = (data || {}).requested_by;
        const pl = g.players || {};
        const role = (pl.black || {}).id === by ? "black" : (pl.white || {}).id === by ? "white" : null;
        this.ex(gid).undo = { by: role ? (pl[role] || {}).username ?? null : null, role, state: "asked",
                              move_number: (data || {}).move_number ?? null };
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: this.ex(gid).undo });
      } else if (kind === "undo_accepted") {
        const n = Math.max(1, pyInt((data || {}).undo_move_count, 1));
        if (Array.isArray(g.moves)) g.moves.splice(Math.max(0, g.moves.length - n));
        this.ex(gid).undo = null;
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null });
        await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
      } else if (kind === "undo_canceled") {
        this.ex(gid).undo = null;
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null });
      } else if (kind === "move") {
        const mv = data.move || [];
        (g.moves ??= []).push(mv);
        if (this.ex(gid).undo) {       // playing on answers an open undo request
          this.ex(gid).undo = null;
          await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null });
        }
        // can_cancel: the page only learns it from the game snapshot otherwise, so "Cancel game" would stay up all game
        await this.hub.broadcast({ ev: "move", server: this.name, game_id: gid, move_number: data.move_number ?? null,
                                   x: mv.length ? mv[0] : -1, y: mv.length > 1 ? mv[1] : -1, can_cancel: this.canCancel(g) });
      } else if (kind === "clock") {
        g.clock = data;
        await this.hub.broadcast({ ev: "clock", server: this.name, game_id: gid, clock: this.normClock(data) });
      } else if (kind === "phase") {
        g.phase = data;
        delete this.ex(gid).acceptedMarks;            // (a new scoring round needs a new accept)
        if (data === "play") this.challengeGameStarted(gid, "game started (phase play)");
        await this.hub.broadcast({ ev: "phase", server: this.name, game_id: gid, phase: data });
      } else if (kind === "removed_stones") {
        // every update counts, our own echo included, so Accept always sends the marks OGS has now
        if (isObj(data) && "strict_seki_mode" in data) g.strict_seki_mode = Boolean(data.strict_seki_mode);
        if (isObj(data) && "all_removed" in data) {
          g.removed = data.all_removed;
          await this.hub.broadcast({ ev: "removed", server: this.name, game_id: gid, removed: decList(data.all_removed) });
        } else if (isObj(data) && typeof data.stones === "string" && typeof data.removed === "boolean") {
          // only the change: apply it to the marks we have
          const cur = new Set<string>();
          const was: string = g.removed || "";
          for (let i = 0; i + 1 < was.length; i += 2) cur.add(was.slice(i, i + 2));
          for (let i = 0; i + 1 < data.stones.length; i += 2) {
            const pt = data.stones.slice(i, i + 2);
            if (data.removed) cur.add(pt); else cur.delete(pt);
          }
          g.removed = [...cur].join("");
          await this.hub.broadcast({ ev: "removed", server: this.name, game_id: gid, removed: decList(g.removed) });
        }
      } else if (kind === "error") {
        await this.hub.broadcast({ ev: "gameerror", server: this.name, game_id: gid,
                                   error: typeof data === "string" ? data : JSON.stringify(data) });
      }
    }
  }

  // ---------- normalising ----------
  /** Why OGS stopped the clock when no player paused it (correspondence games stop for weekends and vacations,
   *  which neither player can resume): the game view says that instead of "Either player can resume it". */
  static pauseWhy(c: Json): string | null {
    const pc = isObj(c?.pause) ? c.pause.pause_control : null;
    if (!isObj(pc) || pc.paused) return null;          // a player's pause: either player can resume it
    if (Object.keys(pc).some((k) => k.startsWith("vacation"))) return OGS_PAUSE_WHY.vacation;
    if (pc.weekend) return OGS_PAUSE_WHY.weekend;
    if (pc.moderator_paused) return OGS_PAUSE_WHY.moderator;
    return null;
  }

  normClock(c: Json): Json {
    if (!c) return null;
    const cur = c.current_player;
    const side = (t: Json) => {
      if (typeof t === "number") return { main: t, periods: 0, period_time: 0 };
      t = t || {};
      return { main: t.thinking_time ?? 0, periods: t.periods ?? 0, period_time: t.period_time ?? 0,
               moves_left: t.moves_left ?? null };
    };
    const toMove = cur === c.black_player_id ? "black" : cur === c.white_player_id ? "white" : null;
    const now = Date.now();
    // OGS keeps paused_since after a resume; pause.paused says whether it's paused now
    const paused = isObj(c.pause) ? Boolean(c.pause.paused) : Boolean(c.paused_since);
    const why = paused ? OGS.pauseWhy(c) : null;
    return { to_move: toMove, black: side(c.black_time), white: side(c.white_time),
             last_move: c.last_move ?? null,
             paused, ...(why ? { pause_text: why } : {}),
             pauses_left: this.pausesLeft(c),
             // seconds the player to move has used since their clock was last set
             elapsed: Math.max(0, ((c.now || now) - (c.last_move || now)) / 1000) };
  }

  norm(gid: number): Json {
    const g = this.games.get(gid) || {};
    const players = g.players || {};
    const pl = (color: string) => {
      const p = players[color] || {};
      return { id: p.id ?? null, name: p.username ?? null, rank: this.rankOf(p) };
    };
    const init = g.initial_state || {};
    const tcp = g.time_control || {};
    const bid = (players.black || {}).id, wid = (players.white || {}).id;
    // OGS names a "winner" of a cancelled game too ("White wins by Cancellation"): a cancelled game has none
    const winner = /cancel/i.test(String(g.outcome ?? "")) ? null
      : g.winner !== undefined && g.winner === bid ? "black" : g.winner !== undefined && g.winner === wid ? "white" : null;
    return {
      server: this.name, id: gid, name: g.game_name ?? null,
      width: g.width ?? 19, height: g.height ?? 19,
      black: pl("black"), white: pl("white"),
      initial: { black: decList(init.black ?? ""), white: decList(init.white ?? "") },
      initial_player: g.initial_player ?? "black",
      handicap: g.handicap ?? 0, free_handicap: Boolean(g.free_handicap_placement),
      komi: g.komi ?? null, rules: g.rules ?? null,
      moves: (g.moves || []).filter((m: Json) => Array.isArray(m) && m.length >= 2).map((m: Json) => [m[0], m[1]]),
      phase: g.phase ?? null, removed: decList(g.removed || ""),
      outcome: winner ? resultCode(winner, g.outcome ?? "") : (g.outcome ?? null),      // "W+Resign", "B+12.5"
      winner,
      clock: this.normClock(g.clock),
      speed: tcp.speed ?? null, time: tcStr(tcp),
      me: this.user && bid === this.user.id ? "black" : this.user && wid === this.user.id ? "white" : null,
      url: `${this.base}/game/${gid}`, can_mark: true,
      caps: OGS_CAPS, chat: this.ex(gid).chat.slice(-100), undo: this.ex(gid).undo,
      can_cancel: this.canCancel(g),
      ...(g.phase === "stone removal" && this.ex(gid).acceptedMarks !== undefined && this.ex(gid).acceptedMarks === (g.removed || "") ? { accepted: true } : {}),
    };
  }

  ex(gid: number) {
    let x = this.extra.get(gid);
    if (!x) { x = { chat: [], undo: null }; this.extra.set(gid, x); }
    return x;
  }

  meIn(gid: number): "black" | "white" | null {
    const g = this.games.get(gid) || {}, p = g.players || {};
    if (!this.user) return null;
    return (p.black || {}).id === this.user.id ? "black" : (p.white || {}).id === this.user.id ? "white" : null;
  }

  pausesLeft(c: Json): number | null {
    const pc = isObj(c?.pause) ? c.pause.pause_control : null;
    const left = isObj(pc) && isObj(pc.paused) ? pc.paused.pauses_left : null;
    return typeof left === "number" ? left : null;
  }

  /** OGS lets a game be cancelled (no result) only at the very start: before each side has played (with free handicap
   *  placement, before Black's stones and White's first move), and never in tournament or ladder games. */
  canCancel(g: Json): boolean {
    if (g.phase !== "play") return false;
    if (g.tournament_id || g.ladder_id) return false;
    const extra = g.free_handicap_placement ? Math.max(0, (g.handicap || 0) - 1) : 0;
    return (g.moves || []).length < 2 + extra;
  }

  /** Note a player's current ranking (from their player record, our sign-in, or a player search). */
  private learnRank(id: Json, ranking: Json): boolean {
    const n = typeof ranking === "number" ? ranking : Number(ranking);
    if (id === null || id === undefined || ranking === null || ranking === undefined || !Number.isFinite(n)) return false;
    const was = this.rankById.get(Number(id));
    this.rankById.set(Number(id), n);
    if (this.user && Number(this.user.id) === Number(id)) this.user.ranking = n;
    return was === undefined ? true : rankStr(was) !== rankStr(n);
  }

  /** A player's rank as shown everywhere: their current ranking when known, else what the game or list carries. */
  rankOf(p: Json): string {
    p = p || {};
    const cur = p.id !== undefined && p.id !== null ? this.rankById.get(Number(p.id)) : undefined;
    return rankStr(cur ?? (p.ranking || p.rank));
  }

  /** Fetch the current ranking of players we haven't asked about lately, then show games and Home again with it. */
  private async askRanks(ids: Json[]): Promise<void> {
    const now = Date.now();
    const want = [...new Set(ids.filter((i) => typeof i === "number" && i > 0))]
      .filter((i) => now - (this.rankAsked.get(i) ?? 0) > 1800000).slice(0, 10);
    if (!want.length || !this.session) return;
    for (const i of want) this.rankAsked.set(i, now);
    let changed = false;
    for (const i of want) {
      try {
        const d = await this.rest("GET", `/api/v1/players/${i}/`);
        if (isObj(d) && this.learnRank(i, d.ranking)) changed = true;
      } catch (e) { this.hub.platform.log.info(`OGS player ${i} rank: ${errText(e)}`); }
    }
    if (!changed) return;
    for (const gid of this.watching) if (this.games.has(gid)) await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
    if (this.ovRaw.length) await this.showOverview();
  }

  /** The id of a live (not correspondence) game this player is in now, or null. Their player record's active games
   *  first (what OGS's own player page shows), then their unfinished games. */
  async liveGameOf(pid: number): Promise<number | null> {
    const pick = (rows: Json): number | null => {
      const g = (Array.isArray(rows) ? rows : []).filter((x: Json) => isObj(x) && x.id && !x.ended && x.phase !== "finished" && ogsLiveRow(x))
        .sort((a: Json, b: Json) => Number(b.id) - Number(a.id))[0];
      return g ? Number(g.id) : null;
    };
    try {
      const d = await this.rest("GET", `/api/v1/players/${pid}/full`);
      const hit = pick(d?.active_games);
      if (hit !== null) return hit;
    } catch (e) { this.hub.platform.log.info(`OGS player ${pid} active games: ${errText(e)}`); }
    try {
      const r = await this.rest("GET", `/api/v1/players/${pid}/games/?ended__isnull=true&ordering=-id&page_size=10`);
      return pick(r?.results);
    } catch (e) { this.hub.platform.log.info(`OGS player ${pid} games: ${errText(e)}`); }
    return null;
  }

  /** The newest challenge to us from this player still waiting on OGS, other than `not`, or null. Logs what OGS has,
   *  so a refused invitation can be traced. */
  async waitingFrom(from: Json, not: number): Promise<number | null> {
    let d: Json;
    try { d = await this.rest("GET", "/api/v1/me/challenges?page_size=30"); }
    catch (e) { this.hub.platform.log.info(`OGS challenges waiting: ${errText(e)}`); return null; }
    const rows: Json[] = Array.isArray(d) ? d : Array.isArray(d?.results) ? d.results : [];
    const me = this.user ? Number(this.user.id) : null;
    const pid = (x: Json) => Number(isObj(x) ? x.id : x);
    this.hub.platform.log.info(`OGS challenges waiting: ${rows.map((c) => `${c.id} ${pid(c.challenger)}->${pid(c.challenged)}`).join(", ") || "none"}`);
    // only the same player's: never accept a game from someone the person didn't pick
    if (from === undefined || from === null) return null;
    const cands = rows.filter((c) => typeof c.id === "number" && c.id !== not && Number(from) !== me
      && (c.challenged === undefined || c.challenged === null || pid(c.challenged) === me) && pid(c.challenger) === Number(from));
    if (!cands.length) return null;
    return Math.max(...cands.map((c) => c.id));
  }

  /** A player's id from their name. */
  async playerId(name: string): Promise<number> {
    const known = this.idOf.get(name.toLowerCase()); if (known) return known;
    const r = await this.rest("GET", `/api/v1/players/?username=${encodeURIComponent(name)}`);
    const hit = (r.results || []).find((p: Json) => String(p.username).toLowerCase() === name.toLowerCase());
    if (!hit) throw new Error(`There's no OGS player called ${name}`);
    this.idOf.set(name.toLowerCase(), Number(hit.id));
    this.learnRank(hit.id, hit.ranking);
    const ov = hit.ratings?.overall || {};
    this.infoOf.set(name.toLowerCase(), { rank: hit.ranking != null ? rankStr(hit.ranking) : null, rating: ov.rating ?? null, deviation: ov.deviation ?? null });
    return hit.id;
  }

  /** Everything the player card shows about one OGS player: rank, country, about, online, record against us, recent
   *  and current games, rank history, and our friend/block state. Each part is optional: a part OGS doesn't answer is
   *  left out. Editing and reporting happen on OGS's own player page (profile_url). */
  async playerInfo(m: Json): Promise<Json> {
    const name = String(m.name ?? "").trim();
    let id = playerIdArg(m) ?? 0;
    if (!id) {
      if (!name) throw new Error("Which player?");
      id = await this.playerId(name);
    }
    const quiet = <T>(what: string, p: Promise<T>): Promise<T | null> =>
      p.catch((e) => { this.hub.platform.log.info(`OGS player ${id} ${what}: ${errText(e)}`); return null; });
    let d: Json;
    try { d = await this.rest("GET", `/api/v1/players/${id}/`); }
    catch (e) { if (/OGS said 404/.test(errText(e))) throw new Error(`There's no OGS player called ${name || id}`); throw e; }
    const me = this.user ? Number(this.user.id) : null, signed = me !== null && me !== id;
    const [full, games, hist, friends, blocks, online] = await Promise.all([
      quiet("full", this.rest("GET", `/api/v1/players/${id}/full`)),
      quiet("games", this.rest("GET", `/api/v1/players/${id}/games/?ended__isnull=false&ordering=-ended&page_size=15`)),
      quiet("rating history", this.ratingHistory(id)),
      signed ? quiet("friends", this.rest("GET", "/api/v1/ui/friends")) : Promise.resolve(null),
      signed ? quiet("blocks", this.rest("GET", "/api/v1/me/blocks")) : Promise.resolve(null),
      this.onlineNow(id),
    ]);
    const username = String(d.username ?? name);
    this.learnRank(id, d.ranking);
    this.idOf.set(username.toLowerCase(), id);
    const url = `${this.base}/player/${id}`;
    const out: Json = { name: username, id, profile_url: url, report_url: url, online };
    if (d.ranking !== undefined && d.ranking !== null) out.rank = d.professional ? "pro" : rankStr(d.ranking);
    if (d.country && typeof d.country === "string" && !/^_/.test(d.country)) out.country = d.country.toUpperCase();
    const fu = isObj(full?.user) ? full.user : {};
    const about = typeof fu.about === "string" ? fu.about : typeof d.about === "string" ? d.about : "";
    if (about.trim()) out.about = about.trim().slice(0, 2000);
    const last = fu.last_active ?? d.last_active;
    if (typeof last === "string" && last) out.last_seen = last.slice(0, 19).replace("T", " ");
    // the record OGS keeps between this player and us (the "versus" card on their page)
    const vs = isObj(full?.vs) ? full.vs : null;
    if (vs && signed && ["wins", "losses", "draws"].every((k) => typeof vs[k] === "number")) {
      Object.assign(out, { wins: vs.wins, losses: vs.losses, draws: vs.draws, record_vs_me: true });
    }
    // current games: from their record's active games
    const act: Json[] = Array.isArray(full?.active_games) ? full.active_games : [];
    const playing = act.filter((g) => isObj(g) && g.id && !g.ended && g.phase !== "finished").slice(0, 10).map((g) => {
      const b = g.players?.black ?? g.black, w = g.players?.white ?? g.white;
      const opp = isObj(b) && Number(b.id) === id ? w : isObj(w) && Number(w.id) === id ? b : null;
      const o: Json = { game_id: Number(g.id), opponent: isObj(opp) ? String(opp.username ?? "") : "" };
      if (isObj(opp) && opp.ranking !== undefined) o.opponent_rank = this.rankOf(opp);
      return o;
    });
    if (playing.length) out.playing = playing;
    if (Array.isArray(games?.results)) {
      out.recent = games.results.slice(0, 15).map((g: Json) => {
        const pl = g.players || {};
        const black = Number((pl.black || {}).id) === id;
        const opp = pl[black ? "white" : "black"] || {};
        const lost = black ? g.black_lost : g.white_lost, otherLost = black ? g.white_lost : g.black_lost;
        const result = lost && !otherLost ? "lost" : otherLost && !lost ? "won" : lost && otherLost ? "draw" : "";
        const r: Json = { opponent: String(opp.username ?? ""), color: black ? "B" : "W", result,
                          ended: String(g.ended || "").slice(0, 19).replace("T", " "), utc: true, game_id: g.id };
        if (opp.ranking !== undefined && opp.ranking !== null) r.opponent_rank = rankStr(opp.ranking);
        if (g.width) r.size = g.width === g.height ? g.width : `${g.width}x${g.height}`;
        return r;
      });
    }
    if (hist && hist.length) out.rank_history = { kind: "rank", points: hist };
    if (signed) {
      out.can_friend = true; out.can_block = true;
      const fl: Json[] = Array.isArray(friends?.friends) ? friends.friends : Array.isArray(friends) ? friends : [];
      if (friends) out.friend = fl.some((f) => Number(isObj(f) ? f.id : f) === id);
      const bl: Json[] = Array.isArray(blocks) ? blocks : Array.isArray(blocks?.results) ? blocks.results : [];
      if (blocks) out.blocked = bl.some((b) => isObj(b) && Number(b.blocked) === id && Boolean(b.block_chat || b.block_games));
    }
    return out;
  }

  /** A player's rating history (OGS's TSV, overall), as [epoch ms, rank] with 1d = 0 and 1k = -1 (OGS's
   *  rating_to_rank, less 30), oldest first, at most 300 points. */
  async ratingHistory(id: number): Promise<Json[]> {
    if (!this.session) throw new Error("OGS is not connected");
    const r = await this.session.get(`${this.base}/termination-api/player/${id}/v5-rating-history?speed=overall&size=0`);
    if (r.status !== 200) { this.hub.platform.log.info(`OGS player ${id} rating history: ${r.status}`); return []; }
    return ogsRatingHistory(r.text);
  }

  /** Is this player online now (user/state), or null if OGS doesn't say within 2 s. */
  private async onlineNow(id: number): Promise<boolean | null> {
    if (!this.connected) return null;
    if (!this.monitored.has(id)) {
      this.monitored.add(id);
      try { await this.monitor(); } catch { return null; }
    }
    const t0 = Date.now();
    while (Date.now() - t0 < 2000 && !this.onlineIds.has(id)) await sleep(100);
    return this.onlineIds.has(id) ? this.onlineIds.get(id)! : null;
  }

  seeksMsg(): Json {
    const out: Json[] = [];
    for (const s of this.seeks.values()) {
      const tcp = s.time_control_parameters || {};
      out.push({ id: s.challenge_id ?? null, user: s.username ?? null, rank: rankStr(s.rank),
                 size: `${s.width}x${s.height}`, width: s.width ?? null,
                 ranked: s.ranked ?? null, handicap: s.handicap ?? null, rules: s.rules ?? null,
                 speed: tcp.speed ?? null, time: tcStr(tcp), min_rank: s.min_rank ?? null,
                 max_rank: s.max_rank ?? null, mine: Boolean(this.user && s.user_id === this.user.id),
                 name: s.name ?? null, color: s.challenger_color ?? null });
    }
    return { ev: "seeks", server: this.name, seeks: out };
  }

  botsMsg(): Json {
    const out: Json[] = [];
    for (const b of Object.values<Json>(this.bots || {})) {
      const cfg = b.config || {};
      out.push({ id: b.id ?? null, name: b.username ?? null, rank: rankStr(b.ranking),
                 sizes: cfg.allowed_board_sizes ?? null, ranking: b.ranking ?? null,
                 speeds: cfg.allowed_time_control_speeds || cfg.allowed_speeds || null });
    }
    out.sort((a, b) => -(a.ranking || 0) - -(b.ranking || 0));
    return { ev: "bots", server: this.name, bots: out };
  }

  async refreshOverview(delayMs = 0): Promise<void> {
    if (delayMs) await sleep(delayMs);
    if (!this.user) return;
    let ov: Json;
    try {
      ov = await this.rest("GET", "/api/v1/ui/overview");
    } catch (e) {
      this.hub.platform.log.warn(`overview: ${errText(e)}`);
      return;
    }
    this.ovRaw = ov.active_games || [];
    await this.showOverview();
    const ids: Json[] = [];
    for (const e of this.ovRaw) for (const c of ["black", "white"]) ids.push(((e.json || {}).players || {})[c]?.id);
    void this.askRanks(ids);
  }

  private async showOverview(): Promise<void> {
    const games: Json[] = [];
    for (const e of this.ovRaw) {
      const gid = e.id, j = e.json || {};
      if (gid && Object.keys(j).length) games.push(this.summary(gid, e, j));   // full state arrives via game/connect
    }
    this.overview = games;
    await this.hub.broadcast({ ev: "games", server: this.name, games });
  }

  summary(gid: Json, e: Json, j: Json): Json {
    const players = j.players || {};
    const clock = j.clock || {};
    let meColor: string | null = null;
    if (this.user) {
      if ((players.black || {}).id === this.user.id) meColor = "black";
      else if ((players.white || {}).id === this.user.id) meColor = "white";
    }
    const myTurn = Boolean(this.user && clock.current_player === this.user.id && j.phase === "play");
    const opp = players[meColor === "black" ? "white" : "black"] || {};
    return { server: this.name, id: gid, name: e.name || j.game_name || null,
             size: `${j.width}x${j.height}`, opponent: opp.username ?? null,
             opponent_rank: this.rankOf(opp), color: meColor, my_turn: myTurn, phase: j.phase ?? null,
             speed: (j.time_control || {}).speed ?? null, moves: (j.moves || []).length };
  }

  /** Games other people are playing right now (OGS gamelist, strongest first). */
  async watchlist(m: Json): Promise<Json> {
    const where: Json = {};
    const size = String(m.size ?? "all");
    if (size !== "all") for (const n of ["9x9", "13x13", "19x19", "other"]) where["hide_" + n] = n !== size;
    if (m.hide_bots ?? true) where.hide_bot_games = true;
    const lst = m.list === "corr" ? "corr" : "live";
    const r = (await this.send("gamelist/query", { list: lst, sort_by: "rank", where,
      from: pyInt(m.from, 0), limit: Math.min(100, pyInt(m.limit, 50)) }, true, 10000)) || {};
    const out: Json[] = [];
    for (const g of r.results || []) {
      const pl = (p: Json) => ({ name: p.username ?? null, rank: p.professional ? "pro" : rankStr(p.rank), id: p.id ?? null });
      out.push({ id: g.id, name: g.name ?? null, size: `${g.width}x${g.height}`,
                 black: pl(g.black || {}), white: pl(g.white || {}), moves: g.move_number ?? null, bot: Boolean(g.bot_game),
                 ranked: Boolean(g.ranked), handicap: g.handicap || 0,
                 stage: g.in_beginning ? "opening" : g.in_middle ? "middle game" : g.in_end ? "endgame" : "" });
    }
    return { total: r.size ?? out.length, games: out };
  }

  // ---------- actions ----------
  async act(op: string, m: Json): Promise<Json> {
    if (["move", "pass", "resign", "accept_score", "reject_score", "cancel_game", "mark_dead"].includes(op) && !this.user)
      throw new Error("Sign in to OGS first");
    const gidRaw = m.game_id;
    const need = (k: string) => { if (m[k] === undefined) throw new Error(`'${k}'`); return pyInt(m[k]); };
    switch (op) {
      case "open": {
        const gid = pyInt(gidRaw);
        this.watching.add(gid);
        await this.send("game/connect", { game_id: gid, chat: true });
        return this.games.has(gid) ? this.norm(gid) : null;
      }
      case "close": {
        const gid = pyInt(gidRaw);
        this.watching.delete(gid);
        // still waiting for someone to accept our challenge for this game: OGS needs us connected to it
        if ([...this.keepalive.values()].some(([g]) => pyInt(g) === gid)) return null;
        await this.send("game/disconnect", { game_id: gid });
        return null;
      }
      case "move":
        await this.send("game/move", { game_id: pyInt(gidRaw), move: enc(need("x"), need("y")) });
        return null;
      case "pass":
        await this.send("game/move", { game_id: pyInt(gidRaw), move: ".." });
        return null;
      case "resign":
        await this.send("game/resign", { game_id: pyInt(gidRaw) });
        return null;
      case "presence": {
        // who's online: OGS answers user/monitor with user/state {id: 1|0}
        const names = (Array.isArray(m.names) ? m.names : []).map((x: unknown) => String(x).trim()).filter(Boolean).slice(0, 40);
        const ids: Record<string, number | null> = {};
        for (const n of names) ids[n] = await this.playerId(n).catch(() => null);
        const want = Object.values(ids).filter((x): x is number => typeof x === "number");
        if (want.length && this.connected) {
          for (const i of want) this.onlineIds.delete(i);
          this.monitored = new Set(want);
          await this.monitor();
          const t0 = Date.now();
          while (Date.now() - t0 < 3000 && want.some((i) => !this.onlineIds.has(i))) await sleep(100);
        }
        const out: Json = {};
        for (const n of names) { const i = ids[n]; out[n] = { online: i == null ? null : this.onlineIds.has(i) ? this.onlineIds.get(i) : null, exists: i != null, ...(this.infoOf.get(n.toLowerCase()) || {}) }; }
        // online and in a live game: its id, so the contact card can offer Watch
        await Promise.all(names.filter((n: string) => out[n].online && ids[n] != null).slice(0, 10).map(async (n: string) => {
          const gid = await this.liveGameOf(ids[n]!);
          if (gid !== null) { out[n].playing = true; out[n].game_id = gid; }
        }));
        return out;
      }
      case "player_info":
        return this.playerInfo(m);
      case "player_friend":
      case "player_block": {
        // the official client: POST me/friends {player_id} (a friend request) or {delete: true, player_id};
        // PUT players/{id}/block {block_chat, block_games}
        if (!this.user) throw new Error("Sign in to OGS first");
        const id = playerIdArg(m) ?? await this.playerId(String(m.name ?? "").trim());
        if (id === Number(this.user.id)) throw new Error("That's you");
        const on = Boolean(m.on);
        if (op === "player_friend") await this.rest("POST", "/api/v1/me/friends", on ? { player_id: id } : { delete: true, player_id: id });
        else await this.rest("PUT", `/api/v1/players/${id}/block`, { block_chat: on ? 1 : 0, block_games: on ? 1 : 0 });
        return { ok: true };
      }
      case "pm": {
        if (!this.user) throw new Error("Sign in to OGS first");
        const name = String(m.name ?? "").trim(), text = String(m.text ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
        if (!text) throw new Error("Nothing to send");
        const id = await this.playerId(name);
        await this.send("chat/pm", { player_id: id, username: name, uid: Math.random().toString(36).slice(2, 10), message: text });
        return null;
      }
      case "pm_history": {
        // earlier private messages with one player, as the official client loads them (chat/pm/load): OGS sends them
        // as private-message events, which go back here; done when they stop coming (or after 2.5 s)
        if (!this.user) throw new Error("Sign in to OGS first");
        const id = await this.playerId(String(m.name ?? "").trim());
        const col = { id, got: [] as Json[], last: Date.now() };
        this.pmLoad = col;
        try {
          await this.send("chat/pm/load", { player_id: id });
          const t0 = Date.now();
          while (Date.now() - t0 < 2500 && !(col.got.length && Date.now() - col.last > 400)) await sleep(50);
        } finally { if (this.pmLoad === col) this.pmLoad = null; }
        return { messages: col.got.sort((a, b) => a.at - b.at).slice(-200) };
      }
      case "conditional_moves": {
        // "if they play A, I play B; then if they play C, I play D": OGS plays the replies for you, a line at a time
        const gid = pyInt(gidRaw), g = this.games.get(gid), me = this.meIn(gid);
        if (!g || g.phase !== "play" || !me) throw new Error("Plan moves only in a game you're playing");
        const line = Array.isArray(m.line) ? (m.line as unknown[]) : [];
        if (line.length % 2 || line.length > 40) throw new Error("Each move of theirs needs your reply");
        const W = pyInt(g.width ?? 19), H = pyInt(g.height ?? 19);
        const pts = line.map((p) => {
          const a = Array.isArray(p) ? p : [];
          const x = pyInt(a[0]), y = pyInt(a[1]);
          if (!(x >= 0 && y >= 0 && x < W && y < H)) throw new Error("A planned move is off the board");
          return enc(x, y);
        });
        let tree: Json = {};
        for (let i = pts.length - 2; i >= 0; i -= 2) tree = { [pts[i]]: [pts[i + 1], tree] };
        await this.send("game/conditional_moves/set", { game_id: gid, move_number: (g.moves || []).length, conditional_moves: [null, tree] });
        return null;
      }
      case "cancel_game":
        await this.send("game/cancel", { game_id: pyInt(gidRaw) });
        return null;
      case "undo_request": {
        const gid = pyInt(gidRaw), g = this.games.get(gid);
        const me = this.meIn(gid);
        if (!g || g.phase !== "play" || !me) throw new Error("You can only ask for an undo in a game you're playing");
        const n = (g.moves || []).length;
        if (!n) throw new Error("There's no move to take back yet");
        await this.send("game/undo/request", { game_id: gid, move_number: n });
        return null;
      }
      case "undo_accept": {
        const gid = pyInt(gidRaw), u = this.ex(gid).undo;
        if (!u || u.role === this.meIn(gid)) throw new Error("No undo request to answer");
        await this.send("game/undo/accept", { game_id: gid, move_number: u.move_number ?? (this.games.get(gid)?.moves || []).length });
        return null;
      }
      case "undo_decline": {
        // OGS has no "no": the request lapses when play goes on. Tell the opponent so they aren't left waiting.
        const gid = pyInt(gidRaw), u = this.ex(gid).undo;
        if (!u) return null;
        this.ex(gid).undo = null;
        await this.send("game/chat", { game_id: gid, body: "(declined the undo request)", type: "main",
                                       move_number: (this.games.get(gid)?.moves || []).length });
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null });
        return null;
      }
      case "undo_cancel": {
        const gid = pyInt(gidRaw), u = this.ex(gid).undo;
        if (!u) return null;
        await this.send("game/undo/cancel", { game_id: gid, move_number: u.move_number });
        return null;
      }
      case "chat": {
        const gid = pyInt(gidRaw);
        const text = String(m.text ?? "").trim().slice(0, 500);
        if (!text) throw new Error("Nothing to send");
        if (!this.games.has(gid)) throw new Error("Open the game first");
        await this.send("game/chat", { game_id: gid, body: text, type: "main", move_number: (this.games.get(gid)?.moves || []).length });
        return null;
      }
      case "pause":
        await this.send("game/pause", { game_id: pyInt(gidRaw) });
        return null;
      case "resume":
        await this.send("game/resume", { game_id: pyInt(gidRaw) });
        return null;
      case "decline_invite": {
        const cid = need("challenge_id");
        const inv = this.invites.get(cid);
        // a challenge already gone (withdrawn, lapsed, answered elsewhere) is declined as far as anyone can tell; any
        // other failure is said, so the page shows the decline failed instead of "Declined ✓" (gobana-reports#24)
        try { await this.rest("DELETE", `/api/v1/me/challenges/${cid}`); }
        catch (e) { if (!/does not exist|404|not found/i.test(errText(e))) throw e; }
        this.invites.delete(cid);
        this.deleteNotification(inv?.id);
        await this.hub.broadcast({ ev: "invite_gone", server: this.name, challenge_id: cid });
        return null;
      }
      case "automatch_start": {
        if (!this.user) throw new Error("Sign in to OGS first");
        const sizes = (Array.isArray(m.sizes) && m.sizes.length ? m.sizes : ["19x19"]).filter((x: Json) => ["9x9", "13x13", "19x19"].includes(x));
        const speeds = (Array.isArray(m.speeds) && m.speeds.length ? m.speeds : ["rapid"]).filter((x: Json) => ["blitz", "rapid", "live", "correspondence"].includes(x));
        if (!sizes.length || !speeds.length) throw new Error("Pick at least one board size and speed");
        // a search already running is replaced (the page's Update search, gobana-reports#15): cancelled first
        const was = !!this.automatch;
        if (this.automatch) await this.send("automatch/cancel", { uuid: this.automatch.uuid }).catch(() => {});
        this.automatch = null;
        const uuid =`cg-${Date.now()}-${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
        const diff = Math.max(0, Math.min(9, pyInt(m.rank_range, 3)));
        const req = {
          uuid, size_speed_options: sizes.flatMap((size: string) => speeds.map((speed: string) => ({ size, speed, system: "byoyomi" }))),
          lower_rank_diff: diff, upper_rank_diff: diff,
          rules: { condition: "no-preference", value: "japanese" },
          time_control: { condition: "no-preference", value: { system: "byoyomi" } },
          handicap: { condition: m.handicap === false ? "required" : "no-preference", value: m.handicap === false ? "disabled" : "enabled" },
        };
        try { await this.send("automatch/find_match", req); }
        catch (e) { if (was) await this.hub.broadcast({ ev: "automatch", server: this.name, on: false }); throw e; }   // the old one is gone
        this.automatch = { uuid, sizes, speeds };
        await this.hub.broadcast({ ev: "automatch", server: this.name, on: true, prefs: this.automatch });
        return null;
      }
      case "automatch_stop":
        if (this.automatch) await this.send("automatch/cancel", { uuid: this.automatch.uuid });
        this.automatch = null;
        await this.hub.broadcast({ ev: "automatch", server: this.name, on: false });
        return null;
      case "rematch": {
        const gid = pyInt(gidRaw), g = this.games.get(gid);
        const me = this.meIn(gid);
        if (!g || g.phase !== "finished" || !me) throw new Error("Rematch is for a finished game you played");
        const opp = (g.players || {})[me === "black" ? "white" : "black"] || {};
        const tc = g.time_control || {};
        return this.act("create_seek", {
          size: g.width ?? 19, handicap: g.handicap ?? 0, komi: g.komi ?? undefined, rules: g.rules,
          ranked: Boolean(g.ranked), color: (g.handicap ?? 0) > 0 ? me : (me === "black" ? "white" : "black"),
          opponent: opp.username, opponent_id: opp.id, time_control: tc, name: `Rematch`,
        });
      }
      case "accept_score": {
        const g = this.games.get(pyInt(gidRaw)) || {};
        // strict_seki_mode as OGS has it for this game, or our accept may not match the opponent's
        await this.send("game/removed_stones/accept", { game_id: pyInt(gidRaw), stones: g.removed || "", strict_seki_mode: Boolean(g.strict_seki_mode) });
        // accepted these marks: the scoring panel says so until they change (OGS then wants another accept)
        this.ex(pyInt(gidRaw)).acceptedMarks = g.removed || "";
        if (this.games.has(pyInt(gidRaw))) await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(pyInt(gidRaw)) });
        return null;
      }
      case "reject_score":
        await this.send("game/removed_stones/reject", { game_id: pyInt(gidRaw) });
        return null;
      case "mark_dead": {
        // the whole group of the tapped stone, as the official client does (toggleSingleGroupRemoval)
        const g = this.games.get(pyInt(gidRaw)) || {};
        const x = need("x"), y = need("y"), pt = enc(x, y);
        const cur: string = g.removed || "";
        let isDead = false;
        for (let i = 0; i + 1 < cur.length; i += 2) if (cur.slice(i, i + 2) === pt) isDead = true;
        const grp = ogsGroup(ogsBoard(g), x, y).stones;
        const stones = grp.length ? grp.map(([a, b]) => enc(a, b)).join("") : pt;
        await this.send("game/removed_stones/set", { game_id: pyInt(gidRaw), removed: !isDead, stones });
        return null;
      }
      case "games":
        await this.refreshOverview();
        return this.overview;
      case "watchlist":
        return this.watchlist(m);
      case "seeks":
        return this.seeksMsg().seeks;
      case "bots":
        return this.botsMsg().bots;
      case "accept_seek": {
        if (!this.user) throw new Error("Sign in to OGS first");
        const cid = need("challenge_id");
        const direct = Boolean(m.direct) || this.invites.has(cid);
        const inv = this.invites.get(cid);
        this.hub.platform.log.info(`OGS accepting ${direct ? "direct challenge" : "open challenge"} ${cid}`);
        let r: Json;
        try { r = await this.rest("POST", direct ? `/api/v1/me/challenges/${cid}/accept` : `/api/v1/challenges/${cid}/accept`, {}); }
        catch (e) {
          this.hub.platform.log.info(`OGS accept ${cid}: ${errText(e)}`);
          if (!/does not exist|OGS said 404/i.test(errText(e))) throw e;
          // not under that id: if the same player's challenge is waiting under another id (a newer one replaced it,
          // or the notification carried a different id), accept that one
          const other = direct ? await this.waitingFrom((inv?.user || {}).id, cid) : null;
          if (other === null) {
            // the challenger withdrew it or OGS let it lapse: drop it so dead invites don't pile up
            this.invites.delete(cid);
            throw new Error("That invitation isn't open any more");
          }
          this.hub.platform.log.info(`OGS accepting challenge ${other} from the same player instead of ${cid}`);
          try { r = await this.rest("POST", `/api/v1/me/challenges/${other}/accept`, {}); }
          catch (e2) {
            this.hub.platform.log.info(`OGS accept ${other}: ${errText(e2)}`);
            this.invites.delete(cid);
            if (/does not exist|OGS said 404/i.test(errText(e2))) throw new Error("That invitation isn't open any more");
            throw e2;
          }
          this.invites.delete(other);
        }
        this.invites.delete(cid);
        this.deleteNotification(inv?.id);
        void this.refreshOverview(1000);
        return { game_id: (r || {}).game || (r || {}).game_id || null };
      }
      case "create_seek":
      case "challenge_bot": {
        if (!this.user) throw new Error("Sign in to OGS first");
        const body = challengeBody(m);
        const opp = String(m.opponent ?? "").trim();
        let path = op === "create_seek" ? "/api/v1/challenges" : `/api/v1/players/${need("bot_id")}/challenge`;
        if (op === "create_seek" && opp) {
          const pid = m.opponent_id ? pyInt(m.opponent_id) : await this.playerId(opp);
          if (this.user && pid === this.user.id) throw new Error("That's you");
          path = `/api/v1/players/${pid}/challenge`;
        }
        const r = await this.rest("POST", path, body);
        // OGS may send the game as an object with its id inside (the official ChallengeModal unwraps it the same way)
        const cid = isObj(r.challenge) ? r.challenge.id : r.challenge, g = isObj(r.game) ? r.game.id : r.game;
        this.hub.platform.log.info(`OGS created ${opp ? "direct " : op === "challenge_bot" ? "bot " : "open "}challenge ${cid ?? "?"} (game ${g ?? "?"}, ${body.game.time_control_parameters.speed}${this.jwt ? "" : ", no live-game token: OGS may drop it"})`);
        if (cid && path.includes("/players/")) {
          this.direct.add(cid);
          const bot = Object.values<Json>(this.bots || {}).find((b) => isObj(b) && String(b.id) === String(m.bot_id));
          if (g) this.sentTo.set(pyInt(g), { cid, who: opp || String(bot?.username ?? "") });
        }
        if (cid && body.game.time_control_parameters.speed !== "correspondence") this.waitForChallenge(cid, g);
        void this.refreshOverview(2000);
        return { challenge_id: cid ?? null, game_id: g ?? null };
      }
      case "cancel_seek": {
        // a direct challenge (to one player) is withdrawn under /me/challenges, an open one under /challenges
        // (as the official client does); if we don't know which (made before a restart), try the other on a 404
        const cid = need("challenge_id");
        this.dropKeepalive(cid);
        const direct = Boolean(m.direct) || this.direct.has(cid);
        const paths = [`/api/v1/me/challenges/${cid}`, `/api/v1/challenges/${cid}`];
        if (!direct) paths.reverse();
        try { await this.rest("DELETE", paths[0]); }
        catch (e) {
          if (!/OGS said 404/.test(errText(e))) throw e;
          await this.rest("DELETE", paths[1]);
        }
        this.direct.delete(cid);
        return null;
      }
      case "relogin":
        this.ws?.close();
        return null;
    }
    throw new Error(`unknown op ${op}`);
  }
}
