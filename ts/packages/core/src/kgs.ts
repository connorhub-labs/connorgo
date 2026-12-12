/**
 * KGS, using the KGS JSON protocol (https://www.gokgs.com/json/). Port of kgs.py.
 * One long-poll GET is kept open at all times; upstream messages are POSTed. Games are SGF trees that change through
 * sgfEvents; the main line is the path from the root to the ACTIVATED node. KGS has no guest access over JSON.
 */
import type { Adapter, Hub } from "./hub";
import { HttpSession, parseJson } from "./session";
import { resultCode, toSnapshot } from "./sgf";
import { Deferred, errText, isObj, pyInt, pyStr, pyTitle, same, Signal, sleep, withTimeout, type Json } from "./util";

export const KGS_URL = "https://www.gokgs.com/json/access";
/** KGS's answers to joining a channel that can't be joined (the JSON protocol's names; any that never come are harmless). */
const KGS_JOIN_REFUSED = new Set(["JOIN_DENIED", "CHANNEL_NO_SUCH", "CHANNEL_NONEXISTANT", "UNJOIN", "CLOSE", "PRIVATE_KEEP_OUT"]);
/** How long opening a game may take before the page is told it didn't work. */
export const KGS_OPEN_MS = 12000;
/** KGS's answers that refuse a CHALLENGE_CREATE (CANT_PLAY_TWICE: a game of yours is open already, an adjourned one too) */
const KGS_CREATE_REFUSALS = new Set(["CHALLENGE_NOT_CREATED", "CHALLENGE_CANT_PLAY_RANKED", "CANT_PLAY_TWICE"]);
/** A real result in an archive entry (a score, or "B+…" / "W+…"), not "UNFINISHED" (a game KGS dropped). */
const kgsHasResult = (score: Json) => typeof score === "number" || /^[BW]\+/i.test(String(score ?? ""));
/** storage key: adjourned KGS games removed from Home */
const KGS_DISMISSED = "kgs-dismissed-adjourned.json";
/** storage key: adjourned KGS games this device saw, kept on Home until KGS's archive shows them over */
const KGS_REMEMBERED = "kgs-adjourned.json";
/** how long a remembered adjourned game stays on Home without KGS's archive listing it */
const KGS_REMEMBER_DAYS = 30;
// i18n: the page shows these
const KGS_NO_GAME = "KGS didn't send that game — it may have ended or been adjourned";
// i18n: the page shows this
const KGS_NOT_LOADED = "KGS didn't load the game — try again in a moment";
// i18n: the page shows this
const KGS_LOAD_FAILED = "KGS couldn't load that game from its archive — try again later, or open it on the KGS website";
// i18n: the game screen while the opponent is out of a KGS game and KGS has the clocks stopped ({0}: their name)
const KGS_OPP_LEFT_STOPPED = "{0} left — KGS stopped the clocks. Wait, or find the game later under Home → Active";
// i18n: the game screen while the opponent is out of a KGS game and a clock still runs ({0}: their name)
const KGS_OPP_LEFT_RUNNING = "{0} left — waiting for them (KGS adjourns the game if they don't come back)";
// i18n: the game screen when the opponent left a KGS game on our turn ({0}: their name)
const KGS_OPP_LEFT_YOUR_MOVE = "{0} left — your move still counts: play it, and KGS adjourns the game after it";
// i18n: Resign that KGS didn't confirm
const KGS_RESIGN_UNCONFIRMED = "KGS didn't confirm the resignation — the game may still be going there";
// i18n: Resume of an adjourned KGS game that KGS's archive doesn't have any more
const KGS_GONE = "KGS no longer has this game, so it can't be resumed — you can remove it from Home";
// i18n: Resume of an adjourned KGS game that KGS's archive shows finished
const KGS_RESUME_OVER = "This game is over on KGS — it's in Completed";
// i18n: posting a KGS game with no answer from KGS while an adjourned game of ours is still open there
const KGS_POST_BLOCKED = "KGS didn't take the new game while your adjourned game is still open. Resume or finish that game first (Home → Active) — Gobana doesn't leave it, as leaving can end it on KGS";
// i18n: posting a KGS game that KGS refused (the reason in KGS's words follows)
const KGS_POST_REFUSED = "KGS didn't post the game";
// i18n: Resume of an adjourned KGS game that KGS didn't load (no answer)
const KGS_CANT_RESUME = "KGS didn't load the game again (it gave no reason) — it may not be possible to resume it; you can remove it from Home";
// i18n: the page shows this
const KGS_NO_ANSWER ="KGS didn't answer — try again in a moment";
/** Game types that are a demonstration or review (no players to move, a viewer is enough). */
const KGS_REVIEW_TYPES = ["demonstration", "review", "rengo_review"];
/** Ops the page sends by itself (refreshing lists), which aren't the person doing anything: no WAKE_UP for these. */
const KGS_PASSIVE_OPS = new Set(["games", "seeks", "bots", "watchlist", "seek_answers", "mailbox", "mailbox_done"]);
/** Flags in a game's state that KGS only sends while they're true. */
const KGS_STATE_FLAGS = ["adjourned", "paused", "whiteDoneSent", "blackDoneSent"];

/** Minimal KGS SGF tree: nodes with props, parent links and the active node. */
export class Tree {
  props = new Map<Json, Json[]>();
  parent = new Map<Json, Json>();
  root: Json = null;
  active: Json = null;

  private propsOf(nid: Json): Json[] {
    let p = this.props.get(nid);
    if (!p) { p = []; this.props.set(nid, p); }
    return p;
  }

  apply(events: Json[] | null | undefined): void {
    for (const e of events || []) {
      const nid = e.nodeId ?? null;
      if (this.root === null) this.root = nid;
      const ty = e.type;
      const p = this.propsOf(nid);
      if (ty === "PROP_ADDED") {
        const i = e.prop?.name === "COMMENT" ? p.findIndex((q) => q.name === "COMMENT") : -1;
        if (i >= 0) p[i] = e.prop; else p.push(e.prop);
      }
      else if (ty === "PROP_GROUP_ADDED") p.push(...(e.props || []));
      else if (ty === "PROP_REMOVED" || ty === "PROP_GROUP_REMOVED") {
        const rm = ty === "PROP_REMOVED" ? [e.prop] : (e.props || []);
        for (const r of rm) {
          const i = p.findIndex((q) => q.name === r.name && same(q.loc, r.loc));
          if (i >= 0) p.splice(i, 1);
        }
      } else if (ty === "PROP_CHANGED") {
        const r = e.prop;
        const i = p.findIndex((q) => q.name === r.name && (same(q.loc, r.loc) || !("loc" in r)));
        if (i >= 0) p[i] = r; else p.push(r);
      } else if (ty === "CHILD_ADDED") {
        this.parent.set(e.childNodeId, nid);
        this.propsOf(e.childNodeId);
      } else if (ty === "ACTIVATED") {
        this.active = nid;
      }
    }
  }

  path(): Json[] {
    let n = this.active !== null ? this.active : this.root;
    const out: Json[] = [];
    const seen = new Set<Json>();
    while (n !== null && n !== undefined && !seen.has(n)) {
      seen.add(n);
      out.push(n);
      n = this.parent.has(n) ? this.parent.get(n) : null;
    }
    return out.reverse();
  }

  find(name: string): Json {
    for (const nid of this.path()) for (const q of this.props.get(nid) || []) if (q.name === name) return q;
    return null;
  }
}

export function isBot(u: Json): boolean {
  u = u || {};
  return u.authLevel === "robot_ranked" || String(u.flags || "").includes("r") || String(u.name || "").toLowerCase().includes("bot");
}

const locXy = (loc: Json): [Json, Json] => (isObj(loc) ? [loc.x ?? -1, loc.y ?? -1] : [-1, -1]);

export const KGS_TIMES: Record<string, Json> = {
  blitz: { timeSystem: "byo_yomi", mainTime: 60, byoYomiTime: 10, byoYomiPeriods: 5 },
  live: { timeSystem: "byo_yomi", mainTime: 600, byoYomiTime: 30, byoYomiPeriods: 5 },
  live_fast: { timeSystem: "byo_yomi", mainTime: 300, byoYomiTime: 20, byoYomiPeriods: 5 },
  correspondence: { timeSystem: "byo_yomi", mainTime: 1800, byoYomiTime: 60, byoYomiPeriods: 5 },
};

const KGS_RULES = ["japanese", "chinese", "aga", "new_zealand"];

/**
 * The proposal for a new KGS game from the page's options. Ranked needs 19x19, at most 6 handicap stones and no private
 * flag (KGS's own rules); anything else falls back to a free game rather than being refused by the server.
 */
export function kgsProposal(me: string, m: Json): Json {
  const size = Math.max(2, Math.min(38, pyInt(m.size, 19)));
  const handicap = Math.max(0, Math.min(9, pyInt(m.handicap, 0)));
  const priv = Boolean(m.private);
  let komi = Number(m.komi ?? (handicap > 0 ? 0.5 : 6.5));
  if (!Number.isFinite(komi)) komi = 6.5;
  komi = Math.max(-100, Math.min(100, Math.round(komi * 2) / 2));
  const rulesName = KGS_RULES.includes(m.rules) ? m.rules : "japanese";
  let time = KGS_TIMES[m.time ?? "live"] || KGS_TIMES.live;
  if (m.main_time !== undefined || m.byo_time !== undefined) {
    const main = Math.max(0, Math.min(2147483, pyInt(m.main_time, 600)));
    const byo = Math.max(0, Math.min(2147483, pyInt(m.byo_time, 30)));
    const periods = Math.max(1, Math.min(255, pyInt(m.byo_periods, 5)));
    time = byo > 0 ? { timeSystem: "byo_yomi", mainTime: main, byoYomiTime: byo, byoYomiPeriods: periods }
                   : main > 0 ? { timeSystem: "absolute", mainTime: main } : { timeSystem: "none" };
  }
  const ranked = Boolean(m.ranked) && size === 19 && handicap <= 6 && !priv;
  const color = handicap > 0 ? (m.color === "white" ? "white" : m.color === "black" ? "black" : "automatic") : (m.color ?? "automatic");
  const meRole = color === "black" ? "black" : "white";
  const other: Json = { role: meRole === "black" ? "white" : "black" };
  const opp = String(m.opponent ?? "").trim();
  if (opp) other.name = opp;
  const rules: Json = { rules: rulesName, size, komi, ...time };
  if (handicap > 0) rules.handicap = handicap;
  const prop: Json = { gameType: ranked ? "ranked" : "free", nigiri: color === "automatic" && handicap === 0, rules,
                       players: [{ role: meRole, name: me }, other] };
  if (priv) prop.private = true;
  return prop;
}

/** Downstream proposals carry 'user' objects; upstream ones need 'name'. */
export function upstream(prop: Json): Json {
  const p = structuredClone(prop);
  for (const pl of p.players || []) {
    const u = pl.user;
    delete pl.user;
    if (u && !pl.name) pl.name = u.name ?? null;
  }
  return p;
}

/**
 * How a challenger's terms differ from the game we posted, in words ([] = the same game). KGS clients may change the
 * terms when they answer (Shin GoKGS turns nigiri on for unranked players), and they only start the game if the owner
 * offers back exactly what they sent; so a game whose terms changed is not started by itself, the person decides.
 */
// i18n: the words for how an answer's terms differ ("Their terms: …" on the page, which passes each through tr();
// {0} is the value, translated on its own)
const TERMS_WORDS = { random: "random colours", play: "you play {0}", fixed: "a fixed colour", game: "{0} game",
  handicap: "handicap {0}", komi: "komi {0}", rules: "{0} rules", time: "other time settings" };
const termsWord = (k: keyof typeof TERMS_WORDS, v?: unknown) => TERMS_WORDS[k].replace("{0}", String(v ?? ""));

export function kgsTermsDiff(mine: Json | null, theirs: Json, me: string): string[] {
  if (!mine) return [];
  const d: string[] = [];
  const role = (p: Json) => ((p.players || []).find((pl: Json) => (pl.user ? pl.user.name : pl.name) === me) || {}).role;
  const mr = mine.rules || {}, tr = theirs.rules || {};
  if (Boolean(mine.nigiri) !== Boolean(theirs.nigiri)) d.push(theirs.nigiri ? termsWord("random") : termsWord("play", role(theirs) || termsWord("fixed")));
  else if (!mine.nigiri && role(mine) && role(theirs) && role(mine) !== role(theirs)) d.push(termsWord("play", role(theirs)));
  if ((mine.gameType || "free") !== (theirs.gameType || "free")) d.push(termsWord("game", theirs.gameType));
  if (mr.size !== tr.size) d.push(`${tr.size}×${tr.size}`);
  if ((mr.handicap || 0) !== (tr.handicap || 0)) d.push(termsWord("handicap", tr.handicap || 0));
  if (mr.komi !== tr.komi) d.push(termsWord("komi", tr.komi));
  if ((mr.rules || "japanese") !== (tr.rules || "japanese")) d.push(termsWord("rules", tr.rules));
  if (["timeSystem", "mainTime", "byoYomiTime", "byoYomiPeriods", "byoYomiStones"].some((k) => mr[k] !== tr[k])) d.push(termsWord("time"));
  return d;
}

export function kgsRankVal(r: Json): number {
  if (!r || typeof r !== "string") return -50;
  let s = r;
  while (s.endsWith("?")) s = s.slice(0, -1);
  while (s && "kdp".includes(s[s.length - 1])) s = s.slice(0, -1);
  let n: number;
  try { n = pyInt(s); } catch { return -50; }
  if (r.includes("p")) return 20 + n;
  if (r.includes("d")) return n;
  return -n;
}

export function kgsTime(r: Json): string {
  const ts = r.timeSystem;
  const d = (s: Json) => { const n = Math.trunc(Number(s) || 0); return n >= 60 && n % 60 === 0 ? `${n / 60}m` : `${n}s`; };
  if (ts === "byo_yomi") return `${d(r.mainTime)} + ${pyStr(r.byoYomiPeriods)}x${d(r.byoYomiTime)}`;
  if (ts === "canadian") return `${d(r.mainTime)} + ${pyStr(r.byoYomiStones)}/${d(r.byoYomiTime)}`;
  if (ts === "absolute") return d(r.mainTime);
  return ts === "none" ? "no clock" : (ts || "");
}

export function kgsSpeed(r: Json): string {
  const total = (r.mainTime || 0) + (r.byoYomiTime || 0) * 10;
  if (r.timeSystem === "none") return "untimed";
  return total < 400 ? "blitz" : "live";
}

/** Python's f"{x:g}" for the scores KGS sends. */
const fmtG = (x: number) => (Number.isInteger(x) ? String(x) : String(Number(x.toPrecision(6))));

interface KgsChatLine { user: string; text: string; t: number; mine: boolean }
interface KgsGame {
  tree: Tree; summary: Json; state: Json; score?: Json; chat?: KgsChatLine[]; undo?: Json | null;
  /** the COMMENT text already read, per sgf node */
  seenComments?: Map<Json, string>;
  /** players not in the game's channel now (KGS's USER_REMOVED / USER_ADDED, and the users list on joining) */
  away?: Set<string>;
  /** players whose leaving was announced (so their coming back is news), and when we joined the game (ms) */
  toldAway?: Set<string>;
  joinedAt?: number;
}

/** What a KGS game lets a player do in Gobana (the page shows only these controls). */
export const KGS_CAPS = { undo: true, chat: true, add_time: true, rematch: true };

