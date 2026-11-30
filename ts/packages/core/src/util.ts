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
  if (f < 30) return `${Math.max(1, Math.trunc(30 - f))}k`;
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
  const size = pyInt(m.size, 19);
  const [speed, base] = TIME_PRESETS[m.time ?? "live"] || TIME_PRESETS.live;
  const tcp: Json = { ...base, speed, pause_on_weekends: speed === "correspondence" };
  const ranked = Boolean(m.ranked ?? false) && [9, 13, 19].includes(size);
  return {
    initialized: false, min_ranking: -1000, max_ranking: 1000,
    challenger_color: m.color ?? "automatic",
    game: {
      name: m.name || "Friendly game", rules: m.rules ?? "japanese", ranked,
      width: size, height: size, handicap: !ranked ? pyInt(m.handicap, 0) : -1,
      komi_auto: "automatic", komi: null, disable_analysis: false, initial_state: null,
      private: false, time_control: tcp.system, time_control_parameters: tcp,
      pause_on_weekends: tcp.pause_on_weekends,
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
