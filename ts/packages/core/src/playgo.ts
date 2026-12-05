/**
 * PlayGo (playgo.gg), experimental. Port of playgo.py.
 * REST: https://api2.playgo.gg/api/v2 (Authorization: Bearer <Cognito id token>)
 * Live: wss://ws.playgo.gg/ws?idToken=...  (or ?guestId=<uuid> to watch without an account)
 * Login: Amazon Cognito USER_SRP_AUTH (cognito.ts); tokens refreshed before they expire. PlayGo scores games itself.
 */
import { authenticate, refresh, type CognitoTokens } from "./cognito";
import { redact } from "./gamelog";
import type { Adapter, Hub } from "./hub";
import type { WebSocketConn } from "./platform";
import { HttpSession, parseJson } from "./session";
import { resultCode } from "./sgf";
import { Deferred, errText, floorDiv, isObj, pyInt, pyRound, pyStr, same, Signal, sleep, withTimeout, type Json } from "./util";

export const PLAYGO_API = "https://api2.playgo.gg/api/v2";
export const PLAYGO_WS = "wss://ws.playgo.gg/ws";
const HEADERS = { Origin: "https://www.playgo.gg", Referer: "https://www.playgo.gg/", "User-Agent": "Mozilla/5.0 ConnorGo" };
const POOL = { poolId: "us-east-1_OOZAsx4CY", clientId: "3hvi0sjoj4ub0447rgnmcgq24l", region: "us-east-1" };
const BOT_RANKS = [...Array.from({ length: 30 }, (_, i) => `${30 - i}k`), ...Array.from({ length: 9 }, (_, i) => `${i + 1}d`)];
const TIMES: Record<string, [number, number]> = { blitz: [60, 10], live_fast: [60, 10], live: [300, 20], correspondence: [300, 20] };

/** What a game against a person offers on the page (PlayGo allows undo and pausing only in games from a challenge). */
export const PLAYGO_CAPS = { undo: true, pause: true, cancel: true, force_count: true };

/** PlayGo's emotes (its web app's list). Everyone has the four free ones; the others are unlocked on PlayGo's
 *  Reward Track, some only with the paid pass, so ConnorGo offers only what's on the player's own emote wheel. */
export const PLAYGO_EMOTES = ["wave_sheep", "confused_bunny", "sad_bear", "cheer_shiba", "wave_kimono_girl", "wave_mermaid",
  "wave_reaper", "confused_jester", "confused_shadow", "confused_detective", "sad_dragon", "sad_robot", "sad_chick", "sad_hella",
  "sad_omega", "cheer_medusa", "cheer_empress", "cheer_cat"];
export const PLAYGO_FREE_EMOTES = ["wave_sheep", "confused_jester", "cheer_medusa", "sad_dragon"];
const EMOTE_KIND: Json = { wave: ["👋", "Wave"], confused: ["😕", "Confused"], sad: ["😢", "Sad"], cheer: ["🎉", "Cheer"] };
const EMOTE_COOLDOWN = 10;      // seconds between emotes (PlayGo's app)
const EMOTE_AFTER_END = 15;     // emotes still allowed this long after the game ends

/** "cheer_medusa" -> {id, icon: "🎉", label: "Cheer"} */
export function playgoEmote(id: string): Json {
  const [icon, label] = EMOTE_KIND[String(id).split("_")[0]] || ["💬", "Emote"];
  return { id, icon, label };
}

/** The emotes a player can send: their own wheel, or the four free ones when they haven't set one. */
export function playgoWheel(wheel: Json): string[] {
  const own = Array.isArray(wheel) ? wheel.filter((e: Json) => typeof e === "string" && PLAYGO_EMOTES.includes(e)) : [];
  return own.length ? [...new Set(own as string[])] : [...PLAYGO_FREE_EMOTES];
}
const ERRORS: Record<string, string> = {
  too_many_moves_to_abort: "it's too late to cancel this game — only before the first moves",
  game_not_found: "that game is gone", challenge_not_pending: "that challenge isn't open any more",
};
const errWords = (e: Json) => ERRORS[String(e)] ?? String(e).replace(/_/g, " ");

export const colorName = (c: Json): string | null => (({ 1: "black", 2: "white", black: "black", white: "white", B: "black", W: "white", BLACK: "black", WHITE: "white" } as Json)[c] ?? null);

/** PlayGo's own Elo -> rank conversion (from its web app): 100 Elo per stone, 3100+ is dan. */
export function playgoRank(elo: number): string {
  const n = Math.max(100, Math.min(3900, pyRound(elo)));
  return n >= 3100 ? `${Math.min(9, floorDiv(n - 3100, 100) + 1)}d` : `${Math.max(1, Math.min(30, 30 - floorDiv(n - 100, 100)))}k`;
}

