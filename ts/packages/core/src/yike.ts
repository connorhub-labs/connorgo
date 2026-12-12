/**
 * Yike Weiqi (yikeweiqi.com), experimental and watch-only: the live pro-game broadcasts, as Yike's own web page shows
 * them to visitors who aren't signed in. No account, no playing.
 *
 * REST at https://api.yikeweiqi.com, signed the way the web page (home.yikeweiqi.com) signs requests:
 *   AppKey, Nonce, CurTime (ms), CheckSum = sha1(appSecret + Nonce + CurTime), timestamp (ms),
 *   accesstoken = md5("@1%e$5*f@3" + md5(timestamp) + "web"), usertoken "" for a visitor, Platform H5, uuid web.
 *   GET /v2/golive/list?p=1&since=0&official=1&version=2&usertoken=   the broadcasts, newest first ("official" is the
 *       list's tab: 1 is the main one, the default on Yike's site; 0 is an older archive; others are records and quizzes)
 *   GET /v2/golive/dtl/?id=<id>                                       one broadcast: live.Content is the SGF
 * A game being broadcast is checked again every 10 s while someone has it open.
 */
import { md5 } from "./bytes";
import type { Adapter, Hub } from "./hub";
import { HttpSession, parseJson } from "./session";
import { toSnapshot } from "./sgf";
import { errText, isObj, sleep, type Json } from "./util";

export const YIKE_API = "https://api.yikeweiqi.com";
const APP_KEY = "3396jtzhK57XhJom", APP_SECRET = "hfdSXRKm0DQyLmNXmNCNkZpjy2o5q1Hk";
const POLL_MS = 10000;
/** how many of the games Yike's list calls live are checked against the game itself on each list */
const LIVE_CHECKS = 12;
/** finished broadcasts offered apart from the live ones ("Recently finished"), newest first */
const RECENT = 30;

