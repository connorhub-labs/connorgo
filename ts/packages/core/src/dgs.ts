/**
 * Dragon Go Server (DGS): turn-based (correspondence) games over the DGS quick-suite. Port of dgs.py.
 * DGS has no push channel, so the adapter polls: your games every 3 minutes, an open game every 90 seconds (it's
 * correspondence). DGS allows 500 requests an hour and blocks the account for a day past that, so every answer's
 * quota_count is watched: below QUOTA_LOW polling slows right down, at QUOTA_STOP nothing more is sent until it resets.
 * Needs an account. The quick suite can't post game offers or invitations: those go through DGS's own web forms.
 */
import type { Adapter, Hub } from "./hub";
import { HttpSession, parseJson } from "./session";
import { nodes, resultCode, toSnapshot } from "./sgf";
import { errText, isObj, localShort, playerIdArg, pyInt, qs, same, Signal, sleep, stripTags, unescapeHtml, type Json } from "./util";

export const DGS_BASE = "https://www.dragongoserver.net/";

export function sgfXy(s: string | undefined): [number, number] {
  if (!s || s.length < 2 || s === "tt") return [-1, -1];
  return [s.charCodeAt(0) - 97, s.charCodeAt(1) - 97];
}

/** DGS game record: the root info and the main line only. */
export function parseSgf(txt: string): [Record<string, string[]>, [string, [number, number]][]] {
  const root: Record<string, string[]> = {};
  const moves: [string, [number, number]][] = [];
  for (const node of nodes(txt)) {
    for (const [k, vs] of Object.entries(node)) {
      if (k === "B" || k === "W") moves.push([k, vs.length ? sgfXy(vs[0]) : [-1, -1]]);
      else if (!moves.length) (root[k] ??= []).push(...vs);
    }
  }
  return [root, moves];
}

/**
 * Game messages in a DGS record: the comment on each node, said by the player whose move it is (the root's comment is
 * Black's, sent with the handicap stones). With owned_comments=1 DGS appends the reader's private notes to the last
 * comment ("Notes - Name (handle): ..."): those are cut off, they're not a message.
 */
export function dgsComments(txt: string, black: string, white: string): { node: number; user: string; text: string }[] {
  const out: { node: number; user: string; text: string }[] = [];
  let mv = -1;
  for (const node of nodes(txt)) {
    const isMove = "B" in node || "W" in node;
    if (isMove) mv++;
    const c = (node.C || []).join("\n");
    if (!c) continue;
    let text = c.replace(/\s*Notes - [^\n]*\([^)\n]*\):[\s\S]*$/, "");
    text = text.replace(/<\/?(c|h|comment|hidden)>/gi, "").trim();
    if (!text) continue;
    const who = "W" in node ? white : black;      // the root (handicap) comment is Black's
    out.push({ node: isMove ? mv : -1, user: who, text });
  }
  return out;
}

/** DGS errors in words; its messages are internal checks like "QuickHandlerGame.prepare(1,2).check.miss_handicap(...)". */
export function dgsError(code: string, msg: string): string {
  const t = `${code} ${msg}`;
  const known: [RegExp, string][] = [
    [/miss_handicap/, "Place your handicap stones first"],
    [/status\.finished/, "The game is already over"],
    [/not_your_turn|check\.move_uid/i, "It's not your turn"],
    [/illegal_position/, "That point is taken or off the board"],
    [/\bsuicide\b/, "That move would be suicide"],
    [/\bko\b/, "That's a ko: play elsewhere first"],
    [/early_pass/, "You can't pass yet"],
    [/invalid_action.*delete|tried to delete/, "It's too late to delete this game (only in its first 10 moves)"],
    [/wrong_number_of_handicap_stone/, "That's the wrong number of handicap stones"],
    [/unknown_user/, "There's no DGS player by that name"],
    [/move_id|already_played/, "The game moved on in the meantime: check the board and try again"],
  ];
  for (const [re, words] of known) if (re.test(t)) return words;
  return `DGS: ${msg || code}`;
}

/** DGS rating like '3k (-7%)' -> '3k'; numbers or empty -> ''. */
export const rk = (v: unknown) => (typeof v === "string" && v ? v.split(" ")[0] : "");

const tryInt = (v: unknown): number | undefined => { try { return pyInt(v); } catch { return undefined; } };

/** DGS lists come as rows + a 'list_header' of dotted field names; turn them back into nested objects. */
export function untable(d: Json): Json {
  const hdr = d.list_header, rows = d.list_result;
  if (hdr && Array.isArray(rows) && rows.length && Array.isArray(rows[0])) {
    d.list_result = rows.map((row: Json[]) => {
      // built in Maps, then turned into plain objects with fromEntries: no dynamic property writes, nothing to pollute
      type Tree = Map<string, Tree | Json>;
      const root: Tree = new Map();
      for (let i = 0; i < Math.min(hdr.length, row.length); i++) {
        const parts = String(hdr[i]).split(".");
        if (parts.some((x) => x === "__proto__" || x === "constructor" || x === "prototype")) continue;   // never touch prototypes
        let cur = root;
        for (const part of parts.slice(0, -1)) {
          let next = cur.get(part);
          if (!(next instanceof Map)) { next = new Map(); cur.set(part, next); }
          cur = next as Tree;
        }
        cur.set(parts[parts.length - 1], row[i]);
      }
      const plain = (t: Tree): Json => Object.fromEntries([...t].map(([k, v]) => [k, v instanceof Map ? plain(v as Tree) : v]));
      return plain(root);
    });
  }
  for (const k of ["list_totals", "list_size", "list_has_next"]) {
    if (k in d) { const n = tryInt(d[k]); if (n !== undefined) d[k] = n; }
  }
  return d;
}

export function dgsRank(text: string): string {
  const m = /^(\d+)\s*(kyu|dan|pro)/.exec(text || "");
  return m ? `${m[1]}${m[2][0]}` : "";
}

const cell = (html: string) => unescapeHtml(stripTags(html)).replaceAll(" ", " ").trim();

