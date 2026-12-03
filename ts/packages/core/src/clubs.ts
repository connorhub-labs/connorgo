/**
 * Go clubs that meet on the same Wi-Fi, with no ConnorGo server: everything a club keeps travels between members'
 * devices when they meet in the club's lobby (lan.ts), optionally mirrored to the organizer's Google Sheet.
 *
 * Trust without a server: every device has its own signing key (ECDSA P-256); a person's id is a hash of it.
 * - The club's id is the hash of its founder's key; the club's details (name, Discord link, sheet, organizers) are
 *   signed by the founder, so only they can change them.
 * - Announcements and meetings are signed by an organizer.
 * - A member's roster entry (lobby name, usernames on the Go servers) is signed by that member.
 * - A game result counts once both players have signed the same result.
 * Copies merge by keeping every valid record (newest wins for the same key), so it doesn't matter who meets whom.
 */
import type { Hub } from "./hub";
import { errText, type Json } from "./util";

const enc = new TextEncoder();
const b64u = (b: Uint8Array) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const unb64u = (s: string) => { const t = atob(String(s).replace(/-/g, "+").replace(/_/g, "/")); const o = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) o[i] = t.charCodeAt(i); return o; };
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const clean = (s: unknown, max: number) => String(s ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim().slice(0, max);
/** Same text for the same object whatever the key order: what gets signed. */
export function canon(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(",")}}`;
}
const ALG = { name: "ECDSA", namedCurve: "P-256" } as const, SIG = { name: "ECDSA", hash: "SHA-256" } as const;

export async function idOfKey(pub: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", unb64u(pub)))).slice(0, 12);
}
export async function verify(pub: string, body: unknown, sig: string): Promise<boolean> {
  try {
    const k = await crypto.subtle.importKey("spki", unb64u(pub), ALG, false, ["verify"]);
    return await crypto.subtle.verify(SIG, k, unb64u(sig), enc.encode(canon(body)));
  } catch { return false; }
}

/** This device's signing key, made once and kept in storage. */
export class Identity {
  pid = ""; pub = "";
  private key: Awaited<ReturnType<typeof crypto.subtle.importKey>> | null = null;
  async load(hub: Hub): Promise<void> {
    if (this.key) return;
    const st = hub.platform.storage;
    try {
      const j = JSON.parse((await st.get("lan/key")) || "null");
      if (j?.priv && j?.pub) {
        this.key = await crypto.subtle.importKey("jwk", j.priv, ALG, false, ["sign"]);
        this.pub = j.pub; this.pid = await idOfKey(j.pub); return;
      }
    } catch { /* make a new one */ }
    const kp = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
    this.pub = b64u(new Uint8Array(await crypto.subtle.exportKey("spki", kp.publicKey)));
    const priv = await crypto.subtle.exportKey("jwk", kp.privateKey);
    this.key = await crypto.subtle.importKey("jwk", priv, ALG, false, ["sign"]);
    this.pid = await idOfKey(this.pub);
    await st.set("lan/key", JSON.stringify({ pub: this.pub, priv }));
  }
  async sign(body: unknown): Promise<string> {
    if (!this.key) throw new Error("no key yet");
    return b64u(new Uint8Array(await crypto.subtle.sign(SIG, this.key, enc.encode(canon(body)))));
  }
}

export interface ClubInfo { name: string; discord: string; sheet: string; note: string; organizers: string[]; v: number }
export interface Signed<T> { body: T; by: string; sig: string }
export interface MemberBody { pid: string; name: string; ids: Record<string, string>; ranks?: Record<string, string>; at: number }
export interface ResultBody { gid: string; club: string; size: number; komi: number; black: string; white: string; winner: "black" | "white"; at: number; moves: number }
export interface PostBody { id: string; club: string; kind: "news" | "meeting"; text: string; when?: string; where?: string; at: number; gone?: boolean }
export interface ClubDoc {
  id: string; founder: string;                   // founder = their public key
  info: Signed<ClubInfo>;
  keys: Record<string, string>;                  // pid -> public key, for everyone who signed something here
  members: Record<string, Signed<MemberBody>>;
  results: Record<string, { body: ResultBody; sigB: string; sigW: string; sgf?: string }>;
  posts: Record<string, Signed<PostBody>>;
}

const MAX_RESULTS = 500, MAX_SGF = 60, MAX_SGF_LEN = 30000, MAX_POSTS = 100, MAX_MEMBERS = 300;
const okDiscord = (u: string) => !u || /^https:\/\/(discord\.gg|discord\.com\/invite)\/[A-Za-z0-9-]{2,40}\/?$/.test(u);
const okSheet = (u: string) => !u || /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,120}\/exec$/.test(u);

export class Clubs {
  me = new Identity();
  clubs = new Map<string, ClubDoc>();
  sheet = new Map<string, { at: number; data: Json; error?: string }>();
  private loaded = false;
  constructor(private hub: Hub) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    await this.me.load(this.hub);
    for (const k of await this.hub.platform.storage.list("clubs/")) {
      try { const d = JSON.parse((await this.hub.platform.storage.get(k)) || "null"); const ok = await this.check(d); if (ok) this.clubs.set(ok.id, ok); }
      catch (e) { this.hub.platform.log.info(`club ${k}: ${errText(e)}`); }
    }
    this.loaded = true;
  }
  private async save(d: ClubDoc): Promise<void> { await this.hub.platform.storage.set(`clubs/${d.id}`, JSON.stringify(d)); }

  // ---------- making and changing a club ----------
  async create(o: Json): Promise<ClubDoc> {
    await this.load();
    const info = this.readInfo(o, [this.me.pid], 1);
    if (!info.name) throw new Error("Give the club a name");
    const id = this.me.pid;                         // the founder's id: one club per founding device
    if (this.clubs.has(id)) throw new Error("This device already founded a club: change that one instead");
    const d: ClubDoc = { id, founder: this.me.pub, info: { body: info, by: this.me.pid, sig: await this.me.sign({ club: id, ...info }) },
                         keys: { [this.me.pid]: this.me.pub }, members: {}, results: {}, posts: {} };
    this.clubs.set(id, d);
    await this.save(d);
    return d;
  }
  private readInfo(o: Json, organizers: string[], v: number): ClubInfo {
    const discord = clean(o.discord, 120), sheet = clean(o.sheet, 200);
    if (!okDiscord(discord)) throw new Error("The Discord link should look like https://discord.gg/abc123");
    if (!okSheet(sheet)) throw new Error("The sheet link should be the script's web app address (https://script.google.com/macros/s/…/exec)");
    const orgs = [...new Set(organizers.map((p) => clean(p, 12)).filter((p) => /^[0-9a-f]{12}$/.test(p)))].slice(0, 10);
    return { name: clean(o.name, 40), discord, sheet, note: clean(o.note, 300), organizers: orgs, v };
  }
  async update(id: string, o: Json): Promise<ClubDoc> {
    const d = this.need(id);
    if (d.founder !== this.me.pub) throw new Error("Only the club's founder can change its details");
    const cur = d.info.body;
    const merged = { name: o.name ?? cur.name, discord: o.discord ?? cur.discord, sheet: o.sheet ?? cur.sheet, note: o.note ?? cur.note };
    const orgs = Array.isArray(o.organizers) ? [this.me.pid, ...o.organizers] : cur.organizers;
    const info = this.readInfo(merged, orgs, cur.v + 1);
    if (!info.name) throw new Error("Give the club a name");
    d.info = { body: info, by: this.me.pid, sig: await this.me.sign({ club: id, ...info }) };
    await this.save(d);
    return d;
  }
  async post(id: string, o: Json): Promise<ClubDoc> {
    const d = this.need(id);
    if (!d.info.body.organizers.includes(this.me.pid)) throw new Error("Only the club's organizers can post announcements and meetings");
    // o.post names the post to change (not o.id: that's the page's request id)
    const pid = typeof o.post === "string" && d.posts[o.post] ? o.post : Math.random().toString(36).slice(2, 12);
    const body: PostBody = { id: pid, club: id, kind: o.kind === "meeting" ? "meeting" : "news", text: clean(o.text, 600),
                             when: clean(o.when, 40) || undefined, where: clean(o.where, 80) || undefined, at: Date.now(), gone: o.gone ? true : undefined };
    if (!body.text && !body.gone) throw new Error("Write something first");
    d.keys[this.me.pid] = this.me.pub;
    d.posts[pid] = { body: JSON.parse(JSON.stringify(body)), by: this.me.pid, sig: await this.me.sign(JSON.parse(JSON.stringify(body))) };
    await this.trim(d); await this.save(d);
    return d;
  }
  /** This device's own entry in a club's roster (lobby name and Go server usernames), signed. */
  async memberEntry(id: string, name: string, ids: Record<string, string>, ranks: Record<string, string> = {}): Promise<Signed<MemberBody>> {
    await this.load();
    const body: MemberBody = { pid: this.me.pid, name: clean(name, 24), ids, ...(Object.keys(ranks).length ? { ranks } : {}), at: Date.now() };
    return { body, by: this.me.pid, sig: await this.me.sign(body) };
  }
  async join(doc: unknown, name: string, ids: Record<string, string>, ranks: Record<string, string> = {}): Promise<ClubDoc | null> {
    await this.load();
    const d = await this.merge(doc);
    if (!d) return null;
    const mine = d.members[this.me.pid]?.body;
    if (name && (!mine || mine.name !== name || canon(mine.ids) !== canon(ids) || canon(mine.ranks || {}) !== canon(ranks))) {
      d.keys[this.me.pid] = this.me.pub;
      d.members[this.me.pid] = await this.memberEntry(d.id, name, ids, ranks);
      await this.save(d);
    }
    return d;
  }
  async forget(id: string): Promise<void> { this.clubs.delete(id); await this.hub.platform.storage.remove(`clubs/${id}`); }
  need(id: string): ClubDoc { const d = this.clubs.get(String(id)); if (!d) throw new Error("You aren't in that club"); return d; }

  // ---------- checking and merging copies ----------
  /** A club copy as received: keep only what's validly signed. null if the club itself doesn't check out. */
  async check(raw: unknown): Promise<ClubDoc | null> {
    const r = raw as ClubDoc;
    if (!r || typeof r !== "object" || typeof r.founder !== "string" || !r.info?.body) return null;
    const id = await idOfKey(r.founder);
    if (r.id !== id) return null;
    const info = r.info.body;
    let readInfo: ClubInfo;
    try { readInfo = this.readInfo(info as unknown as Json, Array.isArray(info.organizers) ? info.organizers : [], Number(info.v) || 1); } catch { return null; }
    if (canon(readInfo) !== canon(info) || !(await verify(r.founder, { club: id, ...info }, r.info.sig))) return null;
    const d: ClubDoc = { id, founder: r.founder, info: { body: readInfo, by: id, sig: r.info.sig }, keys: { [id]: r.founder }, members: {}, results: {}, posts: {} };
    const keyOf = async (pid: string): Promise<string | null> => {
      const k = (r.keys || {})[pid];
      if (typeof k !== "string" || (await idOfKey(k)) !== pid) return null;
      d.keys[pid] = k; return k;
    };
    for (const [pid, m] of Object.entries(r.members || {}).slice(0, MAX_MEMBERS)) {
      const k = await keyOf(pid); const b = m?.body;
      if (!k || !b || b.pid !== pid) continue;
      const rk = cleanRanks(b.ranks);
      const body: MemberBody = { pid, name: clean(b.name, 24), ids: cleanIds(b.ids), ...(Object.keys(rk).length ? { ranks: rk } : {}), at: Number(b.at) || 0 };
      if (canon(body) === canon(b) && (await verify(k, body, m.sig))) d.members[pid] = { body, by: pid, sig: m.sig };
    }
    for (const [pid, p] of Object.entries(r.posts || {}).slice(0, MAX_POSTS * 2)) {
      const by = p?.by; if (!by || !readInfo.organizers.includes(by)) continue;
      const k = await keyOf(by); if (!k || p.body?.club !== id || p.body?.id !== pid) continue;
      if (await verify(k, p.body, p.sig)) d.posts[pid] = { body: p.body, by, sig: p.sig };
    }
    for (const [gid, x] of Object.entries(r.results || {}).slice(0, MAX_RESULTS * 2)) {
      const b = x?.body; if (!b || b.gid !== gid || b.club !== id) continue;
      const kb = await keyOf(b.black), kw = await keyOf(b.white);
      if (!kb || !kw || ![9, 13, 19].includes(b.size) || (b.winner !== "black" && b.winner !== "white")) continue;
      if ((await verify(kb, b, x.sigB)) && (await verify(kw, b, x.sigW)))
        d.results[gid] = { body: b, sigB: x.sigB, sigW: x.sigW, sgf: typeof x.sgf === "string" && x.sgf.length <= MAX_SGF_LEN ? x.sgf : undefined };
    }
    return d;
  }

  /** Merge a received copy into ours. Returns our (possibly new) copy, or null if it didn't check out. */
  async merge(raw: unknown): Promise<ClubDoc | null> {
    const inc = await this.check(raw);
    if (!inc) return null;
    const cur = this.clubs.get(inc.id);
    if (!cur) { await this.trim(inc); this.clubs.set(inc.id, inc); await this.save(inc); return inc; }
    let changed = false;
    if (inc.info.body.v > cur.info.body.v) { cur.info = inc.info; changed = true; }
    Object.assign(cur.keys, inc.keys);
    for (const [k, m] of Object.entries(inc.members)) if (!cur.members[k] || cur.members[k].body.at < m.body.at) { cur.members[k] = m; changed = true; }
    for (const [k, p] of Object.entries(inc.posts)) if (!cur.posts[k] || cur.posts[k].body.at < p.body.at) { cur.posts[k] = p; changed = true; }
    for (const [k, x] of Object.entries(inc.results)) {
      if (!cur.results[k]) { cur.results[k] = x; changed = true; }
      else if (!cur.results[k].sgf && x.sgf) { cur.results[k].sgf = x.sgf; changed = true; }
    }
    // posts by people who are no longer organizers stop counting
    for (const [k, p] of Object.entries(cur.posts)) if (!cur.info.body.organizers.includes(p.by)) { delete cur.posts[k]; changed = true; }
    if (changed) { await this.trim(cur); await this.save(cur); }
    return cur;
  }

  private async trim(d: ClubDoc): Promise<void> {
    const rs = Object.entries(d.results).sort((a, b) => b[1].body.at - a[1].body.at);
    rs.slice(MAX_RESULTS).forEach(([k]) => delete d.results[k]);
    rs.slice(0, MAX_RESULTS).slice(MAX_SGF).forEach(([k]) => { delete d.results[k].sgf; });
    Object.entries(d.posts).sort((a, b) => b[1].body.at - a[1].body.at).slice(MAX_POSTS).forEach(([k]) => delete d.posts[k]);
  }

  // ---------- results ----------
  /** Both players sign the same result; this adds it once both signatures are there. */
  async addResult(id: string, body: ResultBody, sigB: string, sigW: string, sgf?: string): Promise<boolean> {
    const d = this.need(id);
    if (d.results[body.gid]) return false;
    const copy: ClubDoc = { ...d, results: { [body.gid]: { body, sigB, sigW, sgf } } };
    const merged = await this.merge(copy);
    return !!merged?.results[body.gid];
  }

  /** Standings from the club's results: a simple Elo (start 1500, K 32), oldest game first. */
  standings(id: string): Json[] {
    const d = this.need(id);
    const r = new Map<string, { pid: string; rating: number; won: number; lost: number; last: number }>();
    const get = (p: string) => { if (!r.has(p)) r.set(p, { pid: p, rating: 1500, won: 0, lost: 0, last: 0 }); return r.get(p)!; };
    for (const x of Object.values(d.results).sort((a, b) => a.body.at - b.body.at)) {
      const b = get(x.body.black), w = get(x.body.white), sb = x.body.winner === "black" ? 1 : 0;
      const eb = 1 / (1 + 10 ** ((w.rating - b.rating) / 400));
      b.rating += 32 * (sb - eb); w.rating += 32 * ((1 - sb) - (1 - eb));
      if (sb) { b.won++; w.lost++; } else { w.won++; b.lost++; }
      b.last = w.last = x.body.at;
    }
    const name = (p: string) => d.members[p]?.body.name || "Player";
    return [...r.values()].sort((a, b) => b.rating - a.rating).map((x) => ({ ...x, rating: Math.round(x.rating), name: name(x.pid) }));
  }

  // ---------- the organizer's Google Sheet (an Apps Script web app they deploy) ----------
  async sheetSend(id: string, payload: Json): Promise<void> {
    const url = this.clubs.get(id)?.info.body.sheet;
    if (!url) return;
    try {
      const r = await this.hub.platform.http.request({ method: "POST", url, headers: { "Content-Type": "text/plain;charset=utf-8" },
                                                         body: JSON.stringify({ club: id, ...payload }), timeoutMs: 20000 });
      if (r.status >= 400) throw new Error(`the sheet answered ${r.status}`);
    } catch (e) { this.hub.platform.log.info(`club sheet: ${errText(e)}`); }
  }
  async sheetRead(id: string): Promise<Json> {
    const url = this.need(id).info.body.sheet;
    if (!url) throw new Error("This club has no sheet");
    try {
      const r = await this.hub.platform.http.request({ method: "GET", url: `${url}?club=${encodeURIComponent(id)}`, timeoutMs: 20000 });
      if (r.status !== 200) throw new Error(`the sheet answered ${r.status}`);
      const j = JSON.parse(r.text);
      const rows = (k: string) => (Array.isArray(j?.[k]) ? j[k] : []).slice(0, 200).map((row: Json) =>
        Object.fromEntries(Object.entries(row || {}).slice(0, 12).map(([a, b]) => [clean(a, 30), clean(b, 300)])));
      const data = { meetings: rows("meetings"), results: rows("results"), members: rows("members"), at: Date.now() };
      this.sheet.set(id, { at: Date.now(), data });
      return data;
    } catch (e) {
      const error = /Unexpected token|JSON/.test(errText(e)) ? "the sheet didn't send club data: check the script is deployed for anyone" : errText(e);
      this.sheet.set(id, { at: Date.now(), data: null, error });
      throw new Error(error);
    }
  }

  /** What the page shows for one club. */
  view(d: ClubDoc): Json {
    return {
      id: d.id, ...d.info.body, founder: d.id, mine: d.founder === this.me.pub, organizer: d.info.body.organizers.includes(this.me.pid),
      members: Object.values(d.members).map((m) => m.body).sort((a, b) => a.name.localeCompare(b.name)),
      posts: Object.values(d.posts).map((p) => p.body).filter((p) => !p.gone).sort((a, b) => b.at - a.at),
      results: Object.values(d.results).map((x) => ({ ...x.body, sgf: !!x.sgf })).sort((a, b) => b.at - a.at).slice(0, 100),
      standings: this.standings(d.id), sheet_data: this.sheet.get(d.id) ?? null,
    };
  }
  sgf(id: string, gid: string): string {
    const x = this.need(id).results[String(gid)];
    if (!x?.sgf) throw new Error("That game record isn't on this device");
    return x.sgf;
  }
}

export function cleanIds(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 20))
    if (/^[a-z]{2,12}$/.test(k)) { const t = clean(x, 40); if (t && !t.includes("@")) out[k] = t; }
  return out;
}

/** Shared ranks: server -> "3k" or "3k/42" (rank, and games played there when known). */
export function cleanRanks(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 20))
    if (/^[a-z]{2,12}(\.c)?$/.test(k) && typeof x === "string" && /^(\d{1,2}[kdp]\??|\d{3,4})(\/\d{1,6})?$/.test(x)) out[k] = x;
  return out;
}