/** "ann invites you to a 9x9 free game, komi 6.5" -> "9×9, free, komi 6.5": the invite card already names who's asking. */
export function kgsInviteTerms(text: string): string {
  const t = text.trim(), m = /\binvites you to an? (\d+)x(\d+) (\w+) game(.*)$/i.exec(t);
  return m ? `${m[1]}×${m[2]}, ${m[3]}${m[4]}`.trim() : t;
}

export class KGS implements Adapter {
  readonly name = "kgs";
  readonly label = "KGS";
  session: HttpSession | null = null;
  connected = false;
  user: Json = null;
  error: string | null = null;
  games = new Map<number, KgsGame>();      // channelId -> game
  watching = new Set<number>();
  actives = new Map<number, Json>();       // channelId -> game channel (global ACTIVES list)
  rejoining = new Set<number>();           // our games we asked to join again after signing in
  challenges = new Map<number, Json>();    // channelId -> challenge channel (global CHALLENGES list)
  fanGames = new Map<number, Json>();      // channelId -> game channel (global FANS list: games of players we follow)
  /** our KGS friend lists: lower-case name -> the lists they're on (buddy, censored, fan) */
  friends = new Map<string, Set<string>>();
  listChannels = new Map<number, string>();
  rooms = new Map<number, Json>();
  roomId: number | null = null;
  myChallenge: number | null = null;
  /** answer our open game ourselves (false) or start with whoever answers first (true) */
  autoAccept = true;
  /** people who answered our open game and are waiting for us, when autoAccept is off */
  answers = new Map<string, Json>();
  /** the one player invited to our open game (private challenge), if any */
  invitee: string | null = null;
  /** the terms we posted for our open game (final offers go out on these, whatever the challenger sent) */
  myProposal: Json | null = null;
  /** our open game's terms as KGS reported them when it was posted (CHALLENGE_CREATED) */
  createdProposal: Json | null = null;
  /** What an answer to our open game is compared with: the terms KGS keeps for it (its game summary's initialProposal,
   *  or what CHALLENGE_CREATED reported), which is what a client answering without changing anything sends back —
   *  KGS may store them differently from what we sent (round 36: random colours on KGS and in the answer, but the
   *  answer filed as "different terms: random colours", and neither an open game nor a rematch started by itself).
   *  What we sent only when KGS hasn't said. */
  termsBase(): Json | null { return this.kgsTerms() ?? this.myProposal; }
  /** KGS's own copy of our open game's terms, or null if it hasn't sent one: the global challenge list (a public game),
   *  the room's list (a private one — a rematch or an invitation is only listed in our room: round 37, the rematch was
   *  still compared with the fixed colours we sent although KGS keeps it as random colours), our own CHALLENGE_JOIN,
   *  or what CHALLENGE_CREATED reported. */
  kgsTerms(): Json | null {
    const c = this.myChallenge;
    if (c === null) return null;
    for (const p of [(this.challenges.get(c) || {}).initialProposal, (this.roomChallenges.get(c) || {}).initialProposal,
                     this.joinedProposal.get(c), this.createdProposal]) if (isObj(p)) return p;
    return null;
  }
  /** proposals KGS sent with our joining a challenge channel (CHALLENGE_JOIN), by channel */
  private joinedProposal = new Map<number, Json>();
  /** challenges listed in rooms we're in (private invitations show up only there) */
  roomChallenges = new Map<number, Json>();
  /** games (not challenges) in the room we're in, channel -> game channel entry */
  roomGames = new Map<number, Json>();
  /** private conversation channel per user name */
  convos = new Map<string, number>();
  private convoKey = 1000;
  /** automatch is on with these preferences */
  automatch: Json | null = null;
  pendingAccept = new Map<number, Deferred<Json>>();
  waiters = new Map<string, Deferred<Json>[]>();
  /** one-off answers matched by content (a callback key, a user's name), not only by type */
  private expects: { match: (m: Json) => boolean; d: Deferred<Json> }[] = [];
  private callbackKey = 70000;
  /** messages left in our KGS mailbox while we were away, as the page's private-message events */
  mailbox: Json[] = [];
  archive = new Map<string, Json>();
  overview: Json[] = [];
  private kick = new Signal();
  private displaced = false;
  private loginFailed = false;
  /** KGS said LOGIN_FAILED_KEEP_OUT: wait for the login to be saved again, never retry by a timer */
  private keptOut = false;
  /** when we last told KGS the person did something (WAKE_UP) */
  private lastWake = 0;
  private createKey = 0;
  private stopped = false;
  private loginChanged = false;
  /** Stepped aside: the account signed in on another device. */
  elsewhere = false;
  /** a page opening a game: channel -> waiting for its GAME_JOIN (or a refusal) */
  private joinWait = new Map<number, Deferred<Json>>();
  /** our unfinished games in the archive that aren't loaded on KGS (adjourned: a player left), timestamp -> entry */
  adjourned = new Map<string, Json>();
  private adjournedAt = 0;
  /** Resume of an adjourned game: waiting for KGS to load it and send its GAME_JOIN */
  private loading: { players: string[]; ts: string; d: Deferred<number>; byId?: boolean } | null = null;

  constructor(private hub: Hub) {}

  status(): Json {
    const st: Json = { label: this.label, connected: this.connected, user: this.user, error: this.error, signed_in: Boolean(this.user) };
    if (this.elsewhere) st.elsewhere = true;
    if (this.user) {
      // what the page can offer for starting games here
      st.play_caps = { handicap: true, komi: true, rules: KGS_RULES, private: true, invite: true, choose: true,
                       custom_time: true, automatch: true, rematch: true, ranked_19_only: true,
                       // KGS's AUTOMATCH_CREATE has no board size: automatch games are 19×19 (gobana-reports#29)
                       automatch_sizes: [19] };
      st.automatch = Boolean(this.automatch);
      st.my_seek = this.myChallenge ? { challenge_id: this.myChallenge, invitee: this.invitee, choose: !this.autoAccept,
                                        answers: [...this.answers.values()].map((x) => ({ name: x.name, rank: x.rank })) } : null;
      if (this.mailbox.length) st.mailbox = this.mailbox;     // messages left for us, for a page that wasn't open when they came
    }
    return st;
  }

  async takeBack() { this.elsewhere = false; await this.relogin(); }

  async relogin() {
    this.loginChanged = true;          // reconnect straight away when this session ends (the Python one waited 5 s)
    this.kick.set();
    if (this.connected && this.session) {
      try { await this.post({ type: "LOGOUT" }); } catch { /* it's going anyway */ }
    }
  }

  async start() { this.stopped = false; void this.run(); }

  async stop() {
    this.stopped = true;
    this.kick.set();
    if (this.connected && this.session) await this.post({ type: "LOGOUT" }).catch(() => {});
  }

  private wait(type: string): Deferred<Json> {
    const d = new Deferred<Json>();
    if (!this.waiters.has(type)) this.waiters.set(type, []);
    this.waiters.get(type)!.push(d);
    return d;
  }

  private unwait(type: string, d: Deferred<Json>) {
    const l = this.waiters.get(type);
    if (l && l.includes(d)) l.splice(l.indexOf(d), 1);
  }

  /** Start waiting for a downstream message that matches (before posting what it answers); unexpect() when done. */
  private expect(match: (m: Json) => boolean): { match: (m: Json) => boolean; d: Deferred<Json> } {
    const e = { match, d: new Deferred<Json>() };
    this.expects.push(e);
    return e;
  }
  private unexpect(e: { d: Deferred<Json> }) { this.expects = this.expects.filter((x) => x !== e); }

  /** Post a message and wait for the first downstream message that matches (or time out with this text). */
  private async ask(msg: Json, match: (m: Json) => boolean, ms: number, what: string): Promise<Json> {
    const d = new Deferred<Json>();
    const e = { match, d };
    this.expects.push(e);
    try {
      await this.post(msg);
      return await withTimeout(d.promise, ms, what);
    } finally {
      this.expects = this.expects.filter((x) => x !== e);
    }
  }

  /** The global game list kept for a list channel's kind. */
  private listOf(kind: Json): Map<number, Json> | null {
    return kind === "ACTIVES" ? this.actives : kind === "CHALLENGES" ? this.challenges : kind === "FANS" ? this.fanGames : null;
  }

  private setFriend(user: Json, type: Json, on: boolean) {
    const name = String(isObj(user) ? user.name ?? "" : user ?? "").toLowerCase();
    if (!name || typeof type !== "string") return;
    const s = this.friends.get(name) ?? new Set<string>();
    if (on) s.add(type); else s.delete(type);
    if (s.size) this.friends.set(name, s); else this.friends.delete(name);
  }

  private onList(name: string, type: string): boolean { return Boolean(this.friends.get(name.toLowerCase())?.has(type)); }

  /** Join a user's game archive: ARCHIVE_JOIN (for that user), or ARCHIVE_NONEXISTANT. */
  private askArchive(name: string): Promise<Json> {
    const lc = name.toLowerCase();
    const named = (u: Json) => String(isObj(u) ? u.name ?? "" : u ?? "").toLowerCase() === lc;
    return this.ask({ type: "JOIN_ARCHIVE_REQUEST", name },
      (x) => (x.type === "ARCHIVE_JOIN" && (!x.user || named(x.user))) || (x.type === "ARCHIVE_NONEXISTANT" && (!x.name || named(x.name)))
        || x.type === "ARCHIVE_JOIN_FAILED",
      15000, "KGS didn't send the game archive");
  }

  private nextKey(): number { this.callbackKey = this.callbackKey >= 99999 ? 70001 : this.callbackKey + 1; return this.callbackKey; }

  async history(): Promise<Json[]> {
    if (!this.user) return [];
    await this.loadDismissed();
    // our own archive, not another player's opened at the same moment (a player card)
    const m = await this.askArchive(String(this.user.username));
    if (m.type !== "ARCHIVE_JOIN") return [];
    if (m.channelId !== undefined && m.channelId !== null)
      void this.post({ type: "UNJOIN_REQUEST", channelId: m.channelId }).catch(() => {});
    const meName = String(this.user.username).toLowerCase();
    const out: Json[] = [];
    const unfinished = new Map<string, Json>();
    for (const g of m.games || []) {
      if (g.inPlay) {
        // still being played, or adjourned (a player left and KGS put the game away): offered on Home with Resume
        const pl = g.players || {};
        const mine = ["white", "black"].some((r) => String((pl[r] || {}).name ?? "").toLowerCase() === meName);
        // Only a game this session doesn't know: one it saw end (KGS still lists it as going for a while), or one it
        // has here (going, or adjourned and kept on its own) isn't taken from the archive (round 43: finished games
        // came back on Home as "Adjourned" after a Refresh)
        const ts = String(g.timestamp ?? "");
        const known = this.finishedKeys.has(ts) || [...this.games.keys()].some((cid) => this.adjournKey(cid) === ts);
        if (mine && ts && !known && (pl.white || {}).name && (pl.black || {}).name && !this.dismissed.has(ts))
          unfinished.set(ts, g);
        continue;
      }
      // an unfinished game KGS dropped (score "UNFINISHED") didn't end: not a Completed row (round 46)
      if (!kgsHasResult(g.score) && /UNFINISHED/i.test(String(g.score ?? ""))) continue;
      const pl = g.players || {};
      const w = pl.white || {}, b = pl.black || {};
      if (!w.name || !b.name) continue;                 // reviews, demos, rengo
      const me = String(w.name).toLowerCase() === meName ? "white" : String(b.name).toLowerCase() === meName ? "black" : null;
      if (!me) continue;
      const opp = me === "white" ? b : w;
      const score = g.score;
      let winner: string | null = null, outcome = "";
      if (typeof score === "number") {
        winner = score > 0 ? "black" : score < 0 ? "white" : null;
        outcome = score ? `${fmtG(Math.abs(score))} points` : "Jigo";
      } else if (typeof score === "string") {
        const s = score.toUpperCase();
        winner = s.startsWith("B+") ? "black" : s.startsWith("W+") ? "white" : null;
        outcome = ({ RESIGN: "Resignation", TIME: "Time", FORFEIT: "Forfeit" } as Json)[s.slice(2)] ?? pyTitle(s);
      }
      const ts = g.timestamp || "";
      const hid = `${ts}|${w.name}|${b.name}`;
      this.archive.set(hid, g);
      out.push({ server: this.name, id: hid, ended: String(ts).slice(0, 19).replace("T", " "), t: null, color: me,
                 opponent: opp.name ?? null, opponent_rank: opp.rank ?? "",
                 result: winner === me ? "won" : winner ? "lost" : "", outcome: resultCode(winner, outcome),   // "W+Resign", "B+12.5"
                 size: `${g.size ?? 19}x${g.size ?? 19}`, moves: null,
                 ranked: g.gameType === "ranked", speed: "", name: g.gameType ?? null, utc: true });
    }
    out.sort((a, b) => (a.ended < b.ended ? 1 : a.ended > b.ended ? -1 : 0));
    // adjourned games this device saw: listed until KGS's archive shows them finished (it may not list them yet)
    await this.loadRemembered();
    const finishedTs = new Set((m.games || []).filter((g: Json) => !g.inPlay && g.timestamp && kgsHasResult(g.score)).map((g: Json) => String(g.timestamp)));
    for (const [k, e] of [...this.remembered]) {
      if (e.timestamp && finishedTs.has(String(e.timestamp))) { await this.forgetAdjourned(k); continue; }
      // (what this device kept wins over the archive's summary of the same game: it has the move number — round 43)
      if (!this.dismissed.has(k)) unfinished.set(k, { ...(unfinished.get(k) || {}), ...e });
    }
    this.adjourned = unfinished;
    this.adjournedAt = Date.now();
    this.refreshOverview();
    return out;
  }

  /** adjourned games the person removed from Home (KGS couldn't resume them): their archive timestamps, kept */
  dismissed = new Set<string>();
  private dismissedLoaded = false;
  private async loadDismissed() {
    if (this.dismissedLoaded) return;
    this.dismissedLoaded = true;
    try { for (const t of JSON.parse((await this.hub.platform.storage.get(KGS_DISMISSED)) ?? "[]")) this.dismissed.add(String(t)); } catch { /* none */ }
  }

  /** games this session saw end (their archive keys): KGS's archive keeps listing a game as still going ("inPlay") for a
   *  while after it ends, which put finished games back on Home as "Adjourned" after a Refresh (round 43) */
  finishedKeys = new Set<string>();

