/** Minimal SGF reader -> ConnorGo game snapshot (main line only), for replaying finished games. Port of sgf.py. */
import type { Json } from "./util";


export type Node = Record<string, string[]>;

/**
 * A game's result in the form KGS and IGS give it, for every server: "B+Resign", "W+Time", "B+Forfeit", "W+7.5".
 * `outcome` is the server's own words ("resignation", "R", "time", "12.5 points", or a code already). Without a winner
 * (a draw, a cancelled or voided game) or for words that aren't one of those (Fox's "by disconnection"), they stay.
 * Port: sgf.py result_code.
 */
export function resultCode(winner: Json, outcome: Json): string {
  let o = String(outcome ?? "").trim();
  let c: string | null = winner === "black" ? "B" : winner === "white" ? "W" : null;
  const m = /^([BW])\+(.*)$/i.exec(o);
  if (m) { c = m[1].toUpperCase(); o = m[2].trim(); }
  if (!c) return o;
  const how = o.toLowerCase();
  if (/^(r|res|resign|resigned|resignation|by resignation)$/.test(how)) return `${c}+Resign`;
  if (/^(t|time|timeout|on time|by time|time out|time-out)$/.test(how)) return `${c}+Time`;
  if (/^(f|forfeit|by forfeit)$/.test(how)) return `${c}+Forfeit`;
  const n = /^(?:by\s+)?(\d+(?:\.\d+)?)(?:\s*points?)?$/.exec(how);
  if (n) return `${c}+${n[1]}`;
  return m ? `${c}+${o}` : o;
}

const isUpper = (c: string) => c >= "A" && c <= "Z";
const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v";

/** Properties of one node: NAME[value][value]... (a linear scan; a regex here can be made slow by a crafted file). */
function props(chunk: string): Node {
  const node: Node = {};
  let i = 0;
  while (i < chunk.length) {
    if (!isUpper(chunk[i])) { i++; continue; }
    const start = i;
    while (i < chunk.length && isUpper(chunk[i])) i++;
    const name = chunk.slice(start, i);
    const vals: string[] = [];
    for (;;) {
      let j = i;
      while (j < chunk.length && isSpace(chunk[j])) j++;
      if (chunk[j] !== "[") break;
      let k = j + 1, v = "", closed = false;
      while (k < chunk.length) {
        const c = chunk[k];
        if (c === "\\" && k + 1 < chunk.length) { v += c + chunk[k + 1]; k += 2; continue; }
        if (c === "]") { closed = true; break; }
        v += c; k++;
      }
      if (!closed) {                  // no ']' left anywhere after this: nothing further can be a property
        if (vals.length) (node[name] ??= []).push(...vals);
        return node;
      }
      vals.push(v.replaceAll("\\]", "]").replaceAll("\\\\", "\\"));
      i = k + 1;
    }
    if (vals.length) (node[name] ??= []).push(...vals);
  }
  return node;
}

