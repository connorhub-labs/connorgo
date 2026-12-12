/** Small helpers shared by the adapters. Ported from server.py; outputs must match it (see test/util.test.ts). */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export const isObj = (v: unknown): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);

/** OGS packed coordinate: 'dd' style, pass = '..' */
export function enc(x: number, y: number): string {
  if (x < 0 || y < 0) return "..";
  return String.fromCharCode(97 + x) + String.fromCharCode(97 + y);
}

export function decList(s: unknown): number[][] {
  if (!s || typeof s !== "string") return [];
  const out: number[][] = [];
  for (let i = 0; i + 1 < s.length; i += 2) {
    const a = s[i], b = s[i + 1];
    if (a === "." || b === ".") continue;
    out.push([a.charCodeAt(0) - 97, b.charCodeAt(0) - 97]);
  }
  return out;
}

/** Python float(): numbers, numeric strings (spaces allowed), bools; anything else is not a number. */
function pyFloat(r: unknown): number | null {
  if (typeof r === "number") return r;
  if (typeof r === "boolean") return r ? 1 : 0;
  if (typeof r === "string" && r.trim() !== "" && !Number.isNaN(Number(r.trim()))) return Number(r.trim());
  return null;
}

export function rankStr(r: unknown): string {
  if (r === null || r === undefined) return "";
  const f = pyFloat(r);
  if (f === null) return String(r);
  // OGS rankings: 30 = 1d, 29 = 1k; between whole numbers OGS shows the weaker kyu (25.6 = 4.4 kyu -> 5k)
  if (f < 30) return `${Math.max(1, Math.ceil(30 - f))}k`;
  return `${Math.min(9, Math.trunc(f - 29))}d`;
}

function dur(s: unknown): string {
  const n = Math.trunc(Number(s) || 0);
  if (n >= 86400 && n % 86400 === 0) return `${n / 86400}d`;
  if (n >= 3600) return `${Math.floor(n / 3600)}h`;
  if (n >= 60) return `${Math.floor(n / 60)}m`;
  return `${n}s`;
}

export function tcStr(t: Json): string {
  if (!t || !isObj(t)) return "";
  const sys = t.system || t.time_control;
  if (sys === "byoyomi") return `${dur(t.main_time)} + ${t.periods}x${dur(t.period_time)}`;
  if (sys === "fischer") return `${dur(t.initial_time)} +${dur(t.time_increment)}`;
  if (sys === "simple") return `${dur(t.per_move)}/move`;
  if (sys === "absolute") return dur(t.total_time);
  if (sys === "canadian") return `${dur(t.main_time)} + ${t.stones_per_period}/${dur(t.period_time)}`;
  return sys || "";
}

export const TIME_PRESETS: Record<string, [string, Record<string, Json>]> = {
  blitz: ["blitz", { system: "byoyomi", time_control: "byoyomi", main_time: 30, period_time: 5, periods: 5 }],
  live: ["live", { system: "byoyomi", time_control: "byoyomi", main_time: 600, period_time: 30, periods: 5 }],
  live_fast: ["live", { system: "fischer", time_control: "fischer", initial_time: 300, time_increment: 10, max_time: 600 }],
  correspondence: ["correspondence", { system: "fischer", time_control: "fischer", initial_time: 259200,
                                       time_increment: 86400, max_time: 604800 }],
};

/** The player a player card or friend/block request is about (`player_id`), or null: then the name decides. Never the
 *  request's `id`, which is the page's request number (gobana-reports#11: OGS showed player 57's card). */