  /** adjourned games of ours this device saw (archive key or "ch:<channel>" -> the Home entry), kept in storage: KGS's
   *  archive lists an adjourned game only after a while (round 40: none on Home after a restart, minutes later) */
  remembered = new Map<string, Json>();
  private rememberedLoaded = false;
  private async loadRemembered() {
    await this.loadDismissed();
    if (!this.rememberedLoaded) {
      this.rememberedLoaded = true;
      try {
        for (const e of JSON.parse((await this.hub.platform.storage.get(KGS_REMEMBERED)) ?? "[]"))
          if (isObj(e) && e.key && Date.now() - Number(e.at || 0) < KGS_REMEMBER_DAYS * 86400000) this.remembered.set(String(e.key), e);
      } catch { /* none */ }
    }
    for (const [k, e] of this.remembered) if (!this.adjourned.has(k) && !this.dismissed.has(k)) this.adjourned.set(k, e);
    this.refreshOverview();
  }
  private async saveRemembered() {
    await this.hub.platform.storage.set(KGS_REMEMBERED, JSON.stringify([...this.remembered.values()].slice(-50))).catch(() => {});
  }
  /** The key a game of ours is kept under while adjourned: KGS's archive timestamp, or its channel. */
  adjournKey(cid: number): string {
    const ts = this.games.get(cid)?.summary.timestamp;
    return ts ? String(ts) : `ch:${cid}`;
  }
  /** A game of ours was adjourned: keep it on Home → Active (Resume), here and in storage. */
  async rememberAdjourned(cid: number) {
    const g = this.games.get(cid);
    if (!g || !this.meRole(g.summary.players)) return;
    await this.loadRemembered();
    const key = this.adjournKey(cid), pl = g.summary.players || {};
    if (this.dismissed.has(key)) return;
    const e: Json = { key, timestamp: g.summary.timestamp ?? null, channelId: cid, at: Date.now(),
                      players: { black: { name: (pl.black || {}).name ?? null, rank: (pl.black || {}).rank ?? "" },
                                 white: { name: (pl.white || {}).name ?? null, rank: (pl.white || {}).rank ?? "" } },
                      size: this.rules(cid).size ?? 19, gameType: g.summary.gameType ?? null, moveNum: this.moves(cid).length,
                      ...(g.summary.private ? { private: true } : {}) };
    const old = this.remembered.get(key);
    // (always the latest: the move number and players as they are now — round 42: "moves 0" for a game with 2 moves)
    const changed = !old || JSON.stringify({ ...old, at: 0 }) !== JSON.stringify({ ...e, at: 0 });
    if (old) e.at = old.at;
    this.remembered.set(key, e);
    const listed = this.adjourned.get(key);
    if (!listed || listed.key === key) this.adjourned.set(key, e);   // (an archive entry under that key stays as KGS has it)
    if (changed) { this.hub.platform.log.info(`KGS game ${cid} adjourned: kept on Home (${key}, move ${e.moveNum})`); await this.saveRemembered(); }
    this.refreshOverview();
  }
  /** A game's adjourned flag at joining, or for a moment after: kept on Home only if it's still adjourned once the
   *  join has settled (round 42: every new game was briefly "adjourned" while being joined, and its Home row stayed). */
  rememberLater(cid: number) {
    const g = this.games.get(cid);
    if (!g) return;
    const wait = Math.max(0, (g.joinedAt ?? 0) + this.presenceQuietMs - Date.now());
    if (!wait) { void this.rememberAdjourned(cid).catch(() => {}); return; }
    const t = setTimeout(() => {
      const x = this.games.get(cid);
      if (x === g && x.state.adjourned && this.phase(x) !== "finished") void this.rememberAdjourned(cid).catch(() => {});
    }, wait + 50);
    (t as { unref?: () => void }).unref?.();
  }
  /** Not adjourned any more (over, running again, resumed): off Home and off the remembered list. */
  async forgetAdjourned(key: string) {
    const listed = this.adjourned.delete(key);
    if (this.remembered.delete(key)) await this.saveRemembered();
    if (listed) this.refreshOverview();
  }

  /** Look in the archive for adjourned games again (at most once a minute; Home asks for its games often). */
  private refreshAdjourned(force = false) {
    if (!this.user || (!force && Date.now() - this.adjournedAt < 60000)) return;
    this.adjournedAt = Date.now();
    this.history().catch((e) => this.hub.platform.log.info(`KGS adjourned games: ${errText(e)}`));
  }

  async profile(): Promise<Json> {
    const r = (this.user || {}).rank;
    return { rank: r && r !== "?" ? r : "unranked (KGS shows ?)",
             url: `https://www.gokgs.com/gameArchives.jsp?user=${this.user.username}` };
  }

  /**
   * A player's card: their details channel (rank, locale, name and info, last on, online), the rank graph from it,
   * their recent games from their archive, and their games going on now. Both channels are left again afterwards.
   */
  async playerInfo(m: Json): Promise<Json> {
    const name = String(m.name ?? "").trim();
    if (!/^[A-Za-z0-9]{1,12}$/.test(name)) throw new Error("That isn't a KGS username");
    const lc = name.toLowerCase();
    const named = (u: Json) => String(isObj(u) ? u.name ?? "" : u ?? "").toLowerCase() === lc;
    const det = await this.ask({ type: "DETAILS_JOIN_REQUEST", name },
      (x) => (x.type === "DETAILS_JOIN" && named(x.user)) || (x.type === "DETAILS_NONEXISTANT" && named(x.name)),
      12000, KGS_NO_ANSWER);
    if (det.type === "DETAILS_NONEXISTANT") throw new Error(`There's no KGS player called ${name}`);
    const dch = typeof det.channelId === "number" ? det.channelId : null;
    const [graph, arch] = await Promise.all([
      dch === null ? null : this.ask({ type: "DETAILS_RANK_GRAPH_REQUEST", channelId: dch },
        (x) => x.type === "DETAILS_RANK_GRAPH" && x.channelId === dch, 12000, "no rank graph").catch(() => null),
      this.askArchive(name).catch(() => null),
    ]);
    // leave both channels: a card is a look, not a subscription
    for (const ch of [dch, arch?.type === "ARCHIVE_JOIN" ? arch.channelId : null])
      if (typeof ch === "number") void this.post({ type: "UNJOIN_REQUEST", channelId: ch }).catch(() => {});

    const u = isObj(det.user) ? det.user : { name };
    const who = String(u.name ?? name);
    const out: Json = { name: who, id: who, profile_url: `https://www.gokgs.com/gameArchives.jsp?user=${encodeURIComponent(who)}` };
    if (typeof u.rank === "string" && u.rank && !det.forcedNoRank) out.rank = u.rank;
    const region = /^[a-z]{2,3}[_-]([A-Za-z]{2})\b/.exec(String(det.locale ?? ""));
    if (region) out.country = region[1].toUpperCase();
    const about = [det.personalName, det.personalInfo].map((s) => String(s ?? "").trim()).filter(Boolean).join("\n\n");
    if (about) out.about = about.slice(0, 2000);
    out.online = typeof u.flags === "string" ? u.flags.includes("c") : null;
    if (det.lastOn) out.last_seen = String(det.lastOn);

    const recent: Json[] = [], playing: Json[] = [];
    const seen = new Set<number>();
    const addPlaying = (cid: number, g: Json) => {
      const pl = g.players || {};
      const me = named(pl.black) ? "black" : named(pl.white) ? "white" : null;
      if (!me || g.over || seen.has(cid)) return;
      seen.add(cid);
      const opp = pl[me === "black" ? "white" : "black"] || {};
      playing.push({ game_id: cid, opponent: opp.name ?? null, opponent_rank: opp.rank ?? "" });
    };
    for (const list of [this.actives, this.fanGames, this.roomGames]) for (const [cid, g] of list) addPlaying(cid, g);
    for (const g of arch?.type === "ARCHIVE_JOIN" ? arch.games || [] : []) {
      const pl = g.players || {}, w = pl.white || {}, b = pl.black || {};
      if (!w.name || !b.name) continue;                      // reviews, demos
      const color = named(b) ? "B" : named(w) ? "W" : null;
      if (!color) continue;
      const opp = color === "B" ? w : b;
      if (g.inPlay) {                                         // going on (or adjourned): playing, if KGS has it loaded
        const cid = this.loadedChannel([String(b.name), String(w.name)]);
        if (cid !== null) addPlaying(cid, { players: pl });
        continue;
      }
      const s = g.score;
      let result = "";
      if (typeof s === "number") result = s === 0 ? "draw" : (s > 0) === (color === "B") ? "won" : "lost";
      else if (typeof s === "string" && /^[BW]\+/i.test(s)) result = (s[0].toUpperCase() === color) ? "won" : "lost";
      const ts = String(g.timestamp || "");
      const hid = `${ts}|${w.name}|${b.name}`;
      this.archive.set(hid, g);                               // so the game opens from the card (historyGame)
      recent.push({ opponent: opp.name ?? null, opponent_rank: opp.rank ?? "", color, result,
                    ended: ts.slice(0, 19).replace("T", " "), utc: true, game_id: hid, size: `${g.size ?? 19}x${g.size ?? 19}` });
    }
    recent.sort((a, b) => (a.ended < b.ended ? 1 : a.ended > b.ended ? -1 : 0));
    out.recent = recent.slice(0, 30);
    out.playing = playing;

    // rank graph: one value a day up to midnight GMT; 30k is 0..99, 29k 100..199 …, 0x7fff no rank.
    // On the ranks.ts scale (1k = -1, 1d = 0) the middle of each band is that rank.
    const data = Array.isArray(graph?.rankData) ? graph.rankData : [];
    if (data.length) {
      const now = new Date(), day = 86400000;
      const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      const points: [number, number][] = [];
      data.forEach((v: Json, i: number) => {
        if (typeof v !== "number" || v < 0 || v >= 0x7fff) return;
        points.push([end - (data.length - 1 - i) * day, Math.round((v / 100 - 30.5) * 100) / 100]);
      });
      if (points.length) out.rank_history = { kind: "rank", points };
    }
    const self = who.toLowerCase() === String(this.user?.username ?? "").toLowerCase();
    out.friend = this.onList(who, "buddy");
    out.blocked = this.onList(who, "censored");
    out.fan = this.onList(who, "fan");
    out.can_friend = !self; out.can_block = !self; out.can_fan = !self;
    return out;
  }

  /** Put a player on one of our KGS lists (buddy, censored = blocked, fan = follow their games) or take them off. */
  async setList(m: Json, type: "buddy" | "censored" | "fan"): Promise<Json> {
    const name = String(m.name ?? "").trim();
    if (!/^[A-Za-z0-9]{1,12}$/.test(name)) throw new Error("That isn't a KGS username");
    if (name.toLowerCase() === String(this.user?.username ?? "").toLowerCase()) throw new Error("That's you");
    const on = m.on !== false;
    const key = this.nextKey();
    const r = await this.ask({ type: on ? "FRIEND_ADD" : "FRIEND_REMOVE", callbackKey: key, friendType: type, name },
      (x) => (x.type === "FRIEND_ADD_SUCCESS" || x.type === "FRIEND_REMOVE_SUCCESS" || x.type === "FRIEND_CHANGE_NO_USER") && x.callbackKey === key,
      10000, KGS_NO_ANSWER);
    if (r.type === "FRIEND_CHANGE_NO_USER") throw new Error(`There's no KGS player called ${name}`);
    this.setFriend(r.user ?? name, type, on);
    return { ok: true };
  }

  async historyGame(gid: Json): Promise<Json> {
    const id = String(gid);
    if (!id.includes("|")) return null;     // a live channel id from the game log, not an archive entry
    const [ts, w, ...rest] = id.split("|");
    const b = rest.join("|");
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(ts);
    if (!m) throw new Error(`time data '${ts.slice(0, 19)}' does not match format '%Y-%m-%dT%H:%M:%S'`);
    const base = `https://files.gokgs.com/games/${+m[1]}/${+m[2]}/${+m[3]}/${w}-${b}`;
    let rev = 0;
    try { rev = pyInt((this.archive.get(id) || {}).revision || 0); } catch { rev = 0; }
    const me = (this.user || {}).username;
    const s = this.session ?? new HttpSession(this.hub.platform.http);
    if (rev > 1) {                          // KGS numbers repeat games -2, -3...: open this one, not the first
      const r = await s.get(`${base}-${rev}.sgf`);
      if (r.status === 200) return toSnapshot(r.text, this.name, gid, me, `${base}-${rev}.sgf`);
    }
    for (const suffix of ["", "-2", "-3", "-4", "-5"]) {
      const r = await s.get(base + suffix + ".sgf");
      if (r.status !== 200) break;
      return toSnapshot(r.text, this.name, gid, me, base + suffix + ".sgf");
    }
    throw new Error("KGS archive file not found");
  }

  async post(msg: Json): Promise<void> {
    if (isObj(msg) && msg.channelId !== undefined && msg.channelId !== null)
      this.hub.gamelog.raw(this.name, msg.channelId, "out", { msg });
    if (Date.now() < this.outTraceUntil && isObj(msg))
      this.hub.platform.log.info(`KGS out: ${JSON.stringify({ ...msg, ...("password" in msg ? { password: "[hidden]" } : {}) }).slice(0, 400)}`);
    const s = this.session;
    if (!s) throw new Error("KGS is not connected");
    for (const attempt of [1, 2, 3]) {
      let r;
      try {
        r = await s.request("POST", KGS_URL, { body: JSON.stringify(msg), headers: { "Content-Type": "application/json;charset=UTF-8" } });
      } catch (e) {
        // a kept-alive connection KGS had already closed: try again on a fresh one
        this.hub.platform.log.info(`KGS post ${msg.type} attempt ${attempt}: ${errText(e)}`);
        if (attempt === 3) throw e;
        await sleep(300);
        continue;
      }
      if (r.status !== 200) {
        const a = r.text.indexOf("Message</b> ");
        const b = a >= 0 ? r.text.indexOf("</p>", a) : -1;
        throw new Error(`KGS said ${r.status}: ${a >= 0 && b >= 0 ? r.text.slice(a + 12, b) : r.text.slice(0, 200)}`);
      }
      return;
    }
  }

  async run() {
    let backoff = 5;
    while (!this.stopped) {
      const cred = await this.hub.loginFor(this.name);
      if (!cred) {
        this.error = "no KGS login saved yet";
        this.connected = false;
        this.kick.clear();
        await this.kick.wait(30000);
        continue;
      }
      this.loginChanged = false;
      try {
        this.session = new HttpSession(this.hub.platform.http);
        this.games.clear(); this.actives.clear(); this.challenges.clear(); this.rejoining.clear(); this.fanGames.clear();
        this.roomId = null; this.myChallenge = null; this.answers.clear(); this.automatch = null; this.invitee = null;
        this.roomChallenges.clear(); this.roomGames.clear(); this.convos.clear();     // room membership and challenges end with a session
        this.mailbox = [];                // KGS sends the mailbox again after signing in
        // no timer keeps the account awake: KGS's idle sign-out is the server's rule. WAKE_UP goes only with something
        // the person does (act), and IDLE_WARNING asks them (the page's "Stay signed in")
        // everything Gobana sends for the first 30 s of a session goes to the log (round 45: an adjourned game vanished
        // from KGS about 15 s after Gobana signed in again — this shows whether anything we send is the cause)
        this.outTraceUntil = Date.now() + 30000;
        await this.post({ type: "LOGIN", name: cred[0], password: cred[1], locale: "en_US" });
        while (!this.stopped) {
          const r = await this.session.request("GET", KGS_URL, { timeoutMs: 90000 });
          if (r.status !== 200) break;
          const d = r.text.trim() ? parseJson(r.text) : {};
          if (!isObj(d)) throw new Error("KGS sent something unexpected");
          let stop = false;
          for (const m of d.messages || []) {
            try {
              if ((await this.onMessage(m)) === "logout") stop = true;
            } catch (e) { this.hub.platform.log.error(`KGS message ${m?.type}`, e); }
          }
          if (stop) break;
        }
      } catch (e) {
        this.hub.platform.log.warn(`KGS connection: ${errText(e)}`);
        this.error = `connection: ${errText(e)}`.slice(0, 200);
      }
      const was = this.connected;
      this.connected = false;
      this.user = null;
      if (was) await this.hub.broadcast(this.hub.status());
      if (this.stopped) break;
      if (this.loginChanged) { this.loginChanged = false; this.displaced = false; continue; }
      if (this.displaced) {
        // another device took the account: wait until this one is used again (take_back) or the login is saved
        this.displaced = false;
        this.elsewhere = true;
        await this.hub.broadcast(this.hub.status());
        this.kick.clear();
        while (!this.stopped && !(await this.kickedWithin(3600000))) { /* keep waiting */ }
        this.elsewhere = false;
        continue;
      }
      if (this.keptOut) {
        // KGS's admins blocked this account: never try again by itself, only when the login is saved again
        this.keptOut = false;
        const was = await this.hub.loginFor(this.name);
        while (!this.stopped) {
          this.kick.clear();
          if (await this.kick.wait(60000)) break;          // saved again, take back, or stop
          if (!same(await this.hub.loginFor(this.name), was)) break;
        }
        continue;
      }
      if (this.loginFailed) {
        // don't hammer KGS with a bad password; wait for the login file to change
        this.loginFailed = false;
        const was = await this.hub.loginFor(this.name);
        for (let i = 0; i < 120 && !this.stopped; i++) {
          this.kick.clear();
          await this.kick.wait(10000);
          if (!same(await this.hub.loginFor(this.name), was)) break;
        }
        continue;
      }
      this.kick.clear();
      if (await this.kickedWithin(backoff * 1000)) backoff = 5;
      else backoff = Math.min(backoff * 2, 300);
    }
  }