async function sha1(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function yikeHeaders(now = Date.now(), nonce = Math.floor(Math.random() * 1e8)): Promise<Record<string, string>> {
  return {
    AppKey: APP_KEY, Nonce: String(nonce), CurTime: String(now), CheckSum: await sha1(APP_SECRET + nonce + now),
    timestamp: String(now), accesstoken: md5("@1%e$5*f@3" + md5(String(now)) + "web"), usertoken: "",
    version: "96813", Platform: "H5", uuid: "web", "accept-language": "zh-cn",
    Origin: "https://home.yikeweiqi.com", Referer: "https://home.yikeweiqi.com/",
  };
}

/** Yike's status: 3 is finished; 1 is scheduled, 2 is being played. */
const FINISHED = 3;
// i18n: next to the game view's "open on Yike" link
const YIKE_URL_NOTE = "needs a Yike login";

export class Yike implements Adapter {
  readonly name = "yike";
  readonly label = "Yike";
  overview: Json[] = [];
  connected = false;
  error: string | null = null;
  session: HttpSession;
  watching = new Map<string, { snap: Json; moves: number; status: number }>();
  private stopped = false;
  private poller = false;

  constructor(private hub: Hub, private api = YIKE_API) {
    this.session = new HttpSession(hub.platform.http, { "User-Agent": "Mozilla/5.0 Gobana" });
  }

  status(): Json {
    return { label: this.label, connected: this.connected, user: null, error: this.error, signed_in: false,
             note: this.connected ? "watching the pro broadcasts (Gobana only watches on Yike)" : undefined };
  }

  async start() {
    this.stopped = false;
    try { await this.list(); } catch (e) { this.error = errText(e); }
    await this.hub.broadcast(this.hub.status());
  }
  async stop() { this.stopped = true; this.watching.clear(); }
  async relogin() { /* no account on Yike */ }

  async get(path: string, params: Record<string, string | number>): Promise<Json> {
    const url = this.api + path + "?" + new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)] as [string, string])).toString();
    let r;
    try { r = await this.session.request("GET", url, { headers: await yikeHeaders(), timeoutMs: 15000 }); }
    catch (e) { this.connected = false; this.error = `couldn't reach Yike: ${errText(e)}`; throw new Error(this.error); }
    const d = parseJson(r.text);
    if (r.status !== 200 || !isObj(d)) { this.error = `Yike answered ${r.status}`; throw new Error(this.error); }
    if (d.Status !== 1200) { this.error = `Yike: ${d.Message || d.Status}`; throw new Error(this.error); }
    this.connected = true; this.error = null;
    return d.Result;
  }

  async list(): Promise<Json[]> {
    const out: Json[] = [];
    let since: Json = 0;
    for (let p = 1; p <= 2; p++) {
      const r = await this.get("/v2/golive/list", { p, since, official: 1, version: 2, usertoken: "" });
      const l = Array.isArray(r?.list) ? r.list : [];
      out.push(...l);
      if (!l.length) break;
      since = r.since ?? since;
    }
    return out;
  }

  /** The broadcasts going on now (games, total: what the Live tab and the "Yike pros" count show) and, apart, the
   *  ones that finished recently (recent, up to RECENT): Yike's list has both, live ones first (gobana-reports#22: a
   *  morning with nothing live showed 30 finished games as "30 games on Yike"). */
  watchlist = async (m: Json): Promise<Json> => {
    if (Number(m.from ?? 0) > 0) return { total: 0, games: [], recent: [] };
    const want = String(m.size ?? "all");
    if (want !== "all" && want !== "19x19") return { total: 0, games: [], recent: [] };
    const games: Json[] = [];
    const list = await this.list();
    const by = { live: 0, scheduled: 0, finished: 0, other: 0 };
    for (const g of list) {
      const st = Number(g.Status), n = Number(g.HandsCount) || 0;
      if (st === FINISHED && n > 0) by.finished++;
      else if (n > 0) by.live++;
      else if (st === 1 || st === 2) by.scheduled++;
      else by.other++;
      if (n === 0) continue;                              // not started yet, or not a Go game (Yike lists quizzes too)
      if (st === FINISHED && games.filter((x) => x.finished).length >= RECENT) continue;
      games.push({
        id: String(g.Id), size: "19x19", moves: n, finished: st === FINISHED,
        black: { name: g.BlackName || null, rank: g.BlackCounty || "" },
        white: { name: g.WhiteName || null, rank: g.WhiteCounty || "" },
        bot: false, ranked: false, handicap: 0,           // broadcasts of pro games, not ranked games on Yike
        stage: [g.GameName, st === FINISHED ? g.GameResult : "live"].filter(Boolean).join(" · "),
      });
    }
    // Yike's list can lag well behind its games (round 32: "move 86, live" for a game that had ended at move 219):
    // the ones it calls live are checked against the game itself (a few at once, the answer kept 30 s)
    const checks = games.filter((g) => !g.finished).slice(0, LIVE_CHECKS);
    await Promise.all(checks.map(async (g) => {
      try {
        const d = await this.checked(g.id);
        g.moves = d.moves;
        if (d.status === FINISHED) {
          g.finished = true;
          g.stage = [d.snap.name || g.stage.split(" · ")[0], d.snap.outcome || ""].filter(Boolean).join(" · ");
        }
      } catch { /* the list's word, then */ }
    }));
    const live = games.filter((g) => !g.finished), recent = games.filter((g) => g.finished);
    // what Yike's list said, so a report about the Live tab shows it
    this.hub.platform.log.info(`Yike list: ${list.length} entries — ${by.live} live, ${by.scheduled} not started, `
      + `${by.finished} finished, ${by.other} other; ${live.length} live after checking ${checks.length} of them`);
    return { total: live.length, games: live, recent: recent.slice(0, RECENT) };
  };

  private checks = new Map<string, [number, { snap: Json; moves: number; status: number }]>();
  /** A game's detail, kept 30 s (the watch list asks again on each refresh). */
  private async checked(id: string) {
    const c = this.checks.get(id);
    if (c && Date.now() - c[0] < 30000) return c[1];
    const d = await this.detail(id);
    this.checks.set(id, [Date.now(), d]);
    if (this.checks.size > 200) this.checks.delete(this.checks.keys().next().value!);
    return d;
  }

  async detail(id: string): Promise<{ snap: Json; moves: number; status: number }> {
    const r = await this.get("/v2/golive/dtl/", { id });
    const live = isObj(r) ? r.live : null;
    if (!isObj(live) || typeof live.Content !== "string") throw new Error("Yike didn't send that game");
    const snap = toSnapshot(live.Content, this.name, id, null, `https://home.yikeweiqi.com/#/live/new-room/${id}/0/0`);
    const status = Number(live.Status);
    snap.name = live.GameName || null;
    // the record often has no player names: Yike sends them alongside
    const nm = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim().slice(0, 40) : null);
    if (nm(live.BlackPlayer) && (!snap.black?.name || snap.black.name === "Black")) snap.black = { ...(snap.black || {}), id: nm(live.BlackPlayer), name: nm(live.BlackPlayer) };
    if (nm(live.WhitePlayer) && (!snap.white?.name || snap.white.name === "White")) snap.white = { ...(snap.white || {}), id: nm(live.WhitePlayer), name: nm(live.WhitePlayer) };
    snap.speed = "live";
    // Yike's live page sends a visitor who isn't signed in to its login page (live test 2026-12)
    snap.url_note = YIKE_URL_NOTE;
    snap.me = null;
    snap.can_mark = false;
    if (status !== FINISHED) { snap.phase = "play"; snap.outcome = ""; snap.winner = null; }
    else if (!snap.outcome && live.GameResult) snap.outcome = String(live.GameResult);
    return { snap, moves: (snap.moves || []).length, status };
  }

  private async poll() {
    if (this.poller) return;
    this.poller = true;
    try {
      while (!this.stopped && [...this.watching.values()].some((w) => w.status !== FINISHED)) {
        await sleep(POLL_MS);
        for (const [id, w] of [...this.watching]) {
          if (w.status === FINISHED || !this.watching.has(id)) continue;
          try {
            const d = await this.detail(id);
            if (!this.watching.has(id)) continue;
            if (d.moves !== w.moves || d.status !== w.status || JSON.stringify(d.snap.moves?.[0]) !== JSON.stringify(w.snap.moves?.[0])) {
              this.watching.set(id, d);
              await this.hub.broadcast({ ev: "game", server: this.name, game: d.snap });
            }
          } catch (e) { this.hub.platform.log.info(`Yike ${id}: ${errText(e)}`); }
        }
      }
    } finally { this.poller = false; }
  }

  async act(op: string, m: Json): Promise<Json> {
    switch (op) {
      case "watchlist": return this.watchlist(m);
      case "games": case "seeks": case "bots": return [];
      case "open": {
        const id = String(m.game_id);
        const d = await this.detail(id);
        this.watching.set(id, d);
        void this.poll();
        return d.snap;
      }
      case "close": this.watching.delete(String(m.game_id)); return null;
    }
    throw new Error("Gobana only watches games on Yike");
  }
}
