/**
 * One overall rank from someone's ranks on several Go servers.
 *
 * 1. Every server rank is put on one scale (OGS's), using the 2020 rank survey's conversion table (188 players who
 *    gave ranks on several servers; Gaussian process fit per server against OGS; ntust-mitlab.github.io/go-rank-survey-2020).
 *    The gaps aren't constant (KGS is about 4 stones stronger than OGS at 10k but level at 2d), so the table is
 *    interpolated per level rather than shifted by one number.
 * 2. Each converted rank gets an uncertainty: how loosely that server matches OGS in the survey, plus how settled the
 *    rank is (few games, a "?" rank, or OGS's own rating deviation).
 * 3. The overall rank is the certainty-weighted average; a new account with a handful of games barely moves it.
 * 4. Disparity: the survey is a few years old and populations drift, so the gap per server is corrected by what the
 *    people you know show: whenever someone has ranks on two or more servers, each server's leftover difference from
 *    their overall rank is averaged across people (shrunk toward zero when there are few), and applied.
 * 5. Little Golem and PlayOK show a number rating, not kyu/dan, and the survey didn't cover them: the number is read on
 *    the European (EGF) rating scale, 2100 = 1d and 100 points a stone, with a wide margin (a guess, not a measurement).
 *    Step 4 corrects it once people you know have ranks there and elsewhere.
 * Rank values: 1d = 0, 2d = 1, ..., 1k = -1, 2k = -2, ... (one stone per step).
 */
import type { Json } from "./util";

// OGS rank -> mean rank on each server (survey table, rounded). Rows from 25k to 8d.
const OGS_ROWS = ["25k","24k","23k","22k","21k","20k","19k","18k","17k","16k","15k","14k","13k","12k","11k","10k","9k","8k","7k","6k","5k","4k","3k","2k","1k","1d","2d","3d","4d","5d","6d","7d","8d"];
const TABLE: Record<string, string[]> = {
  kgs:   ["24k","24k","24k","23k","23k","21k","19k","17k","15k","13k","12k","11k","9k","8k","7k","6k","6k","5k","4k","3k","2k","2k","1k","1k","1d","1d","2d","4d","5d","6d","7d","8d","9d"],
  igs:   ["26k","25k","24k","23k","22k","21k","20k","19k","18k","17k","15k","14k","13k","12k","11k","10k","9k","8k","7k","6k","5k","4k","3k","1k","1d","2d","3d","4d","5d","6d","7d","8d","9d"],
  fox:   ["23k","22k","21k","20k","19k","18k","17k","16k","15k","14k","13k","12k","11k","10k","9k","8k","8k","7k","6k","4k","2k","1k","1d","2d","2d","3d","5d","6d","7d","8d","8d","9d","9d"],
  tygem: ["30k","29k","28k","27k","25k","24k","23k","21k","20k","19k","18k","16k","15k","15k","14k","13k","11k","9k","6k","4k","1k","1d","2d","2d","3d","4d","5d","6d","7d","8d","9d","10d","11d"],
  dgs:   ["19k","19k","18k","17k","16k","16k","15k","14k","13k","13k","12k","11k","9k","9k","9k","9k","8k","7k","6k","5k","4k","3k","2k","1k","1d","2d","3d","4d","4d","4d","4d","5d","6d"],
};
/** How loosely each server tracks OGS in the survey, in stones (OGS itself is the scale). */
const CONV_SD: Record<string, number> = { ogs: 0, kgs: 1.0, igs: 1.0, fox: 1.2, tygem: 1.5, dgs: 1.5 };
const UNKNOWN_SD = 2.5;
/** Servers that show a number rating: read on the EGF scale (rough), and how loosely, in stones. */
const RATED: Record<string, { base: number; per: number; sd: number }> = {
  littlegolem: { base: 2100, per: 100, sd: 2.5 },
  playok:      { base: 2100, per: 100, sd: 2.5 },
};
/** A number rating on a rated server -> OGS rank value, else null. */
export function ratedValue(server: string, s: unknown): number | null {
  const R = RATED[server], m = /^\s*(\d{3,4})\s*$/.exec(String(s ?? ""));
  return R && m ? (Number(m[1]) - R.base) / R.per : null;
}          // a server the survey didn't cover: taken at face value, with little weight

export function rankValue(s: unknown): number | null {
  const m = /^\s*(\d{1,2})\s*([kdp])/i.exec(String(s ?? ""));
  if (!m) return null;
  const n = Number(m[1]), t = m[2].toLowerCase();
  if (!n) return null;
  return t === "k" ? -n : t === "d" ? n - 1 : 9 + Math.min(n, 9) * 0.3;   // pros sit just above 9d
}
export function rankText(v: number): string {
  const r = Math.round(v);
  return r >= 0 ? `${r + 1}d` : `${-r}k`;
}

