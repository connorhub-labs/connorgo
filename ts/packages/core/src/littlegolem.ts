/**
 * Little Golem (littlegolem.net), experimental: turn-based Go (9×9, 13×13, 19×19) with an account. Games come from
 * invitations: invite a player by name, accept or decline invitations sent to you, then move at your own pace
 * (Little Golem gives each move days, not minutes).
 *
 * The JSON API its own app uses (app/main.dart.js), at https://api.littlegolem.net, with "Authorization: Bearer <token>":
 *   POST /admin/loginPassword {email, password}   -> {token, player: {plid, real_name}, …}   (an email address only since
 *        late 2026: a login name answers 400 invalid_format;
 *        now and then it answers 500, so sign-in is tried again after a pause)
 *   GET  /games/mygames                            -> {onmove: [game], waiting: [game], recent: [game]}
 *   GET  /games/gamedetail/<gid>                   -> game: {gid, gtid "go19", variant "GO9"|"GO13"|"DEFAULT", players
 *        [{player: {plid, real_name}, rating}] (Black first), status (0 playing, 2 finished), results [black, white]
 *        (2 won, 0 lost, 1 draw), onmove (plid), expire_time (ms: the deadline for the move), moves [{nmove, plid,
 *        jmove, dmove}] }. moves[0] is the setup: jmove "<komi>|…".
 *   POST /games/sendmove {gameid, jmove, nmove}    nmove = how many entries moves has (the setup included); a stale count
 *        answers 409. jmove: two letters, column then row counted from the BOTTOM ("cc" is C3), "pass", "resign".
 *        After two passes Little Golem counts the game itself (area count, every stone on the board alive) within a
 *        couple of minutes, so dead stones have to be captured before passing.
 *   POST /games/message {gameid, message}          game chat (sending)
 *   GET  /invitations                              -> [{id, from: {plid, real_name}, to: {…}, gtype, variant, first_player,
 *        message, rated, created_at}] sent and received
 *   POST /invitations {player (plid), gtype "go19", variant, first_player (1 = the inviter, 2 = the invited), rated,
 *        random_setup, message}                    -> the invitation
 *   POST /invitations/<id>/response {accept}       -> {game_id} (the invited player only; there is no withdrawing)
 *   POST /players/search {name}                    -> [{plid, real_name}]
 *   GET  /gameexport/<gid>                         the SGF, once a game has finished
 *
 * The website, for what the app's API lacks: POST https://www.littlegolem.net/web/session {"action":"login"} with the same
 * bearer token gives the website's cookie (lg_web) on a plain 200. Then GET /web/game-chat?id=<gid> is the game chat as
 * HTML (<article data-message-id data-incoming> with the author's link and the text; author 2 is Little Golem itself,
 * which posts the count: "white won by 0.5 points"), and POST /web/invitations id=<id>&action=cancel withdraws an
 * invitation (the website checks Origin).
 * The Waiting Room ("Daily offers" on /web/lobby?tab=daily) is the website's JSON API, with the same cookie (recorded
 * 2026-12-11 with a test account):
 *   GET  /web/api/daily/lobby      -> {player, rows: [offer]}                       (see lgLobby)
 *   POST /web/api/daily/register   {game, variant, register: true, games, ratingRange, rated} -> 204   post an offer
 *   POST /web/api/daily/register   {game, variant, register: false, offerId}                  -> 204   withdraw ours
 *        (409 "Reload the lobby and cancel the specific offer." when it can't tell which)
 *   POST /web/api/daily/accept     {game, variant, offerId}                                   -> {id: <game>}
 *   401 = the cookie lapsed; 404 = the service is off. Daily offers have no time setting of their own.
 */
import type { Adapter, Hub } from "./hub";
import { HttpSession, parseJson } from "./session";
import { resultCode } from "./sgf";
import { errText, isObj, playerIdArg, pyInt, sleep, stripTags, unescapeHtml, type Json } from "./util";

export const LG_API = "https://api.littlegolem.net";
export const LG_WEB = "https://www.littlegolem.net";
const POLL_MS = 60_000;
const LIMIT_BACKOFF_MIN = [5, 10, 20];   // minutes to wait after each "too many requests" in a row
/** Little Golem's Go variants Gobana plays: square boards with ordinary rules. */
export const LG_VARIANTS: Record<string, number> = { GO9: 9, GO13: 13, DEFAULT: 19 };
const SIZE_VARIANT: Record<number, string> = { 9: "GO9", 13: "GO13", 19: "DEFAULT" };

// i18n: the game view's status line while Little Golem counts a game both players passed in
const LG_SCORING = "Both passed — Little Golem is scoring the game";

/** The login reply's `vacation` (days of vacation left) as a whole number, or null when it isn't one. */
function vacationDays(v: Json): number | null {
  const n = Number(v);
  return v !== null && v !== undefined && v !== "" && Number.isInteger(n) && n >= 0 ? n : null;
}

/** "cc" on a 9×9 board -> [2, 6] (Gobana counts rows from the top); "pass" -> [-1, -1]; anything else null. */
export function lgPoint(jmove: string, size: number): number[] | null {
  if (jmove === "pass") return [-1, -1];
  if (!/^[a-z]{2}$/.test(jmove)) return null;
  const x = jmove.charCodeAt(0) - 97, yb = jmove.charCodeAt(1) - 97;
  if (x >= size || yb >= size) return null;
  return [x, size - 1 - yb];
}

/** `name="value"` from one opening tag, or null. */
function tagAttr(tag: string, name: string): string | null {
  const k = ` ${name}="`, i = tag.indexOf(k);
  if (i < 0) return null;
  const j = tag.indexOf("\"", i + k.length);
  return j < 0 ? null : tag.slice(i + k.length, j);
}

/** The text between `open` and the next `close`, or "". */
function between(s: string, open: string, close: string): string {
  const i = s.indexOf(open);
  if (i < 0) return "";
  const j = s.indexOf(close, i + open.length);
  return j < 0 ? "" : s.slice(i + open.length, j);
}

