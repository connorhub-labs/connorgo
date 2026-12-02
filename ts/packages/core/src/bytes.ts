/** Byte helpers for the binary protocols (Fox, Tygem): MD5, Adler-32, a minimal protobuf, a stream reader. */

const te = new TextEncoder();
export const utf8 = (s: string) => te.encode(s);
export const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export function unhex(h: string): Uint8Array {
  const b = new Uint8Array(h.length >> 1);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return b;
}
export function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
export const b64decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export function b64encode(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

/** MD5 (RFC 1321) of bytes or UTF-8 text, as hex. Web Crypto has no MD5, and Fox wants it. */
export function md5(input: string | Uint8Array): string {
  const msg = typeof input === "string" ? utf8(input) : input;
  const K = new Uint32Array(64), S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0;
  const len = msg.length, total = (((len + 8) >> 6) + 1) << 6;
  const buf = new Uint8Array(total);
  buf.set(msg);
  buf[len] = 0x80;
  const bits = len * 8;
  for (let i = 0; i < 8; i++) buf[total - 8 + i] = Math.floor(bits / 2 ** (8 * i)) & 0xff;
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = buf[off + i * 4] | (buf[off + i * 4 + 1] << 8) | (buf[off + i * 4 + 2] << 16) | (buf[off + i * 4 + 3] << 24);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number, g: number;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const s = S[(i >> 4) * 4 + (i % 4)];
      const x = (A + F + K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      B = (B + ((x << s) | (x >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  [a0, b0, c0, d0].forEach((w, i) => { for (let j = 0; j < 4; j++) out[i * 4 + j] = (w >>> (8 * j)) & 0xff; });
  return hex(out);
}

export function adler32(b: Uint8Array): number {
  let a = 1, s = 0;
  for (let i = 0; i < b.length; i++) { a = (a + b[i]) % 65521; s = (s + a) % 65521; }
  return ((s << 16) | a) >>> 0;
}

// ---------- tiny protobuf: varints are bigint on the wire, numbers when they fit ----------
export type PbVal = number | bigint | Uint8Array;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export function varint(n: number | bigint): Uint8Array {
  let v = BigInt(n);
  if (v < -(1n << 63n) || v >= 1n << 64n) throw new Error(`number out of range for Fox: ${v}`);
  if (v < 0n) v += 1n << 64n;
  const out: number[] = [];
  for (;;) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) out.push(b | 0x80); else { out.push(b); return Uint8Array.from(out); }
  }
}
export const fInt = (no: number, v: number | bigint) => cat(varint(no << 3), varint(typeof v === "bigint" ? v : Math.trunc(v)));
export function fBytes(no: number, v: Uint8Array | string): Uint8Array {
  const b = typeof v === "string" ? utf8(v) : v;
  return cat(varint((no << 3) | 2), varint(b.length), b);
}

function readVarint(b: Uint8Array, i: number): [bigint, number] {
  let v = 0n, s = 0n;
  for (;;) {
    if (i >= b.length) throw new Error("truncated varint");
    const c = b[i++];
    v |= BigInt(c & 0x7f) << s;
    s += 7n;
    if (c < 0x80) return [v, i];
  }
}
const num = (v: bigint): number | bigint => (v <= MAX_SAFE ? Number(v) : v);

/** protobuf bytes -> [field, value] pairs; varints as number (bigint if huge), length-delimited and fixed as bytes. */
export function pbParse(b: Uint8Array): [number, PbVal][] {
  const out: [number, PbVal][] = [];
  let i = 0;
  while (i < b.length) {
    const [k, j] = readVarint(b, i);
    i = j;
    const no = Number(k >> 3n), wt = Number(k & 7n);
    let v: PbVal;
    if (wt === 0) { const [x, j2] = readVarint(b, i); v = num(x); i = j2; }
    else if (wt === 2) { const [ln, j2] = readVarint(b, i); const n = Number(ln); v = b.slice(j2, j2 + n); i = j2 + n; }
    else if (wt === 5) { v = b.slice(i, i + 4); i += 4; }
    else if (wt === 1) { v = b.slice(i, i + 8); i += 8; }
    else throw new Error(`wire type ${wt}`);
    out.push([no, v]);
  }
  return out;
}

/** Parse to a map (last value wins); repeated fields via pbList(). */
export function pd(b: Uint8Array | PbVal | undefined | null): Map<number, PbVal> {
  return b instanceof Uint8Array && b.length ? new Map(pbParse(b)) : new Map();
}
export const pbList = (b: PbVal | undefined, no: number): PbVal[] =>
  b instanceof Uint8Array && b.length ? pbParse(b).filter(([k]) => k === no).map(([, v]) => v) : [];

/** A field as a number (0 / default when missing or not a number). */
export const pn = (m: Map<number, PbVal>, no: number, dflt = 0): number => {
  const v = m.get(no);
  return typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : dflt;
};
export const pb = (m: Map<number, PbVal>, no: number): Uint8Array => {
  const v = m.get(no);
  return v instanceof Uint8Array ? v : new Uint8Array();
};
/** Signed 64-bit view of an unsigned varint. */
export const s64 = (v: PbVal | undefined): number | undefined =>
  v === undefined || v instanceof Uint8Array ? undefined : Number(BigInt.asIntN(64, BigInt(v)));
export function txt(v: PbVal | undefined): string {
  if (!(v instanceof Uint8Array)) return "";
  try { return new TextDecoder("utf-8", { fatal: true }).decode(v); } catch { return ""; }
}

/** Decode protobuf bytes into nested lists for the game log (best effort). */
export function readable(b: Uint8Array, depth = 0): unknown[] {
  const out: unknown[] = [];
  try {
    for (const [k, v] of pbParse(b)) {
      if (v instanceof Uint8Array) {
        let sub: unknown[] | null = null;
        if (depth < 4 && v.length) {
          try {
            sub = readable(v, depth + 1);
            if (!sub.length || sub.some((x) => !Array.isArray(x) || !(Number(x[0]) > 0 && Number(x[0]) < 300))) sub = null;
          } catch { sub = null; }
        }
        if (sub) out.push([k, sub]);
        else {
          try { out.push([k, new TextDecoder("utf-8", { fatal: true }).decode(v)]); } catch { out.push([k, hex(v)]); }
        }
      } else out.push([k, s64(v)]);
    }
  } catch {
    return [[0, hex(b)]];
  }
  return out;
}

/** Reads exact byte counts from a stream of chunks (like asyncio's readexactly). */
export class ByteReader {
  private chunks: Uint8Array[] = [];
  private have = 0;
  private wake: (() => void) | null = null;
  private closed: string | null = null;
  push(d: Uint8Array) { this.chunks.push(d); this.have += d.length; this.wake?.(); }
  close(why: string) { this.closed = why; this.wake?.(); }
  async readExactly(n: number): Promise<Uint8Array> {
    while (this.have < n) {
      if (this.closed !== null) throw new Error(`connection closed (${this.closed})`);
      await new Promise<void>((r) => { this.wake = () => { this.wake = null; r(); }; });
    }
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      const c = this.chunks[0];
      const take = Math.min(c.length, n - o);
      out.set(c.subarray(0, take), o);
      o += take;
      if (take === c.length) this.chunks.shift(); else this.chunks[0] = c.subarray(take);
    }
    this.have -= n;
    return out;
  }
}