/** The "All running games" page: rows, and the highest from_row it links to (no regexes over the page). */
export function parseAllGames(html: string): [Json[], number] {
  const rows: Json[] = [];
  let i = 0;
  for (;;) {
    const tr = html.indexOf('<tr class="Row', i);
    if (tr < 0) break;
    let j = tr + 14;
    const digitsStart = j;
    while (j < html.length && html[j] >= "0" && html[j] <= "9") j++;
    const open = html.indexOf(">", j);
    if (j === digitsStart || open < 0) { i = tr + 1; continue; }
    const end = html.indexOf("</tr>", open);
    if (end < 0) break;
    const inner = html.slice(open + 1, end);
    i = end + 5;
    const td: string[] = [];
    for (let k = 0; ;) {
      const a = inner.indexOf("<td", k);
      if (a < 0) break;
      const b = inner.indexOf(">", a);
      const c = b < 0 ? -1 : inner.indexOf("</td>", b);
      if (c < 0) break;
      td.push(cell(inner.slice(b + 1, c)));
      k = c + 5;
    }
    if (td.length < 21 || !/^\d+$/.test(td[0])) continue;
    const num = (v: string) => tryInt(v) ?? 0;
    const sz = num(td[14]);
    rows.push({ id: parseInt(td[0], 10), size: `${sz}x${sz}`, width: sz, moves: num(td[17]),
                black: { name: td[5] || td[4], rank: dgsRank(td[6]) },
                white: { name: td[9] || td[8], rank: dgsRank(td[10]) },
                bot: false, ranked: td[18] === "Yes", handicap: num(td[15]),
                stage: td[20] ? `last move ${localShort(td[20])}` : "" });
  }
  let last = 0;
  for (let k = html.indexOf("from_row="); k >= 0; k = html.indexOf("from_row=", k + 1)) {
    let e = k + 9;
    while (e < html.length && html[e] >= "0" && html[e] <= "9") e++;
    if (e > k + 9) last = Math.max(last, parseInt(html.slice(k + 9, e), 10));
  }
  return [rows, last];
}

// i18n: profile row labels shown on the page
const LABELS: Record<string, string> = { games_running: "Games running", games_finished: "Games finished",
  games_rated: "Rated games", elo9: "9×9 rating", elo13: "13×13 rating", elo19: "19×19 rating", rating_status: "Rating status" };
const SKIP = new Set(["hero_games_next", "diff_opps_games_all", "games_mpg", "elogamepuzzleprovisional"]);

/** Copy rank / rating / win-loss style fields out of an account record (field names vary by server). */
export function pickStats(d: Json, out: Json): Json {
  if (!isObj(d)) return out;
  for (const [k, v] of Object.entries(d)) {
    if (isObj(v)) { pickStats(v, out); continue; }
    if (Array.isArray(v) || typeof v === "boolean" || v === null || v === undefined || v === "") continue;
    const kl = k.toLowerCase();
    if (SKIP.has(kl)) continue;
    if (!/rank|rating|elo|win|los|lost|games|played|draw/.test(kl)) continue;
    if (["rank", "rankname", "rank_name"].includes(kl) && !out.rank) out.rank = String(v);
    else if (["rating", "elo", "rating2"].includes(kl) && !out.rating)
      out.rating = String(typeof v === "number" && !Number.isInteger(v) ? Math.round(v) : v);
    else if (["wins", "won", "games_won", "gameswon"].includes(kl) && (out.wins === undefined || out.wins === null)) out.wins = v;
    else if (["losses", "lost", "games_lost", "gameslost"].includes(kl) && (out.losses === undefined || out.losses === null)) out.losses = v;
    else (out.extra ??= []).push([LABELS[kl] ?? k, String(v)]);
  }
  return out;
}

/** A row of DGS's game list as a Home card. A game in PASS (the opponent passed) is also ours to answer. */
export function overviewRow(g: Json, server = "dgs"): Json {
  const me = (g.black_user || {}).id === g.my_id ? "black" : "white";
  const opp = g[me === "black" ? "white_user" : "black_user"] || {};
  return { server, id: g.id, size: `${g.size}x${g.size}`, opponent: opp.handle ?? null, opponent_rank: rk(opp.rating),
           color: me, my_turn: g.move_uid === g.my_id && (g.status === "PLAY" || g.status === "PASS"),
           phase: g.status === "SCORE" || g.status === "SCORE2" ? "stone removal" : "play",
           speed: "correspondence", moves: g.move_count ?? 0 };
}

/** A finished game's DGS score ("B+12.5", "W+R", 0 for jigo, "VOID") for the player of this colour. */
export function resultFor(score: unknown, color: "black" | "white"): string {
  const s = String(score ?? "").trim();
  if (s === "0" || s === "0.0") return "draw";
  if (!/^[BW]\+/.test(s)) return "";
  return (s[0] === "B") === (color === "black") ? "won" : "lost";
}

/** Finished games from `game list view=finished` (with=user_id), seen from the player with this DGS id. */
export function finishedRows(rows: Json[], uid: Json, server = "dgs"): Json[] {
  const out: Json[] = [];
  for (const g of rows || []) {
    const b = g.black_user || {}, w = g.white_user || {};
    const color = String(b.id) === String(uid) ? "black" : String(w.id) === String(uid) ? "white" : null;
    if (!color) continue;
    const opp = color === "black" ? w : b, sc = String(g.score ?? "");
    out.push({ server, id: g.id, ended: String(g.time_lastmove ?? ""), t: null, color, opponent: opp.handle ?? null,
               opponent_rank: rk(opp.rating), result: resultFor(g.score, color),
               outcome: resultCode(null, sc), size: `${g.size}x${g.size}`,
               moves: g.move_count ?? null, ranked: Boolean(g.rated), speed: "correspondence", name: null,
               // DGS's times are UTC: the hub shows them in this device's time (they read 8 hours ahead in California)
               utc: true });
  }
  return out;
}

/**
 * The player card from `user info` and (when DGS allows it) their finished games. DGS has no live online state,
 * only the last visit (in the DGS time zone the signed-in person chose), and its rank history is a web page only.
 */
export function playerCard(u: Json, finished: Json[] | null): Json {
  const out: Json = { name: u.handle ?? null, id: u.id ?? null, online: null,
                      profile_url: `${DGS_BASE}userinfo.php?uid=${encodeURIComponent(String(u.id ?? ""))}` };
  const rank = rk(u.rating) || unescapeHtml(stripTags(String(u.rank ?? ""))).trim();
  if (rank) out.rank = rank;
  if (u.country) out.country = String(u.country);
  if (u.name && u.name !== u.handle) out.about = String(u.name);
  if (u.last_access) out.last_seen = String(u.last_access);
  const won = tryInt(u.games_won), lost = tryInt(u.games_lost);
  if (won !== undefined) out.wins = won;
  if (lost !== undefined) out.losses = lost;
  if (u.vacation_on) out.vacation = String(u.vacation_on);
  if (finished) {
    out.recent = finishedRows(finished, u.id).slice(0, 10).map((g) => ({
      opponent: g.opponent, opponent_rank: g.opponent_rank, color: g.color === "black" ? "B" : "W",
      result: g.result, ended: g.ended, game_id: g.id, size: g.size }));
  }
  return out;
}