/** The game chat page -> lines; Little Golem's own messages (the count) have user "Little Golem". */
export function lgChat(html: string, me: string | undefined): Json[] {
  const out: Json[] = [];
  for (const chunk of html.split("<article").slice(1)) {
    const gt = chunk.indexOf(">"), end = chunk.indexOf("</article>");
    if (gt < 0 || end < gt) continue;
    const tag = chunk.slice(0, gt), body = chunk.slice(gt + 1, end);
    const id = tagAttr(tag, "data-message-id"), incoming = tagAttr(tag, "data-incoming");
    if (!id || !/^\d+$/.test(id) || (incoming !== "true" && incoming !== "false")) continue;
    const a = /<a href="\/web\/players\/(\d+)">([^<]*)<\/a>/.exec(body);
    const when = /<span>([^<]*)<\/span>/.exec(body)?.[1] ?? "";
    const md = between(body, '<div class="markdown">', "</div>");
    const text = unescapeHtml(stripTags(md.split("<br>").join("\n").split("<br/>").join("\n").split("<br />").join("\n")
      .replace(/<\/p>\s*<p>/g, "\n"))).trim();
    const user = a && a[1] === "2" ? "Little Golem" : unescapeHtml(a?.[2] ?? "");
    const t = Date.parse(when.replace(" UTC", "Z").replace(" ", "T"));
    out.push({ id: Number(id), user, text, mine: incoming === "false" && user === me, t: Number.isFinite(t) ? t / 1000 : 0 });
  }
  return out;
}

/** how long the tournaments overview is kept (ms) */
const TOURNEY_MS = 10 * 60_000;

/**
 * Little Golem's tournaments overview (GET /tournaments/overview) -> Go's championship and ladder for each board size
 * Gobana plays, with the signed-in player's sign-up, and where on the website to see them or sign up:
 *   active_championships [{gtype, variant, season, players, started_at, state "In progress"|"Finished"|…, registered}]
 *   championship_calendar [{gtype, variant, starts_at, players, registered, state, event_key "ch.go19.DEFAULT.2026.annual"}]
 *   ladders [{gtype, variant, players, leader {plid, real_name}, registered}]
 * A championship's sign-up stays on the website (its dates and states vary); a ladder can be joined or left here.
 */
export function lgTournaments(d: Json, signedIn: boolean): Json {
  const of = (k: string) => (isObj(d) && Array.isArray(d[k]) ? d[k] : []).filter((x: Json) => isObj(x) && x.gtype === "go19");
  const active = of("active_championships"), cal = of("championship_calendar"), ladders = of("ladders");
  const rows = [19, 13, 9].map((size) => {
    const variant = SIZE_VARIANT[size];
    const a = active.find((x: Json) => x.variant === variant), c = cal.find((x: Json) => x.variant === variant);
    const l = ladders.find((x: Json) => x.variant === variant);
    const type = String(c?.event_key ?? "").split(".")[0] || (variant === "DEFAULT" ? "ch" : "cv");
    const num = (v: Json) => (Number.isFinite(Number(v)) ? Number(v) : null);
    return {
      size,
      championship: a || c ? {
        season: num(a?.season), state: String(a?.state ?? ""), players: num(a?.players ?? c?.players),
        next_start: num(c?.starts_at) || null, next_state: String(c?.state ?? ""),
        registered: Boolean(a?.registered || c?.registered),
        url: `${LG_WEB}/web/results?gtid=go19&type=${encodeURIComponent(type)}&variant=${variant}`,
      } : null,
      ladder: l ? {
        players: num(l.players), registered: Boolean(l.registered), leader: isObj(l.leader) ? String(l.leader.real_name ?? "") || null : null,
        url: `${LG_WEB}/web/ladder/go19/${variant}`,
      } : null,
    };
  });
  return { signed_in: signedIn, rows, waiting_room_url: LG_LOBBY_URL,
           championships_url: `${LG_WEB}/web/tournaments`, ladders_url: `${LG_WEB}/web/tournaments?tab=ladder` };
}

/** The Waiting Room on Little Golem's website: the "Daily offers" table of its lobby (/web/waiting-room is gone). */
export const LG_LOBBY_URL = `${LG_WEB}/web/lobby?tab=daily`;
/** What the website's New offer dialog offers for a daily game: how many games, and the rating difference (10000 = no limit). */
export const LG_OFFER_GAMES = [1, 2, 5, 10, 20, 50];
export const LG_OFFER_RANGES = [10000, 100, 200, 400];

/**
 * The website's daily lobby (GET /web/api/daily/lobby, with the website cookie) -> the open Go offers Gobana can play.
 *   {player: <our plid>, rows: [{offerId, game "go19", variant, id (the offering player's plid), name, rating, rated,
 *    ratingRange (on some rows; 10000 = no limit), randomSetup, boardSetup, canAccept}]}   (recorded 2026-12-11)
 * Rows for other games, Go's other variants (toroidal, 37×37, …) and table games (seats) are left out. Ours first, then
 * the ones we can accept, each by board size (19, 13, 9) and the site's order.
 */
export function lgLobby(d: Json): Json {
  const me = isObj(d) ? Number(d.player) : NaN;
  const rows = isObj(d) && Array.isArray(d.rows) ? d.rows : [];
  const offers = rows.filter((r: Json) => isObj(r) && r.game === "go19" && LG_VARIANTS[r.variant] && !r.seats && Number.isInteger(Number(r.offerId)))
    .map((r: Json) => {
      const range = Number(r.ratingRange);
      return {
        offer_id: Number(r.offerId), size: LG_VARIANTS[r.variant], name: String(r.name ?? "") || `#${r.id}`, plid: Number(r.id),
        rating: Number.isFinite(Number(r.rating)) && r.rating !== null ? Math.round(Number(r.rating)) : null,
        rated: r.rated !== false, rating_range: range >= 100 && range < 10000 ? range : null,
        mine: Number(r.id) === me, can_accept: r.canAccept === true && Number(r.id) !== me,
      };
    });
  const rank = (o: Json) => (o.mine ? 0 : o.can_accept ? 1 : 2);
  offers.sort((a: Json, b: Json) => rank(a) - rank(b) || b.size - a.size);   // (a stable sort: the site's order otherwise)
  return { offers, url: LG_LOBBY_URL, games: LG_OFFER_GAMES, ranges: LG_OFFER_RANGES };
}