export function playerIdArg(m: Json): number | null {
  const v = m?.player_id;
  if (v === undefined || v === null || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Python int(): whole numbers from numbers or numeric strings, else throws like Python would. */
export function pyInt(v: unknown, dflt?: number): number {
  if (v === undefined || v === null) {
    if (dflt !== undefined) return dflt;
    throw new Error(`not a number: ${v}`);
  }
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^\s*[-+]?\d+\s*$/.test(v)) return parseInt(v, 10);
  throw new Error(`not a number: ${String(v).slice(0, 40)}`);
}

export function challengeBody(m: Json) {
  const size = Math.max(5, Math.min(25, pyInt(m.size, 19)));
  const [speed, base] = TIME_PRESETS[m.time ?? "live"] || TIME_PRESETS.live;
  let tcp: Json = { ...base, speed, pause_on_weekends: speed === "correspondence" };
  if (isObj(m.time_control) && m.time_control.system) {
    tcp = { ...m.time_control };                                    // a rematch keeps the game's clock
  } else if (m.main_time !== undefined || m.byo_time !== undefined) {
    const main = Math.max(0, Math.min(86400 * 7, pyInt(m.main_time, 600)));
    const byo = Math.max(0, Math.min(86400, pyInt(m.byo_time, 30)));
    const periods = Math.max(1, Math.min(25, pyInt(m.byo_periods, 5)));
    const spd = byo >= 3600 || main >= 86400 ? "correspondence" : main + byo * periods < 300 ? "blitz" : main < 1200 ? "rapid" : "live";
    tcp = byo > 0 ? { system: "byoyomi", time_control: "byoyomi", main_time: main, period_time: byo, periods, speed: spd }
                  : { system: "absolute", time_control: "absolute", total_time: Math.max(60, main), speed: spd };
    tcp.pause_on_weekends = spd === "correspondence";
  }
  const handicap = Math.max(0, Math.min(9, pyInt(m.handicap, 0)));
  const priv = Boolean(m.private);
  // OGS rates 9x9, 13x13 and 19x19 only, and never private games
  const ranked = Boolean(m.ranked ?? false) && [9, 13, 19].includes(size) && !priv;
  const komi = m.komi === undefined || m.komi === null || m.komi === "" ? null : Number(m.komi);
  const customKomi = komi !== null && Number.isFinite(komi);
  const rules = ["japanese", "chinese", "aga", "korean", "nz", "ing"].includes(m.rules) ? m.rules : "japanese";
  return {
    initialized: false, min_ranking: -1000, max_ranking: 1000,
    challenger_color: m.color ?? "automatic",
    game: {
      name: String(m.name || "Friendly game").slice(0, 60), rules, ranked,
      width: size, height: size, handicap: m.handicap === undefined && ranked ? -1 : handicap,
      komi_auto: customKomi ? "custom" : "automatic", komi: customKomi ? Math.max(-36.5, Math.min(36.5, Math.round(komi! * 2) / 2)) : null,
      disable_analysis: false, initial_state: null,
      private: priv, time_control: tcp.system, time_control_parameters: tcp,
      pause_on_weekends: Boolean(tcp.pause_on_weekends),
    },
  };
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Reject if p doesn't settle within ms (like asyncio.wait_for). */
export function withTimeout<T>(p: Promise<T>, ms: number, what = "timed out"): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(what)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)) || "error";

/** No internet at all (Android's UnknownHostException, Node's ENOTFOUND, a browser's failed fetch). */
const NET_OFFLINE = /UnknownHost|Unable to resolve host|No address associated with hostname|ENOTFOUND|EAI_AGAIN|getaddrinfo|ENETUNREACH|EHOSTUNREACH|Network is unreachable|fetch failed|Failed to fetch|NetworkError|Load failed|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|internet connection appears to be offline|not connected to the internet/i;
/** The internet is there but the server didn't answer or the connection broke. */
const NET_UNREACHABLE = /ECONNREFUSED|Connection refused|ECONNRESET|Connection reset|ECONNABORTED|connection abort|ETIMEDOUT|SocketTimeoutException|connect timed out|Read timed out|EPIPE|Broken pipe|SSLHandshakeException|SSLException|failed to connect to|ERR_CONNECTION_/i;

/** Is this error a network failure? "offline" (no internet), "unreachable" (the server didn't answer), or null. */
export function netFailure(err: string): "offline" | "unreachable" | null {
  return NET_OFFLINE.test(err) ? "offline" : NET_UNREACHABLE.test(err) ? "unreachable" : null;
}