/** DGS allows 500 requests an hour and blocks the account for a day past that (quick suite 2c, FAQ Entry273). */
export const QUOTA_LOW = 100, QUOTA_STOP = 5;
// i18n: shown on the page while DGS's hourly allowance runs low
const QUOTA_NOTE = "DGS requests are running low this hour ({0} left): Gobana checks your games less often until the limit resets, so your account isn't blocked";
// i18n: the colour on an invitation card, from DGS's calc_color (the signed-in player's colour)
const INV_COLOR: Record<string, string> = { black: "you play Black", white: "you play White", nigiri: "colours by nigiri",
  double: "a double game (one with each colour)", fairkomi: "fair komi: bid on the DGS website" };

/** An invitation (message info) as the words on its card: the colour, handicap and komi DGS works out for us. */
export function inviteText(msg: Json): string {
  const gs = msg.game_settings || {};
  const num = (v: unknown) => (v === "" || v === null || v === undefined ? undefined : Number(v));
  const hc = num(gs.calc_handicap) ?? num(gs.handicap), komi = gs.calc_color === "fairkomi" ? undefined : num(gs.calc_komi) ?? num(gs.komi);
  const color = String(gs.calc_color ?? "");
  const bits = [`${gs.size}x${gs.size}`, gs.rated ? "rated" : "free", Object.hasOwn(INV_COLOR, color) ? INV_COLOR[color] : "",
                hc && hc > 0 ? `${hc} stones` : "", komi !== undefined && Number.isFinite(komi) ? `komi ${komi}` : "",
                gs.time_limit || "", msg.text ? `"${String(msg.text).slice(0, 80)}"` : ""];
  return bits.filter(Boolean).join(", ");
}

/**
 * The web form DGS's own pages send to post a waiting-room offer (new_game.php, "Add Game") or an invitation
 * (message.php, mode=Invite). The quick suite can't do either: its wroom new_game and message send_inv are unbuilt.
 * Field names from DGS's source (new_game.php, message.php, include/message_functions.php game_settings_form,
 * include/game_functions.php GameSetupChecker). m: size, rules (japanese|chinese), main_days, byo_type
 * (fischer|japanese|canadian), byo_days, byo_periods, color (nigiri|black|white|double), handicap_type
 * (conventional|proper|manual), handicap, komi, rated, comment (offers), opponent and message (invitations).
 * Throws plain words for settings DGS would refuse.
 */
export function dgsGameForm(m: Json, invite: boolean): Record<string, string> {
  const int = (v: unknown, dflt: number) => (v === undefined || v === null || v === "" ? dflt : Number(v));
  const size = int(m.size, 19);
  if (!Number.isInteger(size) || size < 5 || size > 25) throw new Error("DGS boards are 5×5 to 25×25");
  const rules = String(m.rules || "japanese").toLowerCase();
  if (rules !== "japanese" && rules !== "chinese") throw new Error("DGS plays Japanese or Chinese rules");
  const main = int(m.main_days, 30);
  if (!Number.isInteger(main) || main < 1 || main > 90) throw new Error("Main time on DGS is 1 to 90 days");
  const byo = String(m.byo_type || "fischer").toLowerCase();
  if (!["fischer", "japanese", "canadian"].includes(byo)) throw new Error("Choose the extra time after the main time");
  const byoDays = int(m.byo_days, 1);
  if (!Number.isInteger(byoDays) || byoDays < 0 || byoDays > 30) throw new Error("Extra time on DGS is 0 to 30 days");
  if (byo === "fischer" && byoDays > main) throw new Error("The time added per move can't be more than the main time");
  const periods = int(m.byo_periods, byo === "canadian" ? 15 : 10);
  if (byo !== "fischer" && (!Number.isInteger(periods) || periods < 1 || periods > 200))
    throw new Error(byo === "canadian" ? "Byo-yomi stones on DGS are 1 to 200" : "Byo-yomi periods on DGS are 1 to 200");
  const htype = String(m.handicap_type || "manual").toLowerCase();
  const cat = htype === "conventional" ? "conv" : htype === "proper" ? "proper" : htype === "manual" ? "manual" : "";
  if (!cat) throw new Error("Choose conventional, proper or manual handicap");
  let color = String(m.color || "nigiri").toLowerCase();
  if (color === "automatic" || color === "auto" || color === "either") color = "nigiri";
  if (!["nigiri", "black", "white", "double"].includes(color)) throw new Error("Choose a colour: nigiri, black, white or double");
  const hc = cat === "manual" ? int(m.handicap, 0) : 0;
  if (!Number.isInteger(hc) || hc < 0 || hc === 1 || hc > 21) throw new Error("Handicap on DGS is none or 2 to 21 stones");
  const komi = int(m.komi, 6.5);
  if (!Number.isFinite(komi) || Math.abs(komi) > 200 || !Number.isInteger(komi * 2)) throw new Error("Komi must be a whole or half number");
  const f: Record<string, string> = {};
  if (invite) {
    const to = String(m.opponent ?? "").trim();
    if (!to) throw new Error("Enter their DGS name");
    if (/[\s,]/.test(to)) throw new Error("Enter one DGS name");
    Object.assign(f, { mode: "Invite", type: "INVITATION", mid: "0", subject: "Game invitation", to,
                       message: String(m.message ?? m.comment ?? "").trim().slice(0, 2000) });
  } else {
    Object.assign(f, { view: "0", nrGames: "1" });
  }
  Object.assign(f, {
    gsc: "1", ruleset: rules.toUpperCase(), size: String(size),
    cat_htype: cat, color_m: color, handicap_m: String(hc), komi_m: String(komi), stdhandicap: "Y",
    adj_handicap: "0", min_handicap: "0", max_handicap: "-1", adj_komi: "0", jigo_mode: "KEEP_KOMI",
    timevalue: String(main), timeunit: "days",
    byoyomitype: byo === "japanese" ? "JAP" : byo === "canadian" ? "CAN" : "FIS",
    // DGS checks all three kinds' fields whichever is chosen: the unused ones get its own defaults
    byotimevalue_jap: String(byo === "japanese" ? byoDays : 1), timeunit_jap: "days", byoperiods_jap: String(byo === "japanese" ? periods : 10),
    byotimevalue_can: String(byo === "canadian" ? byoDays : 15), timeunit_can: "days", byoperiods_can: String(byo === "canadian" ? periods : 15),
    byotimevalue_fis: String(byo === "fischer" ? byoDays : 1), timeunit_fis: "days",
    weekendclock: "Y",
  });
  if (m.rated) f.rated = "Y";                         // a checkbox: left out when not ticked, as the browser does
  if (invite) f.send_message = "Send Invitation";
  else Object.assign(f, { min_rated_games: "", min_hero_ratio: "", same_opp: "0",
                          comment: String(m.comment ?? "").trim().slice(0, 40), add_game: "Add Game" });
  return f;
}