/** "white won by 0.5 points" -> {winner: "white", margin: "0.5 points"} */
export function lgCount(text: string): { winner: string; margin: string } | null {
  const m = /\b(white|black) won by ([\d.]+) points?/i.exec(text);
  return m ? { winner: m[1].toLowerCase(), margin: `${m[2]} points` } : null;
}

/**
 * What a /games/mygames entry says about a game's state: its list (onmove / waiting / recent) and, where the entry has
 * them, the status, the player to move, the move deadline and the move count. Equal strings: nothing to fetch.
 */
export function lgEntrySig(list: string, g: Json): string {
  return JSON.stringify([list, g.status ?? null, g.onmove ?? null, g.expire_time ?? null, Array.isArray(g.moves) ? g.moves.length : null]);
}

/** [2, 6] on 9×9 -> "cc"; a pass -> "pass". */
export function lgMove(x: number, y: number, size: number): string {
  if (x < 0) return "pass";
  return String.fromCharCode(97 + x) + String.fromCharCode(97 + (size - 1 - y));
}

export class LittleGolem implements Adapter {
  readonly name = "littlegolem";
  readonly label = "Little Golem";
  overview: Json[] = [];
  connected = false;
  error: string | null = null;
  user: { id: number; username: string; rank: string } | null = null;
  games = new Map<number, Json>();
  invitations: Json[] = [];
  private token = "";
  private http: HttpSession;
  private web: HttpSession;
  private webOk = false;
  chats = new Map<number, Json[]>();
  private opened = new Set<number>();
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private announced = new Set<number>();
  private mine = new Set<number>();
  private limitedUntil = 0;        // Little Golem said "too many requests": no sign-in before this (ms)
  private limitStep = 0;
  /** what /games/mygames last said about each of our games: a game's detail is fetched again only when this changes */
  private seen = new Map<number, string>();
  /** from the login reply: the account's country and its vacation days left. The reply's top-level `vacation` is that
   *  number (5 on an account that isn't on vacation, with a normal deadline), not "on vacation now": nothing in it says
   *  the clocks are stopped, so Gobana never shows a game as paused. */
  private account: { country: string; vacationDays: number | null } = { country: "", vacationDays: null };

  constructor(private hub: Hub, private api = LG_API) {
    this.http = new HttpSession(hub.platform.http, { "User-Agent": "Mozilla/5.0 Gobana", Origin: LG_WEB });
    this.web = new HttpSession(hub.platform.http, { "User-Agent": "Mozilla/5.0 Gobana", Origin: LG_WEB, Referer: `${LG_WEB}/web/` });
  }

  status(): Json {
    return { label: this.label, connected: this.connected, user: this.user, error: this.error, signed_in: Boolean(this.user),
             note: !this.user && !this.error ? "save a Little Golem login to play" : undefined };
  }