  private kickedWithin(ms: number): Promise<boolean> {
    return this.kick.wait(ms);
  }

  // ---------- incoming ----------
  async onMessage(m: Json): Promise<string | void> {
    const ty: string = m.type || "";
    const cid = m.channelId ?? null;
    if (cid !== null && this.hub.gamelog.isMine(this.name, cid)) this.hub.gamelog.raw(this.name, cid, "in", { msg: m });
    const ws = this.waiters.get(ty);
    if (ws) { this.waiters.delete(ty); for (const f of ws) f.resolve(m); }
    for (const e of this.expects) if (!e.d.done && e.match(m)) e.d.resolve(m);
    if (cid !== null && this.joinWait.has(cid) && KGS_JOIN_REFUSED.has(ty)) {
      // asked to open a game KGS doesn't have (any more): tell the page instead of leaving it loading
      this.joinWait.get(cid)!.reject(new Error("That game isn't on KGS any more — it may have ended or been adjourned"));
      this.joinWait.delete(cid);
      this.watching.delete(cid);
    }
    if (this.pendingAccept.has(cid) || ty.startsWith("CHALLENGE") || ["GAME_NOTIFY", "JOIN_COMPLETE", "PRIVATE_KEEP_OUT"].includes(ty))
      this.hub.platform.log.info(`KGS ${ty} ${JSON.stringify(m).slice(0, 700)}`);
    else if (Date.now() < this.resumeTraceUntil) this.hub.platform.log.info(`KGS resume reply: ${ty} ${JSON.stringify(m).slice(0, 700)}`);
    else if (Date.now() < this.traceUntil) this.hub.platform.log.info(`KGS trace in: ${ty} ${JSON.stringify(m).slice(0, 700)}`);
    // asked to join a channel we're already in (Resume of a game we never left): that's joined
    if (ty === "CHANNEL_ALREADY_JOINED" && cid !== null && this.joinWait.has(cid) && this.games.has(cid)) {
      this.joinWait.get(cid)!.resolve(cid);
      this.joinWait.delete(cid);
    }
    if (ty === "LOGIN_SUCCESS") {
      const you = m.you || {};
      this.user = { id: you.name ?? null, username: you.name ?? null, rank: you.rank ?? null };
      this.connected = true; this.error = null;
      this.friends.clear();
      for (const f of m.friends || []) this.setFriend(f.user, f.friendType, true);
      // adjourned games this device knows of: on Home at once (KGS's archive can take a quarter of an hour to list one)
      await this.loadRemembered();
      const rooms = (m.rooms || []).filter((r: Json) => r.category === "MAIN").map((r: Json) => r.channelId);
      if (rooms.length) await this.post({ type: "ROOM_NAMES_REQUEST", rooms });
      await this.post({ type: "GLOBAL_LIST_JOIN_REQUEST", list: "ACTIVES" });
      await this.post({ type: "GLOBAL_LIST_JOIN_REQUEST", list: "CHALLENGES" });
      await this.post({ type: "GLOBAL_LIST_JOIN_REQUEST", list: "FANS" });     // games of players we follow, for Watch
      // signed in again after the connection dropped: a new KGS session starts in no game, so join again every game
      // that was open or ours (their GAME_JOIN redraws the board); until then KGS takes moves but never confirms them
      for (const ch of [...this.watching]) {
        if (this.rejoining.has(ch)) continue;
        this.rejoining.add(ch);
        this.hub.platform.log.info(`KGS rejoining game ${ch} after signing in again`);
        await this.post({ type: "JOIN_REQUEST", channelId: ch });
      }
      await this.hub.broadcast(this.hub.status());
    } else if (ty === "GAME_NOTIFY") {
      // KGS says we're in a game we haven't joined (on signing in, or when an adjourned game is loaded again): join it
      const ch = (isObj(m.game) ? m.game.channelId : null) ?? cid;
      if (typeof ch === "number" && !this.games.has(ch) && !this.rejoining.has(ch)) {
        this.rejoining.add(ch);
        this.watching.add(ch);
        await this.post({ type: "JOIN_REQUEST", channelId: ch });
      }
    } else if (ty === "LOAD_FAILED") {
      // a Resume (ROOM_LOAD_GAME) that KGS couldn't do: say so now instead of waiting for the time-out
      const ts = String((m.gameSummary || {}).timestamp ?? "");
      if (this.loading && !this.loading.d.done && (!ts || ts === this.loading.ts)) this.loading.d.reject(new Error(KGS_LOAD_FAILED));
      else await this.hub.broadcast({ ev: "notice", server: this.name, text: KGS_LOAD_FAILED });
    } else if (ty === "GAME_STARTED") {
      // a game we played in was started or loaded again (KGS's own signal for a resumed game)
      const gs = m.gameSummary || {};
      const ts = gs.timestamp !== undefined && gs.timestamp !== null ? String(gs.timestamp) : null;
      if (ts) this.adjourned.delete(ts);
      const ch = gs.channelId ?? cid;
      if (typeof ch === "number") {
        if (!this.games.has(ch) && !this.rejoining.has(ch)) {
          this.rejoining.add(ch);
          this.watching.add(ch);
          await this.post({ type: "JOIN_REQUEST", channelId: ch });
        }
      } else if (ts && this.loading && !this.loading.d.done && this.loading.ts === ts && !this.loading.byId) {
        // no channel named: join it by its start time (KGS's JOIN_GAME_BY_ID); its GAME_JOIN ends the wait
        this.loading.byId = true;
        await this.post({ type: "JOIN_GAME_BY_ID", timestamp: gs.timestamp });
      }
      this.refreshOverview();
    } else if (ty === "LOGIN_FAILED_NO_SUCH_USER" || ty === "LOGIN_FAILED_BAD_PASSWORD") {
      this.error = "KGS login failed: " + (ty.includes("USER") ? "no such user" : "wrong password");
      this.user = null;
      this.loginFailed = true;
      await this.hub.broadcast(this.hub.status());
      return "logout";
    } else if (ty === "LOGIN_FAILED_KEEP_OUT") {
      // an admin blocked this account: say so with KGS's reason, and don't keep trying
      const why = pyStr(m.text ?? "").trim().slice(0, 160);
      this.error = why ? `KGS has blocked this account from signing in: ${why}` : "KGS has blocked this account from signing in";
      this.user = null;
      this.keptOut = true;
      await this.hub.broadcast(this.hub.status());
      return "logout";
    } else if (ty === "IDLE_WARNING") {
      // KGS will sign us out in 10 minutes for doing nothing: ask the person (the page's "Stay signed in" sends wake_up)
      await this.hub.broadcast({ ev: "idle_warning", server: this.name, minutes: 10 });
    } else if (ty === "LOGOUT" || ty === "RECONNECT") {
      if (m.text) this.error = String(m.text).slice(0, 200);
      if (ty === "RECONNECT") {
        // another client signed in with this account; signing in again would throw that one off
        this.displaced = true;
        this.error = "In use on another device (KGS allows one sign-in at a time)";
      }
      return "logout";
    } else if (ty === "ROOM_NAMES") {
      for (const r of m.rooms || []) this.rooms.set(r.channelId, r.name ?? null);
      if (this.roomId === null) {
        for (const [rid, nm] of this.rooms) if (nm && String(nm).toLowerCase().includes("english")) this.roomId = rid;
        if (this.roomId === null && this.rooms.size) this.roomId = this.rooms.keys().next().value!;
        await this.post({ type: "JOIN_REQUEST", channelId: this.roomId });
      }
    } else if (ty === "GLOBAL_GAMES_JOIN") {
      const kind = m.containerType;
      this.listChannels.set(cid, kind);
      const target = this.listOf(kind);
      if (target) {
        for (const g of m.games || []) target.set(g.channelId, g);
        if (kind === "ACTIVES") await this.rejoinMine(m.games || []);
        if (kind === "CHALLENGES") {
          await this.hub.broadcast(this.seeksMsg());
          await this.hub.broadcast(this.botsMsg());
        }
      }
    } else if (ty === "GAME_LIST" || (ty === "ROOM_JOIN" && Array.isArray(m.games))) {
      const kind = this.listChannels.get(cid);
      const target = this.listOf(kind);
      for (const g of m.games || []) {
        if (target) target.set(g.channelId, g);
        else if (g.gameType === "challenge") this.roomChallenges.set(g.channelId, g);
        else this.roomGames.set(g.channelId, g);
        const mine = this.games.get(g.channelId);
        if (mine) Object.assign(mine.summary, g);
      }
      // our own games: the active list only has some of KGS's games, so a game of ours that's still going (the
      // opponent stayed in it while this device was off) is found in its room's list
      if (kind === "ACTIVES" || !target) await this.rejoinMine((m.games || []).filter((g: Json) => g.gameType !== "challenge"));
      if (kind === "CHALLENGES") await this.hub.broadcast(this.seeksMsg());
    } else if (ty === "GAME_CONTAINER_REMOVE_GAME") {
      const kind = this.listChannels.get(cid);
      const gid = m.gameId;
      if (kind === "ACTIVES") this.actives.delete(gid);
      else if (kind === "FANS") this.fanGames.delete(gid);
      else if (kind === "CHALLENGES" && this.challenges.delete(gid)) await this.hub.broadcast(this.seeksMsg());
      else { this.roomChallenges.delete(gid); this.roomGames.delete(gid); }
    } else if (ty === "GAME_JOIN") {
      let g = this.games.get(cid);
      if (!g) { g = { tree: new Tree(), summary: {}, state: {} }; this.games.set(cid, g); }
      g.tree = new Tree();
      g.tree.apply(m.sgfEvents);
      g.seenComments = new Map();
      g.chat = [];
      for (const line of this.commentLines(g, m.sgfEvents)) g.chat.push(line);
      if (g.chat.length > 200) g.chat.splice(0, g.chat.length - 200);
      const gs = m.gameSummary || {};
      Object.assign(g.summary, { players: gs.players || {}, gameType: gs.gameType ?? null });
      // the game's archive key (KGS's timestamp) and private flag: what Resume needs to load it again once adjourned
      if (gs.timestamp !== undefined && gs.timestamp !== null) g.summary.timestamp = String(gs.timestamp);
      if (gs.private) g.summary.private = true;
      g.joinedAt = Date.now();
      // who is in the game's channel: a player not among its users has left (disconnected, or closed the game)
      if (Array.isArray(m.users)) {
        const here = new Set(m.users.map((u: Json) => String(isObj(u) ? u.name ?? "" : u ?? "")));
        g.away = new Set(["black", "white"].map((r) => String(((gs.players || {})[r] || {}).name ?? "")).filter((n) => n && !here.has(n)));
        // a player still missing once the join has settled really isn't there: the game screen says so then
        if (g.away.size && this.presenceQuietMs > 0) {
          const t = setTimeout(() => { if (this.games.get(cid) === g && g.away?.size) void this.gameChanged(cid).catch(() => {}); }, this.presenceQuietMs + 50);
          (t as { unref?: () => void }).unref?.();
        }
      }
      if (this.actives.has(cid)) Object.assign(g.summary, this.actives.get(cid));
      this.updateState(g, m);
      this.rejoining.delete(cid);
      this.joinWait.get(cid)?.resolve(cid);
      this.joinWait.delete(cid);
      const names = ["black", "white"].map((r) => String(((g.summary.players || {})[r] || {}).name ?? "")).filter(Boolean);
      if (this.loading && this.meRole(g.summary.players) && this.loading.players.every((p) => names.includes(p))) {
        this.watching.add(cid);
        // the game we asked KGS to load: its archive key is the one we loaded it by
        if (!g.summary.timestamp && this.loading.ts && this.loading.ts !== "undefined") g.summary.timestamp = this.loading.ts;
        this.loading.d.resolve(cid);
      }
      // joined while adjourned: kept on Home if it still is once the join has settled; loaded and running: this game's
      // own Home row goes — only its own (round 42: a new game with the same opponent took the old game's row with it)
      if (g.state.adjourned) this.rememberLater(cid);
      else await this.forgetAdjourned(this.adjournKey(cid));
      await this.gameChanged(cid);
      this.refreshOverview();
    } else if (ty === "GAME_UNDO_REQUEST" && this.games.has(cid)) {
      // the opponent asks to take back their last move; we answer with undo_accept or just don't (KGS has no "no")
      const g = this.games.get(cid)!;
      const role = m.role === "black" || m.role === "white" ? m.role : this.oppRole(g);   // KGS says whose undo it is
      const by = (m.user || {}).name ?? ((g.summary.players || {})[role ?? ""] || {}).name ?? null;
      g.undo = { by, role, state: "asked" };
      await this.hub.broadcast({ ev: "undo", server: this.name, game_id: cid, undo: g.undo });
    } else if ((ty === "CHAT" || ty === "ANNOUNCE" || ty === "ANNOUNCE_TO_PLAYERS" || ty === "MODERATED_CHAT") && this.games.has(cid)) {
      const g = this.games.get(cid)!;
      const user = (m.user || {}).name ?? "";
      const line = { user, text: String(m.text ?? ""), t: Date.now(), mine: user === this.user?.username };
      (g.chat ||= []).push(line);
      if (g.chat.length > 200) g.chat.splice(0, g.chat.length - 200);
      await this.hub.broadcast({ ev: "chat", server: this.name, game_id: cid, line });
    } else if (ty === "GAME_UPDATE" && this.games.has(cid)) {
      const g0 = this.games.get(cid)!;
      const before = this.moves(cid);
      g0.tree.apply(m.sgfEvents);
      const mv = this.moves(cid);
      // players' chat arrives as the COMMENT on the current move, not as CHAT
      for (const line of this.commentLines(g0, m.sgfEvents)) {
        (g0.chat ||= []).push(line);
        if (g0.chat.length > 200) g0.chat.splice(0, g0.chat.length - 200);
        await this.hub.broadcast({ ev: "chat", server: this.name, game_id: cid, line });
      }
      // a move (or a take-back) answers any open undo request; a chat line doesn't
      if (g0.undo && !same(mv, before)) { g0.undo = null; await this.hub.broadcast({ ev: "undo", server: this.name, game_id: cid, undo: null }); }
      if (mv.length === before.length + 1 && same(mv.slice(0, -1), before)) {
        await this.hub.broadcast({ ev: "move", server: this.name, game_id: cid, x: mv[mv.length - 1][0], y: mv[mv.length - 1][1] });
        await this.hub.broadcast({ ev: "removed", server: this.name, game_id: cid, removed: this.dead(cid) });
      } else {
        await this.gameChanged(cid);
      }
      this.refreshOverview();
    } else if (ty === "GAME_STATE" && this.games.has(cid)) {
      const g = this.games.get(cid)!;
      const oldPhase = this.phase(g), oldDone = g.state.doneId, wasHalted = this.halted(g);
      const doneSent = () => `${!!g.state.whiteDoneSent},${!!g.state.blackDoneSent}`, oldSent = doneSent();
      this.updateState(g, m);
      // a new phase, or adjourned/paused began or ended: the game view's Adjourned note and Resume come and go
      if (this.halted(g) !== wasHalted) this.hub.platform.log.info(`KGS game ${cid} ${this.halted(g) ? "adjourned or paused" : "running again"}`);
      // adjourned: kept on Home → Active (Resume) from now on, across a restart, even before KGS's archive lists it
      if (g.state.adjourned && this.phase(g) !== "finished") this.rememberLater(cid);
      else if (!g.state.adjourned) await this.forgetAdjourned(this.adjournKey(cid));
      // (an accepted score — ours or theirs — or KGS clearing it after a re-mark: the view's "You accepted" changes)
      if (this.phase(g) !== oldPhase || this.halted(g) !== wasHalted || doneSent() !== oldSent) await this.gameChanged(cid);
      else {
        await this.hub.broadcast({ ev: "clock", server: this.name, game_id: cid, clock: this.clock(cid) });
        // the dead-stone marks moved on (anyone's change, our own included): Accept must approve these, not the old ones
        if (g.state.doneId !== oldDone)
          await this.hub.broadcast({ ev: "marks", server: this.name, game_id: cid, done_id: g.state.doneId ?? 0, removed: this.dead(cid) });
      }
      this.refreshOverview();
    } else if (ty === "GAME_OVER" && this.games.has(cid)) {
      const g = this.games.get(cid)!;
      g.state.over = true;
      g.score = m.score ?? null;
      this.finishedKeys.add(this.adjournKey(cid));         // (KGS's archive lists it as unfinished for a while yet)
      await this.forgetAdjourned(this.adjournKey(cid));   // (over: nothing to resume)
      await this.gameChanged(cid);
      this.refreshOverview();
    } else if ((ty === "USER_REMOVED" || ty === "USER_ADDED") && this.games.has(cid)) {
      // a player left the game's channel (disconnected, or closed the game) or came back (round 39: the opponent's
      // tablet slept, KGS stopped the clocks, and Gobana kept saying "Waiting for opponent…")
      const g = this.games.get(cid)!, name = String((m.user || {}).name ?? "");
      const pl = g.summary.players || {}, isPlayer = ["black", "white"].some((r) => (pl[r] || {}).name === name);
      if (name && isPlayer && name !== this.user?.username) {
        const away = (g.away ||= new Set()), told = (g.toldAway ||= new Set());
        const was = away.has(name);
        if (ty === "USER_REMOVED") away.add(name); else away.delete(name);
        if (was !== away.has(name) && this.phase(g) !== "finished") {
          this.hub.platform.log.info(`KGS game ${cid}: ${name} ${ty === "USER_REMOVED" ? "left" : "came back"}`);
          await this.gameChanged(cid);
          // said only for real changes once the game has settled: the player list KGS sends while we join a game
          // (its players arriving one by one) is no news (round 41: "<A> is back" at the start of every game).
          // "is back" only after "left" was said.
          const settled = Date.now() - (g.joinedAt ?? 0) >= this.presenceQuietMs;
          if (ty === "USER_REMOVED" && settled) told.add(name);
          if (ty === "USER_REMOVED" ? settled : told.delete(name))
            await this.hub.broadcast({ ev: "notice", server: this.name,
              text: ty === "USER_REMOVED" ? `${name} left your KGS game` : `${name} is back in your KGS game` });
        }
      }
    } else if (ty === "GAME_TIME_EXPIRED") {
      await this.post({ type: "GAME_TIME_EXPIRED", channelId: cid });
    } else if (ty === "CHALLENGE_JOIN" || (ty === "CHANNEL_ALREADY_JOINED" && this.pendingAccept.has(cid))) {
      // ALREADY_JOINED: answering again after being declined (we're still in the challenge), so submit again
      if (ty === "CHALLENGE_JOIN") {
        if (!this.challenges.has(cid)) this.challenges.set(cid, {});
        Object.assign(this.challenges.get(cid)!, m.gameSummary || {});
        const jp = isObj(m.proposal) ? m.proposal : isObj(m.initialProposal) ? m.initialProposal : null;
        if (jp) this.joinedProposal.set(cid, structuredClone(jp));
      }
      const fut = this.pendingAccept.get(cid);
      if (fut && !fut.done) {
        const prop = (this.challenges.get(cid) || {}).initialProposal || (this.roomChallenges.get(cid) || {}).initialProposal
          || m.initialProposal;
        if (!prop) fut.reject(new Error("challenge has no proposal"));
        else {
          this.hub.platform.log.info(`KGS submitting ${JSON.stringify(this.fillMe(prop))}`);
          await this.post({ type: "CHALLENGE_SUBMIT", channelId: cid, ...this.fillMe(prop) });
        }
      }
    } else if (ty === "AUTOMATCH_STATUS") {
      // the server's word on whether automatch is on (it turns itself off once it finds a game)
      const on = Boolean(m.enabled);
      if (on !== Boolean(this.automatch)) {
        this.automatch = on ? (this.automatch || {}) : null;
        await this.hub.broadcast({ ev: "automatch", server: this.name, on, prefs: this.automatch });
      }
    } else if (ty === "FRIEND_ADD_SUCCESS" || ty === "FRIEND_REMOVE_SUCCESS") {
      this.setFriend(m.user, m.friendType, ty === "FRIEND_ADD_SUCCESS");
    } else if (ty === "MESSAGES") {
      // our mailbox: messages people left while we were away. They reach the page as private messages (kept in
      // status too, for a page that connects later) and leave KGS's mailbox once the page has them (mailbox_done).
      const known = new Set(this.mailbox.map((x) => x.id));
      for (const x of m.messages || []) {
        const from = String(isObj(x.user) ? x.user.name ?? "" : x.user ?? "");
        if (!from) continue;
        const time = String(x.time ?? "");
        const pm = { ev: "pm", server: this.name, from, text: pyStr(x.text ?? "").slice(0, 1000),
                     at: Date.parse(time) || Date.now(), id: `kgs-mail:${time}|${from}`, mailbox: true, time };
        if (known.has(pm.id)) continue;
        this.mailbox.push(pm);
        await this.hub.broadcast(pm);
      }
    } else if (ty === "CONVO_JOIN") {
      const who = (m.user || {}).name;
      if (who) this.convos.set(who, cid);
    } else if (ty === "CHAT" && [...this.convos.values()].includes(cid)) {
      // a private message; game invitations from Gobana carry the challenge and room so the app can open them
      const who = pyStr((m.user || {}).name);
      if (who !== this.user?.username) {
        const inv = /\(KGS challenge (\d+) in room (\d+)\)/.exec(String(m.text ?? ""));
        if (inv) await this.hub.broadcast({ ev: "invite", server: this.name, from: who, challenge_id: Number(inv[1]),
                                             room_id: Number(inv[2]), text: kgsInviteTerms(String(m.text).replace(inv[0], "")) });
        else await this.hub.broadcast({ ev: "pm", server: this.name, from: who, text: pyStr(m.text).slice(0, 1000), at: Date.now() });
      }
    } else if (ty === "CHALLENGE_CREATED" && m.callbackKey === this.createKey) {
      this.myChallenge = (m.game || {}).channelId ?? null;
      // the terms as KGS keeps them (what answers echo): the base for "did they change anything?"
      this.createdProposal = isObj(m.game?.initialProposal) ? structuredClone(m.game.initialProposal) : null;
      this.hub.platform.log.info(`KGS our challenge is channel ${this.myChallenge}`);
    } else if (ty === "CHALLENGE_SUBMIT" && cid === this.myChallenge) {
      // someone answered our open game: offer them the game as proposed; they answer with CHALLENGE_ACCEPT.
      // Only the owner sends CHALLENGE_PROPOSAL; CHALLENGE_SUBMIT is the challenger's message, and KGS ignores it
      // from the owner (open games posted from Gobana never started until this was fixed).
      const who = pyStr((m.user || {}).name);
      if (this.invitee && who !== this.invitee) {
        await this.post({ type: "CHALLENGE_DECLINE", channelId: cid, name: who });     // not the player we invited
      } else if (this.autoAccept || this.invitee) {
        let diff = kgsTermsDiff(this.termsBase(), m.proposal || {}, this.user.username);
        // Random colours where we sent fixed ones is KGS's doing, not theirs, when KGS keeps the game that way — and
        // for the player we invited (a rematch), whose client shows and sends back the game as KGS lists it, even
        // before KGS's copy reached us. Offering our fixed colours back would only make their client leave.
        const kept = this.kgsTerms();
        if (diff.length === 1 && diff[0] === "random colours" && (m.proposal || {}).nigiri
            && ((kept && kept.nigiri) || (this.invitee && who === this.invitee))) {
          this.hub.platform.log.info(`KGS answer from ${who}: random colours as KGS keeps the game (${kept ? "its copy" : "invited player"}) — the same game`);
          diff = [];
        }
        if (!diff.length) {
          await this.post({ type: "CHALLENGE_PROPOSAL", channelId: cid, ...upstream(m.proposal || {}) });
          await this.hub.broadcast({ ev: "notice", server: this.name, text: `${who} answered your KGS game — starting` });
        } else {
          this.hub.platform.log.info(`KGS answer from ${who} differs (${diff.join(", ")}): ours ${JSON.stringify(this.termsBase()).slice(0, 400)} theirs ${JSON.stringify(m.proposal || {}).slice(0, 400)}`);
          // their terms aren't the game we posted: offering ours back makes their client leave, accepting theirs
          // silently would ignore what was chosen here (the colour, usually). The person decides in Play.
          this.answers.set(who, { name: who, rank: (m.user || {}).rank ?? "", proposal: m.proposal || {}, diff });
          await this.hub.broadcast(this.answersMsg());
          await this.hub.broadcast({ ev: "notice", server: this.name,
            text: `${who} answered your KGS game with different terms (${diff.join(", ")}) — play or decline in the Play tab` });
        }
      } else {
        this.answers.set(who, { name: who, rank: (m.user || {}).rank ?? "", proposal: m.proposal || {},
                                diff: kgsTermsDiff(this.termsBase(), m.proposal || {}, this.user.username) });
        await this.hub.broadcast(this.answersMsg());
      }
    } else if (ty === "CHALLENGE_CANT_PLAY_RANKED" || ty === "CHALLENGE_NOT_CREATED" || ty === "AUTOMATCH_CREATE_FAILED") {
      await this.hub.broadcast({ ev: "notice", server: this.name, text: `KGS refused: ${ty.toLowerCase().replace(/_/g, " ")}` });
    } else if (ty === "CHALLENGE_PROPOSAL" && this.pendingAccept.has(cid)) {
      // the owner offered us their final proposal: accept it
      await this.post({ type: "CHALLENGE_ACCEPT", channelId: cid, ...upstream(m.proposal || {}) });
    } else if (ty === "CHALLENGE_DECLINE") {
      const fut = this.pendingAccept.get(cid);
      this.pendingAccept.delete(cid);
      fut?.reject(new Error("the challenge owner declined"));
    } else if (ty === "CHALLENGE_FINAL") {
      const gid = m.gameChannelId ?? null;
      const fut = this.pendingAccept.get(cid);
      this.pendingAccept.delete(cid);
      fut?.resolve(gid);
      if (cid === this.myChallenge) { this.myChallenge = null; this.answers.clear(); this.invitee = null; await this.myGameChanged(); }
      if (gid) this.watching.add(gid);
      this.refreshOverview();
    } else if (ty === "UNJOIN" || ty === "CLOSE") {
      if (this.games.has(cid) && !this.watching.has(cid)) this.games.delete(cid);
    }
  }