// i18n: error.php?err=CODE after a new_game.php / message.php post, in words shown on the page
const FORM_ERRORS: Record<string, string> = {
  not_allowed_for_guest: "Guests can't start games on DGS",
  max_games: "You have as many games as DGS allows",
  max_games_opp: "They have as many games as DGS allows",
  no_initial_rating: "Conventional and proper handicap need a DGS rating (for an invitation, both players')",
  handicap_range: "Handicap on DGS is none or 2 to 21 stones",
  komi_range: "Komi must be a whole or half number up to 200",
  time_limits_exceeded: "That's more time than DGS allows (main time up to 90 days, extra time up to 30 days)",
  time_limit_too_small: "That's less time than DGS allows: give at least an hour",
  unknown_ruleset: "DGS plays Japanese or Chinese rules",
  feature_disabled: "DGS doesn't allow that setting",
  rank_not_rating: "DGS didn't understand that rank range",
  invite_self: "You can't invite yourself",
  receiver_not_found: "There's no DGS player by that name",
  invalid_args: "DGS didn't accept those game settings",
};

/**
 * What DGS answered a new_game.php / message.php post with (redirects already followed):
 * a page with sysmsg= is done, error.php?err=CODE a refusal, the form again with "There are some errors" a list
 * of DGS's own (English) messages. "login" means the session ran out.
 */
export function dgsFormResult(r: { status: number; url: string; text: string }): { ok: true } | { ok: false; login?: boolean; error: string } {
  let u: URL | null = null;
  try { u = new URL(r.url); } catch { /* not a URL: judged by the page */ }
  const path = u ? u.pathname : "";
  if (u && path.endsWith("/error.php")) {
    const code = u.searchParams.get("err") || "";
    if (code.includes("not_logged_in")) return { ok: false, login: true, error: "DGS wants a login for that" };
    return { ok: false, error: FORM_ERRORS[code] ?? `DGS refused it (${code || "no reason given"})` };
  }
  if (u && u.searchParams.has("sysmsg") && (path.endsWith("/waiting_room.php") || path.endsWith("/status.php"))) return { ok: true };
  if (r.status !== 200) return { ok: false, error: `DGS isn't answering properly (${r.status})` };
  // DGS's buildErrorListString: <span class="ErrorMsg">There are some errors:<br></span><ul><li><span class="TWarning">…</span>…</ul>
  // (the heading is in the person's DGS language, so it's found by its class; warnings use class "WarnMsg" and don't count)
  const at = r.text.indexOf('<span class="ErrorMsg">');
  const ul = at < 0 ? -1 : r.text.indexOf("<ul>", at);
  if (at >= 0) {
    const msgs: string[] = [];
    const end = ul < 0 ? -1 : r.text.indexOf("</ul>", ul);
    for (let i = ul; i >= 0 && i < end;) {
      const a = r.text.indexOf('<span class="TWarning">', i);
      if (a < 0 || a > end) break;
      const b = r.text.indexOf("</span>", a);
      if (b < 0) break;
      const t = unescapeHtml(stripTags(r.text.slice(a + 23, b))).replace(/\s+/g, " ").trim();
      if (t) msgs.push(t);
      i = b + 7;
    }
    if (msgs.length) return { ok: false, error: `DGS: ${msgs.slice(0, 4).join(" · ")}` };
    return { ok: false, error: "DGS found a problem with those settings" };
  }
  return { ok: false, error: "DGS didn't confirm it: check on dragongoserver.net before trying again" };
}

const ALL_GAMES_PARAMS ={ uid: "all", sort1: "13", rsf13: "1", rsf13tu: "16" };   // last move within a day, newest first

interface DgsGame { info: Json; root: Record<string, string[]>; moves: [string, [number, number]][]; score?: Json; chat?: Json[] }

export const DGS_CAPS = { chat: true, cancel: true, chat_with_move: true };

export class DGS implements Adapter {
  readonly name = "dgs";
  readonly label = "DGS";
  session: HttpSession | null = null;
  connected = false;
  user: Json = null;
  error: string | null = null;
  games = new Map<number, DgsGame>();
  watching = new Set<number>();
  overview: Json[] = [];
  wroom: Json[] = [];
  /** a message waiting to go with our next move, per game (DGS messages travel with a move) */
  pendingMsg = new Map<number, string>();
  /** invitations already announced to the page */
  private seenInvites = new Set<number>();
  private kick = new Signal();
  private loginGen = 0;
  private stopped = false;
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private allTotal: [number, number, number] | null = null;
  /** the last quota_count DGS reported (requests left this hour) and when */
  quota: { left: number; expire: string; at: number } | null = null;
  private history_: [number, Json[]] | null = null;
  /** how often to poll (tests make these short) */
  overviewMs = 180000;
  overviewLowMs = 900000;
  gamePollMs = 90000;

  constructor(private hub: Hub) {}

  status(): Json {
    const st: Json = { label: this.label, connected: this.connected, user: this.user, error: this.error, signed_in: Boolean(this.user) };
    const left = this.quotaLeft();
    if (left !== null && left <= QUOTA_LOW) st.quota_note = QUOTA_NOTE.replace("{0}", String(left));
    return st;
  }

  /** Requests left this hour, as DGS last said; null when unknown or an hour old (the allowance has reset since). */
  quotaLeft(): number | null {
    return this.quota && Date.now() - this.quota.at < 3600000 ? this.quota.left : null;
  }

  /** Polling that can wait (open games, invitations) stops while the allowance is low. */
  private quotaLow(): boolean {
    const left = this.quotaLeft();
    return left !== null && left <= QUOTA_LOW;
  }

  private noteQuota(d: Json) {
    const n = tryInt(d.quota_count);
    if (n === undefined) return;
    const wasLow = this.quotaLow();
    this.quota = { left: n, expire: String(d.quota_expire ?? ""), at: Date.now() };
    if (wasLow !== this.quotaLow() || this.quotaLow()) void this.hub.broadcast(this.hub.status()).catch(() => {});
  }

  async start() {
    this.stopped = false;
    void this.run();
    this.watchTimer = setInterval(() => void this.watchTick(), this.gamePollMs);
  }