  async start() { this.stopped = false; void this.loop(); }
  async stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); }
  async relogin() {
    this.token = ""; this.user = null; this.refused = null; this.limitedUntil = 0; this.limitStep = 0;
    await this.hub.store.removeSession(this.name);
    await this.refresh().catch(() => {});
  }

  private async loop() {
    while (!this.stopped) {
      try { await this.refresh(); } catch (e) { this.hub.platform.log.info(`Little Golem: ${errText(e)}`); }
      try { await this.pollWatched(); } catch (e) { this.hub.platform.log.info(`Little Golem (watching): ${errText(e)}`); }
      await new Promise<void>((res) => { this.timer = setTimeout(res, POLL_MS); });
    }
  }

  /** Which saved login Little Golem refused (a fingerprint, not the password): no sign-in with it until it changes. */
  private refused: string | null = null;
  pause: (ms: number) => Promise<unknown> = sleep;

  private credKey(cred: [string, string]): string {
    let h = 5381;
    for (const ch of `${cred[0]}\u0000${cred[1]}`) h = ((h * 33) ^ ch.codePointAt(0)!) >>> 0;
    return `${cred[0].toLowerCase()}#${h.toString(36)}`;
  }

  /** The token from an earlier sign-in with this login, kept on the device: used until Little Golem stops taking it. */
  private async resume(cred: [string, string]): Promise<boolean> {
    const s = await this.hub.store.readSession(this.name);
    if (!s || typeof s.token !== "string" || !s.token || String(s.email ?? "").toLowerCase() !== cred[0].toLowerCase()) return false;
    this.token = s.token;
    this.webOk = false;
    this.user = { id: Number(s.plid), username: String(s.name || cred[0]), rank: "" };
    this.account = { country: typeof s.country === "string" ? s.country : "", vacationDays: vacationDays(s.vacation_days) };
    this.connected = true; this.error = null;
    await this.hub.broadcast(this.hub.status());
    return true;
  }

  /** The kept token stopped working (401): forget it, so the next sign-in uses the password. */
  private async dropToken() {
    this.token = ""; this.webOk = false;
    await this.hub.store.removeSession(this.name);
  }

  /** Sign in with the saved login (Little Golem now and then answers 500: try again after a pause). A token kept from
   *  an earlier sign-in is used first; a login Little Golem refused isn't tried again until it's changed. */
  private async login(): Promise<boolean> {
    const cred = await this.hub.loginFor(this.name);
    if (!cred) { this.user = null; this.token = ""; this.connected = true; this.error = null; return false; }   // watching needs no login
    if (!cred[0].includes("@")) {
      this.connected = false; this.user = null;
      this.error = "Little Golem signs in with your email address now, not the login name: edit the saved login (Me → Manage logins)";
      await this.hub.broadcast(this.hub.status());
      return false;
    }
    const key = this.credKey(cred);
    if (this.refused === key) return false;              // refused: the error says so; waits for a changed login
    if (await this.resume(cred)) return true;
    if (Date.now() < this.limitedUntil) return false;   // rate limited: wait it out (the error already says so)
    for (let i = 0; i < 4; i++) {
      const r = await this.http.request("POST", `${this.api}/admin/loginPassword`, { json: { email: cred[0], password: cred[1] } });
      let d: Json = null;
      try { d = JSON.parse(r.text); } catch { /* not JSON */ }
      if (r.status === 200 && isObj(d) && d.token) {
        this.token = d.token;
        this.webOk = false;
        this.limitStep = 0;
        const p = d.player || {};
        this.user = { id: p.plid, username: p.real_name || cred[0], rank: "" };
        this.account = { country: typeof p.country === "string" ? p.country : "", vacationDays: vacationDays(d.vacation) };
        this.connected = true; this.error = null;
        await this.hub.store.writeSession(this.name, { email: cred[0], token: d.token, plid: p.plid ?? null, name: this.user.username,
                                                       country: this.account.country, vacation_days: this.account.vacationDays })
          .catch((e) => this.hub.platform.log.warn(`Little Golem: couldn't keep the sign-in: ${errText(e)}`));
        await this.hub.broadcast(this.hub.status());
        return true;
      }
      // a wrong email or password: Little Golem answers 500 {"name":"fault","message":"sql: no rows in result set"} — a
      // refusal, not a hiccup. Trying it again (every start, every minute, from every copy) only gets the home address
      // rate limited, so it waits for the login to be changed.
      if (/sql: no rows in result set/i.test(r.text) || (r.status >= 400 && r.status < 500 && r.status !== 429)) {
        this.refused = key;
        this.connected = false; this.user = null;
        this.error = "Little Golem didn't accept the email or password — check the saved login (Me → Manage logins)";
        this.hub.platform.log.warn(`Little Golem refused the saved login (${r.status}); not trying it again until it's changed`);
        await this.hub.broadcast(this.hub.status());
        return false;
      }
      // "too many requests" (it comes as a 500 too): trying again now only makes it worse, so back off for minutes
      if (r.status === 429 || /too many requests/i.test(r.text)) {
        this.limitStep = Math.min(this.limitStep + 1, LIMIT_BACKOFF_MIN.length);
        this.limitedUntil = Date.now() + LIMIT_BACKOFF_MIN[this.limitStep - 1] * 60_000;
        this.connected = false; this.user = null;
        this.error = "Little Golem is limiting sign-ins right now — trying again in a few minutes";
        await this.hub.broadcast(this.hub.status());
        return false;
      }
      if (r.status >= 200 && r.status < 500) break;     // an answer we don't understand: not a hiccup to retry now
      await this.pause(4000 * (i + 1));
    }
    this.connected = false; this.user = null;
    this.error = "Little Golem isn't answering sign-ins right now — trying again in a minute";
    await this.hub.broadcast(this.hub.status());
    return false;
  }

  /** An API call; signs in first, and again once if the token has lapsed. */
  async call(method: string, path: string, body?: Json): Promise<Json> {
    if (!this.token && !(await this.login())) throw new Error(this.error || "Save a Little Golem login first (Me → Manage logins)");
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this.http.request(method, `${this.api}${path}`, { json: body, headers: { Authorization: `Bearer ${this.token}` } });
      if (r.status === 401 && attempt === 0) { await this.dropToken(); if (!(await this.login())) break; continue; }
      let d: Json = null;
      try { d = r.text ? JSON.parse(r.text) : null; } catch { d = r.text; }
      if (r.status >= 200 && r.status < 300) return d;
      const msg = isObj(d) && d.message ? String(d.message) : `Little Golem answered ${r.status}`;
      const err = new Error(msg) as Error & { status?: number };
      err.status = r.status;
      throw err;
    }
    throw new Error(this.error || "Little Golem sign-in failed");
  }

  /** The website's cookie, from the API token (for the chat and withdrawing invitations). */
  private async webLogin(): Promise<void> {
    if (this.webOk) return;
    if (!this.token && !(await this.login())) throw new Error(this.error || "Save a Little Golem login first");
    const r = await this.web.request("POST", `${LG_WEB}/web/session`, { json: { action: "login" }, headers: { Authorization: `Bearer ${this.token}` } });
    if (r.status === 401) await this.dropToken();       // a kept token that lapsed: the next call signs in afresh
    if (r.status !== 200) throw new Error(`Little Golem's website didn't sign in (${r.status})`);
    this.webOk = true;
  }

  private async webGet(path: string): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.webLogin();
      const r = await this.web.get(`${LG_WEB}${path}`);
      if (r.status === 200 && !/\/web\/login/.test(r.url)) return r.text;
      this.webOk = false;                                 // the cookie lapsed: sign in again
    }
    throw new Error("Little Golem's website didn't answer");
  }

  /** A call to the website's JSON API (/web/api/…, what its lobby page uses) with the website cookie; signs the website
   *  in again once if the cookie lapsed (401). 204 -> null. */
  private async webApi(path: string, body?: Json): Promise<Json> {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.webLogin();
      const r = await this.web.request(body === undefined ? "GET" : "POST", `${LG_WEB}/web/api/${path}`, body === undefined ? {} : { json: body });
      if (r.status === 401 && attempt === 0) { this.webOk = false; continue; }
      if (r.status === 404) throw new Error("Little Golem's Waiting Room isn't available right now — try on its website");
      // the website's own message for an offer it can't tell apart: read the lobby again and name the offer
      if (r.status === 409 && /reload the lobby/i.test(r.text)) throw new Error("Little Golem's Waiting Room changed — refresh it and try again");
      if (r.status < 200 || r.status >= 300) throw new Error(`Little Golem answered ${r.status}`);
      return r.status === 204 || !r.text.trim() ? null : parseJson(r.text) as Json;
    }
    throw new Error("Little Golem's website didn't sign in");
  }

  /** The Waiting Room's open Go offers (lgLobby). Needs a login: the lobby is only for signed-in players. */
  async lobby(): Promise<Json> {
    if (!this.token && !(await this.login())) throw new Error(this.error || "Save a Little Golem login first (Me → Manage logins)");
    return lgLobby(await this.webApi("daily/lobby"));
  }

  /** Post, accept or withdraw a Waiting Room offer the way the website's lobby does, then read the lobby again: a call
   *  the site answered but didn't act on is a failure. */
  private async lobbyAct(op: string, m: Json): Promise<Json> {
    if (op === "lg_offer") {
      const size = Number(m.size), variant = SIZE_VARIANT[size];
      if (!variant) throw new Error("Little Golem's Go boards here are 9×9, 13×13 and 19×19");
      const games = LG_OFFER_GAMES.includes(Number(m.games)) ? Number(m.games) : 1;
      const range = LG_OFFER_RANGES.includes(Number(m.rating_range)) ? Number(m.rating_range) : 10000;
      const before = (await this.lobby()).offers.filter((o: Json) => o.mine && o.size === size).length;
      await this.webApi("daily/register", { game: "go19", variant, register: true, games, ratingRange: range, rated: m.rated !== false });
      const after = await this.lobby();
      if (after.offers.filter((o: Json) => o.mine && o.size === size).length <= before)
        throw new Error("Little Golem didn't post the offer — try on its website");
      return after;
    }
    const id = Number(m.offer_id);
    const o = (await this.lobby()).offers.find((x: Json) => x.offer_id === id);
    if (!o) throw new Error("That offer is gone from the Waiting Room");
    const variant = SIZE_VARIANT[o.size];
    if (op === "lg_withdraw") {
      if (!o.mine) throw new Error("That offer isn't yours");
      await this.webApi("daily/register", { game: "go19", variant, register: false, offerId: id });
      const after = await this.lobby();
      if (after.offers.some((x: Json) => x.offer_id === id)) throw new Error("Little Golem didn't withdraw the offer — try on its website");
      return after;
    }
    // lg_accept: the website answers {id: <the new game>}
    if (o.mine || !o.can_accept) throw new Error("Little Golem doesn't let you accept that offer");
    const r = await this.webApi("daily/accept", { game: "go19", variant, offerId: id });
    const gid = isObj(r) && Number.isInteger(Number(r.id)) && Number(r.id) > 0 ? Number(r.id) : null;
    const after = await this.lobby();
    if (!gid && after.offers.some((x: Json) => x.offer_id === id)) throw new Error("Little Golem didn't start the game — try on its website");
    await this.refresh().catch(() => {});                 // the new game, on Home
    return { ...after, game_id: gid ? String(gid) : null };
  }

  /** The game chat (and Little Golem's count line); new lines go to the page. */
  async loadChat(gid: number, announce = true) {
    let lines: Json[];
    try { lines = lgChat(await this.webGet(`/web/game-chat?id=${gid}`), this.user?.username); }
    catch (e) { this.hub.platform.log.info(`Little Golem chat ${gid}: ${errText(e)}`); return; }
    const seen = this.chats.has(gid), old = this.chats.get(gid) || [];
    const known = new Set(old.map((l) => l.id));
    this.chats.set(gid, lines);
    if (announce && seen) for (const l of lines) if (!known.has(l.id))
      await this.hub.broadcast({ ev: "chat", server: this.name, game_id: String(gid), line: l });
  }

  /** A public API call (no sign-in): the game lists and game details are open to everyone. */
  private async pub(path: string): Promise<Json> {
    const r = await this.http.request("GET", `${this.api}${path}`);
    if (r.status !== 200) throw new Error(`Little Golem answered ${r.status}`);
    return parseJson(r.text);
  }

  /** Ongoing public games of the chosen sizes, strongest pair first (no move counts in these lists). */
  async watchlist(m: Json): Promise<Json> {
    const size = String(m.size ?? "all");
    const variants = Object.entries(LG_VARIANTS).filter(([, n]) => size === "all" || `${n}x${n}` === size);
    const lists = await Promise.all(variants.map(async ([v, n]) => {
      const d = await this.pub(`/games/variant/go19/${v}?state=ongoing&min_rating=0&offset=0&limit=100`);
      return ((isObj(d) && Array.isArray(d.games)) ? d.games : []).map((g: Json) => ({ g, n }));
    }));
    const hideBots = m.hide_bots ?? true;
    const out = lists.flat().map(({ g, n }) => {
      const bot = /bot\b/i.test(`${g.player1} ${g.player2}`);
      return { id: g.gid, name: null, size: `${n}x${n}`, moves: null, bot, ranked: true, handicap: 0, stage: null, finished: false,
               black: { name: g.player1 ?? null, rank: g.rating1 ? String(Math.round(g.rating1)) : "" },
               white: { name: g.player2 ?? null, rank: g.rating2 ? String(Math.round(g.rating2)) : "" },
               _r: Math.max(Number(g.rating1) || 0, Number(g.rating2) || 0) };
    }).filter((g) => !(hideBots && g.bot));
    out.sort((a, b) => b._r - a._r);
    const start = pyInt(m.from, 0), games = out.slice(start, start + pyInt(m.limit, 50)).map(({ _r, ...g }) => g);
    return { total: out.length, games };
  }

  /** Games being watched that aren't ours: the public game detail, checked with the minute loop. */
  async pollWatched() {
    for (const gid of [...this.opened]) {
      if (this.mine.has(gid)) continue;
      if (this.games.get(gid)?.status !== undefined && this.games.get(gid).status !== 0) continue;   // over: nothing changes
      const g = await this.pub(`/games/gamedetail/${gid}`);
      if (!isObj(g)) continue;
      const old = this.games.get(gid);
      this.games.set(gid, g);
      if (!old || (old.moves || []).length !== (g.moves || []).length || old.status !== g.status)
        await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
    }
  }

  /**
   * Our games and invitations, checked every minute (games here move in days). /games/mygames is one request; a game's
   * detail is fetched only when its mygames entry changed (it moved between onmove / waiting / recent, or its move count,
   * player to move, deadline or status changed), or it's new and still going. A finished game we have is never fetched
   * again, and one already finished when we first see it isn't fetched at all (until it's opened). Fetching every game
   * every minute got Little Golem's "too many requests".
   */
  refresh(): Promise<void> {
    // one refresh at a time: the Active tab asking for the games right after a cold start shares the start-up one
    // (round 33: a second one alongside it came back with nothing, and doubled the requests Little Golem limits)
    if (!this.refreshing) this.refreshing = this.doRefresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
  private refreshing: Promise<void> | null = null;

  private async doRefresh() {
    if (!this.token && !(await this.login())) return;
    const mine: Json = await this.call("GET", "/games/mygames");
    const entries = new Map<number, string>();
    for (const k of ["onmove", "waiting", "recent"]) for (const g of (isObj(mine) ? mine[k] : null) || [])
      if (isObj(g) && g.gtid === "go19" && LG_VARIANTS[g.variant] && !entries.has(g.gid)) entries.set(g.gid, lgEntrySig(k, g));
    this.mine = new Set(entries.keys());
    for (const [gid, sig] of entries) {
      const old = this.games.get(gid);
      const before = this.seen.get(gid);
      this.seen.set(gid, sig);
      const finishedBefore = old && old.status !== 0;
      const skip = finishedBefore || (old && before === sig) || (!old && sig.startsWith('["recent"'));
      if (skip) {
        if (this.opened.has(gid) && old) await this.chatCheck(gid, old);   // the chat can move on its own
        continue;
      }
      const g = await this.call("GET", `/games/gamedetail/${gid}`);
      if (!isObj(g)) continue;
      this.games.set(gid, g);
      const mineEntry = (g.players || []).find((e: Json) => e?.player?.plid === this.user?.id);
      if (this.user && mineEntry?.rating_available && mineEntry.rating) this.user.rank = String(Math.round(mineEntry.rating));
      const changed = !old || (old.moves || []).length !== (g.moves || []).length || old.status !== g.status;
      if (this.opened.has(gid) || (changed && g.status !== 0)) await this.chatCheck(gid, old);
      if (changed && old) await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
      if (!old && g.status === 0 && !(g.moves || []).slice(1).length && !this.announced.has(gid)) {
        this.announced.add(gid);           // a game that just started from an invitation
        await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
      }
    }
    await this.loadInvitations();
    this.refreshOverview();
  }

  /** Reload a game's chat; Little Golem's count line arriving there finishes the result on the page. */
  private async chatCheck(gid: number, old: Json) {
    const hadCount = (this.chats.get(gid) || []).some((l) => l.user === "Little Golem");
    await this.loadChat(gid);
    if (!hadCount && (this.chats.get(gid) || []).some((l) => l.user === "Little Golem") && old)
      await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
  }

  async loadInvitations() {
    const list = await this.call("GET", "/invitations");
    const before = new Set(this.invitations.map((i) => i.id));
    this.invitations = (Array.isArray(list) ? list : []).filter((i: Json) => i && i.gtype === "go19" && LG_VARIANTS[i.variant]);
    for (const inv of this.invitations)
      if (!before.has(inv.id) && inv.to?.plid === this.user?.id)
        await this.hub.broadcast({ ev: "invite", server: this.name, from: inv.from?.real_name || "someone",
                                   challenge_id: String(inv.id), text: this.invitationText(inv, false) });
    await this.hub.broadcast(this.seeksMsg());
  }

  invitationText(inv: Json, mine: boolean): string {
    const size = LG_VARIANTS[inv.variant] || 19;
    const first = inv.first_player === 1 ? (mine ? "you play Black" : "they play Black") : (mine ? "you play White" : "you play Black");
    return [`${size}×${size}`, inv.rated ? "rated" : "unrated", first, inv.message || ""].filter(Boolean).join(" · ");
  }

  seeksMsg(): Json {
    const seeks = this.invitations.filter((i) => i.from?.plid === this.user?.id).map((i) => {
      const size = LG_VARIANTS[i.variant] || 19;
      return { id: String(i.id), user: `waiting for ${i.to?.real_name || "?"}`, rank: "", mine: true, width: size,
               size: `${size}x${size}`, speed: "correspondence", time: "days per move", ranked: Boolean(i.rated) };
    });
    return { ev: "seeks", server: this.name, seeks };
  }

  refreshOverview() {
    const games: Json[] = [];
    for (const [gid, g] of this.games) {
      if (g.status !== 0) continue;
      const n = this.norm(gid);
      if (!n.me || n.phase !== "play") continue;          // (a resign Little Golem hasn't marked finished yet)
      const opp = n[n.me === "black" ? "white" : "black"];
      games.push({ server: this.name, id: String(gid), size: `${n.width}x${n.width}`, opponent: opp.name, opponent_rank: opp.rank,
                   color: n.me, my_turn: n.clock.to_move === n.me, phase: "play", speed: "correspondence", moves: n.moves.length });
    }
    if (JSON.stringify(games) !== JSON.stringify(this.overview)) {
      this.overview = games;
      void this.hub.broadcast({ ev: "games", server: this.name, games });
    }
  }

  norm(gid: number): Json {
    const g = this.games.get(gid)!;
    const size = LG_VARIANTS[g.variant] || 19;
    const pl = (i: number) => {
      const e = (g.players || [])[i] || {}, p = e.player || {};
      return { id: p.plid ?? null, name: p.real_name ?? null, rank: e.rating_available && e.rating ? String(Math.round(e.rating)) : "" };
    };
    const black = pl(0), white = pl(1);
    const entries: Json[] = g.moves || [];
    const komi = Number(String((entries[0] || {}).jmove || "").split("|")[0]);
    const moves: number[][] = [];
    let last = "", lastBy: Json = null;
    for (const m of entries.slice(1)) {
      last = String(m.jmove || "");
      lastBy = m.plid ?? null;
      const p = lgPoint(last, size);
      if (p) moves.push(p);
    }
    const me = black.id === this.user?.id ? "black" : white.id === this.user?.id ? "white" : null;
    const over = g.status !== 0 || last === "resign";
    let winner: Json = null, outcome = "";
    if (over) {
      const r: number[] = g.results || [];
      winner = r[0] === 2 ? "black" : r[1] === 2 ? "white" : null;
      // a resignation: the other player won, whatever the results say yet (right after our own resign the reply can
      // still have results [0, 0])
      if (last === "resign" && !winner) winner = lastBy === black.id ? "white" : lastBy === white.id ? "black" : null;
      const count = (this.chats.get(gid) || []).filter((l) => l.user === "Little Golem").map((l) => lgCount(l.text)).find(Boolean);
      outcome = last === "resign" ? "resignation"
        : last === "pass" ? (count ? count.margin : "counting") : winner ? "time" : "draw";
      outcome = resultCode(winner, outcome);              // "W+Resign", "W+3.5", "B+Time", as on every server
    }
    // both players passed: Little Golem's GoArbiter counts the game (about a minute; its page says "Waiting for GoArbiter
    // to score"). Nobody is to move meanwhile, and the game view says so instead of "Waiting for opponent…"
    const jm = entries.slice(1).map((m) => String(m.jmove || ""));
    const scoring = !over && jm.length >= 2 && jm[jm.length - 1] === "pass" && jm[jm.length - 2] === "pass";
    const toMove = over || scoring ? null : g.onmove === black.id ? "black" : g.onmove === white.id ? "white" : null;
    const deadline = g.expire_time ? new Date(g.expire_time) : null;
    // i18n: the clock line on the page
    const due = deadline ? `move by ${deadline.toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
    const side = (c: string) => ({ main: 0, periods: 0, period_time: 0, text: toMove === c ? due : "" });
    return {
      server: this.name, id: String(gid), name: null, width: size, height: size,
      black, white, initial: { black: [], white: [] }, initial_player: "black",
      handicap: 0, free_handicap: false, komi: Number.isFinite(komi) ? komi : 6.5, rules: "area",
      moves, phase: over ? "finished" : "play", removed: [], outcome, winner,
      // no pause on Little Golem (each move has a deadline, shown as the clock text, which the page doesn't count down),
      // and nothing in its API says a game's clock is stopped: never "paused"
      clock: { to_move: toMove, black: side("black"), white: side("white"), elapsed: 0, last_move: null, paused: false },
      speed: "correspondence", time: "days per move", ranked: false, me,
      url: `https://www.littlegolem.net/web/game?id=${gid}`, can_mark: false,
      // Little Golem takes a resignation only on your turn: the page greys the button out with this reason meanwhile
      caps: me ? { chat: true, resign_my_turn: "Little Golem only lets you resign on your turn" } : {},
      chat: (this.chats.get(gid) || []).map(({ user, text, mine, t }) => ({ user, text, mine, t })),
      ...(scoring ? { status_note: LG_SCORING } : {}),
    };
  }

  private async send(gid: number, jmove: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const g = this.games.get(gid) || await this.call("GET", `/games/gamedetail/${gid}`);
      if (g.status !== 0) throw new Error("This game is over");
      if (g.onmove !== this.user?.id) {
        if (attempt === 0) { this.games.set(gid, await this.call("GET", `/games/gamedetail/${gid}`)); continue; }   // maybe they just moved
        throw new Error(jmove === "resign" ? "Little Golem only lets you resign on your turn" : "It's your opponent's turn");
      }
      try {
        const res = await this.call("POST", "/games/sendmove", { gameid: gid, jmove, nmove: (g.moves || []).length });
        if (isObj(res) && res.gid) this.games.set(gid, res);
        await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
        this.refreshOverview();
        return;
      } catch (e) {
        if ((e as Json).status === 409 && attempt === 0) { this.games.set(gid, await this.call("GET", `/games/gamedetail/${gid}`)); continue; }
        throw e;
      }
    }
  }

  /**
   * The shared player card. Little Golem's API has no profile call: the name comes from /players/search (or a game we
   * have), the rating and country from the players of our games together, and the games are the ones between us.
   */
  async playerInfo(m: Json): Promise<Json> {
    const name = String(m.name ?? "").trim();
    let plid = playerIdArg(m);
    let found: Json = null;                    // the newest players entry we have for them: {player: {plid, real_name, country}, rating…}
    const ours = [...this.games.values()].filter((g) => (g.players || []).some((e: Json) => e?.player?.plid === this.user?.id));
    const match = (e: Json) => plid !== null ? e?.player?.plid === plid : String(e?.player?.real_name ?? "").toLowerCase() === name.toLowerCase();
    for (const g of ours) { const e = (g.players || []).find(match); if (e) found = e; }
    if (plid === null && found) plid = found.player.plid;
    if (plid === null && this.user && name.toLowerCase() === this.user.username.toLowerCase()) plid = this.user.id;
    if (plid === null) {
      if (!name) throw new Error("Name the Little Golem player");
      const res = await this.call("POST", "/players/search", { name });
      const list = Array.isArray(res) ? res.filter(isObj) : [];
      const p = list.find((x: Json) => String(x.real_name).toLowerCase() === name.toLowerCase());
      if (!p) throw new Error(`No Little Golem player called ${name}`);
      plid = Number(p.plid);
      found = { player: p };
    }
    const me = plid === this.user?.id;
    const out: Json = { name: String(found?.player?.real_name || (me ? this.user?.username : "") || name), id: String(plid),
                        profile_url: `${LG_WEB}/web/players/${plid}` };
    if (found?.rating_available && found.rating) out.rank = String(Math.round(found.rating));
    else if (me && this.user?.rank) out.rank = this.user.rank;
    const country = me ? this.account.country : found?.player?.country;
    if (typeof country === "string" && /^[A-Za-z]{2}$/.test(country)) out.country = country.toUpperCase();
    // our own card: the vacation days Little Golem still allows (its login reply's `vacation`)
    if (me && this.account.vacationDays !== null) out.vacation_days_left = this.account.vacationDays;
    if (!me && this.user) {
      const together = ours.filter((g) => (g.players || []).some((e: Json) => e?.player?.plid === plid));
      out.playing = together.filter((g) => g.status === 0).map((g) => ({ game_id: String(g.gid), opponent: this.user!.username,
        opponent_rank: this.user!.rank || undefined }));
      out.recent = together.filter((g) => g.status !== 0).map((g) => {
        const n = this.norm(g.gid);
        const color = n.black.id === plid ? "B" : "W";
        const result = n.winner ? ((n.winner === "black") === (color === "B") ? "won" : "lost") : n.outcome === "draw" ? "draw" : "";
        return { opponent: this.user!.username, opponent_rank: this.user!.rank || undefined, color, result, game_id: String(g.gid), size: n.width };
      });
    }
    return out;
  }

  private tourneyCache: [number, Json] | null = null;
  /**
   * Go's championships and ladders on Little Golem (9×9, 13×13, 19×19), from the overview its app shows
   * (GET /tournaments/overview: active_championships, championship_calendar, ladders, each with `registered` for the
   * signed-in player). Kept TOURNEY_MS: it changes over days, and Little Golem limits requests.
   */
  async tournaments(fresh = false): Promise<Json> {
    const now = Date.now();
    if (!fresh && this.tourneyCache && now - this.tourneyCache[0] < TOURNEY_MS) return this.tourneyCache[1];
    const path = "/tournaments/overview?personal_only=false";
    const signedIn = Boolean(this.token) || await this.login();     // no saved login: the public overview
    const d = signedIn ? await this.call("GET", path) : await this.pub(path);
    const res = lgTournaments(d, signedIn);
    this.tourneyCache = [now, res];
    return res;
  }

  async act(op: string, m: Json): Promise<Json> {
    switch (op) {
      case "lg_tournaments": return await this.tournaments(m.fresh === true);
      case "lg_lobby": return await this.lobby();
      case "lg_offer": case "lg_accept": case "lg_withdraw": return await this.lobbyAct(op, m);
      case "lg_ladder": {
        // join or leave a Go ladder: the one call Little Golem's own app makes (POST /trn/register); joining starts
        // ladder games right away
        const variant = SIZE_VARIANT[Number(m.size)];
        if (!variant) throw new Error("Little Golem's Go ladders are 9×9, 13×13 and 19×19");
        if (!this.token && !(await this.login())) throw new Error(this.error || "Save a Little Golem login first (Me → Manage logins)");
        const join = m.join !== false;
        await this.call("POST", "/trn/register", { gtype: "go19", register: join, trntyp: "ld", variant });
        const t = await this.tournaments(true);
        const row = (t.rows as Json[]).find((r) => r.size === Number(m.size));
        if (row?.ladder && row.ladder.registered !== join)
          throw new Error(join ? "Little Golem didn't add you to the ladder — try on its website" : "Little Golem still has you on the ladder — try on its website");
        if (join) await this.refresh().catch(() => {});   // the ladder games it started
        return t;
      }
      case "player_info": return await this.playerInfo(m);
      case "games": await this.refresh().catch(() => {}); return this.overview;
      case "seeks": return this.seeksMsg().seeks;
      case "bots": return [];
      case "watchlist": return await this.watchlist(m);
      case "open": {
        const gid = Number(m.game_id);
        if (!Number.isInteger(gid)) throw new Error("no such game");
        const path = `/games/gamedetail/${gid}`;
        const g = (this.token || await this.login()) ? await this.call("GET", path) : await this.pub(path);   // watching needs no login
        if (!isObj(g) || g.gtid !== "go19" || !LG_VARIANTS[g.variant]) throw new Error("Gobana shows Little Golem's 9×9, 13×13 and 19×19 Go");
        this.games.set(gid, g);
        this.opened.add(gid);
        await this.loadChat(gid, false);
        return this.norm(gid);
      }
      case "close": this.opened.delete(Number(m.game_id)); return null;
      case "move": case "pass": {
        const gid = Number(m.game_id), g = this.games.get(gid);
        if (!g) throw new Error("Open the game first");
        const size = LG_VARIANTS[g.variant] || 19;
        await this.send(gid, op === "pass" || Number(m.x) < 0 ? "pass" : lgMove(Number(m.x), Number(m.y), size));
        return null;
      }
      case "resign": await this.send(Number(m.game_id), "resign"); return null;
      case "chat": {
        const text = String(m.text ?? "").trim().slice(0, 1000);
        if (text) {
          await this.call("POST", "/games/message", { gameid: Number(m.game_id), message: text });
          await this.loadChat(Number(m.game_id));             // our line comes back like the page expects
        }
        return null;
      }
      case "create_seek": {
        const name = typeof m.opponent === "string" ? m.opponent.trim() : "";
        if (!name) throw new Error("Name the Little Golem player to invite");
        const found = await this.call("POST", "/players/search", { name });
        const p = (Array.isArray(found) ? found : []).find((x: Json) => String(x.real_name).toLowerCase() === name.toLowerCase())
          || (Array.isArray(found) && found.length === 1 ? found[0] : null);
        if (!p) throw new Error(`No Little Golem player called ${name}`);
        const variant = SIZE_VARIANT[Number(m.size)] || "DEFAULT";
        const first = m.color === "white" ? 2 : 1;
        const inv = await this.call("POST", "/invitations", { player: p.plid, gtype: "go19", variant, first_player: first,
                                                              rated: m.rated === true, random_setup: false, message: String(m.message ?? "") });
        await this.loadInvitations();
        return { challenge_id: String(isObj(inv) ? inv.id : "") };
      }
      case "accept_seek": case "decline_invite": {
        const id = Number(m.challenge_id);
        const r = await this.call("POST", `/invitations/${id}/response`, { accept: op === "accept_seek" });
        await this.loadInvitations();
        if (op === "accept_seek" && isObj(r) && r.game_id) {
          await this.refresh().catch(() => {});
          return { game_id: String(r.game_id) };
        }
        return null;
      }
      case "cancel_seek": {
        const id = Number(m.challenge_id);
        if (!this.invitations.some((i) => i.id === id && i.from?.plid === this.user?.id)) throw new Error("That invitation is gone");
        await this.webLogin();
        await this.web.request("POST", `${LG_WEB}/web/invitations`, { form: { id: String(id), action: "cancel" } });
        await this.loadInvitations();
        if (this.invitations.some((i) => i.id === id)) throw new Error("Little Golem didn't withdraw the invitation");
        return null;
      }
    }
    throw new Error(`Little Golem: ${op} isn't available`);
  }
}