/** A network failure in plain words for the page ("You're offline — the move wasn't sent"), or null for any other error. */
export function plainNetError(err: string, op: string, label: string): string | null {
  const kind = netFailure(err);
  if (!kind) return null;
  const what = op === "move" || op === "pass" ? "move" : op === "chat" || op === "pm" ? "message" : op === "open" ? "open" : "other";
  // i18n: the page shows these
  const words = kind === "offline"
    ? { move: "You're offline — the move wasn't sent", message: "You're offline — the message wasn't sent",
        open: "You're offline — the game couldn't be opened", other: "You're offline — try again once you're connected" }
    : { move: `Can't reach ${label} — the move wasn't sent`, message: `Can't reach ${label} — the message wasn't sent`,
        open: `Can't reach ${label} — the game couldn't be opened`, other: `Can't reach ${label} right now — try again in a moment` };
  return words[what];
}

/** Like asyncio.Event: set() wakes wait(); wait(ms) resolves true when set, false after ms. */
export class Signal {
  private isSet = false;
  private waiters: (() => void)[] = [];
  set(): void { this.isSet = true; const w = this.waiters; this.waiters = []; for (const f of w) f(); }
  clear(): void { this.isSet = false; }
  wait(ms: number): Promise<boolean> {
    if (this.isSet) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); resolve(true); };
      const t = setTimeout(() => { this.waiters = this.waiters.filter((f) => f !== done); resolve(false); }, ms);
      this.waiters.push(done);
    });
  }
}

/** A query string from params in order (like aiohttp's params=). */
export const qs = (params: Record<string, string>) => new URLSearchParams(params).toString();

/** Python's html.unescape for what Go server pages use: named basics and numeric references. */
export function unescapeHtml(s: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0", "#39": "'" };
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,8});/g, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return named[e] ?? m;
  });
}

/** Remove <...> tags without a regex (linear on any input). */
export function stripTags(s: string): string {
  let out = "", i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt < 0) { out += s.slice(i); break; }
    const gt = s.indexOf(">", lt + 1);
    if (gt < 0) { out += s.slice(i); break; }
    out += s.slice(i, lt);
    i = gt + 1;
  }
  return out;
}

/** Python-style "%b %d %H:%M" of a UTC "YYYY-MM-DD HH:MM", in this device's time zone; unchanged if it doesn't parse. */
export function localShort(t: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(t);
  if (!m) return t;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()];
  const p = (n: number) => String(n).padStart(2, "0");
  return `${mon} ${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A promise you settle from outside (like an asyncio future). */
export class Deferred<T = Json> {
  readonly promise: Promise<T>;
  done = false;
  private res!: (v: T) => void;
  private rej!: (e: Error) => void;
  constructor() {
    this.promise = new Promise<T>((a, b) => { this.res = a; this.rej = b; });
    this.promise.catch(() => {});        // an unwatched failure isn't a crash
  }
  resolve(v: T) { if (!this.done) { this.done = true; this.res(v); } }
  reject(e: Error) { if (!this.done) { this.done = true; this.rej(e); } }
}

/** Python's str() for values that end up in text: None -> "None", True -> "True". */
export function pyStr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  return String(v);
}

/** Python's str.title(): each run of letters gets a capital first letter, the rest lower case. */
export const pyTitle = (s: string) => s.replace(/[A-Za-z]+/g, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase());

/** Runs async jobs one at a time, in order (like asyncio.Lock around a block). */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(job: () => Promise<T>): Promise<T> {
    const next = this.tail.then(job, job);
    this.tail = next.catch(() => {});
    return next;
  }
}

/** Bytes <-> text one byte per character (Python's latin-1), for telnet-style servers. A character latin-1 has no byte
 *  for becomes "?": never its low byte, which would turn U+010A / U+010D into LF / CR (a second command line). */
export const latin1 = {
  decode: (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return s; },
  encode: (s: string) => {
    const b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); b[i] = c > 0xff ? 0x3f : c; }
    return b;
  },
};

/** Python's round(): halves go to the even neighbour (round(2.5) == 2). */
export function pyRound(x: number): number {
  const f = Math.floor(x), d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** Python's floor division for numbers. */
export const floorDiv = (a: number, b: number) => Math.floor(a / b);