  async stop() {
    this.stopped = true;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.kick.set();
  }

  async relogin() {
    this.loginGen++;
    this.connected = false; this.user = null; this.overview = [];
    this.kick.set();
  }

  private get(url: string) {
    return this.session!.get(url);
  }

  /** true signed in, false failed, null superseded by relogin(). */
  async login(): Promise<boolean | null> {
    const gen = this.loginGen;
    const cred = await this.hub.loginFor(this.name);
    if (!cred) {
      this.error = "no DGS login saved yet"; this.user = null; this.connected = false;
      return false;
    }
    this.session = new HttpSession(this.hub.platform.http, { "User-Agent": "Gobana/0.3" });
    // a form post: the password never goes in a URL (server and proxy logs keep those); login.php reads either
    const r = await this.session.request("POST", DGS_BASE + "login.php",
                                         { form: { quick_mode: "1", userid: cred[0], passwd: cred[1] }, timeoutMs: 30000 });
    if (gen !== this.loginGen) return null;
    if (r.status !== 200) {
      this.error = `DGS isn't answering properly (${r.status})`; this.user = null; this.connected = false;
      return false;
    }
    if (r.text.slice(0, 200).includes("Error") || r.text.includes("#Error")) {
      this.error = `DGS login failed: ${r.text.trim().slice(0, 120)}`; this.user = null; this.connected = false;
      return false;
    }
    this.user = { id: cred[0], username: cred[0] }; this.error = null; this.connected = true;
    return true;
  }

  async profile(): Promise<Json> {
    const out: Json = { extra: [], url: "https://www.dragongoserver.net/userinfo.php" };
    const d = await this.q({ obj: "user", cmd: "info" });          // no uid: yourself
    pickStats(d, out);
    if (!out.rank && out.extra.some((x: Json) => x[0] === "Rating status" && x[1] === "NONE")) {
      out.rank = "not rated yet";
      out.extra = out.extra.filter((x: Json) => x[0] !== "Rating status");
    }
    out.extra = out.extra.slice(0, 8);
    return out;
  }

  async q(params: Record<string, string>): Promise<Json> {
    const gid = params.gid;
    if (gid !== undefined) {
      const shown = Object.fromEntries(Object.entries(params).filter(([k]) => k !== "passwd" && k !== "password"));
      this.hub.gamelog.raw(this.name, gid, "out", { params: shown });
    }
    for (const attempt of [1, 2]) {
      // one request left means the next one blocks the account for a day: stop well before that
      const left = this.quotaLeft();
      if (left !== null && left <= QUOTA_STOP)
        throw new Error(`DGS's hourly request limit is nearly used up (${left} left): Gobana waits for it to reset so your account isn't blocked. Try again later`);
      const r = await this.get(DGS_BASE + "quick_do.php?" + qs(params));
      const d = parseJson(r.text);
      if (!isObj(d)) throw new Error(`DGS sent something unexpected (${r.status})`);
      this.noteQuota(d);
      if (gid !== undefined) this.hub.gamelog.raw(this.name, gid, "in", { resp: d });
      if (d.error === "not_logged_in" && attempt === 1) { await this.login(); continue; }
      if (d.error) throw new Error(dgsError(String(d.error), String(d.error_msg || "")));
      return untable(d);
    }
    throw new Error("DGS: not signed in");
  }

  async run() {
    while (!this.stopped) {
      try {
        if (!this.connected) {
          const ok = await this.login();
          if (ok === null) continue;          // superseded by relogin(): sign in again right away with the new login
          await this.hub.broadcast(this.hub.status());
          if (!ok) {
            this.kick.clear();
            await this.kick.wait(120000);
            continue;
          }
        }
        const left = this.quotaLeft();
        if (left === null || left > QUOTA_STOP) await this.refreshOverview();
      } catch (e) {
        this.hub.platform.log.warn(`DGS: ${errText(e)}`);
        this.error = `connection: ${errText(e)}`.slice(0, 200);
        this.connected = false;
        await this.hub.broadcast(this.hub.status());
        if (this.stopped) break;
        this.kick.clear();
        await this.kick.wait(15000);          // a network error (a phone waking up, say): try again soon
        continue;
      }
      if (this.stopped) break;
      this.kick.clear();
      await this.kick.wait(this.quotaLow() ? this.overviewLowMs : this.overviewMs);
    }
  }

  private async watchTick() {
    if (this.quotaLow()) return;          // open boards wait while the hour's allowance is low; Refresh still works
    for (const gid of [...this.watching]) {
      try { await this.load(gid, true); } catch (e) { this.hub.platform.log.info(`DGS load ${gid}: ${errText(e)}`); }
    }
  }

  /** Every row of a quick-suite list: DGS gives at most 100 a time (10 unless asked; limit=all only for view=status). */
  async listAll(params: Record<string, string>, maxPages = 10): Promise<Json[]> {
    const out: Json[] = [];
    for (let page = 0, off = 0; page < maxPages; page++) {
      const d = await this.q({ ...params, limit: "100", off: String(off) });
      const rows: Json[] = d.list_result || [];
      out.push(...rows);
      if (!d.list_has_next || !rows.length) break;
      off += rows.length;
    }
    return out;
  }

  async refreshOverview() {
    const rows = await this.listAll({ obj: "game", cmd: "list", view: "running", uid: "mine", with: "user_id" });
    const games = rows.map((g) => overviewRow(g, this.name));
    if (!same(games, this.overview)) {
      this.overview = games;
      await this.hub.broadcast({ ev: "games", server: this.name, games });
    }
    if (!this.quotaLow()) await this.checkInvites().catch((e) => this.hub.platform.log.info(`DGS invitations: ${errText(e)}`));
  }

  /**
   * Game invitations waiting for us (messages of type INVITATION): each becomes an invitation card on the page.
   * All received folders (0), not just NEW/REPLY: an invitation opened on the website has moved to MAIN.
   */
  async checkInvites() {
    const d = await this.q({ obj: "message", cmd: "list", filter_folders: "0", with: "user_id", limit: "30" });
    for (const msg of d.list_result || []) {
      if (msg.type !== "INVITATION" || msg.game_status !== "INVITED" || this.seenInvites.has(msg.id)) continue;
      if ((msg.user_from || {}).handle === this.user?.username) continue;      // our own invitation
      this.seenInvites.add(msg.id);
      await this.hub.broadcast({ ev: "invite", server: this.name, from: (msg.user_from || {}).handle ?? "someone", challenge_id: msg.id,
                                 direct: true, text: inviteText(msg) });
    }
  }