/** Main-line nodes as {prop: [values]} (sgf.py _nodes). */
export function nodes(sgf: string): Node[] {
  const start = /\(\s*;/.exec(sgf);                   // "(;" — some servers (DGS) put a line break between them
  const s = start ? sgf.slice(start.index + 1) : sgf;
  // The main line is everything up to the first ')': SGF lists the main branch first at every fork
  const out: string[] = [];
  let inVal = false;
  for (let j = 0; j < s.length; ) {
    const c = s[j];
    if (inVal) {
      out.push(c);
      if (c === "\\" && j + 1 < s.length) { out.push(s[j + 1]); j += 2; continue; }
      if (c === "]") inVal = false;
    } else if (c === "[") { inVal = true; out.push(c); }
    else if (c === ")") break;
    else if (c === ";") out.push("\x00");
    else if (c !== "(") out.push(c);
    j++;
  }
  const res: Node[] = [];
  for (const chunk of out.join("").split("\x00")) {
    if (!chunk.trim()) continue;
    res.push(props(chunk));
  }
  return res;
}

/** SGF coordinate letter: a-z = 0-25, A-Z = 26-51 (boards over 26 lines). */
function idx(ch: string): number {
  if (ch >= "a" && ch <= "z") return ch.charCodeAt(0) - 97;
  if (ch >= "A" && ch <= "Z") return ch.charCodeAt(0) - 65 + 26;
  return -1;
}

function pt(v: string, size: number, height?: number): number[] {
  const h = height || size;
  if (!v || v.length < 2 || (v === "tt" && size <= 19 && h <= 19)) return [-1, -1];
  const x = idx(v[0]), y = idx(v[1]);
  if (!(x >= 0 && x < size && y >= 0 && y < h)) return [-1, -1];
  return [x, y];
}

/** Setup points, expanding compressed ranges like AB[aa:bb]. */
function pts(vals: string[], w: number, h: number): number[][] {
  const out: number[][] = [];
  for (const v of vals) {
    if (v.includes(":")) {
      const i = v.indexOf(":");
      const p = pt(v.slice(0, i), w, h), q = pt(v.slice(i + 1), w, h);
      if (p[0] < 0 || q[0] < 0) continue;
      for (let x = Math.min(p[0], q[0]); x <= Math.max(p[0], q[0]); x++)
        for (let y = Math.min(p[1], q[1]); y <= Math.max(p[1], q[1]); y++) out.push([x, y]);
    } else {
      const p = pt(v, w, h);
      if (p[0] >= 0) out.push(p);
    }
  }
  return out;
}

const INFO = ["RE", "PB", "PW", "BR", "WR", "KM", "RU", "DT", "GN", "HA", "TM"];
const isDigits = (s: string) => /^\d+$/.test(s);

export function toSnapshot(sgf: string, server: string, gid: Json, meName?: string | null, url?: string | null): Json {
  if (!/\(\s*;/.test(sgf)) throw new Error("not an SGF game record");
  const ns = nodes(sgf);
  if (!ns.length) throw new Error("empty SGF");
  const root = ns[0];
  const info: Node = { ...root };
  for (const n of ns.slice(1)) for (const k of INFO) if (k in n && !(k in info)) info[k] = n[k];
  const g = (k: string, d = "") => ((info[k] && info[k].length ? info[k] : [d])[0]);
  const dims = (g("SZ", "19").match(/\d+/g) || []).slice(0, 2).map(Number);
  const width = dims.length ? dims[0] : 19, height = dims.length ? dims[dims.length - 1] : 19;
  const init = { black: pts(root.AB || [], width, height), white: pts(root.AW || [], width, height) };
  const moves: number[][] = [];
  let first: string | null = null;
  ns.forEach((n, i) => {
    for (const col of ["B", "W"]) {
      if (col in n) {
        if (first === null) first = col === "B" ? "black" : "white";
        moves.push(pt(n[col][0], width, height));
      }
    }
    if (i && ("AB" in n || "AW" in n) && !moves.length) {
      init.black.push(...pts(n.AB || [], width, height));
      init.white.push(...pts(n.AW || [], width, height));
    }
  });
  const re = g("RE");
  const r0 = re.slice(0, 1).toUpperCase();
  const winner = r0 === "B" ? "black" : r0 === "W" ? "white" : null;
  const rest = re.length > 2 ? re.slice(2) : "";
  const why: Record<string, string> = { R: "Resignation", RESIGN: "Resignation", T: "Time", TIME: "Time", F: "Forfeit", FORFEIT: "Forfeit" };
  const outcome = why[rest.toUpperCase()] ?? (rest ? `${rest} points` : "");
  const pb = g("PB", "Black"), pw = g("PW", "White");
  let me: string | null = null;
  if (meName) me = pb.toLowerCase() === meName.toLowerCase() ? "black" : pw.toLowerCase() === meName.toLowerCase() ? "white" : null;
  const kmRaw = g("KM", "0") || "0";
  const km = Number(kmRaw.trim());
  const komi = kmRaw.trim() !== "" && !Number.isNaN(km) ? km : null;
  const tm = g("TM");
  return {
    server, id: gid, name: g("GN") || null, width, height,
    black: { id: pb, name: pb, rank: g("BR") }, white: { id: pw, name: pw, rank: g("WR") },
    initial: init, initial_player: first ?? (init.black.length && !init.white.length ? "white" : "black"),
    handicap: isDigits(g("HA", "0")) ? parseInt(g("HA", "0") || "0", 10) : 0, free_handicap: false,
    komi, rules: g("RU"), moves, phase: "finished", removed: [], outcome, winner,
    clock: { to_move: null, black: { main: 0 }, white: { main: 0 }, elapsed: 0, paused: true },
    speed: "", time: isDigits(tm) ? `${Math.floor(parseInt(tm, 10) / 60)} min` : "", me, url: url ?? null, can_mark: false,
    date: g("DT"), archived: true,
  };
}