  updateState(g: KgsGame, m: Json) {
    for (const k of ["actions", "clocks", "doneId", "whiteDoneSent", "blackDoneSent", "over", "adjourned", "paused", "score"])
      if (k in m) g.state[k] = m[k];
    if (m.type === "GAME_STATE" || m.type === "GAME_JOIN") {
      // a full state: KGS leaves a flag out when it's false, so a flag that's missing has cleared (an adjourned game
      // that's running again, a pause that's over). "over" stays: a finished game doesn't start again.
      for (const k of KGS_STATE_FLAGS) g.state[k] = Boolean(m[k]);
    }
    if ("score" in m) g.score = m.score;
  }

  /** Adjourned or paused: the clock doesn't run and the game view shows Resume. */
  private halted(g: KgsGame): boolean { return Boolean(g.state.adjourned || g.state.paused); }

  // ---------- normalising ----------
  phase(g: KgsGame): string {
    const st = g.state;
    if (st.over || (g.score !== undefined && g.score !== null)) return "finished";
    if ((st.actions || []).some((a: Json) => a.action === "SCORE")) return "stone removal";
    return "play";
  }

  moves(cid: number): Json[][] {
    const t = this.games.get(cid)!.tree;
    const out: Json[][] = [];
    for (const nid of t.path()) for (const q of t.props.get(nid) || []) if (q.name === "MOVE") out.push([...locXy(q.loc), q.color ?? null]);
    return out;
  }

  dead(cid: number): Json[][] {
    const t = this.games.get(cid)!.tree;
    const path = t.path();
    if (!path.length) return [];
    return (t.props.get(path[path.length - 1]) || []).filter((q) => q.name === "DEAD").map((q) => [...locXy(q.loc)]);
  }

  /** Our unfinished games in KGS's active list that we haven't joined (after a restart or reconnect): join them, so
   *  they show up on Home and their clocks and moves come in. */
  async rejoinMine(games: Json[]) {
    for (const g of games) {
      const cid = g.channelId;
      if (!cid || g.over || this.games.has(cid) || this.rejoining.has(cid) || !this.meRole(g.players)) continue;
      this.rejoining.add(cid);
      this.watching.add(cid);
      this.hub.platform.log.info(`KGS rejoining our game ${cid}`);
      await this.post({ type: "JOIN_REQUEST", channelId: cid });
    }
  }

  /** A game between these two players that KGS has loaded (in the active list or our room's), or null. */
  /** A game of ours with these two players that we had here and that KGS didn't finish for good (still going, or one
   *  "resigned" before its first move that KGS kept unfinished): its channel, to join again. */
  knownChannel(names: string[]): number | null {
    for (const [cid, g] of [...this.games].reverse()) {
      const pl = g.summary.players || {};
      const both = [String((pl.black || {}).name ?? ""), String((pl.white || {}).name ?? "")];
      // (an adjourned one isn't loaded on KGS any more: it has to be loaded again, not just opened)
      if (this.meRole(pl) && names.every((n) => both.includes(n)) && this.phase(g) !== "finished" && !g.state.adjourned) return cid;
    }
    return null;
  }