  /** Our finished games, newest first (one request; kept a minute, as the Games and Me tabs both ask). */
  async history(): Promise<Json[]> {
    if (!this.connected || !this.user) return [];
    if (this.history_ && Date.now() - this.history_[0] < 60000) return this.history_[1];
    const d = await this.q({ obj: "game", cmd: "list", view: "finished", uid: "mine", with: "user_id", limit: "50" });
    const rows: Json[] = d.list_result || [];
    const myId = rows.length ? rows[0].my_id : null;
    const out = finishedRows(rows, myId, this.name);
    this.history_ = [Date.now(), out];
    return out;
  }

  async historyGame(gid: Json): Promise<Json> {
    const id = pyInt(gid);
    const r = await this.get(DGS_BASE + "sgf.php?" + qs({ gid: String(id), quick_mode: "1", owned_comments: "0" }));
    if (r.status !== 200 || !/^\(\s*;/.test(r.text.trimStart())) throw new Error(`DGS has no record of game ${id}`);
    return toSnapshot(r.text, this.name, id, this.user?.username, `${DGS_BASE}game.php?gid=${id}`);
  }

  /** A player's card: `user info`, then their last finished games. Two requests at most (the hourly allowance). */
  async playerInfo(m: Json): Promise<Json> {
    const name = String(m.name ?? "").trim(), id = playerIdArg(m) ?? undefined;
    if (!name && id === undefined) throw new Error("Which DGS player?");
    let u: Json;
    try {
      u = await this.q(id !== undefined ? { obj: "user", cmd: "info", uid: String(id) } : { obj: "user", cmd: "info", user: name });
    } catch (e) {
      if (/unknown_user|no DGS player/i.test(errText(e))) throw new Error("There's no DGS player by that name");
      throw e;
    }
    if (!isObj(u) || u.id === undefined || u.id === null) throw new Error("There's no DGS player by that name");
    let finished: Json[] | null = null;
    try {
      const d = await this.q({ obj: "game", cmd: "list", view: "finished", uid: String(u.id), with: "user_id", limit: "10" });
      finished = d.list_result || [];
    } catch (e) { this.hub.platform.log.info(`DGS finished games of ${u.handle}: ${errText(e)}`); }
    return playerCard(u, finished);
  }

  async load(gid: number, push = false): Promise<DgsGame> {
    // with notes: the start of our private notes on this game (no extra request; the whole text is game_notes)
    const info = await this.q({ obj: "game", cmd: "info", gid: String(gid), with: "user_id,notes" });
    const old = this.games.get(gid);
    // nothing has happened since the last look (same move_id and status): no game record or score to fetch again
    if (old && old.info.move_id === info.move_id && old.info.status === info.status && old.info.move_id !== undefined) {
      const g: DgsGame = { ...old, info };
      this.games.set(gid, g);
      return g;
    }
    // players see the game messages (private to them during the game) only with owned_comments=1
    const mine = info.my_id && ((info.black_user || {}).id === info.my_id || (info.white_user || {}).id === info.my_id);
    const r = await this.get(DGS_BASE + "sgf.php?" + qs({ gid: String(gid), quick_mode: "1", no_cache: "1", owned_comments: mine ? "1" : "0" }));
    if (r.status !== 200 || !/^\(\s*;/.test(r.text.trimStart())) {      // DGS writes "(" and ";" on separate lines
      // an error page instead of a game record: keep what we had rather than show an empty board
      if (old) return old;
      throw new Error(`DGS didn't send the game record (${r.status})`);
    }
    const [root, moves] = parseSgf(r.text);
    const g: DgsGame = { info, root, moves };
    const bn = (info.black_user || {}).handle ?? (root.PB || [""])[0], wn = (info.white_user || {}).handle ?? (root.PW || [""])[0];
    const me = this.user?.username;
    g.chat = dgsComments(r.text, bn, wn).map((c) => ({ user: c.user, text: c.text, mine: c.user === me, t: 0, move: c.node }));
    if (info.status === "SCORE" || info.status === "SCORE2") {
      try { g.score = await this.q({ obj: "game", cmd: "status_score", gid: String(gid), move_id: String(info.move_id) }); }
      catch { g.score = null; }
    }
    this.games.set(gid, g);
    if (push && old) {
      for (const line of (g.chat || []).slice((old.chat || []).length))
        await this.hub.broadcast({ ev: "chat", server: this.name, game_id: gid, line });
      if (moves.length === old.moves.length + 1 && info.status === old.info.status) {
        const [x, y] = moves[moves.length - 1][1];
        // can_cancel: otherwise the page keeps the game snapshot's value and offers deleting the game long after move 10
        await this.hub.broadcast({ ev: "move", server: this.name, game_id: gid, x, y, can_cancel: this.norm(gid).can_cancel });
        await this.hub.broadcast({ ev: "clock", server: this.name, game_id: gid, clock: this.clock(gid) });
      } else if (!same(moves, old.moves) || info.status !== old.info.status || !same(g.score ?? null, old.score ?? null)) {
        await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
      }
    }
    return g;
  }

  clock(gid: number): Json {
    const info = this.games.get(gid)!.info;
    const toMove = ({ B: "black", W: "white" } as Json)[info.move_color] ?? null;
    const side = (c: string) => ({ main: 0, periods: 0, period_time: 0, text: (info[c + "_gameinfo"] || {}).remtime || "" });
    // DGS has no pause the players control: the time left is the clock text (the page doesn't count that down), so
    // no "Clock paused. Either player can resume it." line (DGS stops clocks on weekends/vacation by itself)
    return { to_move: toMove, black: side("black"), white: side("white"), elapsed: 0, last_move: null, paused: false };
  }

  norm(gid: number): Json {
    const g = this.games.get(gid)!;
    const { info, root, moves } = g;
    const size = pyInt((root.SZ && root.SZ.length ? root.SZ : [info.size ?? 19])[0]);
    const init = { black: (root.AB || []).map((v) => [...sgfXy(v)]), white: (root.AW || []).map((v) => [...sgfXy(v)]) };
    const st = info.status;
    const phase = st === "FINISHED" ? "finished" : st === "SCORE" || st === "SCORE2" ? "stone removal" : "play";
    let me: string | null = null;
    if ((info.black_user || {}).id === info.my_id) me = "black";
    else if ((info.white_user || {}).id === info.my_id) me = "white";
    const removed: number[][] = [];
    const sc = g.score || {};
    for (const k of ["black_dead", "white_dead"]) {
      const s: string = sc[k] || "";
      for (let i = 0; i + 1 < s.length; i += 2) removed.push([...sgfXy(s.slice(i, i + 2))]);
    }
    const score = info.score || "";
    const ss = String(score);
    const winner = ss.startsWith("B+") ? "black" : ss.startsWith("W+") ? "white" : null;
    const pl = (c: string) => { const u = info[c + "_user"] || {}; return { id: u.id ?? null, name: u.handle ?? null, rank: rk(u.rating) }; };
    return {
      server: this.name, id: gid, name: null, width: size, height: size,
      black: pl("black"), white: pl("white"), initial: init,
      initial_player: moves.length ? (moves[0][0] === "W" ? "white" : "black") : (init.black.length ? "white" : "black"),
      handicap: info.handicap ?? 0, free_handicap: false, komi: info.komi ?? null,
      rules: String(info.ruleset || "").toLowerCase(), moves: moves.map((m) => [...m[1]]),
      phase, removed, outcome: resultCode(winner, ss),          // DGS's "W+R" -> "W+Resign", as KGS and IGS say it
      winner, clock: this.clock(gid), speed: "correspondence", time: info.time_limit ?? null,
      me, url: `${DGS_BASE}game.php?gid=${gid}`, can_mark: true,
      caps: me && phase !== "finished" ? DGS_CAPS : { chat: Boolean((g.chat || []).length) },
      chat: (g.chat || []).slice(-100), undo: null,
      // free handicap: Black places the stones before the first move
      setup_handicap: phase === "play" && info.game_action === 1 && (info.handicap ?? 0) > 0 && !init.black.length ? info.handicap : 0,
      // DGS lets a game be deleted only in its first 10 moves
      can_cancel: Boolean(me) && phase === "play" && (info.move_count ?? 0) - (init.black.length || 0) < 10 && !info.tournament_id,
      pending_msg: this.pendingMsg.get(gid) ?? null,
      // our private notes on the game (DGS keeps them per player): their start; the page asks game_notes for the rest
      notes_start: me && info.notes ? String(info.notes) : null,
    };
  }

  // ---------- actions ----------
  async act(op: string, m: Json): Promise<Json> {
    if (!this.connected) throw new Error(this.error || "DGS is not connected");
    const xy = () => String.fromCharCode(97 + pyInt(m.x)) + String.fromCharCode(97 + pyInt(m.y));
    if (op === "open") {
      const gid = pyInt(m.game_id);
      await this.load(gid);
      this.watching.add(gid);            // after a successful load: no polling for games that won't open
      return this.norm(gid);
    }
    if (op === "close") { this.watching.delete(pyInt(m.game_id)); return null; }
    if (["move", "pass", "resign", "mark_dead", "accept_score"].includes(op)) {
      const gid = pyInt(m.game_id);
      const info = (await this.load(gid)).info;
      // marking stones on DGS is your answer too, so the game can already be over when you tap Accept
      if (op === "accept_score" && info.status === "FINISHED") {
        await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
        return null;
      }
      const mid = String(info.move_id);
      const msg = this.pendingMsg.get(gid);
      const base: Record<string, string> = { obj: "game", gid: String(gid), move_id: mid };
      if (msg && op !== "mark_dead") base.msg = msg;
      if (op === "move") await this.q({ ...base, cmd: "move", move: xy() });
      else if (op === "pass") await this.q({ ...base, cmd: "move", move: "pass" });
      else if (op === "resign") await this.q({ ...base, cmd: "resign" });
      else if (op === "mark_dead") await this.q({ ...base, cmd: "score", toggle: "uniq", move: xy() });
      else await this.q({ ...base, cmd: "score", move: "", agree: "1" });
      if (base.msg) this.pendingMsg.delete(gid);
      try {
        await this.load(gid);
        await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
      } catch (e) {                       // DGS took the action; the board catches up on the next poll
        this.hub.platform.log.info(`DGS ${op} ${gid} done, but the refresh failed: ${errText(e)}`);
      }
      void this.refreshOverview().catch(() => {});
      return null;
    }
    if (op === "reject_score") throw new Error("On DGS, tap stones to toggle them, then Accept");
    if (op === "set_handicap") {
      const gid = pyInt(m.game_id);
      const info = (await this.load(gid)).info;
      const n = info.handicap ?? 0;
      let move = "std";
      if (!m.std) {
        const pts: Json[] = Array.isArray(m.points) ? m.points : [];
        if (pts.length !== n) throw new Error(`Place exactly ${n} handicap stones (you chose ${pts.length})`);
        move = pts.map((p) => String.fromCharCode(97 + pyInt(p[0])) + String.fromCharCode(97 + pyInt(p[1]))).join(",");
      }
      const msg = this.pendingMsg.get(gid);
      await this.q({ obj: "game", cmd: "set_handicap", gid: String(gid), move_id: String(info.move_id), move, ...(msg ? { msg } : {}) });
      if (msg) this.pendingMsg.delete(gid);
      await this.load(gid);
      await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
      void this.refreshOverview().catch(() => {});
      return null;
    }
    if (op === "chat") {
      // DGS game messages go with a move: keep it until our next move (or pass, resign, score)
      const gid = pyInt(m.game_id);
      const text = String(m.text ?? "").trim().slice(0, 2000);
      const g = this.games.get(gid);
      if (!g) throw new Error("Open the game first");
      if (!this.norm(gid).me) throw new Error("DGS messages are only between the two players");
      if (!text) { this.pendingMsg.delete(gid); return { queued: false }; }
      this.pendingMsg.set(gid, text);
      return { queued: true };
    }
    if (op === "cancel_game") {
      const gid = pyInt(m.game_id);
      const info = (await this.load(gid)).info;
      await this.q({ obj: "game", cmd: "delete", gid: String(gid), move_id: String(info.move_id) });
      this.watching.delete(gid);
      void this.refreshOverview().catch(() => {});
      return null;
    }
    if (op === "decline_invite") {
      await this.q({ obj: "message", cmd: "decline_inv", mid: String(pyInt(m.challenge_id)) });
      this.seenInvites.add(pyInt(m.challenge_id));
      return null;
    }
    if (op === "games") { await this.refreshOverview(); return this.overview; }
    if (op === "seeks") {
      const d = await this.q({ obj: "wroom", cmd: "list", with: "user_id", limit: "50" });
      const row = (w: Json, own: boolean) => {
        const u = w.user || {};
        return { id: w.id ?? null, user: u.handle ?? (own ? this.user.username : null), rank: rk(u.rating), size: `${w.size}x${w.size}`, width: w.size ?? null,
                 ranked: Boolean(w.rated), handicap: w.handicap ?? 0, rules: String(w.ruleset || "").toLowerCase(),
                 speed: "correspondence", time: w.time_limit ?? null,
                 mine: own || (!w.join && u.handle === this.user.username), can: !own && Boolean(w.join), name: w.comment ?? null };
      };
      const out = (d.list_result || []).map((w: Json) => row(w, false));
      // our own offers (with Cancel), also when DGS leaves them out of the offers that suit us
      const own = await this.q({ obj: "wroom", cmd: "list", filter_suitable: "2", with: "user_id", limit: "50" }).catch(() => null);
      for (const w of (own && own.list_result) || []) {
        const i = out.findIndex((s: Json) => String(s.id) === String(w.id));
        if (i >= 0) { out[i].mine = true; out[i].can = false; } else out.unshift(row(w, true));
      }
      this.wroom = out;
      return out;
    }
    if (op === "accept_seek" && m.direct) {
      // an invitation (a message): accepting starts the game
      const mid = String(pyInt(m.challenge_id));
      const inv = await this.q({ obj: "message", cmd: "info", mid });
      await this.q({ obj: "message", cmd: "accept_inv", mid });
      await sleep(800);
      await this.refreshOverview();
      return { game_id: inv.game_id || null };
    }
    if (op === "accept_seek") {
      await this.q({ obj: "wroom", cmd: "join", wrid: String(m.challenge_id) });
      await sleep(1000);
      await this.refreshOverview();
      return {};
    }
    if (op === "cancel_seek") { await this.q({ obj: "wroom", cmd: "delete", wrid: String(m.challenge_id) }); return null; }
    if (op === "create_seek") {
      const invite = Boolean(String(m.opponent ?? "").trim());
      const form = dgsGameForm(m, invite);
      if (invite && form.to.toLowerCase() === String(this.user.username).toLowerCase()) throw new Error("You can't invite yourself");
      if (invite) { await this.postForm("message.php", form); return {}; }
      const mine = async () => {
        const d = await this.q({ obj: "wroom", cmd: "list", filter_suitable: "2", limit: "50" });
        return (d.list_result || []).map((w: Json) => tryInt(w.id)).filter((n: number | undefined) => n !== undefined) as number[];
      };
      const before = new Set(await mine().catch(() => [] as number[]));
      await this.postForm("new_game.php", form);
      const fresh = (await mine().catch(() => [] as number[])).filter((n) => !before.has(n));
      return { seek_id: fresh.length ? Math.max(...fresh) : null };
    }
    if (op === "bots") return [];
    if (op === "watchlist") {
      try { return await this.allRunning(m); } catch (e) {
        this.hub.platform.log.info(`DGS all running games page: ${errText(e)} — falling back to the observed list`);
      }
      const d = await this.q({ obj: "game", cmd: "list", view: "observe", uid: "all", with: "user_id", limit: "50",
                               off: String(pyInt(m.from, 0)) });
      const out: Json[] = [];
      const want = String(m.size ?? "all");
      for (const g of d.list_result || []) {
        const b = g.black_user || {}, w = g.white_user || {}, sz = g.size;
        if (want === "other" && [9, 13, 19].includes(sz)) continue;
        if (!["all", "other", `${sz}x${sz}`].includes(want)) continue;
        out.push({ id: g.id, size: `${sz}x${sz}`, moves: g.move_count ?? null,
                   black: { name: b.handle ?? null, rank: rk(b.rating) }, white: { name: w.handle ?? null, rank: rk(w.rating) },
                   bot: false, ranked: Boolean(g.rated), handicap: g.handicap ?? 0, stage: "being watched" });
      }
      const tot = d.list_totals ?? -1;
      return { total: tot >= 0 ? tot : out.length + (d.list_has_next ? 50 : 0), games: out };
    }
    if (op === "player_info") return this.playerInfo(m);
    if (op === "game_notes") {
      // view only: notes are written on DGS's game page (the page links there)
      const d = await this.q({ obj: "game", cmd: "get_notes", gid: String(pyInt(m.game_id)) });
      return { notes: String(d.notes ?? ""), hidden: Boolean(tryInt(d.hidden)), url: `${DGS_BASE}game.php?gid=${pyInt(m.game_id)}` };
    }
    throw new Error(`${op} isn't available on DGS`);
  }

  /** POST one of DGS's own web forms with the signed-in session's cookies. A post that DGS answered with its login page
   *  started nothing, so it's sent once more after signing in again. */
  async postForm(path: string, form: Record<string, string>): Promise<void> {
    for (const attempt of [1, 2]) {
      const r = await this.session!.request("POST", DGS_BASE + path, { form, timeoutMs: 30000 });
      const res = dgsFormResult(r);
      if (res.ok) return;
      if (res.login && attempt === 1 && (await this.login())) continue;
      throw new Error(res.error);
    }
  }

  async page(path: string, params: Record<string, string>): Promise<string> {
    for (const attempt of [1, 2]) {
      const r = await this.get(DGS_BASE + path + "?" + qs(params));
      if (r.url.includes("not_logged_in")) {
        if (attempt === 1 && (await this.login())) continue;
        throw new Error("DGS wants a login for that page");
      }
      return r.text;
    }
    throw new Error("DGS: not signed in");
  }

  /** Every game on DGS with a move in the last day (the site's "All running games" page), newest move first. */
  async allRunning(m: Json): Promise<Json> {
    const frm = pyInt(m.from, 0), limit = Math.min(100, pyInt(m.limit, 50));
    const html = await this.page("show_games.php", { ...ALL_GAMES_PARAMS, maxrows: String(limit), from_row: String(frm) });
    let [rows, lastFrom] = parseAllGames(html);
    if (!rows.length && frm === 0 && !html.includes("All running games")) throw new Error("unexpected page");
    let total: number;
    if (frm >= lastFrom) total = frm + rows.length;
    else {
      const c = this.allTotal;
      if (c && Date.now() - c[0] < 300000 && c[1] === limit) total = c[2];
      else {                                // read the last page once to get the exact count
        const [tail] = parseAllGames(await this.page("show_games.php",
          { ...ALL_GAMES_PARAMS, maxrows: String(limit), from_row: String(lastFrom) }));
        total = lastFrom + tail.length;
        this.allTotal = [Date.now(), limit, total];
      }
    }
    const size = String(m.size ?? "all");
    if (size === "other") rows = rows.filter((g) => ![9, 13, 19].includes(g.width));
    else if (size !== "all") rows = rows.filter((g) => g.size === size);
    return { total, games: rows };
  }
}