/** Server rank value -> OGS rank value: the server's column (made monotone) inverted piecewise-linearly; where several
 *  OGS ranks share one server rank, that rank maps to the middle of them. */
export function toOgs(server: string, v: number): number {
  const col = TABLE[server];
  if (!col) return v;
  const pts: [number, number[]][] = [];
  let best = -Infinity;
  col.forEach((r, i) => {
    best = Math.max(best, rankValue(r)!);
    const x = rankValue(OGS_ROWS[i])!;
    if (pts.length && pts[pts.length - 1][0] === best) pts[pts.length - 1][1].push(x); else pts.push([best, [x]]);
  });
  const P = pts.map(([y, xs]) => [y, xs.reduce((a, b) => a + b, 0) / xs.length] as [number, number]);
  // below or above the table: one stone per stone
  if (v <= P[0][0]) return P[0][1] + (v - P[0][0]);
  const last = P[P.length - 1];
  if (v >= last[0]) return last[1] + (v - last[0]);
  for (let i = 0; i < P.length - 1; i++) {
    const [y0, x0] = P[i], [y1, x1] = P[i + 1];
    if (v >= y0 && v <= y1) return x0 + (x1 - x0) * (v - y0) / (y1 - y0);
  }
  return v;
}

export interface ServerRank { rank: string; games?: number | null; deviation?: number | null; rating?: number | null; provisional?: boolean }

/** How settled one server rank is, in stones. */
export function settledSd(server: string, r: ServerRank): number {
  if (server === "ogs" && r.deviation && r.rating) return Math.min(4, Math.max(0.4, r.deviation * 23.15 / r.rating));
  if (/\?/.test(r.rank) || r.provisional) return 2.0;
  const g = r.games;
  if (g == null) return 1.0;
  return g < 5 ? 3.0 : g < 15 ? 2.0 : g < 40 ? 1.2 : 0.7;
}

export interface Overall { value: number; rank: string; sd: number; parts: Json[] }

/** One person's overall rank. `bias` = learned extra gap per server (stones, added after conversion). */
export function overall(ranks: Record<string, ServerRank>, bias: Record<string, number> = {}): Overall | null {
  const parts: Json[] = [];
  for (const [key, r] of Object.entries(ranks || {})) {
    // "ogs.c" = a server's correspondence rank, converted like that server's
    const k = key.replace(/\.c$/, ""), corr = key.endsWith(".c");
    const rated = ratedValue(k, r?.rank), v = rated === null ? rankValue(r?.rank) : null;
    if (rated === null && v === null) continue;
    const conv = (rated ?? toOgs(k, v!)) + (bias[key] || 0);
    const sd = Math.hypot(rated !== null ? RATED[k].sd : k in CONV_SD ? CONV_SD[k] : UNKNOWN_SD, settledSd(k, r));
    parts.push({ server: k, key, correspondence: corr, rank: r.rank, games: r.games ?? null, value: conv, as_ogs: rankText(conv), sd });
  }
  if (!parts.length) return null;
  const w = parts.map((p) => 1 / (p.sd * p.sd)), W = w.reduce((a, b) => a + b, 0);
  const value = parts.reduce((a, p, i) => a + p.value * w[i], 0) / W;
  parts.forEach((p, i) => { p.weight = Math.round((w[i] / W) * 100); });
  // servers' errors aren't independent (same player, same habits): never claim better than ~0.4 stones
  const sd = Math.max(0.4, Math.sqrt(1 / W));
  return { value, rank: rankText(value), sd: Math.round(sd * 10) / 10, parts };
}

/** The extra gap per server that the people you know show (ranks on 2+ servers each), shrunk toward 0. */
export function learnBias(people: Record<string, ServerRank>[], shrink = 5): { bias: Record<string, number>; seen: Record<string, number> } {
  const sum: Record<string, number> = {}, n: Record<string, number> = {};
  for (const ranks of people) {
    const o = overall(ranks);
    if (!o || o.parts.length < 2) continue;
    for (const p of o.parts) {
      // leave this server out of the person's average, so it isn't compared with itself
      const others = o.parts.filter((q) => q !== p);
      const w = others.map((q) => 1 / (q.sd * q.sd)), W = w.reduce((a, b) => a + b, 0);
      const rest = others.reduce((a, q, i) => a + q.value * w[i], 0) / W;
      sum[p.key] = (sum[p.key] || 0) + (rest - p.value);
      n[p.key] = (n[p.key] || 0) + 1;
    }
  }
  const bias: Record<string, number> = {};
  for (const k of Object.keys(sum)) if (k !== "ogs" && k !== "ogs.c") bias[k] = Math.round((sum[k] / (n[k] + shrink)) * 100) / 100;
  return { bias, seen: n };
}