/** The payload of a JWT (no signature check: PlayGo's servers do that). */
export function jwtClaims(tok: string): Json {
  try {
    let body = tok.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    body += "=".repeat((4 - (body.length % 4)) % 4);
    const bin = atob(body);
    const v = parseJson(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    return isObj(v) ? v : {};
  } catch {
    return {};
  }
}

const now = () => Date.now() / 1000;

export class PlayGo implements Adapter {
  readonly name = "playgo";
  readonly label = "PlayGo";
  session: HttpSession | null = null;
  ws: WebSocketConn | null = null;
  connected = false;
  user: Json = null;               // {id, username, rank?}
  idToken: string | null = null;
  tokens: CognitoTokens | null = null;
  tokenExp = 0;
  guest = crypto.randomUUID();
  error: string | null = null;
  games = new Map<string, Json>();   // gameId -> state from "joined" + updates
  watching = new Set<string>();
  waiters = new Map<string, Deferred<boolean>[]>();
  overview: Json[] = [];
  seeking: string | null = null;
  /** challenges to us (gameId -> PlayGo's challenge), and ours waiting for an answer (gameId -> {to, text}) */
  received = new Map<string, Json>();
  emoteWheel: string[] = [...PLAYGO_FREE_EMOTES];
  sentCh = new Map<string, Json>();
  /** Our games as PlayGo's lists give them (gameId -> {size, color, opponent, myTurn}), for a game whose "joined"
   *  hasn't come yet: its board size for connectToGame (PlayGo's client always sends the real one) and a Home line. */
  listed = new Map<string, Json>();
  /** What each list answered last (for the debug line: only written when it changes). */
  private listSeen = new Map<string, string>();
  private listsAt = 0;
  private seekAttempt = 0;
  private ownerId: Json = null;
  private openSeq = 0;
  private loginGen = 0;
  private kick = new Signal();
  private stopped = false;

  constructor(private hub: Hub) {}

  status(): Json {
    const st: Json = { label: this.label, connected: this.connected, user: this.user, error: this.error, signed_in: Boolean(this.user) };
    if (this.connected && !this.user)
      st.note = this.error ? this.error + " — watching as guest" : "watching as guest — save a PlayGo login to play";
    return st;
  }

  async start() { this.stopped = false; void this.run(); }
  async stop() { this.stopped = true; this.ws?.close(); this.kick.set(); }

  async relogin() {
    this.loginGen++;
    this.user = null; this.idToken = null; this.tokens = null;
    this.overview = [];
    this.ws?.close();
    this.kick.set();
  }

  // ---------- login ----------
  private async cognitoLogin(user: string, pw: string): Promise<CognitoTokens> {
    // Accounts made with "Sign in with Google" have no password: the person pastes the refresh token the PlayGo website
    // keeps in the browser (localStorage, key ending ".refreshToken"), and we renew from it.
    if (user === "refresh-token") return refresh(this.hub.platform.http, POOL, pw.trim());
    return authenticate(this.hub.platform.http, POOL, user, pw);
  }

  async login() {
    const gen = this.loginGen;
    const cred = await this.hub.loginFor(this.name);
    if (!cred) { this.user = null; this.idToken = null; this.error = null; return; }
    let tokens: CognitoTokens;
    try {
      tokens = await this.cognitoLogin(cred[0], cred[1]);
      if (gen !== this.loginGen) return;     // the login was changed while this one ran: don't publish the old account
    } catch (e) {
      if (gen !== this.loginGen) return;
      let msg = errText(e);
      if (msg.includes("NotAuthorized") || msg.includes("Incorrect")) msg = "wrong email/username or password (try the email you signed up with)";
      else if (msg.includes("UserNotFound")) msg = "no such PlayGo user";
      this.error = `PlayGo login failed: ${msg}`.slice(0, 200);
      this.user = null; this.idToken = null;
      this.hub.platform.log.warn(this.error);
      return;
    }
    this.tokens = tokens;
    this.idToken = tokens.IdToken;
    const cl = jwtClaims(this.idToken);
    this.tokenExp = cl.exp ?? now() + 3000;
    this.user = { id: cl.sub ?? null,
                  username: cl.preferred_username || cl["cognito:username"] || (cred[0] !== "refresh-token" ? cred[0] : "") };
    this.error = null;
    if (this.ownerId !== null && this.ownerId !== this.user.id) {
      // a different account: its games and search aren't ours any more (public watches stay)
      for (const [gid, g] of [...this.games]) if (g.color === 1 || g.color === 2) { this.games.delete(gid); this.watching.delete(gid); }
      this.overview = []; this.seeking = null;
    }
    this.ownerId = this.user.id;
    try {
      const me = await this.rest("GET", "/me");
      const u = (me || {}).me || (me || {}).user || me || {};
      this.emoteWheel = playgoWheel(u.emoteWheel);
      const nm = u.username || u.displayName;
      if (nm) this.user.username = nm;
      if (u.displayName) this.user.display = u.displayName;
      if (u.rank) this.user.rank = u.rank;
    } catch (e) {
      this.hub.platform.log.info(`PlayGo /me: ${errText(e)}`);
    }
    void this.loadChallenges().catch(() => {});
  }

  /** Challenges sent to us while we were away, and ours still waiting. */
  async loadChallenges() {
    const r = await this.rest("GET", "/challenges/received");
    for (const c of r.challenges || []) if (c.gameId && !this.received.has(c.gameId)) await this.onChallenge({ ...c, challengerColor: null });
    await this.loadSent();
  }

  /** Our challenges as PlayGo has them now (/challenges/sent, what its web client loads): one PlayGo no longer lists
   *  isn't open any more, whatever we last heard, and Play says so instead of waiting for it. */
  async loadSent() {
    const s = await this.rest("GET", "/challenges/sent");
    this.noteList("/challenges/sent", s);
    if (!Array.isArray(s.challenges)) return;
    const was = new Map(this.sentCh);
    this.sentCh.clear();
    for (const c of s.challenges) {
      if (!isObj(c) || !c.gameId) continue;
      const gid = String(c.gameId), old = was.get(gid);
      const to = c.targetDisplayName || c.toDisplayName || c.targetUsername || c.opponentDisplayName || c.displayName || old?.to || "someone";
      const at = typeof c.createdAt === "number" ? (c.createdAt > 1e12 ? c.createdAt / 1000 : c.createdAt) : old?.at ?? null;
      this.sentCh.set(gid, { to, at, text: this.challengeText(c, c.challengerColor), checked: now() });
    }
    for (const [gid, c] of was) if (!this.sentCh.has(gid) && !this.games.has(gid))
      await this.hub.broadcast({ ev: "notice", server: this.name, text: `PlayGo: your challenge to ${c.to} isn't open any more` });
    await this.hub.broadcast(this.seeksMsg());
  }

  challengeText(c: Json, myColour: Json): string {
    const ini = c.initialTime ?? 0;
    const tm = ini ? `${ini >= 60 ? floorDiv(ini, 60) + " min" : ini + "s"} +${c.increment ?? 0}s${c.perMoveTime ? " per move" : ""}` : "";
    const col = myColour === "black" || myColour === "white" ? `you play ${myColour}` : "colour by lot";
    const hc = c.handicap ? `${c.handicap} handicap stones` : `komi ${c.komi ?? 6.5}`;
    return [`${c.size}×${c.size}`, tm, col, hc].filter(Boolean).join(" · ");
  }

  /** A challenge to us: show it as an invitation (accept or decline). */
  async onChallenge(c: Json) {
    const mine = c.yourColor ?? (c.challengerColor === "black" ? "white" : c.challengerColor === "white" ? "black" : null);
    // (anywhere: a card at the top of Play whichever server is picked there, as PlayGo's own app shows it as a notice)
    const inv = { from: c.fromDisplayName || "someone", challenge_id: c.gameId, text: this.challengeText(c, mine), anywhere: true };
    this.received.set(c.gameId, inv);
    await this.hub.broadcast({ ev: "invite", server: this.name, ...inv });
    await this.hub.broadcast(this.seeksMsg());
  }

  /** PlayGo's public profile: Elo per board size, record per size. */
  async profile(): Promise<Json> {
    const name = this.user.username;
    const d = await this.rest("GET", `/users/${name}`);
    const out: Json = { username: d.username || name, extra: [], url: `https://www.playgo.gg/profile/${name}` };
    const rec = d.record || {};
    out.wins = Object.keys(rec).reduce((n, k) => n + ((rec[k] || {}).wins ?? 0), 0);
    out.losses = Object.keys(rec).reduce((n, k) => n + ((rec[k] || {}).losses ?? 0), 0);
    let best: [string, number] | null = null;
    const prov = (d.eloProvisional || []).map((x: Json) => String(x));
    for (const size of ["19", "13", "9"]) {
      const elo = d[`elo${size}`];
      if (elo === undefined || elo === null) continue;
      const r = rec[size] || {};
      out.extra.push([`${size}×${size}`, `${elo} Elo · ${playgoRank(elo)}${prov.includes(size) ? " (provisional)" : ""} · ${r.wins ?? 0}–${r.losses ?? 0}`]);
      best = best ?? [size, elo];
    }
    if (best) {
      out.rank = playgoRank(best[1]) + (best[0] === "19" ? "" : ` (${best[0]}×${best[0]})`);
      out.rating = `${best[1]} Elo`;
    }
    return out;
  }

  async refreshToken() {
    if (!this.tokens || now() < this.tokenExp - 300) return;
    try {
      if (!this.tokens.RefreshToken) throw new Error("no refresh token");
      this.tokens = await refresh(this.hub.platform.http, POOL, this.tokens.RefreshToken);
      this.idToken = this.tokens.IdToken;
      this.tokenExp = jwtClaims(this.idToken).exp ?? now() + 3000;
    } catch (e) {
      this.hub.platform.log.warn(`PlayGo token refresh failed: ${errText(e)}`);
      await this.login();
    }
  }

  async rest(method: string, path: string, body?: Json, auth = true): Promise<Json> {
    const headers: Record<string, string> = {};
    if (auth && this.idToken) {
      await this.refreshToken();
      if (!this.idToken) throw new Error("PlayGo: signed out — check the PlayGo login under Me → Manage logins");
      headers.Authorization = `Bearer ${this.idToken}`;
    }
    const s = this.session ?? new HttpSession(this.hub.platform.http, { ...HEADERS });
    const r = await s.request(method, PLAYGO_API + path, { json: body, headers });
    const txt = r.text;
    let data: Json = txt ? parseJson(txt) : {};
    if (data === undefined) data = { raw: txt.slice(0, 200) };
    if (r.status >= 400 || (isObj(data) && data.ok === false)) {
      const err = isObj(data) ? (data.error || data.message || data.raw || `HTTP ${r.status}`) : txt.slice(0, 200);
      throw new Error(`PlayGo: ${typeof err === "string" ? err : JSON.stringify(err)}`);
    }
    return data;
  }

  // ---------- connection ----------
  async run() {
    let backoff = 3;
    while (!this.stopped) {
      try {
        const gen = this.loginGen;
        // a reconnect with a token that still works doesn't sign in again (a short network drop used to mean a whole
        // Cognito sign-in, and each failed try doubled the wait — live test: PlayGo half-dead for minutes)
        if (this.idToken && this.user && this.signedGen === gen && now() < this.tokenExp - 300) await this.refreshToken();
        else {
          this.session = new HttpSession(this.hub.platform.http, { ...HEADERS });
          await this.login();
          this.signedGen = gen;
        }
        if (gen !== this.loginGen) continue;     // the login changed while signing in: sign in again with the new one
        const url = this.idToken ? `${PLAYGO_WS}?idToken=${this.idToken}` : `${PLAYGO_WS}?guestId=${this.guest}`;
        const ws = await this.hub.platform.ws.connect(url, { ...HEADERS });
        this.ws = ws;
        let queue: Promise<void> = Promise.resolve();
        const closed = new Promise<string>((resolve) => ws.onClose(resolve));
        ws.onMessage((text) => {
          queue = queue.then(async () => {
            const d = parseJson(text);
            if (!isObj(d)) return;
            try { await this.onMessage(d); } catch (e) { this.hub.platform.log.error("PlayGo message", e); }
          });
        });
        if (this.idToken) await this.send({ action: "authenticate", idToken: this.idToken });
        this.connected = true;
        backoff = 3;
        await this.hub.broadcast(this.hub.status());
        for (const gid of [...this.watching]) await this.connectGame(gid);
        if (this.user) void this.refreshOverview(0, true).catch(() => {});
        const pinger = setInterval(() => {
          this.send({ action: "ping" }).catch(() => {});
          if (this.user && now() > this.tokenExp - 300) void this.refreshToken();
        }, 30000);
        try { await closed; } finally { clearInterval(pinger); }
        await queue;
      } catch (e) {
        this.hub.platform.log.warn(`PlayGo connection: ${errText(e)}`);
        if (!this.error) this.error = `connection: ${errText(e)}`.slice(0, 200);
      }
      this.connected = false;
      this.ws = null;
      await this.hub.broadcast(this.hub.status());
      if (this.stopped) break;
      if (this.quick) { this.quick = false; backoff = 3; continue; }   // a socket we found dead: straight back
      this.kick.clear();
      if (await this.kick.wait(backoff * 1000)) backoff = 3;
      // with a game of ours going, never wait long between tries (its clock runs)
      else backoff = Math.min(backoff * 2, this.overview.length ? 10 : 120);
    }
  }

  /** set by revive(): reconnect without waiting */
  private quick = false;
  /** the login generation this session signed in with (a reconnect reuses a token that still works) */
  private signedGen = -1;
  /** how long an action waits for the connection to come back, and for PlayGo to show our move back */
  reconnectWaitMs = 12000;
  moveWaitMs = 8000;

  /** Connected (or back within the wait): an action needs the socket. */
  async waitConnected(ms = this.reconnectWaitMs): Promise<boolean> {
    if (this.connected && this.ws) return true;
    this.kick.set();                                      // reconnect now, not after the back-off
    const until = Date.now() + ms;
    while (Date.now() < until && !this.stopped) {
      if (this.connected && this.ws) return true;
      await sleep(50);
    }
    return Boolean(this.connected && this.ws);
  }

  /** The socket looks dead (our move never came back, PlayGo "lost" a live game): drop it, reconnect at once, and wait
   *  until the game is joined again on the new connection. True when that happened in time. */
  async revive(gid?: string): Promise<boolean> {
    const old = this.ws, t0 = now();
    this.hub.platform.log.warn(`PlayGo: the connection looks dead${gid ? ` (game ${gid})` : ""} — reconnecting`);
    if (gid) this.watching.add(gid);                      // (the new connection joins every watched game first thing)
    if (old) { this.quick = true; try { old.close(); } catch { /* gone */ } }
    else this.kick.set();
    const until = Date.now() + this.reconnectWaitMs;
    while (Date.now() < until && !this.stopped && !(this.ws && this.ws !== old && this.connected)) await sleep(50);
    if (!(this.ws && this.ws !== old && this.connected)) return false;
    if (!gid) return true;
    while (Date.now() < until && !this.stopped && !((this.games.get(gid)?._recv ?? 0) >= t0)) await sleep(50);
    return (this.games.get(gid)?._recv ?? 0) >= t0;
  }

  /** PlayGo shows our move back (or the game ends) within the wait. */
  private async moveTaken(gid: string, before: number, ms = this.moveWaitMs): Promise<boolean> {
    const until = Date.now() + ms;
    for (;;) {
      const g = this.games.get(gid);
      if (!g || (g.moves || []).length > before || g.gameEnded) return true;
      if (Date.now() >= until || this.stopped) return false;
      await sleep(Math.min(50, ms));
    }
  }

  async send(msg: Json) {
    if (msg.gameId) {
      const shown = { ...msg };
      delete shown.idToken;
      this.hub.gamelog.raw(this.name, msg.gameId, "out", { msg: shown });
    }
    if (!this.ws) throw new Error("PlayGo is not connected");
    this.ws.send(JSON.stringify(msg));
  }

  /** Our own game: its game log starts now (the frames and ops in it are what the Connection log shows). */
  logMine(gid: Json, why: string) {
    try { this.hub.gamelog.mark?.(this.name, String(gid), why); } catch (e) { this.hub.platform.log.error("PlayGo game log", e); }
  }

  async connectGame(gid: string) {
    const g = this.games.get(gid) || {};
    await this.send({ action: "subscribeToGames", gameIds: [gid] });
    await this.send({ action: "connectToGame", method: "game.connectToGame", gameId: gid, size: g.size ?? this.listed.get(gid)?.size ?? 19,
                      userId: (this.user || {}).id || this.guest });
  }

  // ---------- incoming ----------
  async onMessage(d: Json) {
    const ty = d.type, gid = d.gameId;
    // one of ours: logged from its first frame (the Connection log), not only once the page has shown it
    if (gid && ty === "joined" && this.myColor(d)) this.logMine(gid, "PlayGo sent our game");
    if (gid) this.hub.gamelog.raw(this.name, gid, "in", { msg: d });
    if (ty === "joined" && gid) {
      d._recv = now();
      const old = this.games.get(gid);
      if (old?._undoDeclined) d._undoDeclined = old._undoDeclined;      // our own notes, not in PlayGo's state
      for (const k of ["_endedAt", "_emoteAt", "_emoteOff", "_resigned", "_result"]) if (old && old[k] != null) d[k] = old[k];
      if (d.gameEnded && old && !old.gameEnded && d._endedAt == null) d._endedAt = now();   // ended while we watched (resign comes this way)
      this.games.set(gid, d);
      const ws = this.waiters.get(gid) || [];
      this.waiters.delete(gid);
      for (const f of ws) f.resolve(true);
      await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
      this.refreshOverviewSoon();
    } else if (ty === "move" && this.games.has(gid)) {
      const g = this.games.get(gid);
      const mv = { x: d.x ?? -1, y: d.y ?? -1, color: d.color ?? null };
      if (mv.x === -2) return;               // game-over marker
      const n = d.moveNumber;
      if (Number.isInteger(n) && n <= (g.moves || []).length) return;   // PlayGo sends each move twice
      (g.moves ??= []).push(mv);
      for (const k of ["blackTime", "whiteTime", "capturedBlackByWhite", "capturedWhiteByBlack", "lastMoveTime", "serverTime",
                       "forceCountAvailable", "forceCountColor"])
        if (k in d) g[k] = d[k];
      g._recv = now();
      g.turn = d.color === 1 ? 1 : 0;
      // can_cancel: otherwise the page keeps the game snapshot's value and offers cancelling all game
      await this.hub.broadcast({ ev: "move", server: this.name, game_id: gid, x: mv.x >= 0 ? mv.x : -1, y: mv.y >= 0 ? mv.y : -1,
                                 can_cancel: Boolean(this.peopleExtras(g).can_cancel) });
      await this.hub.broadcast({ ev: "clock", server: this.name, game_id: gid, clock: this.clock(gid) });
      if (d.gameEnded) { g.gameEnded = true; g._endedAt ??= now(); void this.reload(gid); }
      this.refreshOverviewSoon();
    } else if (ty === "turn" && this.games.has(gid)) {
      this.games.get(gid).turn = d.turn ?? null;
    } else if (ty === "turn" && !gid) {
      for (const g of this.games.values()) if (g._open) g.turn = d.turn ?? null;   // turn messages may come without an id
    } else if ((ty === "gameEnd" || ty === "gameOver") && this.games.has(gid)) {
      // (gameOver: what PlayGo's notifications use — reason, won, margin; the record then gives the exact result)
      await this.endGame(gid, d);
      if (ty === "gameOver" && !colorName(this.games.get(gid).winnerColor)) void this.fetchRecord(gid, true).catch(() => {});
    } else if (gid && d.gameEnded === true && this.games.has(gid) && !this.games.get(gid).gameEnded && ty !== "move") {
      // any other message saying the game is over (PlayGo's game page code isn't in the client we have to read)
      await this.endGame(gid, d);
      if (!colorName(this.games.get(gid).winnerColor)) void this.fetchRecord(gid, true).catch(() => {});
    } else if ((ty === "gamePaused" || ty === "gameResumed") && this.games.has(gid)) {
      const g = this.games.get(gid);
      g.isPaused = ty === "gamePaused";
      for (const k of ["blackTime", "whiteTime", "lastMoveTime", "serverTime"]) if (k in d) g[k] = d[k];
      g._recv = now();
      const was = g.pendingUndo;
      g.pendingUndo = ty === "gamePaused" ? (d.undoRequest ?? null) : null;
      // after a decline PlayGo ignores another request for 30 seconds (its own app waits that long)
      if (ty === "gameResumed" && was && d.undoOutcome === "declined") g._undoDeclined = { by: was.by, until: now() + 30 };
      if (ty === "gameResumed" && was && d.undoOutcome === "declined" && was.by === (this.user || {}).id)
        await this.hub.broadcast({ ev: "notice", server: this.name, text: "PlayGo: your opponent declined the undo" });
      await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
    } else if (ty === "emote" && gid) {
      const col = d.color === "black" || d.color === "white" ? d.color : null;
      if (col && typeof d.emoteId === "string" && d.emoteId)
        await this.hub.broadcast({ ev: "emote", server: this.name, game_id: gid, color: col, emote: playgoEmote(d.emoteId) });
    } else if (ty === "emoteMuteState" && this.games.has(gid)) {
      // a player who hides emotes stops both sides sending them (PlayGo's app does the same)
      this.games.get(gid)._emoteOff = Array.isArray(d.off) && d.off.length > 0;
      await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
    } else if (ty === "gameReverted" && gid) {
      const g = this.games.get(gid);
      if (g && Array.isArray(d.moves)) {
        // an undo was allowed: PlayGo sends the moves left
        g.moves = d.moves.map((m: Json) => ({ x: m.x ?? -1, y: m.y ?? -1, color: m.color ?? null }));
        g.pendingUndo = null; g._undoDeclined = null;
        for (const k of ["blackTime", "whiteTime", "lastMoveTime", "capturedBlackByWhite", "capturedWhiteByBlack"]) if (k in d) g[k] = d[k];
        g.turn = d.playerTurn ?? d.turn ?? g.turn;
        g._recv = now();
        await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
      } else void this.reload(gid);
    } else if (ty === "challengeReceived" && gid) {
      await this.onChallenge(d);
    } else if (ty === "challengeRevoked" && gid) {
      const inv = this.received.get(gid);
      this.received.delete(gid);
      await this.hub.broadcast({ ev: "invite_gone", server: this.name, challenge_id: gid });
      if (inv) await this.hub.broadcast({ ev: "notice", server: this.name, text: `PlayGo: ${inv.from} withdrew their challenge` });
      await this.hub.broadcast(this.seeksMsg());
    } else if ((ty === "challengeAccepted" || ty === "challengeDeclined") && gid) {
      const out = this.sentCh.get(gid);
      this.sentCh.delete(gid);
      const who = d.fromDisplayName || (out || {}).to || "Your opponent";
      if (ty === "challengeAccepted") {
        this.logMine(gid, "our challenge was accepted");
        this.watching.add(gid);
        await this.connectGame(gid);
        await this.hub.broadcast({ ev: "notice", server: this.name, text: `PlayGo: ${who} accepted — the game is on Home` });
        this.refreshOverviewSoon();
      } else await this.hub.broadcast({ ev: "notice", server: this.name, text: `PlayGo: ${who} declined your challenge` });
      await this.hub.broadcast(this.seeksMsg());
    } else if (ty === "matched" && gid) {
      this.seeking = null;
      this.seekAttempt++;
      await this.hub.broadcast(this.seeksMsg());
      this.logMine(gid, "automatch found a game");
      this.watching.add(gid);
      await this.connectGame(gid);
      await this.hub.broadcast({ ev: "notice", server: this.name, text: "PlayGo found you a game — it's on Home" });
      this.refreshOverviewSoon();
    } else if (ty === "error") {
      // "game not found" for a game of ours that's still going (live test, after a short network drop: "that game is
      // gone" while the game was live on playgo.gg): this connection lost the game's channel — reconnect and rejoin
      // instead of saying it's gone
      const raw = String(d.message || d.error || "");
      const live = (id: Json) => { const g = this.games.get(String(id)); return g && !g.gameEnded && this.myColor(g); };
      const ours = gid ? (live(gid) ? String(gid) : null) : ([...this.games.keys()].find((k) => live(k)) ?? null);
      if (/game_not_found|not.?found/i.test(raw) && ours) {
        this.hub.platform.log.warn(`PlayGo said ${raw} for our live game ${ours}: reconnecting`);
        void this.revive(ours).then((ok) => this.hub.broadcast({ ev: "notice", server: this.name,
          text: ok ? "PlayGo: reconnected to your game — try that again" : "PlayGo: reconnecting to your game…" })).catch(() => {});
        return;
      }
      const text = errWords(d.message || d.error);
      await this.hub.broadcast({ ev: "notice", server: this.name, text: "PlayGo: " + text });
      if (gid) await this.hub.broadcast({ ev: "gameerror", server: this.name, game_id: gid, error: text });
    }
  }

  async reload(gid: string) {
    await sleep(1000);
    try { await this.connectGame(gid); } catch { /* next reconnect does it */ }
  }

  // ---------- normalising ----------
  myColor(g: Json): string | null {
    if (g.color === 1 || g.color === 2) return colorName(g.color);
    if (this.user) {
      const pl = g.players || {};
      for (const col of ["black", "white"]) if (this.isMe((pl[col] || {}).username)) return col;
      const l = g.gameId != null ? this.listed.get(String(g.gameId)) : null;
      if (l?.color) return l.color;
    }
    return null;
  }

  /** Is this PlayGo name ours (the username or the display name, which PlayGo's game lists use)? */
  isMe(name: Json): boolean {
    if (!this.user || typeof name !== "string" || !name) return false;
    const n = name.toLowerCase();
    return [this.user.username, this.user.display].some((x) => typeof x === "string" && x.toLowerCase() === n);
  }

  clock(gid: string): Json {
    const g = this.games.get(gid);
    const turn = g.turn;
    let toMove: string | null = null;
    if (!g.gameEnded) {
      if (turn === 0 || turn === 1) toMove = turn === 0 ? "black" : "white";
      else {
        const mv = g.moves || [];
        toMove = mv.length ? (mv[mv.length - 1].color === 1 ? "white" : "black") : g.initialPlayerTurn === 1 ? "white" : "black";   // handicap: White first
      }
    }
    let elapsed = 0;
    if (g.serverTime && g.lastMoveTime) elapsed = Math.max(0, g.serverTime - g.lastMoveTime);
    elapsed += Math.max(0, now() - (g._recv ?? now()));
    return { to_move: toMove, black: { main: g.blackTime || 0, periods: 0, period_time: 0 },
             white: { main: g.whiteTime || 0, periods: 0, period_time: 0 },
             elapsed, last_move: toMove ? 1 : null, paused: Boolean(g.isPaused) };
  }

  norm(gid: string): Json {
    const g = this.games.get(gid);
    const size = g.size ?? 19;
    const pl = g.players || {};
    const p = (col: string) => {
      const u = pl[col] || {};
      const nm = u.username || (u.isBot ? "PlayGo bot " + (g.botRank || "") : null);
      return { id: nm, name: nm, rank: u.rank || (u.elo ? `Elo ${u.elo}` : "") };
    };
    const init: Json = { black: [], white: [] };
    for (const s of g.initialStones || []) {
      const c = isObj(s) ? colorName(s.color) : null;
      if (c && c in init) init[c].push([s.x ?? null, s.y ?? null]);
    }
    const moves = g.moves || [];
    const first = moves.length ? colorName(moves[0].color) : (init.black.length ? "white" : "black");
    const removed: Json[] = [];
    for (const r of g.autoscored_removed || []) {
      if (isObj(r)) removed.push([r.x ?? null, r.y ?? null]);
      else if (Array.isArray(r) && r.length >= 2) removed.push([r[0], r[1]]);
    }
    const winner = colorName(g.winnerColor) || (g.winner === "black" || g.winner === "white" ? g.winner : null);
    const sc = g.score;
    let outcome = g.winReason || "";
    if (typeof sc === "number" && ["territory", "score", ""].includes(outcome)) outcome = `${Math.abs(sc)} points`;
    else if (isObj(sc) && typeof sc.margin === "number" && ["territory", "score", ""].includes(outcome)) outcome = `${Math.abs(sc.margin)} points`;
    // no reason given (the record read back after our resign has only the winner): PlayGo's result line, or our resign
    if (!outcome && g.gameEnded && typeof g._result === "string") outcome = g._result;
    if (!outcome && g.gameEnded && g._resigned && winner && winner !== g._resigned) outcome = "resign";
    if (g.gameEnded) outcome = resultCode(winner, outcome);   // "W+Resign", "B+Time", "W+12.5", as KGS and IGS say it
    const ini = g.initialTime ?? 0;
    const tc = g.initialTime ? `${ini >= 60 ? floorDiv(ini, 60) : ini}${ini >= 60 ? "m" : "s"} +${pyStr(g.increment)}s` : "";
    const xy = (v: Json) => ((v ?? -1) >= 0 ? (v ?? -1) : -1);
    return {
      server: this.name, id: gid, name: null, width: size, height: size,
      black: p("black"), white: p("white"), initial: init, initial_player: first,
      handicap: g.handicap || 0, free_handicap: false, komi: g.komi ?? null, rules: "",
      moves: moves.map((m: Json) => [xy(m.x), xy(m.y)]),
      phase: g.gameEnded ? "finished" : "play", removed,
      outcome, winner, clock: this.clock(gid), speed: "live", time: tc,
      me: this.myColor(g), url: `https://www.playgo.gg/play/game/${gid}`, can_mark: false,
      ...this.peopleExtras(g),
    };
  }

  undoBlocked(g: Json): boolean {
    const dd = g._undoDeclined;
    return Boolean(dd && dd.by === (this.user || {}).id && now() < dd.until);
  }

  /** Undo, pausing, cancelling and force count, for games against a person. */
  peopleExtras(g: Json): Json {
    const me = this.myColor(g);
    const pl = g.players || {};
    if (!me || g.botRank || (pl.black || {}).isBot || (pl.white || {}).isBot) return {};
    const friend = Boolean(g.isFriendGame);
    // games from a challenge allow undo and pausing; the others (automatch) can be cancelled before both have moved
    const caps = { ...PLAYGO_CAPS, undo: friend && !this.undoBlocked(g), pause: friend, cancel: !friend };
    const pu = g.pendingUndo;
    let undo: Json = null;
    if (pu) {
      const mine = pu.by === (this.user || {}).id;
      undo = { role: mine ? me : (me === "black" ? "white" : "black"), by: mine ? (this.user || {}).username : (pl[me === "black" ? "white" : "black"] || {}).username, state: "asked" };
    }
    return { caps, undo, can_cancel: !g.gameEnded && (g.moves || []).length < 2, ...this.emoteInfo(g),
             force_count: !g.gameEnded && Boolean(g.forceCountAvailable) && (!g.forceCountColor || colorName(g.forceCountColor) === me) };
  }

  /** Emotes for a game against a person: what can be sent, and whether sending is open now. */
  emoteInfo(g: Json): Json {
    const open = !g._emoteOff && (!g.gameEnded || (g._endedAt != null && now() < g._endedAt + EMOTE_AFTER_END));
    const wait = Math.max(0, Math.ceil((g._emoteAt ?? 0) + EMOTE_COOLDOWN - now()));
    return { emotes: open ? this.emoteWheel.map(playgoEmote) : [], emote_wait: wait, emotes_off: Boolean(g._emoteOff) };
  }

  refreshOverviewSoon() {
    if (this.user) void this.refreshOverview(1000).catch(() => {});
  }

  /** After our resign PlayGo may not send this connection the game's end (live test: the website showed W+Res at
   *  once, ConnorGo kept "Your move"): read the game back from PlayGo, then ask for it again on the socket. */
  resignChecks = [2000, 4000, 8000];
  /** at the second check, reconnect and resign again (off in tests that step the checks without a server) */
  resignRevive = true;
  /** the wait between those checks (tests step through it themselves) */
  pause: (ms: number) => Promise<unknown> = sleep;
  async afterResign(gid: string) {
    for (const [i, ms] of this.resignChecks.entries()) {
      await this.pause(ms);
      if ((this.games.get(gid) || {}).gameEnded) return;
      if (await this.fetchRecord(gid).catch(() => false)) return;
      if (i === 0) try { await this.connectGame(gid); } catch { /* not connected: the next check reads it */ }
      // still not over: our resign may have gone into a dead socket (a short network drop) — reconnect, rejoin, resign again
      if (i === 1 && this.resignRevive && await this.revive(gid) && !(this.games.get(gid) || {}).gameEnded)
        try { await this.send({ action: "resign", gameId: gid }); } catch { /* the last check reads the record */ }
    }
  }

  /** PlayGo's own record of a game (GET /games/<id>: gameEnded, winner, winnerColor, winReason, score): if it's over
   *  there, it's over here, with that result. True when the game is (now) over. */
  async fetchRecord(gid: string, again = false): Promise<boolean> {
    const g = this.games.get(gid);
    if (!g) return false;
    if (g.gameEnded && !again) return true;
    const d = await this.rest("GET", `/games/${encodeURIComponent(gid)}`);
    this.hub.gamelog.raw(this.name, gid, "in", { rest: `/games/${gid}`, msg: d });
    const r = isObj(d.game) ? d.game : d;
    if (!isObj(r) || !r.gameEnded) return false;
    await this.endGame(gid, r);
    return true;
  }

  /** The game is over (PlayGo's gameEnd, gameOver, or its record): its result into our state, and everyone told. */
  async endGame(gid: string, d: Json) {
    const g = this.games.get(gid);
    if (!g) return;
    for (const k of ["winner", "winnerColor", "winReason", "score", "autoscored_removed", "blackTime", "whiteTime"])
      if (d[k] !== undefined && d[k] !== null) g[k] = d[k];
    if (!g.winReason && typeof d.reason === "string") g.winReason = d.reason;
    if (typeof d.result === "string" && /^[BW]\+/i.test(d.result)) g._result = d.result;
    if (g.score === undefined && typeof d.margin === "number") g.score = d.margin;
    // a winner given as a player's name or id, or "you won" (gameOver): which colour that is
    if (!colorName(g.winnerColor)) {
      const pl = g.players || {};
      const col = ["black", "white"].find((c) => d.winner != null && d.winner !== "" &&
        [pl[c]?.username, pl[c]?.userId, pl[c]?.id, pl[c]?.displayName].includes(d.winner));
      const me = this.myColor(g);
      if (col) g.winnerColor = col;
      else if (typeof d.won === "boolean" && me) g.winnerColor = d.won ? me : (me === "black" ? "white" : "black");
    }
    if (!g.gameEnded) g._endedAt = now();
    g.gameEnded = true;
    await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
    this.refreshOverviewSoon();
  }

  /** One line in ConnorGo's log with what a PlayGo list answered (when it changed): what Home was built from. */
  private noteList(path: string, answer: Json) {
    const text = JSON.stringify(redact(answer)).slice(0, 1500);
    if (this.listSeen.get(path) === text) return;
    this.listSeen.set(path, text);
    this.hub.platform.log.info(`PlayGo ${path} → ${text}`);
  }

  /** "full": also the player's game list and our sent challenges (Refresh on Home, a new connection, at most once a
   *  minute otherwise: refreshOverviewSoon runs after every move). */
  async refreshOverview(delayMs = 0, full = false) {
    if (delayMs) await sleep(delayMs);
    if (!this.user) return;
    const ids = new Set<string>();
    try {
      const d = await this.rest("GET", "/me/active-game");
      this.noteList("/me/active-game", d);
      const gid = d.gameId || (d.game || {}).gameId;
      if (gid) ids.add(gid);
    } catch (e) { this.hub.platform.log.info(`PlayGo me/active-game: ${errText(e)}`); }
    // what PlayGo's own web client loads (2026-12 build): games where the opponent has moved, so ours to play,
    // including games from a challenge (they last until played) ...
    const ourMove = new Set<string>();
    try {
      const d = await this.rest("GET", "/me/correspondence-games");
      this.noteList("/me/correspondence-games", d);
      for (const it of Array.isArray(d.games) ? d.games : []) if (isObj(it) && it.gameId) {
        const gid = String(it.gameId);
        ids.add(gid); ourMove.add(gid);
        if (typeof it.size === "number") this.listed.set(gid, { ...this.listed.get(gid), size: it.size, opponent: it.fromDisplayName ?? this.listed.get(gid)?.opponent });
      }
    } catch (e) { this.hub.platform.log.info(`PlayGo me/correspondence-games: ${errText(e)}`); }
    // ... and the player's own game list, unfinished games first (the app's "Currently Playing", whoever is to move)
    const doLists = full || now() - this.listsAt > 60;
    if (doLists) {
      this.listsAt = now();
      const name = this.user.display || this.user.username;
      if (name) try {
        const d = await this.rest("GET", `/users/${encodeURIComponent(name)}/games?limit=50`);
        this.noteList("/users/<you>/games", Array.isArray(d.games)
          ? d.games.map((g: Json) => isObj(g) ? { gameId: g.gameId, size: g.size, black: g.playerBlackName, white: g.playerWhiteName, gameEnded: g.gameEnded, moves: Array.isArray(g.moves) ? g.moves.length : g.moveCount } : g)
          : d);
        if (Array.isArray(d.games)) for (const l of this.listed.values()) l.active = false;
        for (const it of Array.isArray(d.games) ? d.games : []) {
          if (!isObj(it) || !it.gameId) continue;
          if (it.gameEnded) {
            // over on PlayGo but not here (an end we never got): read its result
            const had = this.games.get(String(it.gameId));
            if (had && !had.gameEnded) await this.fetchRecord(String(it.gameId)).catch(() => false);
            continue;
          }
          const color = this.isMe(it.playerBlackName) ? "black" : this.isMe(it.playerWhiteName) ? "white" : null;
          if (!color) continue;
          const gid = String(it.gameId);
          ids.add(gid);
          this.listed.set(gid, { ...this.listed.get(gid), active: true, color, size: typeof it.size === "number" ? it.size : this.listed.get(gid)?.size,
                                 opponent: color === "black" ? it.playerWhiteName : it.playerBlackName });
        }
      } catch (e) { this.hub.platform.log.info(`PlayGo users/games: ${errText(e)}`); }
    }
    // ... and our challenges accepted while we were away (not marked seen: that's the PlayGo app's own notice)
    try {
      const d = await this.rest("GET", "/challenges/accepted");
      let was = false;
      for (const it of Array.isArray(d.challenges) ? d.challenges : []) if (isObj(it) && it.gameId) {
        ids.add(String(it.gameId));
        was = this.sentCh.delete(String(it.gameId)) || was;
      }
      if (was) await this.hub.broadcast(this.seeksMsg());
    } catch (e) { this.hub.platform.log.info(`PlayGo challenges/accepted: ${errText(e)}`); }
    // (after the accepted ones: one accepted is gone from the sent list too, and isn't "not open any more")
    if (doLists) try { await this.loadSent(); } catch (e) { this.hub.platform.log.info(`PlayGo challenges/sent: ${errText(e)}`); }
    for (const gid of ids) {
      this.logMine(gid, "in PlayGo's list of our games");
      if (!this.games.has(gid)) {
        this.watching.add(gid);
        try { await this.connectGame(gid); } catch { /* reconnect will */ }
      }
    }
    const all = new Set(ids);
    for (const [k, l] of this.listed) if (l.active) all.add(k);
    for (const [k, g] of this.games) if (this.myColor(g) && !g.gameEnded) all.add(k);
    const games: Json[] = [];
    for (const gid of all) {
      const g = this.games.get(gid);
      const l = this.listed.get(gid);
      if (!g && l && (l.active || ourMove.has(gid))) {
        // PlayGo hasn't sent the game itself yet: a line from its lists, so the game is on Home anyway
        games.push({ server: this.name, id: gid, size: l.size ? `${l.size}x${l.size}` : "", opponent: l.opponent ?? null, opponent_rank: "",
                     color: l.color ?? null, my_turn: ourMove.has(gid), phase: "play", speed: "live", moves: null });
        continue;
      }
      if (!g || g.gameEnded) continue;
      const n = this.norm(gid);
      const me = n.me;
      if (!me) continue;
      const opp = n[me === "black" ? "white" : "black"];
      games.push({ server: this.name, id: gid, size: `${n.width}x${n.width}`, opponent: opp.name, opponent_rank: opp.rank,
                   color: me, my_turn: n.clock.to_move === me, phase: "play", speed: "live", moves: n.moves.length });
    }
    if (!same(games, this.overview)) {
      this.overview = games;
      await this.hub.broadcast({ ev: "games", server: this.name, games });
    }
  }

  seeksMsg(): Json {
    const out: Json[] = [];
    for (const [gid, c] of this.sentCh) {
      // how long it has waited, from PlayGo's own list (it keeps a challenge open until it's answered or withdrawn)
      const age = c.at ? Math.max(0, now() - c.at) : null;
      const ago = age === null ? "" : age < 3600 ? `${Math.max(1, Math.round(age / 60))} min` : age < 172800 ? `${Math.round(age / 3600)} h` : `${Math.round(age / 86400)} days`;
      out.push({ id: `ch:${gid}`, user: `Waiting for ${c.to} to answer…`, rank: "", size: c.text, width: null, ranked: false,
                 handicap: 0, rules: "", speed: "live", time: c.checked ? (ago ? `challenge sent ${ago} ago — still open on PlayGo` : "challenge sent — still open on PlayGo") : "challenge sent",
                 mine: true, name: "" });
    }
    if (this.seeking)
      out.push({ id: "seek", user: "Searching for an opponent…", rank: "", size: this.seeking, width: null, ranked: true,
                 handicap: 0, rules: "", speed: "live", time: "automatch", mine: true, name: "" });
    return { ev: "seeks", server: this.name, seeks: out };
  }

  botsMsg(): Json {
    return { ev: "bots", server: this.name,
             bots: BOT_RANKS.map((r, i) => ({ id: r, name: `PlayGo AI ${r}`, rank: r, sizes: [9, 13, 19], ranking: i })).reverse() };
  }

  // ---------- actions ----------
  async act(op: string, m: Json): Promise<Json> {
    // not connected (a dropped network): reconnect now and wait a little, rather than failing an action at once
    if (!this.connected && op !== "watchlist" && !(await this.waitConnected()))
      throw new Error(this.error && !/^connection:/.test(this.error) ? this.error : "PlayGo is reconnecting — try again in a moment");
    if (["move", "pass", "resign", "challenge_bot", "create_seek", "cancel_seek", "accept_score", "accept_seek", "decline_invite",
         "undo_request", "undo_accept", "undo_decline", "pause", "resume", "cancel_game", "force_count", "emote"].includes(op) && !this.user)
      throw new Error("Save a PlayGo login first (Me → Manage logins)");
    switch (op) {
      case "open": {
        const gid = String(m.game_id);
        const wasWatching = this.watching.has(gid);
        this.watching.add(gid);
        const seq = ++this.openSeq;
        const fut = new Deferred<boolean>();
        if (!this.waiters.has(gid)) this.waiters.set(gid, []);
        this.waiters.get(gid)!.push(fut);
        try {
          await this.connectGame(gid);
          await withTimeout(fut.promise, 12000, "PlayGo didn't send the game");
        } catch (e) {
          if (!wasWatching && !this.games.has(gid)) this.watching.delete(gid);   // nothing else wanted it
          throw e;
        } finally {
          const l = this.waiters.get(gid);
          if (l && l.includes(fut)) l.splice(l.indexOf(fut), 1);
        }
        if (seq === this.openSeq) {          // only the game opened last gets turn messages without an id
          for (const g of this.games.values()) delete g._open;
          this.games.get(gid)._open = true;
        }
        return this.norm(gid);
      }
      case "close": {
        const gid = String(m.game_id);
        const g = this.games.get(gid);
        if (g && !(this.myColor(g) && !g.gameEnded)) {
          this.watching.delete(gid);
          try { await this.send({ action: "unsubscribeFromGames", gameIds: [gid] }); } catch { /* gone anyway */ }
        }
        return null;
      }
      case "move": case "pass": {
        const gid = String(m.game_id);
        const g = this.games.get(gid) || {};
        const me = this.myColor(g);
        const [x, y] = op === "move" ? [pyInt(m.x), pyInt(m.y)] : [-1, -1];
        const play = () => {
          const gg = this.games.get(gid) || g;
          return this.send({ action: "playMove", method: "game.playMove", gameId: gid, x, y, color: me === "black" ? 1 : 2,
                             userId: this.user.id, idToken: this.idToken, moveSubmittedAt: Date.now(),
                             clientElapsed: Math.trunc(Math.max(0, now() - (gg._recv ?? now())) * 1000) });
        };
        const before = (g.moves || []).length;
        await play();
        if (!this.moveWaitMs || await this.moveTaken(gid, before)) return null;
        // PlayGo didn't show the move back: the socket is likely dead with no close (a short network drop). Reconnect,
        // rejoin the game, and if the move still isn't there and it's still our turn, send it once more
        if (await this.revive(gid)) {
          const g2 = this.games.get(gid) || {};
          if ((g2.moves || []).length > before || g2.gameEnded) return null;
          if (this.norm(gid).clock.to_move === me) { await play(); if (await this.moveTaken(gid, before)) return null; }
        }
        throw new Error("PlayGo didn't take the move — try again");
      }
      case "resign": {
        const gid = String(m.game_id);
        const rg = this.games.get(gid);
        await this.send({ action: "resign", gameId: gid });
        if (rg) rg._resigned = this.myColor(rg);             // so the end reads "W+Resign" when PlayGo gives no reason
        void this.afterResign(gid).catch(() => {});
        return null;
      }
      case "mark_dead": case "accept_score": case "reject_score":
        throw new Error("PlayGo scores games automatically");
      case "games":
        await this.refreshOverview(0, true);
        return this.overview;
      case "seeks":
        return this.seeksMsg().seeks;
      case "bots":
        return this.botsMsg().bots;
      case "challenge_bot": {
        const rank = String(m.bot_id || "10k");
        let color = m.color ?? "automatic";
        if (color !== "black" && color !== "white") color = Math.trunc(now()) % 2 ? "black" : "white";
        const size = pyInt(m.size, 19);
        const d = await this.rest("POST", "/games/create-bot", { size, botRank: rank, playerColor: color, komi: size >= 13 ? 6.5 : 5.5 });
        const gid = d.gameId ?? null;
        if (gid) {
          this.logMine(gid, "game with PlayGo's AI");
          this.watching.add(gid);
          try { await this.connectGame(gid); } catch (e) {
            this.hub.platform.log.info(`PlayGo: created ${gid} but couldn't subscribe yet: ${errText(e)}`);
          }
          this.refreshOverviewSoon();
        }
        return { game_id: gid };
      }
      case "undo_request": {
        const gid = String(m.game_id);
        const g = this.games.get(gid) || {};
        const me = this.myColor(g);
        if (!g.isFriendGame) throw new Error("PlayGo allows undo only in games from a challenge");
        if (g.pendingUndo) throw new Error("There's already an undo request open");
        if (this.undoBlocked(g)) throw new Error(`Your opponent declined — PlayGo lets you ask again in ${Math.ceil(g._undoDeclined.until - now())} s`);
        const mv = g.moves || [], c = me === "black" ? 1 : 2;
        // like PlayGo's own button: back to before your last move (it must be one of the last two)
        let target = -1;
        for (let i = mv.length - 1; i >= 0 && i >= mv.length - 2; i--) if (mv[i].color === c) { target = i; break; }
        if (target < 0) throw new Error("You have no move to take back");
        await this.send({ action: "requestUndo", gameId: gid, targetMoveNumber: target });
        return null;
      }
      case "undo_accept": case "undo_decline": {
        const gid = String(m.game_id);
        const ug = this.games.get(gid) || {};
        if (!ug.pendingUndo) throw new Error("No undo request to answer");
        await this.send({ action: "respondUndo", gameId: gid, accept: op === "undo_accept" });
        // answered: over here at once (PlayGo's gameResumed / gameReverted follow and agree)
        ug.pendingUndo = null;
        if (this.games.has(gid)) await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
        return null;
      }
      case "pause": case "resume":
        await this.send({ action: op === "pause" ? "pauseGame" : "resumeGame", gameId: String(m.game_id) });
        return null;
      case "cancel_game":
        await this.send({ action: "abort", gameId: String(m.game_id) });
        return null;
      case "emote": {
        const gid = String(m.game_id), g = this.games.get(gid);
        if (!g || !this.myColor(g)) throw new Error("You can only send emotes in your own games");
        const info = this.emoteInfo(g);
        if (info.emotes_off) throw new Error("Emotes are turned off in this game");
        if (!info.emotes.length) throw new Error("The game is over");
        if (!this.emoteWheel.includes(String(m.emote))) throw new Error("That emote isn't on your PlayGo emote wheel");
        if (info.emote_wait > 0) throw new Error(`PlayGo allows one emote every ${EMOTE_COOLDOWN} s — wait ${info.emote_wait} s`);
        g._emoteAt = now();
        await this.send({ action: "emote", gameId: gid, emoteId: String(m.emote) });
        return null;
      }
      case "force_count":
        await this.send({ action: "forceCount", gameId: String(m.game_id) });
        return null;
      case "decline_invite": {
        const gid = String(m.challenge_id);
        this.received.delete(gid);
        try { await this.rest("POST", "/challenges/decline", { gameId: gid }); }
        catch (e) { if (!/not_found|not_pending/.test(errText(e))) throw e; }
        await this.hub.broadcast(this.seeksMsg());
        return null;
      }
      case "create_seek": {
        if (m.opponent) return this.invite(String(m.opponent).trim(), m);
        const size = pyInt(m.size, 19);
        const [ini, inc] = TIMES[m.time ?? "live"] || TIMES.live;
        const attempt = ++this.seekAttempt;
        const d = await this.rest("POST", "/matchmaking/join", { rank: (this.user || {}).rank || "10k", size, initialTime: ini, increment: inc });
        if (this.seekAttempt !== attempt) return { status: "matched" };   // PlayGo already found a game meanwhile
        this.seeking = `${size}×${size}, ${floorDiv(ini, 60) || ini}${ini >= 60 ? "m" : "s"} +${inc}s`;
        await this.hub.broadcast(this.seeksMsg());
        return { status: d.status ?? null };
      }
      case "cancel_seek":
        if (String(m.challenge_id ?? "").startsWith("ch:")) {
          const gid = String(m.challenge_id).slice(3);
          await this.rest("POST", "/challenges/revoke", { gameId: gid });
          this.sentCh.delete(gid);
          await this.hub.broadcast(this.seeksMsg());
          return null;
        }
        await this.rest("POST", "/matchmaking/cancel", {});   // on failure the search stays visible to retry
        this.seeking = null;
        await this.hub.broadcast(this.seeksMsg());
        return null;
      case "accept_seek": {
        const gid = String(m.challenge_id ?? "");
        if (!this.received.has(gid)) throw new Error("That challenge isn't open any more");
        this.received.delete(gid);
        await this.hub.broadcast(this.seeksMsg());
        let d: Json;
        try { d = await this.rest("POST", "/challenges/accept", { gameId: gid }); }
        catch (e) { throw new Error(errWords(errText(e).replace(/^PlayGo: /, ""))); }
        const game = d.gameId || gid;
        this.logMine(game, "we accepted a challenge");
        this.watching.add(game);
        await this.connectGame(game);
        this.refreshOverviewSoon();
        return { game_id: game };
      }
      case "watchlist":
        return this.watchlist(m);
    }
    throw new Error(`${op} isn't available on PlayGo`);
  }

  /** Challenge a player by their PlayGo name. */
  async invite(name: string, m: Json): Promise<Json> {
    if (!name) throw new Error("Enter their PlayGo name");
    const r = await this.rest("GET", `/users/search?q=${encodeURIComponent(name)}&limit=10`);
    const users: Json[] = r.users || [];
    const u = users.find((x) => String(x.displayName).toLowerCase() === name.toLowerCase());
    if (!u) throw new Error(users.length ? `No PlayGo player called ${name} (did you mean ${users.slice(0, 3).map((x) => x.displayName).join(", ")}?)` : `No PlayGo player called ${name}`);
    if (u.userId === (this.user || {}).id) throw new Error("That's you");
    const size = pyInt(m.size, 19);
    const ini = m.main_time != null ? pyInt(m.main_time) : (TIMES[m.time ?? "live"] || TIMES.live)[0];
    const inc = m.increment != null ? pyInt(m.increment) : (TIMES[m.time ?? "live"] || TIMES.live)[1];
    let color = m.color ?? "automatic";
    if (color !== "black" && color !== "white") color = Math.trunc(now()) % 2 ? "black" : "white";
    const hc = pyInt(m.handicap, 0);
    const body: Json = { targetUserId: u.userId, size, initialTime: ini, increment: inc, challengerColor: color,
                         handicap: hc > 1 ? hc : 0, komi: m.komi != null ? Number(m.komi) : hc > 1 ? 0.5 : 6.5 };
    const d = await this.rest("POST", "/challenges/send", body);
    if (d.gameId) this.sentCh.set(d.gameId, { to: u.displayName, text: this.challengeText(body, color) });
    await this.hub.broadcast(this.seeksMsg());
    return { status: "sent", challenge_id: d.gameId ?? null };
  }

  async watchlist(m: Json): Promise<Json> {
    if (pyInt(m.from, 0) > 0) return { total: 0, games: [] };
    let raw: Json[] = [];
    for (let page = 1; page <= 6; page++) {
      const d = await this.rest("GET", `/spectate?page=${page}`, undefined, false);
      raw = raw.concat(d.games || []);
      if (page >= (d.totalPages || 1)) break;
    }
    const out: (Json & { _e: number })[] = [];
    const size = String(m.size ?? "all");
    for (const g of raw) {
      const sz = `${g.size}x${g.size}`;
      if (size === "other") { if ([9, 13, 19].includes(g.size)) continue; }
      else if (size !== "all" && sz !== size) continue;
      const be = g.playerBlackElo || 0, we = g.playerWhiteElo || 0;
      const ini = g.initialTime || 0;
      out.push({ id: g.gameId, size: sz, moves: (g.moves || []).length, _e: Math.max(be, we),
                 black: { name: g.playerBlackName ?? null, rank: be ? `Elo ${be}` : "" },
                 white: { name: g.playerWhiteName ?? null, rank: we ? `Elo ${we}` : "" },
                 bot: false, ranked: true, handicap: 0,
                 stage: ini ? (ini >= 60 ? `${floorDiv(ini, 60)}m +${pyStr(g.increment)}s` : `${ini}s +${pyStr(g.increment)}s`) : "" });
    }
    out.sort((a, b) => b._e - a._e);
    for (const x of out) delete (x as Json)._e;
    return { total: out.length, games: out };
  }
}