  /** The channel of the game behind a Home "adjourned" row, if KGS still has it loaded: one of our games under that
   *  key, or a listed game with that archive timestamp; by the players only for a row without a timestamp. */
  channelFor(key: string, a: Json): number | null {
    for (const [cid] of this.games) if (this.adjournKey(cid) === key) return cid;
    const ts = a.timestamp ? String(a.timestamp) : null;
    const pl = a.players || {};
    const names = [String((pl.black || {}).name), String((pl.white || {}).name)];
    if (ts) {
      for (const list of [this.actives, this.roomGames])
        for (const [cid, g] of list) if (g.timestamp !== undefined && String(g.timestamp) === ts && !g.over) return cid;
      // a listed game with these players and no timestamp of its own — not one we're playing now (a new game with the
      // same opponent is another game)
      for (const list of [this.actives, this.roomGames])
        for (const [cid, g] of list) {
          const gp = g.players || {}, both = [String((gp.black || {}).name ?? ""), String((gp.white || {}).name ?? "")];
          const playing = this.games.has(cid) && !this.games.get(cid)!.state.adjourned;
          if (g.timestamp === undefined && !g.over && !playing && names.every((n) => both.includes(n))) return cid;
        }
      return null;
    }
    return this.loadedChannel(names) ?? this.knownChannel(names);
  }
  /** until when every KGS message is logged (a Resume in progress) */
  private resumeTraceUntil = 0;
  /** until when every KGS message is logged (a post in progress) */
  private traceUntil = 0;
  /** until when everything Gobana sends is logged (the start of a session) */
  private outTraceUntil = 0;

  loadedChannel(names: string[]): number | null {
    for (const list of [this.actives, this.roomGames]) {
      for (const [cid, g] of list) {
        const pl = g.players || {};
        const both = [String((pl.black || {}).name ?? ""), String((pl.white || {}).name ?? "")];
        if (!g.over && names.every((n) => both.includes(n))) return cid;
      }
    }
    return null;
  }

  /**
   * New chat lines in these sgfEvents. KGS keeps a game's chat as the COMMENT of the move it was said on, re-sending the
   * whole comment ("name [rank]: text\n" per line) each time it grows, so only the part not seen before is new.
   */
  commentLines(g: KgsGame, events: Json[] | null | undefined): KgsChatLine[] {
    const seen = (g.seenComments ||= new Map());
    const out: KgsChatLine[] = [];
    for (const e of events || []) {
      const props = e.type === "PROP_GROUP_ADDED" ? (e.props || []) : (e.type === "PROP_ADDED" || e.type === "PROP_CHANGED") ? [e.prop] : [];
      for (const p of props) {
        if (p?.name !== "COMMENT" || typeof p.text !== "string") continue;
        const was = seen.get(e.nodeId) ?? "";
        if (p.text === was) continue;
        const fresh = p.text.startsWith(was) ? p.text.slice(was.length) : p.text;
        seen.set(e.nodeId, p.text);
        for (const raw of fresh.split("\n")) {
          if (!raw.trim()) continue;
          const mm = /^(\S+) \[[^\]]*\]: ?([\s\S]*)$/.exec(raw);
          const user = mm ? mm[1] : "";
          out.push({ user, text: mm ? mm[2] : raw, t: Date.now(), mine: !!user && user === this.user?.username });
        }
      }
    }
    return out;
  }

  /** The opponent's role in one of our games. */
  oppRole(g: KgsGame): string | null {
    const me = this.meRole(g.summary.players);
    return me === "black" ? "white" : me === "white" ? "black" : null;
  }

  meRole(players: Json): string | null {
    if (!this.user) return null;
    for (const [role, u] of Object.entries<Json>(players || {}))
      if ((u || {}).name === this.user.username && (role === "black" || role === "white")) return role;
    return null;
  }

  toMove(g: KgsGame): string | null {
    const players = g.summary.players || {};
    for (const a of g.state.actions || []) {
      if (a.action === "MOVE") {
        const nm = (a.user || {}).name;
        for (const [role, u] of Object.entries<Json>(players))
          if ((u || {}).name === nm && (role === "black" || role === "white")) return role;
      }
    }
    for (const [role, c] of Object.entries<Json>(g.state.clocks || {})) if (c.running) return role;
    return null;
  }

  rules(cid: number): Json {
    return this.games.get(cid)!.tree.find("RULES") || {};
  }

  clock(cid: number): Json {
    const g = this.games.get(cid)!;
    const rules = this.rules(cid);
    const side = (c: Json) => {
      c = c || {};
      let per = c.periodsLeft ?? null;
      // KGS sends periodsLeft 0 (or nothing) while main time lasts; in byo-yomi it counts down from the full number
      if ((per === null || per === 0) && rules.timeSystem === "byo_yomi" && (c.time ?? 0) > 0) per = rules.byoYomiPeriods ?? 0;
      const pt = per ? (rules.byoYomiTime ?? 0) : 0;
      // a timed game's clock with nothing left (KGS after a loss on time: time 0, no periods) ran out — 0:00, not
      // "No time limit" (round 36)
      if (rules.timeSystem && rules.timeSystem !== "none" && (c.time ?? 0) <= 0 && !per)
        return { main: 0, periods: 0, period_time: rules.byoYomiTime ?? 0, out: true };
      return { main: c.time ?? 0, periods: per || 0, period_time: pt };
    };
    const cl = g.state.clocks || {};
    if (!Object.keys(cl).length) return { to_move: this.toMove(g), black: null, white: null, elapsed: 0 };
    const running = Object.values<Json>(cl).some((c) => c.running);
    // the opponent out of the game with KGS's clocks stopped: shown stopped, not as a game running normally
    const stopped = Boolean(this.oppAway(g)) && !running;
    return { to_move: this.toMove(g), black: side(cl.black), white: side(cl.white), elapsed: 0,
             paused: Boolean(g.state.paused || g.state.adjourned || stopped),
             ...(g.state.adjourned ? { adjourned: true } : {}),
             last_move: running ? 1 : null };
  }

  /** The opponent's name while they're out of a game of ours still going (they left its channel), else null. */
  oppAway(g: KgsGame): string | null {
    const me = this.meRole(g.summary.players);
    if (!me || this.phase(g) === "finished") return null;
    const opp = String(((g.summary.players || {})[me === "black" ? "white" : "black"] || {}).name ?? "");
    // (not while we're still joining: KGS's player list then fills in a moment later)
    if (Date.now() - (g.joinedAt ?? 0) < this.presenceQuietMs) return null;
    return opp && g.away?.has(opp) ? opp : null;
  }

  norm(cid: number): Json {
    const g = this.games.get(cid)!;
    const t = g.tree;
    const rules = this.rules(cid);
    const size = rules.size || g.summary.size || 19;
    const init: Json = { black: [], white: [] };
    for (const q of t.props.get(t.root) || [])
      if (q.name === "ADDSTONE" && (q.color === "black" || q.color === "white")) init[q.color].push([...locXy(q.loc)]);
    const players = g.summary.players || {};
    const pl = (role: string) => { const u = players[role] || {}; return { id: u.name ?? null, name: u.name ?? null, rank: u.rank ?? "" }; };
    const mv = this.moves(cid);
    const hc = rules.handicap || 0;
    // KGS handicap stones are placed as Black's first moves
    const freeHc = hc > 1 && mv.length >= 1 && mv.slice(0, Math.min(hc, mv.length)).every((x) => x[2] === "black");
    const first = mv.length ? mv[0][2] : (hc && !freeHc ? "white" : "black");
    const score = g.score;
    let winner: string | null = null, outcome: string | null = null;
    if (typeof score === "number") {
      winner = score > 0 ? "black" : score < 0 ? "white" : null;
      outcome = `${Math.abs(score)} points`;
    } else if (typeof score === "string" && score.includes("+")) {
      winner = score.startsWith("B") ? "black" : "white";
      // the same words as the archive and the other servers ("Resignation"), not KGS's code ("resign")
      const code = score.slice(score.indexOf("+") + 1);
      outcome = ({ RESIGN: "Resignation", TIME: "Time", FORFEIT: "Forfeit" } as Json)[code.toUpperCase()] ?? code.toLowerCase();
    }
    return {
      server: this.name, id: cid, name: g.summary.name ?? null,
      width: size, height: size, black: pl("black"), white: pl("white"),
      initial: init, initial_player: first, handicap: hc, free_handicap: freeHc,
      komi: rules.komi ?? null, rules: rules.rules ?? null,
      moves: mv.map((x) => [x[0], x[1]]), phase: this.phase(g), removed: this.dead(cid),
      outcome: outcome === null ? null : resultCode(winner, outcome), winner, clock: this.clock(cid),
      speed: g.summary.gameType ?? null, time: kgsTime(rules),
      // the opponent out of the game: said on the game screen with what to do (an adjourned game says it its own way)
      ...(this.oppAway(g) ? { opp_away: this.oppAway(g),
        // (left on our turn: KGS adjourns only after our move, so say the move still counts — round 43)
        ...(g.state.adjourned ? {} : { status_note: !Object.values<Json>(g.state.clocks || {}).some((c) => c.running) ? KGS_OPP_LEFT_STOPPED
                                         : this.toMove(g) === this.meRole(players) ? KGS_OPP_LEFT_YOUR_MOVE : KGS_OPP_LEFT_RUNNING,
                                       status_vars: [this.oppAway(g)] }) } : {}),
      me: this.meRole(players), url: "", can_mark: true,
      done_id: g.state.doneId ?? 0,       // which dead-stone marks this board shows
      // we accepted these marks (KGS's whiteDoneSent / blackDoneSent; KGS clears it when the marks change)
      accepted: this.phase(g) === "stone removal" && !!this.meRole(players) && !!g.state[`${this.meRole(players)}DoneSent`],
      caps: KGS_CAPS, chat: (g.chat || []).slice(-100), undo: g.undo ?? null,
    };
  }

  async gameChanged(cid: number) {
    await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(cid) });
  }

  refreshOverview() {
    const games: Json[] = [];
    for (const [cid, g] of this.games) {
      const players = g.summary.players || {};
      const me = this.meRole(players);
      if (!me) continue;
      const ph = this.phase(g);
      if (ph === "finished") continue;
      if (g.state.adjourned) continue;                   // (adjourned: KGS put it away — its Resume row below)
      const opp = players[me === "black" ? "white" : "black"] || {};
      const sz = this.rules(cid).size ?? 19;
      games.push({ server: this.name, id: cid, name: g.summary.name ?? null, size: `${sz}x${sz}`,
                   opponent: opp.name ?? null, opponent_rank: opp.rank ?? "", color: me,
                   my_turn: ph === "play" && this.toMove(g) === me, phase: ph,
                   speed: g.summary.gameType ?? null, moves: this.moves(cid).length });
    }
    // adjourned games KGS has put away: on Home with Resume (resuming loads them again)
    const meName = String(this.user?.username ?? "").toLowerCase();
    // the archive still lists a game that's being played again (loaded, running): that one is already on Home. Only
    // that same game — not any game with the same opponent (round 42: a new game hid the old game's Resume row)
    const running = new Set<string>();
    for (const [cid, g] of this.games) if (this.meRole(g.summary.players) && this.phase(g) !== "finished" && !g.state.adjourned) running.add(this.adjournKey(cid));
    // (newest first, the same order every time: a Refresh reshuffled them — round 43)
    const adjOrder = [...this.adjourned].sort((x, y) => String(y[1].timestamp ?? y[1].at ?? "").localeCompare(String(x[1].timestamp ?? x[1].at ?? "")));
    for (const [ts, a] of adjOrder) {
      if (running.has(ts)) continue;
      const pl = a.players || {};
      const me = String((pl.black || {}).name ?? "").toLowerCase() === meName ? "black" : "white";
      const opp = pl[me === "black" ? "white" : "black"] || {};
      const started = a.timestamp ? String(a.timestamp) : a.at ? new Date(Number(a.at)).toISOString() : null;
      games.push({ server: this.name, id: `adjourned:${ts}`, timestamp: ts, name: null, size: `${a.size ?? 19}x${a.size ?? 19}`,
                   opponent: opp.name ?? null, opponent_rank: opp.rank ?? "", color: me, my_turn: false, phase: "adjourned",
                   adjourned: true, speed: a.gameType ?? null, moves: a.moveNum ?? null, started });
    }
    if (!same(games, this.overview)) {
      this.overview = games;
      void this.hub.broadcast({ ev: "games", server: this.name, games });
    }
  }

  seeksMsg(robots = false): Json {
    const out: Json[] = [];
    // our own open game, first and always (with Cancel): KGS lists a public one only once its list catches up, and a
    // private one (an invitation, a rematch) never (round 37: nothing on Play although status had my_seek)
    if (!robots && this.myChallenge !== null) {
      const prop = this.termsBase() || {}, rules = prop.rules || {};
      out.push({ id: this.myChallenge, user: this.invitee ? `waiting for ${this.invitee}` : "Your open game", rank: "",
                 size: `${rules.size ?? 19}x${rules.size ?? 19}`, width: rules.size ?? 19, ranked: prop.gameType === "ranked",
                 handicap: rules.handicap ?? 0, rules: rules.rules ?? null, speed: kgsSpeed(rules), time: kgsTime(rules),
                 mine: true, name: null, min_rank: null, max_rank: null });
    }
    for (const [cid, c] of this.challenges) {
      if (cid === this.myChallenge) continue;
      const prop = c.initialProposal || {};
      const rules = prop.rules || {};
      const owner = (c.players || {}).challengeCreator || {};
      if (robots !== isBot(owner)) continue;
      out.push({ id: cid, user: owner.name ?? null, rank: owner.rank ?? "",
                 size: `${rules.size ?? 19}x${rules.size ?? 19}`, width: rules.size ?? 19,
                 ranked: prop.gameType === "ranked", handicap: rules.handicap ?? 0,
                 rules: rules.rules ?? null, speed: kgsSpeed(rules), time: kgsTime(rules),
                 mine: Boolean(this.user && owner.name === this.user.username),
                 name: c.name ?? null, min_rank: null, max_rank: null });
    }
    return robots ? { ev: "bots", server: this.name, bots: out } : { ev: "seeks", server: this.name, seeks: out };
  }

  /** Our open game was posted, taken down or started: the page's Play list and its status (my_seek) follow at once. */
  async myGameChanged() {
    await this.hub.broadcast(this.seeksMsg());
    await this.hub.broadcast(this.answersMsg());
    await this.hub.broadcast(this.hub.status());
  }

  /** Send a private message, opening the conversation first. */
  async message(name: string, text: string): Promise<void> {
    let ch = this.convos.get(name);
    if (!ch) {
      const types = ["CONVO_JOIN", "CONVO_NO_SUCH_USER", "CONVO_NO_CHATS"];
      const futs = types.map((t) => [t, this.wait(t)] as const);
      this.convoKey = (this.convoKey % 60000) + 1;
      let joined: Json;
      try {
        await this.post({ type: "CONVO_REQUEST", callbackKey: this.convoKey, name });
        joined = await withTimeout(Promise.race(futs.map(([, f]) => f.promise)), 8000, `couldn't reach ${name} on KGS`);
      } finally {
        for (const [t, f] of futs) this.unwait(t, f);
      }
      if (joined?.type === "CONVO_NO_SUCH_USER") throw new Error(`There's no KGS player called ${name}`);
      if (joined?.type !== "CONVO_JOIN") throw new Error(`${name} isn't taking messages on KGS`);
      ch = joined.channelId;
      if (ch) this.convos.set(name, ch);
      if (!ch) throw new Error(`couldn't reach ${name} on KGS`);
    }
    await this.post({ type: "CHAT", channelId: ch, text: text.slice(0, 1000) });
  }

  answersMsg(): Json {
    return { ev: "seek_answers", server: this.name, challenge_id: this.myChallenge,
             answers: [...this.answers.values()].map((a) => ({ name: a.name, rank: a.rank, ...(a.diff?.length ? { diff: a.diff } : {}) })) };
  }

  botsMsg(): Json {
    const m = this.seeksMsg(true);
    // bots tab expects id/name/rank; accepting a bot is accepting its open challenge
    m.bots = m.bots.map((b: Json) => ({ id: b.id, name: b.user, rank: b.rank, sizes: [b.width],
                                         detail: `${b.size} · ${b.time} · ${pyStr(b.rules)}`, challenge: true }));
    return m;
  }

  fillMe(prop: Json): Json {
    const p = upstream(prop);
    for (const x of p.players || []) {
      if (!x.name && (x.role === "black" || x.role === "white")) { x.name = this.user.username; break; }
    }
    return p;
  }

  /** A move needs the game joined in this KGS session (KGS takes moves for a game we're not in, but never confirms
   *  them): after a reconnect that hasn't finished joining, ask for the game again and say so instead. */
  private async joined(gid: number) {
    if (this.games.has(gid)) return;
    this.watching.add(gid);
    if (!this.rejoining.has(gid)) {
      this.rejoining.add(gid);
      await this.post({ type: "JOIN_REQUEST", channelId: gid });
    }
    throw new Error("Getting the game back from KGS after the reconnect — try again in a moment");
  }

  /** after joining a game, how long players coming and going isn't announced (KGS sends who's there as we join) */
  presenceQuietMs = 5000;
  /** how long a resignation waits for KGS's word that the game is over */
  resignWaitMs = 10000;
  /** how long Resume waits for KGS to send the game */
  resumeWaitMs = 20000;
  /** how long posting a game waits for KGS's answer */
  postWaitMs = 10000;
  /** how long Resume waits for KGS to answer a load from the archive */
  loadWaitMs = 8000;

  /**
   * Resign: the game shows as over only once KGS says so (GAME_OVER), with KGS's result, at any move number; without
   * KGS's word in 10 s the person hears it wasn't confirmed and nothing is shown as over. (Round 38 treated a
   * resignation before the first move as kept by KGS without a result; the retest showed KGS records it — ShinKGS:
   * "Game Over: W+Resign" — so that special case is gone, round 40.)
   */
  private async resign(gid: number): Promise<Json> {
    const g = this.games.get(gid);
    if (g && this.phase(g) === "finished") throw new Error("This game is already over");
    const over = this.expect((m) => m.type === "GAME_OVER" && m.channelId === gid);
    await this.post({ type: "GAME_RESIGN", channelId: gid });
    let confirmed = true;
    try { await withTimeout(over.d.promise, this.resignWaitMs, "timeout"); }
    catch { confirmed = this.phase(this.games.get(gid) ?? { tree: new Tree(), summary: {}, state: {} }) === "finished"; }
    finally { this.unexpect(over); }
    if (!confirmed) throw new Error(KGS_RESIGN_UNCONFIRMED);
    return null;
  }

  // ---------- actions ----------
  async act(op: string, m: Json): Promise<Json> {
    if (!this.connected) throw new Error(this.error || "KGS is not connected");
    const gidRaw = m.game_id;
    if (op === "wake_up") {          // "Stay signed in" on the page's idle notice
      this.lastWake = Date.now();
      await this.post({ type: "WAKE_UP" });
      return null;
    }
    if (!KGS_PASSIVE_OPS.has(op) && Date.now() - this.lastWake > 120000) {
      // something the person did here (not a list the page refreshes by itself): KGS's idle clock starts again
      this.lastWake = Date.now();
      this.post({ type: "WAKE_UP" }).catch(() => {});
    }
    switch (op) {
      case "open": {
        const gid = pyInt(gidRaw);
        this.watching.add(gid);
        if (this.games.has(gid)) return this.norm(gid);
        // wait for the game itself, so a game that's gone gives a clear answer instead of "Loading game…" for ever
        let d = this.joinWait.get(gid);
        if (!d) { d = new Deferred<Json>(); this.joinWait.set(gid, d); }
        try {
          await this.post({ type: "JOIN_REQUEST", channelId: gid });
          await withTimeout(d.promise, KGS_OPEN_MS, KGS_NO_GAME);
        } catch (e) {
          if (!this.games.has(gid)) this.watching.delete(gid);
          throw e;
        } finally {
          if (this.joinWait.get(gid) === d) this.joinWait.delete(gid);
        }
        return this.games.has(gid) ? this.norm(gid) : null;
      }
      case "resume": {
        // an adjourned game: from Home (its archive timestamp) KGS loads it again; from the game view, join it again —
        // or, when KGS has put it away (adjourned) and we know its archive entry, load it the same way as from Home
        let ts = m.timestamp !== undefined && m.timestamp !== null ? String(m.timestamp) : null;
        if (!ts && gidRaw !== undefined && this.games.get(pyInt(gidRaw))?.state.adjourned) {
          const key = this.adjournKey(pyInt(gidRaw));
          if (this.adjourned.has(key)) ts = key;
        }
        if (ts) {
          const a = this.adjourned.get(ts);
          if (!a) throw new Error("That game isn't waiting to be resumed any more");
          if (this.loading && !this.loading.d.done) throw new Error("Already resuming a game — wait a moment");
          if (!this.roomId) throw new Error("not in a KGS room yet, try again in a moment");
          const pl = a.players || {};
          const names = [String((pl.black || {}).name), String((pl.white || {}).name)];
          const opp = names.find((n) => n !== this.user?.username) ?? "";
          // the outcome, said: opened (and whether the opponent is there), or why not (round 38: "Resuming the game…"
          // and then nothing)
          const opened = (ch: number) => {
            const g = this.games.get(ch);
            return g && this.halted(g) ? { game_id: ch, waiting_for: opp } : { game_id: ch };
          };
          // every KGS reply during the Resume goes to the log (round 42: Resume failed and nothing showed what KGS sent)
          this.resumeTraceUntil = Date.now() + this.resumeWaitMs + 5000;
          this.hub.platform.log.info(`KGS resume ${ts}: ${JSON.stringify(a).slice(0, 300)}`);
          // still loaded on KGS — this very game (its archive key), in our games or KGS's lists: no new load. A game
          // whose channel we're still in needs nothing at all: KGS goes on with it once both players are in it
          // (round 42: "joining" a channel we were already in got no answer, so Resume always timed out; the game went
          // on as soon as the opponent opened it)
          const live = this.channelFor(ts, a);
          if (live !== null && this.games.has(live)) {
            this.hub.platform.log.info(`KGS resume: we're still in game ${live}: opening it`);
            return opened(live);
          }
          if (live !== null) {
            this.hub.platform.log.info(`KGS resume: game ${live} is still loaded, joining it`);
            {
              const d = this.joinWait.get(live) ?? new Deferred<Json>();
              this.joinWait.set(live, d);
              this.watching.add(live); this.rejoining.add(live);
              try {
                await this.post({ type: "JOIN_REQUEST", channelId: live });
                await withTimeout(d.promise, this.resumeWaitMs, KGS_CANT_RESUME);
              } finally { if (this.joinWait.get(live) === d) this.joinWait.delete(live); }
            }
            return opened(live);
          }
          if (!a.timestamp && a.channelId) {
            // kept by this device without KGS's archive key: the game's own channel is all there is to try
            const ch = Number(a.channelId), d = new Deferred<Json>();
            this.joinWait.set(ch, d); this.watching.add(ch); this.rejoining.add(ch);
            try {
              await this.post({ type: "JOIN_REQUEST", channelId: ch });
              await withTimeout(d.promise, this.resumeWaitMs, KGS_CANT_RESUME);
            } finally { if (this.joinWait.get(ch) === d) this.joinWait.delete(ch); }
            return opened(ch);
          }
          // From the archive: our archive is joined first, and stays joined while the load is asked for (round 43: a
          // load sent without it got no answer at all, every time). What it says about the game decides: gone (KGS
          // doesn't keep it any more) or over — said at once instead of a 20-s wait; listed as unfinished: loaded.
          let archCh: number | null = null;
          try {
            const arch = await this.askArchive(String(this.user.username));
            if (arch.type === "ARCHIVE_JOIN") {
              archCh = arch.channelId ?? null;
              const entry = (arch.games || []).find((x: Json) => String(x.timestamp ?? "") === String(a.timestamp));
              this.hub.platform.log.info(`KGS resume: the archive ${entry ? `has it (${JSON.stringify(entry).slice(0, 300)})` : "doesn't list it"}`);
              // (only "finished" is news: KGS's archive doesn't have short or recent games at all — round 45: today's
              // games, finished ones too, weren't in it — so a game it doesn't list may still be loadable)
              // over only with a real result; "UNFINISHED" is a game KGS dropped (round 46: a dropped 12-move game got
              // "This game is over on KGS" and a Completed row "Unfinished … Ended")
              if (entry && !entry.inPlay && kgsHasResult(entry.score)) { this.finishedKeys.add(ts); await this.forgetAdjourned(ts); throw new Error(KGS_RESUME_OVER); }
              if (entry && !entry.inPlay) { this.hub.platform.log.info(`KGS resume ${ts}: the archive has it unfinished (${entry.score}) — KGS dropped it`); throw new Error(KGS_GONE); }
            }
          } catch (e) {
            if (errText(e) === KGS_GONE || errText(e) === KGS_RESUME_OVER) {
              if (archCh !== null) void this.post({ type: "UNJOIN_REQUEST", channelId: archCh }).catch(() => {});
              throw e;
            }
            this.hub.platform.log.info(`KGS resume: couldn't read the archive (${errText(e)}) — asking for the load anyway`);
          }
          const ld = { players: names, ts: String(a.timestamp), d: new Deferred<number>() };
          this.loading = ld;
          try {
            // KGS's documented message for this (a room channel message: timestamp, and private only when true)
            const load: Json = { type: "ROOM_LOAD_GAME", channelId: this.roomId, timestamp: a.timestamp };
            if (a.private) load.private = true;
            await this.post(load);
            try {
              // a load KGS can do comes back within moments; no answer means KGS doesn't hold the game any more (it
              // keeps a short adjourned game only while a player is in it) — one plain answer, not a 20-s wait
              const ch = await withTimeout(ld.d.promise, this.loadWaitMs, KGS_CANT_RESUME);
              return opened(ch);
            } catch (e) {
              // no answer to the load: KGS may still have the game loaded (listed without its timestamp) — join that
              const alt = this.loadedChannel(names);
              if (errText(e) === KGS_CANT_RESUME && alt === null) {
                this.hub.platform.log.info(`KGS resume ${ts}: no answer to the load — KGS no longer holds the game`);
                throw new Error(KGS_GONE);
              }
              if (alt === null || errText(e) !== KGS_CANT_RESUME) throw e;
              this.hub.platform.log.info(`KGS resume: no answer to the load; game ${alt} with the same players is loaded, joining it`);
              const d = new Deferred<Json>();
              this.joinWait.set(alt, d); this.watching.add(alt); this.rejoining.add(alt);
              try {
                await this.post({ type: "JOIN_REQUEST", channelId: alt });
                await withTimeout(d.promise, this.resumeWaitMs, KGS_CANT_RESUME);
              } finally { if (this.joinWait.get(alt) === d) this.joinWait.delete(alt); }
              return opened(alt);
            }
          } finally {
            if (this.loading === ld) this.loading = null;
            if (archCh !== null) void this.post({ type: "UNJOIN_REQUEST", channelId: archCh }).catch(() => {});
          }
        }
        const gid = pyInt(gidRaw);
        this.watching.add(gid);
        this.rejoining.add(gid);
        await this.post({ type: "JOIN_REQUEST", channelId: gid });
        return null;
      }
      case "forget_adjourned": {
        // an adjourned game KGS won't resume: off Home for good (it stays in KGS's archive)
        const ts = String(m.timestamp ?? "");
        if (!ts) throw new Error("'timestamp'");
        await this.loadDismissed();
        this.dismissed.add(ts);
        this.adjourned.delete(ts);
        await this.forgetAdjourned(ts);
        await this.hub.platform.storage.set(KGS_DISMISSED, JSON.stringify([...this.dismissed].slice(-200)));
        this.refreshOverview();
        return { ok: true };
      }
      case "close": {
        const gid = pyInt(gidRaw);
        this.watching.delete(gid);
        const g = this.games.get(gid);
        if (g && !this.meRole(g.summary.players)) {
          await this.post({ type: "UNJOIN_REQUEST", channelId: gid });
          this.games.delete(gid);
        }
        return null;
      }
      case "move":
        await this.joined(pyInt(gidRaw));
        await this.post({ type: "GAME_MOVE", channelId: pyInt(gidRaw), loc: { x: pyInt(m.x), y: pyInt(m.y) } });
        return null;
      case "pass":
        await this.joined(pyInt(gidRaw));
        await this.post({ type: "GAME_MOVE", channelId: pyInt(gidRaw), loc: "PASS" });
        return null;
      case "resign": return this.resign(pyInt(gidRaw));
      case "undo_request": {
        const gid = pyInt(gidRaw), g = this.games.get(gid);
        if (!g || this.phase(g) !== "play") throw new Error("You can only ask for an undo while the game is being played");
        const me = this.meRole(g.summary.players);
        if (!me) throw new Error("You're not playing in this game");
        if (!this.moves(gid).some((x) => x[2] === me)) throw new Error("There's no move of yours to take back yet");
        g.undo = { by: this.user?.username ?? null, role: me, state: "asked" };
        try { await this.post({ type: "GAME_UNDO_REQUEST", channelId: gid }); } catch (e) { g.undo = null; throw e; }
        if (g.undo) await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: g.undo });
        return null;
      }
      case "undo_accept": {
        const gid = pyInt(gidRaw), g = this.games.get(gid);
        if (!g?.undo || g.undo.by === this.user?.username) throw new Error("No undo request to answer");
        // mark it first: KGS can deliver the take-back before post() returns, and that clears the request
        const was = g.undo;
        g.undo = { ...g.undo, state: "accepted" };
        try { await this.post({ type: "GAME_UNDO_ACCEPT", channelId: gid }); } catch (e) { g.undo = was; throw e; }
        if (g.undo) await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: g.undo });
        return null;
      }
      case "undo_decline": {
        // KGS has no "no": not accepting is declining. Tell the opponent in the chat so they aren't left waiting.
        const gid = pyInt(gidRaw), g = this.games.get(gid);
        if (!g?.undo) return null;
        g.undo = null;
        await this.post({ type: "CHAT", channelId: gid, text: "(declined the undo request)" });
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null });
        return null;
      }
      case "pm": {
        const name = String(m.name ?? "").trim(), text = String(m.text ?? "").trim();
        if (!/^[A-Za-z0-9]{1,12}$/.test(name)) throw new Error("That isn't a KGS username");
        if (!text) throw new Error("Nothing to send");
        if (!this.user) throw new Error("Sign in to KGS first");
        if (this.convos.has(name)) { await this.message(name, text); return null; }
        // no conversation open yet: offer it as a mailbox message (MESSAGE_CREATE). KGS keeps it for a player who's
        // away; for one who's online it answers CONNECTED, and the message goes as a conversation instead
        const sent = text.slice(0, 1000);
        const key = this.nextKey();
        const r = await this.ask({ type: "MESSAGE_CREATE", callbackKey: key, name, text: sent },
          (x) => typeof x.type === "string" && x.type.startsWith("MESSAGE_CREATE_") && x.callbackKey === key, 8000,
          KGS_NO_ANSWER);
        if (r.type === "MESSAGE_CREATE_SUCCESS") return { sent, mailbox: true };
        if (r.type === "MESSAGE_CREATE_NO_USER") throw new Error(`There's no KGS player called ${name}`);
        if (r.type === "MESSAGE_CREATE_FULL") throw new Error(`The KGS mailbox is full for ${name}`);
        await this.message(name, text);          // MESSAGE_CREATE_CONNECTED: they're online
        return null;
      }
      case "player_info":
        return this.playerInfo(m);
      case "player_friend":
        return this.setList(m, "buddy");
      case "player_block":
        return this.setList(m, "censored");
      case "player_fan":
        return this.setList(m, "fan");
      case "mailbox":
        return this.mailbox;
      case "mailbox_done": {
        // the page has stored these messages: take them out of the KGS mailbox (MESSAGE_DELETE {messages:[{date, name}]})
        const ids = new Set(Array.isArray(m.ids) ? m.ids.map(String) : []);
        const done = this.mailbox.filter((x) => ids.has(x.id));
        if (!done.length) return { deleted: 0 };
        await this.post({ type: "MESSAGE_DELETE", messages: done.map((x) => ({ date: x.time, name: x.from })) });
        this.mailbox = this.mailbox.filter((x) => !ids.has(x.id));
        return { deleted: done.length };
      }
      case "chat": {
        const gid = pyInt(gidRaw);
        const text = String(m.text ?? "").trim().slice(0, 1000);
        if (!text) throw new Error("Nothing to send");
        const g = this.games.get(gid);
        if (!g) throw new Error("Open the game first");
        await this.post({ type: "CHAT", channelId: gid, text });
        return null;
      }
      case "add_time": {
        const gid = pyInt(gidRaw), g = this.games.get(gid);
        if (!g || this.phase(g) !== "play") throw new Error("Time can only be added while the game is being played");
        const role = this.oppRole(g);
        if (!role) throw new Error("You're not playing in this game");
        const secs = Math.max(1, Math.min(3600, pyInt(m.seconds, 60)));
        await this.post({ type: "GAME_ADD_TIME", channelId: gid, role, time: secs });
        return null;
      }
      case "mark_dead": {
        const gid = pyInt(gidRaw);
        const x = pyInt(m.x), y = pyInt(m.y);
        const alive = this.dead(gid).some((d) => d[0] === x && d[1] === y);
        await this.post({ type: "GAME_MARK_LIFE", channelId: gid, x, y, alive });
        return null;
      }
      case "accept_score": {
        const gid = pyInt(gidRaw);
        const now = this.games.get(gid)?.state.doneId ?? 0;
        const seen = m.done_id;
        if (seen !== undefined && seen !== null && pyInt(seen) !== now) {
          // the marks changed after this board was drawn: approving now would approve marks not reviewed
          await this.gameChanged(gid);
          throw new Error("The dead stones just changed — check the board and Accept again");
        }
        await this.post({ type: "GAME_SCORING_DONE", channelId: gid, doneId: now });
        return null;
      }
      case "reject_score":
        throw new Error("On KGS, tap stones to change which are dead, then Accept");
      case "games":
        this.refreshAdjourned();
        this.refreshOverview();
        return this.overview;
      case "seeks":
        return this.seeksMsg().seeks;
      case "bots":
        return this.botsMsg().bots;
      case "accept_seek":
      case "challenge_bot": {
        const cid = pyInt(m.challenge_id || m.bot_id);
        const old = this.pendingAccept.get(cid);
        if (old && !old.done) throw new Error("Already answering that game — wait a moment");
        if (m.room_id && !this.challenges.has(cid) && !this.roomChallenges.has(cid)) {
          // an invitation: the private game is only listed in the inviter's room
          await this.post({ type: "JOIN_REQUEST", channelId: pyInt(m.room_id) });
          for (let i = 0; i < 20 && !this.roomChallenges.has(cid); i++) await sleep(250);
          if (!this.roomChallenges.has(cid)) throw new Error("That invitation isn't open any more");
        }
        const fut = new Deferred<Json>();
        this.pendingAccept.set(cid, fut);
        try {
          await this.post({ type: "JOIN_REQUEST", channelId: cid });
          const game = await withTimeout(fut.promise, 45000, "no answer from the challenge owner yet — try another game");
          return { game_id: game };
        } finally {
          if (this.pendingAccept.get(cid) === fut) this.pendingAccept.delete(cid);
        }
      }
      case "create_seek": {
        if (!this.roomId) throw new Error("not in a KGS room yet, try again in a moment");
        if (this.myChallenge) throw new Error("You already have an open KGS game — cancel it first");
        // KGS drops the connection if a seat is named at creation: invite by keeping the game out of the global list,
        // telling the opponent in a private message, and turning away anyone else who answers. KGS doesn't allow
        // private ranked games ("Private games can not be ranked"), so the private flag is decided before the
        // proposal: a ranked invitation (or a rematch of a ranked game) stays ranked and public (listed only in our
        // room); any other invitation (or one the person asked to be private) is private, with access given to the
        // invited player.
        const invitee = String(m.opponent ?? "").trim() || null;
        const prop = kgsProposal(this.user.username, m);
        if (invitee) {
          for (const p of prop.players) if (p.name === invitee) delete p.name;
          if (prop.gameType !== "ranked") prop.private = true;
        }
        this.myProposal = structuredClone(prop);
        this.createdProposal = null;
        this.autoAccept = m.auto_accept !== false;
        this.answers.clear();
        this.invitee = invitee;
        // KGS's answer: posted, or refused — said at once with KGS's reason, not 10 s of silence. With an adjourned game
        // of ours still open on KGS, KGS gave no answer at all (round 43, 45); leaving that game's channel made posting
        // work but ended the game on KGS (round 45: the opponent's "Unfinished Games" entry went at once), so Gobana
        // never does that: it says what's in the way. Every KGS message during a post is logged.
        const postOnce = async (): Promise<string | null> => {
          this.createKey += 1;
          const key = this.createKey;
          // KGS's refusals of a create: CANT_PLAY_TWICE is its "you have a game open already" (round 46: it came in
          // 0.3 s while an adjourned game was open, and Gobana waited out 10 s before saying so)
          const answer = this.expect((x) => (x.type === "CHALLENGE_CREATED" && x.callbackKey === key) || KGS_CREATE_REFUSALS.has(x.type));
          this.traceUntil = Date.now() + this.postWaitMs + 2000;
          this.hub.platform.log.info(`KGS post: CHALLENGE_CREATE to room ${this.roomId}, key ${key}`);
          try {
            await this.post({ type: "CHALLENGE_CREATE", channelId: this.roomId, callbackKey: key,
                              global: !prop.private && !invitee, text: String(m.name || "Gobana game").slice(0, 80), proposal: prop });
            const r = await withTimeout(answer.d.promise, this.postWaitMs, "timeout");
            if (r.type === "CANT_PLAY_TWICE") return KGS_POST_BLOCKED;
            return r.type === "CHALLENGE_CREATED" ? null : `${KGS_POST_REFUSED} (${String(r.type).toLowerCase().replace(/_/g, " ")})`;
          } catch { return "KGS didn't confirm the game was posted"; }
          finally { this.unexpect(answer); }
        };
        const failed = await postOnce();
        if (failed) {
          // an adjourned game of ours still open on KGS: most likely what KGS won't post past — said, and left alone
          const held = [...this.games].filter(([, g]) => g.state.adjourned && this.meRole(g.summary.players) && this.phase(g) !== "finished");
          if (failed === KGS_POST_BLOCKED) throw new Error(failed);
          if (held.length && !/refused|didn't post/.test(failed)) {
            this.hub.platform.log.info(`KGS post: ${failed} while adjourned game(s) ${held.map(([c]) => c).join(", ")} are open — not leaving them`);
            throw new Error(KGS_POST_BLOCKED);
          }
          throw new Error(failed);
        }
        if (this.myChallenge && invitee) {
          if (prop.private) await this.post({ type: "CHANNEL_ADD_ACCESS", channelId: this.myChallenge, name: invitee });
          const r = prop.rules, kind = prop.gameType === "ranked" ? "ranked" : "free";
          const cid = this.myChallenge;
          try {
            await this.message(invitee, `${this.user.username} invites you to a ${r.size}x${r.size} ${kind} game`
              + `${r.handicap ? `, ${r.handicap} stones` : ""}, komi ${r.komi} (KGS challenge ${cid} in room ${this.roomId})`);
          } catch (e) {
            // nobody to invite: take the private game down again
            await this.post({ type: "UNJOIN_REQUEST", channelId: cid }).catch(() => {});
            this.myChallenge = null; this.invitee = null;
            await this.myGameChanged();
            throw e;
          }
        }
        await this.myGameChanged();
        return this.myChallenge ? { challenge_id: this.myChallenge } : {};
      }
      case "cancel_seek":
        if (m.challenge_id === undefined) throw new Error("'challenge_id'");
        await this.post({ type: "UNJOIN_REQUEST", channelId: pyInt(m.challenge_id) });
        if (pyInt(m.challenge_id) === this.myChallenge) { this.myChallenge = null; this.answers.clear(); this.invitee = null; await this.myGameChanged(); }
        return null;
      case "seek_answers":
        return this.answersMsg();
      case "decline_invite":
        return null;         // KGS invitations are private messages: ignoring is declining
      case "answer_accept": {
        const a = this.answers.get(String(m.name ?? ""));
        if (!this.myChallenge || !a) throw new Error("That player isn't waiting any more");
        await this.post({ type: "CHALLENGE_PROPOSAL", channelId: this.myChallenge, ...upstream(a.proposal) });
        this.answers.clear();
        await this.hub.broadcast(this.answersMsg());
        return null;
      }
      case "answer_decline": {
        const name = String(m.name ?? "");
        if (!this.myChallenge || !this.answers.has(name)) throw new Error("That player isn't waiting any more");
        await this.post({ type: "CHALLENGE_DECLINE", channelId: this.myChallenge, name });
        this.answers.delete(name);
        await this.hub.broadcast(this.answersMsg());
        return null;
      }
      case "automatch_start": {
        const speeds = Array.isArray(m.speeds) ? m.speeds : ["fast", "medium"];
        const prefs = {
          maxHandicap: Math.max(0, Math.min(9, pyInt(m.max_handicap, 3))),
          estimatedRank: String(m.rank ?? "20k"),
          freeOk: m.free !== false, rankedOk: m.ranked !== false,
          robotOk: Boolean(m.robots), humanOk: m.humans !== false, unrankedOk: m.unranked !== false,
          blitzOk: speeds.includes("blitz"), fastOk: speeds.includes("fast"), mediumOk: speeds.includes("medium"),
        };
        const kyu = /^(\d{1,2})k$/.exec(prefs.estimatedRank);
        if (!kyu || Number(kyu[1]) < 1 || Number(kyu[1]) > 30)
          throw new Error("Automatch needs a rank from 30k to 1k");
        if (!prefs.blitzOk && !prefs.fastOk && !prefs.mediumOk) throw new Error("Pick at least one speed");
        // KGS can't be asked for a size (gobana-reports#29): another size is refused here, not turned into 19×19
        if (m.size != null && pyInt(m.size, 19) !== 19)
          throw new Error("KGS automatch only plays 19×19: for 9×9 or 13×13, post an open game");
        // a search already running is replaced (the page's Update search, gobana-reports#15): cancelled first
        const was = !!this.automatch;
        if (this.automatch) await this.post({ type: "AUTOMATCH_CANCEL" }).catch(() => {});
        this.automatch = null;
        // the KGS docs spell it "estiamtedRank"; send both spellings
        try { await this.post({ type: "AUTOMATCH_CREATE", ...prefs, estiamtedRank: prefs.estimatedRank }); }
        catch (e) { if (was) await this.hub.broadcast({ ev: "automatch", server: this.name, on: false, prefs: null }); throw e; }
        this.automatch = prefs;
        await this.hub.broadcast({ ev: "automatch", server: this.name, on: true, prefs });
        return null;
      }
      case "automatch_stop":
        await this.post({ type: "AUTOMATCH_CANCEL" });
        this.automatch = null;
        await this.hub.broadcast({ ev: "automatch", server: this.name, on: false });
        return null;
      case "rematch": {
        // a new game with the same opponent and rules, colours swapped
        const gid = pyInt(gidRaw), g = this.games.get(gid);
        if (!g || this.phase(g) !== "finished") throw new Error("Rematch is for a finished game");
        const me = this.meRole(g.summary.players);
        if (!me) throw new Error("You didn't play in this game");
        const opp = ((g.summary.players || {})[me === "black" ? "white" : "black"] || {}).name;
        const r = this.rules(gid);
        return this.act("create_seek", {
          size: r.size ?? 19, handicap: r.handicap ?? 0, komi: r.komi ?? 6.5, rules: r.rules,
          main_time: r.mainTime ?? 0, byo_time: r.byoYomiTime ?? 0, byo_periods: r.byoYomiPeriods ?? 5,
          ranked: g.summary.gameType === "ranked", color: (r.handicap ?? 0) > 0 ? me : (me === "black" ? "white" : "black"),
          opponent: opp, name: `Rematch with ${opp}`.slice(0, 80),
        });
      }
      case "watchlist":
        return this.watchlist(m);
    }
    throw new Error(`${op} isn't available on KGS yet`);
  }

  watchlist(m: Json): Json {
    const size = String(m.size ?? "all");
    const out: (Json & { _r: number })[] = [];
    // the active list, then games of players we follow (FANS) that it doesn't have
    const all = new Map(this.actives);
    for (const [cid, g] of this.fanGames) if (!all.has(cid)) all.set(cid, g);
    for (const [cid, g] of all) {
      const review = KGS_REVIEW_TYPES.includes(g.gameType);      // demonstrations and reviews: watched like any game
      if (!review && !["ranked", "free", "tournament", "rengo", "teaching", "simul"].includes(g.gameType)) continue;
      const sz = g.size ?? 19;
      if (size !== "all" && (size !== "other" ? `${sz}x${sz}` !== size : [9, 13, 19].includes(sz))) continue;
      const players = g.players || {};
      const bot = ["black", "white"].some((r) => isBot(players[r]));
      if ((m.hide_bots ?? true) && bot) continue;
      const b = players.black || (review ? players.owner : null) || {}, w = players.white || {};
      const e: Json & { _r: number } = { id: cid, name: g.name ?? null, size: `${sz}x${sz}`,
                 black: { name: b.name ?? null, rank: b.rank ?? "" }, white: { name: w.name ?? null, rank: w.rank ?? "" },
                 moves: g.moveNum ?? 0, bot, ranked: g.gameType === "ranked",
                 handicap: g.handicap ?? 0, stage: review ? "review" : g.gameType ?? null, finished: Boolean(g.over),
                 _r: Math.max(kgsRankVal(b.rank), kgsRankVal(w.rank)) + (g.event ? 100 : 0) };
      if (this.fanGames.has(cid)) e.fan = true;
      out.push(e);
    }
    out.sort((a, b) => b._r - a._r);
    for (const x of out) delete x._r;
    const start = pyInt(m.from, 0);
    return { total: out.length, games: out.slice(start, start + pyInt(m.limit, 50)) };
  }
}
