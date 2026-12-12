/**
 * Tygem, experimental: watching over Tygem's WebSocket lobby protocol. Port of tygem.py (see its docstring).
 * Packet: u16 size (BE) | u8 version (19) | u8 command | body, with an XOR/CRC trailer on everything we send.
 * Guests log in with id "+". Joining a room streams the game so far as move packets, then live moves.
 * Playing people (tygem_play) and games against Tygem's AI (tygem_ai) plug in through `play` and `ai`.
 */
import { decTime, fmtG, fmtResult, HumanGame, PlaySession, TYGEM_CAPS, tygemHandicapPoints, type PlayOwner } from "./tygem_play";
import type { Adapter, Hub } from "./hub";
import type { WebSocketConn } from "./platform";
import { cat, hex, utf8 } from "./bytes";
import { resultCode } from "./sgf";
import { AIGame, gradeRank, LEVELS, type AIOwner } from "./tygem_ai";
import { Deferred, errText, latin1, pyInt, same, Signal, sleep, withTimeout, type Json } from "./util";

/* Tygem's room servers, by the web client's server number (SERVER[n] in http://web.tygem.com/app/config.js):
 * 7 Championship (live; watching), 3 Global (sign-in, playing, profile), 1 Premium. Tygem reaches them through Tencent
 * Cloud's accelerator names (config.js "domain"); their own addresses (150.109.82.29, 101.33.79.65, 43.131.232.62) stopped
 * taking connections between 4 and 11 Dec 2026 (gobana-reports#26: "can't reach the server" on every device). The names
 * are kept, not what they resolve to today. If one stops answering, config.js is read again (refreshServers). */
export const SERVERS: Record<number, string> = {
  7: "ga-ntc4g2qy-intl.tencentcloudga014.cn", 3: "ga-ph1bmfwk-intl.tencentcloudga024.cn", 1: "ga-4ijrhheu-intl.tencentcloudga010.cn" };
export const SERVER_PORT = 12420;
export const CONFIG_URL = "http://web.tygem.com/app/config.js";
export const roomUrl = (n: number) => `ws://${SERVERS[n]}:${SERVER_PORT}`;
export const LIVE = 7, GLOBAL = 3, PREMIUM = 1;
export const EXTRA_WATCH: [string, number, string][] = [["g", GLOBAL, "Global"], ["p", PREMIUM, "Premium"]];

/** config.js's room servers: n -> its accelerator name (or its address when it has none). Read as text, never run;
 *  commented-out lines and anything that isn't a plain host name are left out. */
export function serversFromConfig(text: string): Record<number, string> {
  const out: Record<number, string> = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*SERVER\[(\d+)\]\s*=\s*(\{.*\})\s*;?/.exec(line);
    if (!m) continue;
    let o: Json;
    try { o = JSON.parse(m[2]); } catch { continue; }
    const host = String(o?.domain || o?.ip || "").trim();
    if (/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,98}[A-Za-z0-9])?$/.test(host) && host.includes(".")) out[Number(m[1])] = host;
  }
  return out;
}

let configReadAt = 0;
/** A room server didn't answer: read Tygem's config.js again (at most every 30 minutes) and take any new names for
 *  the servers Gobana uses. True when one changed. */
export async function refreshServers(hub: Hub, now = Date.now()): Promise<boolean> {
  if (now - configReadAt < 30 * 60_000) return false;
  configReadAt = now;
  try {
    const r = await hub.platform.http.request({ method: "GET", url: CONFIG_URL, timeoutMs: 15000 });
    if (r.status !== 200) return false;
    const got = serversFromConfig(r.text);
    let changed = false;
    for (const n of [LIVE, GLOBAL, PREMIUM]) if (got[n] && got[n] !== SERVERS[n]) {
      hub.platform.log.info(`Tygem server ${n}: ${SERVERS[n]} -> ${got[n]} (from config.js)`);
      SERVERS[n] = got[n]; changed = true;
    }
    return changed;
  } catch (e) { hub.platform.log.info(`Tygem config.js: ${errText(e)}`); return false; }
}
export const resetConfigRead = () => { configReadAt = 0; };
export const ORIGIN = { Origin: "http://localhost" };
const VER = 19;
export const PK = { PING: 77, PONG: 78, LOGIN_REQ: 165, LOGIN_RSP: 152, SINFO: 88, GAMES_REQ: 17, GAMES_RSP: 18,
  JOIN_REQ: 56, JOIN_RSP: 57, UNJOIN_REQ: 61, MOVE: 104, MOVE_EX: 124, DONE: 114, LOSE: 112, MATCH: 113, TIME: 125,
  USERINFO_REQ: 145, USERINFO_RSP: 146, STORE_INFO: 131 };
/** how often a watched game's clocks go to the page (Tygem sends them every second; the page counts down between) */
const CLOCK_EVERY_S = 5;
export const RESULTS: Record<number, [string | null, string]> = { 0: ["black", ""], 1: ["white", ""], 2: [null, "draw"],
  3: ["black", "resignation"], 4: ["white", "resignation"], 5: ["black", "disconnection"], 6: ["white", "disconnection"],
  7: ["black", "time"], 8: ["white", "time"], 9: [null, "cancelled"], 10: ["white", "judgement"], 11: ["black", "judgement"] };
const JOIN_ERRORS: Record<number, string> = { 0: "bad packet", 2: "that game has ended", 3: "the room has a password",
  4: "the room is full", 10: "too many people watching" };
const EVALXOR = [[52, 127, 16, 100], [185, 42, 247, 254]];
const EVALTRAN = [[1, 3, 0, 2], [3, 0, 2, 1]];
const EVALADD = [[84, 38, 133, 83], [19, 1, 164, 154]];

const dv = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
export const u16 = (b: Uint8Array, p: number) => dv(b).getUint16(p);
export const u32 = (b: Uint8Array, p: number) => dv(b).getUint32(p);
export const u32le = (b: Uint8Array, p: number) => dv(b).getUint32(p, true);
export const i32 = (b: Uint8Array, p: number) => dv(b).getInt32(p);
export function be(...fields: [number, 1 | 2 | 4][]): Uint8Array {
  const out = new Uint8Array(fields.reduce((n, [, w]) => n + w, 0));
  let o = 0;
  for (const [v, w] of fields) {
    if (w === 1) out[o] = v & 0xff; else if (w === 2) dv(out).setUint16(o, v & 0xffff); else dv(out).setUint32(o, v >>> 0);
    o += w;
  }
  return out;
}
const padTo = (b: Uint8Array, n: number) => { const o = new Uint8Array(n); o.set(b.slice(0, n)); return o; };

/** PK_LOGIN_REQ body: id[15] mode force sCode platform(15 = web PC) UseCompress pw[13] rsvd[2] storeCode. */
export function loginBody(uid: string, pw: string, mode = 0): Uint8Array {
  return cat(padTo(utf8(uid), 15), Uint8Array.from([mode, 0, 0, 15, 0]), padTo(utf8(pw), 13), new Uint8Array(2), new Uint8Array(1));
}

export function addCrc(pkt: Uint8Array, key = 0, hdr = 4): Uint8Array {
  const n = pkt.length - hdr;
  const words = Math.floor((n + 3) / 4);
  const total = words * 4 + hdr + 4;
  const a = new Uint8Array(total);
  a.set(pkt);
  const v = dv(a);
  v.setUint16(0, total);
  const l = (v.getUint32(0, true) ^ key) >>> 0;
  let crc = 0;
  for (let h = 0; h < words; h++) {
    const o = hdr + h * 4;
    const u = v.getUint32(o, true);
    crc = (crc ^ u) >>> 0;
    v.setUint32(o, (u ^ l) >>> 0, true);
  }
  v.setUint32(hdr + words * 4, crc, true);
  return a;
}

function evalVal(x: number, t: number, enc: boolean): number {
  const a = new Uint8Array(4);
  dv(a).setUint32(0, x >>> 0, true);
  if (enc) {
    for (let s = 0; s < 4; s++) a[s] ^= EVALXOR[t][s];
    const h = a.slice();
    for (let s = 0; s < 4; s++) a[s] = h[EVALTRAN[t][s]];
    for (let s = 0; s < 4; s++) a[s] = (a[s] + EVALADD[t][s]) & 0xff;
  } else {
    for (let s = 0; s < 4; s++) a[s] = (a[s] - EVALADD[t][s]) & 0xff;
    const h = a.slice();
    for (let s = 0; s < 4; s++) a[EVALTRAN[t][s]] = h[s];
    for (let s = 0; s < 4; s++) a[s] ^= EVALXOR[t][s];
  }
  return dv(a).getUint32(0, true);
}
export const pongValue = (v: number) => evalVal(evalVal(v, 0, false), 1, true);

export function tygemRank(g: number | null | undefined): string {
  if (g === null || g === undefined) return "";
  if (g >= 27) return `${g - 26}p`;
  if (g >= 18) return `${g - 17}d`;
  return `${18 - g}k`;
}

function decode(b: Uint8Array, enc: string): string | null {
  try { return new TextDecoder(enc, { fatal: true }).decode(b); } catch { return null; }
}
const upToNul = (b: Uint8Array) => { const i = b.indexOf(0); return i < 0 ? b : b.slice(0, i); };

/** Names come in Korean (EUC-KR) or Chinese (GBK) without a reliable marker: pick the clean decoding. */
export function tygemText(b: Uint8Array): string {
  const raw = upToNul(b);
  if (!raw.length) return "";
  if (raw.every((c) => c < 0x80)) return String.fromCharCode(...raw);
  const got: Record<string, string> = {};
  for (const e of ["euc-kr", "gbk", "shift_jis"]) { const s = decode(raw, e); if (s !== null) got[e] = s; }
  if ("euc-kr" in got && [...got["euc-kr"]].every((ch) => (ch >= "가" && ch <= "힣") || ch < "\x80")) return got["euc-kr"];
  for (const e of ["gbk", "euc-kr", "shift_jis"]) if (e in got) return got[e];
  return String.fromCharCode(...raw);
}

const SCODE_ENC: Record<number, string> = { 0: "euc-kr", 1: "shift_jis", 2: "gbk", 4: "big5", 5: "gbk", 6: "gbk" };
/** A name decoded with the player's text code (sCode: 0 Korea, 1 Japan, 2/5/6 China, 4 Taiwan). */
export function textSc(b: Uint8Array, scode: number): string {
  const enc = SCODE_ENC[scode];
  const raw = upToNul(b);
  if (enc && raw.length && !raw.every((c) => c < 0x80)) { const s = decode(raw, enc); if (s !== null) return s; }
  return tygemText(b);
}

/** PK_USERINFO_RSP (146). Records are [total, wins, losses, draws]. */
export function parseUserinfo(d: Uint8Array): Json {
  let p = 4;
  const r: Json = { id: tygemText(d.slice(p, p + 15)) }; p += 15;
  r.geuk = d[p]; p += 1;
  r.nick = tygemText(d.slice(p, p + 10)); p += 12;
  for (const k of ["tot", "up", "eq", "dn", "cu"]) { r[k] = [u32(d, p), u32(d, p + 4), u32(d, p + 8), u32(d, p + 12)]; p += 16; }
  r.rank_no = u32(d, p); p += 4 + 24;
  r.point = i32(d, p); p += 4 + 16 + 2 + 2 + 4 + 1 + 1;
  const v = dv(d);                       // this block is little-endian
  r.rp9 = v.getUint16(p, true); r.w9 = v.getUint32(p + 2, true); r.l9 = v.getUint32(p + 6, true); r.cash = v.getUint32(p + 10, true);
  return r;
}

export function parseGames(d: Uint8Array): [number, Json[]] {
  let p = 4;
  const cnt = u16(d, p), total = u16(d, p + 2);
  p += 4;
  const games: Json[] = [];
  for (let i = 0; i < cnt; i++) {
    if (p + 4 > d.length) break;
    if (d[p + 2] !== 0) { p += 4; continue; }
    const g: Json = { room: u16(d, p), mode: d[p + 2], setup: d[p + 3], type: d[p + 4], dolcolor: d[p + 5],
                      watchers: u16(d, p + 6), hidden: u16(d, p + 8), channel: d[p + 10], notify: d[p + 11] };
    p += 12;
    g.white_id = textSc(d.slice(p, p + 15), d[p + 27]); p += 15;
    g.white_rank = d[p]; p += 1;
    g.white_nick = tygemText(d.slice(p, p + 10)); p += 10;
    p += 2;
    g.black_id = textSc(d.slice(p, p + 15), d[p + 27]); p += 15;
    g.black_rank = d[p]; p += 1;
    g.black_nick = tygemText(d.slice(p, p + 10)); p += 10;
    p += 2 + 5;
    g.status = d[p]; g.board = d[p + 1];
    const csz = d[p + 2];
    p += 3;
    g.comment = csz ? tygemText(d.slice(p, p + csz)).replace(/^\d{11}/, "").trim() : "";   // drop the tournament code
    p += csz;
    games.push(g);
  }
  return [total, games];
}

/** Tygem's room list holds every room, not only games going on (live capture 2026-12-05, Championship server). A room's
 *  status: 1 not started, 2 and 3 being played, 4 finished, 6 halted. Type 4 rooms are an operator's: relays of pro
 *  games (their record comes as STO lines, with AI analysis) — and "[사전승부예측]" result-prediction rooms, for pro
 *  games still to come or football matches ("英超 … [PBT]"), whose board is the same placeholder 48 (or 53) moves in every
 *  room and never changes. Those are no game to watch: a prediction room is type 4 and not started, or named only by
 *  its day ("12/6", "12/6 (2)") or a [PBT] match. */
export const TYGEM_FINISHED = 4;
export function tygemPrediction(g: Json): boolean {
  if (!g || g.type !== 4) return false;
  const c = String(g.comment ?? "").trim();
  return g.status === 1 || /^\d{1,2}\/\d{1,2}( \(\d+\))?$/.test(c) || /\[PBT\]/.test(c);
}
// i18n: opening one of Tygem's result-prediction rooms
const PREDICTION_ROOM = "That Tygem room is a result-prediction room, not a game: its board is a placeholder and doesn't change";
// i18n: Tygem joined the room but sent no game
const NOTHING_SENT = "Tygem sent nothing for that game (it may have ended, or not started yet)";

/** PK_GAME_MATCH_IND (113): the game's settings. dolsel 0 = receiver plays White. */
export function parseMatch(d: Uint8Array): Json {
  let p = 4;
  const m: Json = { room: u16(d, p), bet: d[p + 2], broad: d[p + 3] }; p += 4;
  m.r_id = tygemText(d.slice(p, p + 15)); p += 15;
  m.r_geuk = d[p]; p += 1;
  m.s_id = tygemText(d.slice(p, p + 15)); p += 15;
  m.s_geuk = d[p]; p += 1;
  m.time = u16(d, p); m.sec = d[p + 2]; m.seccnt = d[p + 3]; m.rule = d[p + 4]; m.dum = d[p + 5]; m.dolsel = d[p + 6]; p += 7;
  p += 5 + 8 + 3;
  m.china = d[p]; p += 1;
  m.r_nick = tygemText(d.slice(p, p + 10)); p += 12;
  m.s_nick = tygemText(d.slice(p, p + 10)); p += 12;
  if (m.rule === 0) { m.komi = (m.china ? 7.5 : 6.5) - m.dum; m.handicap = 0; }
  else { m.komi = m.dum === 0 ? (m.rule > 1 ? 0 : 0.5) : -m.dum; m.handicap = m.rule > 1 ? m.rule : 0; }   // handicap games: no komi (the Tygem client shows KM 0)
  const t = m.time, sec = m.sec, cnt = m.seccnt;
  const main = t ? (t >= 60 ? `${Math.floor(t / 60)} min` : `${t}s`) : "";
  const byo = sec && cnt ? `${cnt}×${sec}s` : "";
  m.time_text = [main, byo].filter(Boolean).join(" + ");
  m.rules = m.china ? "Chinese" : "Korean";
  return m;
}

/** Splits a binary WebSocket stream into packets (one message may hold several, or half of one). */
export class PacketSplitter {
  private buf = new Uint8Array();
  push(data: Uint8Array): Uint8Array[] {
    const d = cat(this.buf, data);
    const out: Uint8Array[] = [];
    let p = 0;
    while (p + 4 <= d.length) {
      const size = u16(d, p);
      if (size < 4) { p = d.length; break; }
      if (p + size > d.length) break;
      out.push(d.slice(p, p + size));
      p += size;
    }
    this.buf = d.slice(p);
    return out;
  }
}

/** What the people-playing session (tygem_play) and the AI games (tygem_ai) give the adapter. */
export interface TygemPlay {
  online: boolean;
  me: Json;
  games: Map<number, Json>;
  outgoing: Map<string, Json>;
  seeks(): Json[];
  ensure(): Promise<void>;
  answer(id: string, yes: boolean): Promise<void>;
  answerOffer(id: string, yes: boolean): Promise<void>;
  challenge(id: string, settings: Json): Promise<void>;
  find(uid: string): Promise<Json>;
  userinfo(): Promise<Uint8Array>;
  close(): Promise<void>;
  leaveFinished(): Promise<void>;
  running: boolean;
  keepOnline: () => boolean;
}


const now = () => Date.now() / 1000;

export class Tygem implements Adapter {
  readonly name = "tygem";
  readonly label = "Tygem";
  ws: WebSocketConn | null = null;
  key = 0;
  connected = false;
  user: Json = null;
  guest = true;
  error: string | null = null;
  list: Json[] = [];
  total = 0;
  games = new Map<number, Json>();
  watching = new Set<number>();
  joinWait = new Map<number, Deferred<number>>();
  listWait: Deferred<boolean> | null = null;
  overview: Json[] = [];
  aiGames = new Map<string, AIGame>();
  aiSeq = 0;
  acctOk: boolean | null = null;
  acctError: string | null = null;
  play: TygemPlay;
  /** the room server this one watches (SERVERS: its current name) */
  server = LIVE;
  get url(): string { return roomUrl(this.server); }
  tag = "";
  roomLabel = "Championship";
  lobbies = new Map<string, TygemLobby>();
  protected acc: Json = null;
  protected cred: [string, string] | null = null;
  private listTask: Promise<[Tygem, Json][]> | null = null;
  private wlCache: [number, Json[]] | null = null;
  /** how long a newly joined room may take to send the game so far */
  loadWaitMs = 2500;
  private kick = new Signal();
  private stopped = false;

  constructor(protected hub: Hub) {
    this.play = new PlaySession(this.playOwner());
    // taking games on Tygem (signed in, Active, Tygem on): stay signed in for games, so Tygem shows us online and the
    // Tygem app's players can challenge us (otherwise the session only starts when the Play tab is used)
    this.play.keepOnline = () => !this.tag && !this.stopped && !!this.cred && this.hub.available?.(this.name) === true;
  }
  private onlineTimer: ReturnType<typeof setInterval> | null = null;

  /** Sign the games session in if the person takes games on Tygem and it isn't on. */
  async goOnline(force = false) {
    if (!this.play.keepOnline() || this.play.online || this.play.running) return;
    // after failures, less and less often (1, 2, 4, 8, then every 15 minutes) instead of every minute for ever
    // (gobana-reports#26: a phone tried every half minute while Tygem couldn't be reached); a person's action tries now
    if (!force && Date.now() < this.onlineNext) return;
    try { await this.play.ensure(); this.onlineFails = 0; this.onlineNext = 0; }
    catch (e) {
      this.onlineFails++;
      this.onlineNext = Date.now() + Math.min(60_000 * 2 ** (this.onlineFails - 1), 15 * 60_000);
      this.hub.platform.log.info(`Tygem: couldn't go online for games (${this.onlineFails}× in a row; next try in ${Math.round((this.onlineNext - Date.now()) / 60000)} min): ${errText(e)}`);
    }
  }
  onlineFails = 0;
  onlineNext = 0;

  async setAvailable(on: boolean) { if (on) await this.goOnline(true); }

  gid(room: number): string | number { return this.tag ? `${this.tag}${room}` : room; }

  status(): Json {
    // Watching always uses a guest session; the saved login is for playing and the profile
    const cred = this.cred;
    const ok = Boolean(cred) && this.acctOk !== false;
    const st: Json = { label: this.label, connected: this.connected, user: cred ? { id: cred[0], username: cred[0] } : null,
                       error: this.error, signed_in: ok && this.connected };
    if (this.connected && ok && this.play.online) st.note = "online for games — the Tygem app can't sign in with this account meanwhile";
    if (this.connected && !ok)
      st.note = cred ? "watching as guest — Tygem refused your saved login" + (this.acctError ? ` (${this.acctError})` : "") : "watching as guest";
    return st;
  }

  async start() {
    this.stopped = false;
    this.cred = await this.hub.loginFor(this.name);
    void this.run();
    if (!this.tag) {
      // online for games when taking them; checked again every minute (after a dropped connection, a new login...)
      const t = setTimeout(() => void this.goOnline(), 3000);
      (t as { unref?: () => void }).unref?.();
      this.onlineTimer = setInterval(() => void this.goOnline(), 60000);
      (this.onlineTimer as { unref?: () => void }).unref?.();
    }
    if (!this.tag) for (const [tag, server, label] of EXTRA_WATCH) {
      const lob = new TygemLobby(this.hub, tag, server, label);
      this.lobbies.set(tag, lob);
      await lob.start();
    }
  }

  async stop() {
    this.stopped = true;
    if (this.onlineTimer) clearInterval(this.onlineTimer);
    this.kick.set();
    this.ws?.close();
    await this.play.close();
    for (const l of this.lobbies.values()) await l.stop();
  }

  async relogin() {
    this.cred = await this.hub.loginFor(this.name);
    this.acctOk = null; this.acctError = null;
    this.onlineFails = 0; this.onlineNext = 0;
    this.kick.set();
    this.ws?.close();
  }

  async send(cmd: number, body: Uint8Array = new Uint8Array()) {
    if (!this.ws?.sendBinary) throw new Error("Tygem is not connected");
    this.ws.sendBinary(addCrc(cat(be([4 + body.length, 2], [VER, 1], [cmd, 1]), body), this.key));
  }

  // ---------- connection ----------
  async run() {
    let backoff = 5;
    while (!this.stopped) {
      this.kick.clear();
      let refresher: ReturnType<typeof setInterval> | null = null, upAt = 0;
      try {
        const ws = await this.hub.platform.ws.connect(this.url, { ...ORIGIN });
        if (!ws.onBinary || !ws.sendBinary) throw new Error("this device can't send binary WebSocket messages");
        this.ws = ws; this.key = 0; upAt = Date.now();
        const split = new PacketSplitter();
        let queue: Promise<void> = Promise.resolve();
        const closed = new Promise<string>((resolve) => ws.onClose(resolve));
        ws.onMessage(() => ws.close());       // a text message isn't Tygem talking
        ws.onBinary((data) => {
          for (const pkt of split.push(data)) {
            queue = queue.then(async () => {
              try { await this.onPacket(pkt[3], pkt); } catch (e) { this.hub.platform.log.error(`Tygem packet ${pkt[3]}`, e); }
            });
          }
        });
        await this.send(PK.LOGIN_REQ, loginBody("+", ""));   // guest: see status()
        refresher = setInterval(() => { if (this.connected) this.freshList().catch(() => {}); }, 60000);
        await closed;
        await queue;
      } catch (e) {
        this.hub.platform.log.warn(`Tygem connection (${this.url}): ${errText(e)}`);
        this.error = `connection: ${errText(e)}`.slice(0, 200);
        // the server may have moved: Tygem's own config says where to (then try there straight away)
        if (await refreshServers(this.hub)) backoff = 1;
      } finally {
        if (refresher) clearInterval(refresher);
      }
      this.connected = false; this.ws = null;
      for (const g of this.games.values()) g.loaded = false;   // the new connection hasn't joined these rooms
      for (const f of this.joinWait.values()) f.reject(new Error("Tygem disconnected"));
      this.joinWait.clear();
      await this.hub.broadcast(this.hub.status());
      if (this.stopped) break;
      if (upAt && Date.now() - upAt > 60_000) backoff = 5;     // (it was up a while: a drop, not a server that's gone)
      if (await this.kick.wait(backoff * 1000)) backoff = 5;
      else backoff = Math.min(backoff * 2, 300);
    }
  }

  async onPacket(cmd: number, d: Uint8Array) {
    if (cmd === PK.LOGIN_RSP) {
      if (d[4] !== 1) {
        this.error = `Tygem login refused (reason ${d[5]})`;
        if (this.cred) this.hub.platform.log.warn(`${this.error} — falling back to guest`);
        this.ws?.close();
        return;
      }
      this.key = u32le(d, 8);
      this.guest = true; this.user = null;
      this.connected = true; this.error = null;
      this.hub.platform.log.info(`Tygem ${this.roomLabel} connected (guest, for watching)`);
      await this.hub.broadcast(this.hub.status());
    } else if (cmd === PK.SINFO && !this.list.length) {
      await this.send(PK.GAMES_REQ);
    } else if (cmd === PK.PING) {
      await this.send(PK.PONG, be([pongValue(u32(d, 4)), 4]));
    } else if (cmd === PK.GAMES_RSP) {
      // The list comes in several packets: uCnt entries each, uTotal in all
      const cnt = u16(d, 4);
      const [total, games] = parseGames(d);
      if (this.acc === null) this.acc = { games: new Map<number, Json>(), n: 0 };
      for (const g of games) this.acc.games.set(g.room, g);
      this.acc.n += cnt;
      this.acc.t = now();
      this.total = total;
      this.list = [...this.acc.games.values()];
      if (this.acc.n >= total || cnt === 0) this.listWait?.resolve(true);
    } else if (cmd === PK.JOIN_RSP) {
      const room = u16(d, 4), bok = d[6];
      const f = this.joinWait.get(room);
      this.joinWait.delete(room);
      f?.resolve(bok);
    } else if (cmd === PK.MOVE) {
      const room = u16(d, 4);
      const txt = latin1.decode(upToNul(d.slice(16)));
      for (const line of txt.split(/\r\n|\r|\n/)) await this.onMoveText(room, line.trim());
    } else if (cmd === PK.MOVE_EX) {
      // compact move: bit 15 = white, bits 5-9 = x, bits 0-4 = y; seq = move number
      const room = u16(d, 4), data = u16(d, 6), seq = u16(d, 14);
      await this.onMoveText(room, `STO 0 ${seq} ${data >> 15 ? 2 : 1} ${(data >> 5) & 31} ${data & 31}`);
    } else if (cmd === PK.MATCH) {
      const room = u16(d, 4);
      const g = this.games.get(room);
      if (g) {
        g.match = parseMatch(d);
        if (g.loaded && this.watching.has(room)) await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(room) });
      }
    } else if (cmd === PK.TIME) {
      const room = u16(d, 4), g = this.games.get(room);
      if (g) g.time_ind = hex(d.slice(4));
      // a watched game's clocks: room, owner, 1, then both clock words (little-endian), once a second from the player
      // thinking; the first word's Black bit says which word is whose (as in a game of ours)
      if (g && d.length >= 16) {
        const w1 = u32le(d, 8), w2 = u32le(d, 12), firstBlack = decTime(w1)[3];
        g.clk = { black: decTime(firstBlack ? w1 : w2), white: decTime(firstBlack ? w2 : w1), at: now() };
        if (g.loaded && this.watching.has(room) && now() - (g.clkSent ?? 0) >= CLOCK_EVERY_S) {
          g.clkSent = now();
          await this.hub.broadcast({ ev: "clock", server: this.name, game_id: this.gid(room), clock: this.clock(room) });
        }
      }
    } else if (cmd === PK.STORE_INFO) {
      // the room's notices: a result-prediction room says so ("[사전승부예측]…")
      const g = this.games.get(u16(d, 4));
      if (g && d.length > 8) {
        const text = decode(d.slice(6), "euc-kr") ?? "";
        if (text.includes("승부예측")) g.prediction = true;
      }
    } else if (cmd === PK.DONE) {
      const room = u16(d, 4);
      const g = this.games.get(room);
      if (g && g.phase !== "finished") {
        const p = 8 + 15;
        const response = d[p + 1], zipcnt = u16(d, p + 3);
        let [winner, how] = RESULTS[response] ?? [null, ""];
        if ((response === 0 || response === 1) && zipcnt) how = `${Number((zipcnt / 10).toPrecision(6))} points`;
        g.phase = "finished"; g.winner = winner; g.outcome = how || (winner ? "" : "game over");
        if (this.watching.has(room)) await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(room) });
      }
    } else if (cmd === PK.LOSE) {
      const g = this.games.get(u16(d, 4));
      if (g) g.lose_ind = hex(d.slice(4, 40));     // a DONE_IND with the result follows
    }
  }

  async onMoveText(room: number, line: string) {
    let parts = line.split(/\s+/).filter(Boolean);
    const g = this.games.get(room);
    if (!g || !parts.length) return;
    if (parts[0] === "SKI" && parts.length >= 3) {      // pass: whoever's turn it was
      const n = pyInt(parts[2]);
      const prev = g.moves.get(n - 1);
      const col = prev && (prev[0] === 1 || prev[0] === 2) ? 3 - prev[0] : (n % 2 ? 1 : 2);
      parts = ["STO", "0", parts[2], String(col), "-1", "-1"];
    } else if (parts[0] === "WIT" && parts.length >= 4) {   // takeback: undo back to the last move of that colour
      const col = pyInt(parts[3]);
      while (g.moves.size) {
        const last = Math.max(...g.moves.keys());
        const [c] = g.moves.get(last);
        g.moves.delete(last);
        if (c === col || c === 0) break;
      }
      if (g.loaded && this.watching.has(room)) await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(room) });
      return;
    }
    if (parts.length < 6 || parts[0] !== "STO") return;
    const n = pyInt(parts[2]), col = pyInt(parts[3]), x = pyInt(parts[4]), y = pyInt(parts[5]);
    const isNew = !g.moves.has(n);
    g.moves.set(n, [col, x, y]);
    if (isNew && g.loaded && this.watching.has(room)) {
      const size = g.size;
      const ok = x >= 0 && x < size && y >= 0 && y < size;
      await this.hub.broadcast({ ev: "move", server: this.name, game_id: this.gid(room), x: ok ? x : -1, y: ok ? y : -1 });
      await this.hub.broadcast({ ev: "clock", server: this.name, game_id: this.gid(room), clock: this.clock(room) });
    }
  }

  // ---------- game state ----------
  clock(room: number): Json {
    const g = this.games.get(room);
    let toMove: string | null = null;
    if (g.phase === "play") {
      const last = g.moves.size ? g.moves.get(Math.max(...g.moves.keys()))[0] : 2;
      toMove = last === 1 ? "white" : "black";
    }
    if (!g.clk) {                          // (no clock from the room yet)
      const side = () => ({ main: 0, periods: 0, period_time: 0, text: "—" });
      return { to_move: toMove, elapsed: 0, last_move: null, paused: false, black: side(), white: side() };
    }
    // from the room's TIME packets: seconds left in the main time or the current period, and the periods left
    const mt = g.match || {}, pt = mt.sec ?? 0;
    const side = (c: "black" | "white") => {
      const [secs, periods, byo] = g.clk[c] as [number, number, boolean, boolean];
      return byo ? { main: secs, periods: Math.max(periods - 1, 0), period_time: pt, byo: true }
        : { main: secs, periods: pt ? mt.seccnt ?? 0 : 0, period_time: pt };
    };
    const over = g.phase !== "play";
    return { to_move: over ? null : toMove, elapsed: now() - g.clk.at, last_move: !over && toMove ? 1 : null, paused: false,
             black: side("black"), white: side("white") };
  }

  norm(room: number): Json {
    const g = this.games.get(room);
    const info = g.info, size = g.size;
    const moves = [...g.moves.keys()].sort((a, b) => a - b).map((n) => {
      const [, x, y] = g.moves.get(n);
      return x >= 0 && x < size && y >= 0 && y < size ? [x, y] : [-1, -1];
    });
    const mt = g.match || {};
    const p = (c: string) => {
      let pl: Json = { id: info[`${c}_nick`] ?? null, name: info[`${c}_nick`] || "?", rank: tygemRank(info[`${c}_rank`]), display: info[`${c}_id`] ?? null };
      if (Object.keys(mt).length && !Object.keys(info).length) {
        const side = (c === "white") === (mt.dolsel === 0) ? "r" : "s";    // dolsel 0: the receiver has White
        pl = { id: mt[side + "_nick"], name: mt[side + "_nick"] || mt[side + "_id"], rank: tygemRank(mt[side + "_geuk"]), display: mt[side + "_id"] };
      }
      return pl;
    };
    return { server: this.name, id: this.gid(room), name: info.comment || null, width: size, height: size,
             black: p("black"), white: p("white"), initial: { black: tygemHandicapPoints(size, mt.handicap ?? 0), white: [] },
             initial_player: (mt.handicap ?? 0) > 1 ? "white" : "black", handicap: mt.handicap ?? 0, free_handicap: false, komi: mt.komi ?? null, rules: mt.rules ?? "",
             moves, phase: g.phase, removed: [], outcome: resultCode(g.winner ?? null, g.outcome ?? ""), winner: g.winner ?? null,
             clock: this.clock(room), speed: "live", time: mt.time_text ?? "", me: null, url: "https://www.tygem.com/", can_mark: false };
  }

  // ---------- account: profile ----------
  /** A short account session on the Global room server: log in, send one request, return the reply packet. */
  async accountCall(build: (uid: string) => [number, Uint8Array], want: number, timeoutMs = 15000): Promise<Uint8Array> {
    const cred = await this.hub.loginFor(this.name);
    if (!cred) throw new Error("no Tygem login saved");
    let key = 0;
    const ws = await withTimeout(this.hub.platform.ws.connect(roomUrl(GLOBAL), { ...ORIGIN }), 10000, "Tygem didn't answer");
    if (!ws.onBinary || !ws.sendBinary) throw new Error("this device can't send binary WebSocket messages");
    const send = (cmd: number, body: Uint8Array = new Uint8Array()) => ws.sendBinary!(addCrc(cat(be([4 + body.length, 2], [VER, 1], [cmd, 1]), body), key));
    try {
      const reply = new Deferred<Uint8Array>();
      const split = new PacketSplitter();
      let sent = false;
      ws.onClose(() => reply.reject(new Error("Tygem closed the connection")));
      ws.onMessage(() => reply.reject(new Error("Tygem closed the connection")));
      ws.onBinary((data) => {
        try {
          for (const pk of split.push(data)) {
            if (pk[3] === PK.LOGIN_RSP) {
              if (pk[4] !== 1) {
                this.acctError = pk[5] === 255 ? "signed in to Tygem somewhere else" : `reason ${pk[5]}`;
                if (pk[5] !== 255) this.acctOk = false;
                throw new Error("Tygem refused the login: " + this.acctError);
              }
              key = u32le(pk, 8);
              this.acctOk = true; this.acctError = null;
            } else if (pk[3] === PK.PING) send(PK.PONG, be([pongValue(u32(pk, 4)), 4]));
            else if (pk[3] === PK.SINFO && !sent) { sent = true; send(...build(cred[0])); }
            else if (pk[3] === want) reply.resolve(pk);
          }
        } catch (e) { reply.reject(e as Error); }
      });
      send(PK.LOGIN_REQ, loginBody(cred[0], cred[1]));
      return await withTimeout(reply.promise, timeoutMs, "Tygem didn't answer");
    } finally {
      ws.close();
    }
  }

  async profile(): Promise<Json> {
    // never a second sign-in while the games session is on or starting: Tygem allows one session per account, and
    // the short one signing out made Tygem show the account as "Not Logged In"
    if (!this.play.online && (this.play.running || this.play.keepOnline())) await this.play.ensure();
    const pk = this.play.online ? await this.play.userinfo()
      : await this.accountCall((uid) => [PK.USERINFO_REQ, cat(padTo(utf8(uid), 15), new Uint8Array(1))], PK.USERINFO_RSP);
    const u = parseUserinfo(pk);
    const tot = u.tot;
    const out: Json = { rank: tygemRank(u.geuk), wins: tot[1], losses: tot[2], extra: [] };
    if (tot[3]) out.extra.push(["Draws", tot[3]]);
    const cur = u.cu;
    if (cur[0]) out.extra.push(["Current period", `${cur[1]}–${cur[2]}` + (cur[3] ? `–${cur[3]}` : "")]);
    if (u.w9 || u.l9) out.extra.push(["9×9", `${u.w9}–${u.l9} (rating ${u.rp9})`]);
    if (u.nick) out.username = u.nick;
    if (u.id && u.id !== u.nick) out.extra.push(["Name", u.id]);
    return out;
  }

  // ---------- games against Tygem's AI (tygem_ai.ts) ----------
  bots(): Json[] {
    return [...LEVELS].reverse().map((g) => ({ id: g, name: `KataGo ${gradeRank(g)}`, rank: gradeRank(g), sizes: [9, 19] }));
  }
  seeksMsg(): Json { return { ev: "seeks", server: this.name, seeks: this.play.online ? this.play.seeks() : [] }; }
  botsMsg(): Json { return { ev: "bots", server: this.name, bots: this.bots() }; }

  normAi(a: AIGame): Json {
    const meName = (this.cred || ["you"])[0];
    const players: Json = { [a.me]: { id: meName, name: meName, rank: "" },
                            [a.ai]: { id: "AI_KataGo", name: "Tygem KataGo", rank: gradeRank(a.level) } };
    const outcome = a.error && a.outcome === "AI disconnected" ? "AI disconnected — the game ended without a result" : resultCode(a.winner, a.outcome);
    return { server: this.name, id: a.id, name: "vs Tygem's KataGo AI", width: a.n, height: a.n,
             black: players.black, white: players.white, initial: { black: [], white: [] }, initial_player: "black",
             handicap: 0, free_handicap: false, komi: a.komi, rules: "Korean", moves: a.moves.map((m) => [...m]),
             phase: a.phase === "starting" ? "play" : a.phase, removed: a.removedSorted(), outcome, winner: a.winner,
             clock: a.clock(), speed: "live", time: a.timeText(), me: a.me, url: "https://www.tygem.com/",
             can_mark: a.phase === "stone removal", score: a.score };
  }

  // ---------- games against people (tygem_play.ts) ----------
  normHuman(g: HumanGame): Json {
    const me = this.play.me;
    const mine = { id: me ? me.nick : "", name: me ? me.nick : "you", rank: me ? tygemRank(me.geuk) : "" };
    const opp = { id: g.opp.nick, name: g.opp.nick, rank: tygemRank(g.opp.geuk) };
    const players: Json = { [g.me]: mine, [g.opp_color]: opp };
    const m = g.m;
    const tm = (m.time ? `${Math.floor(m.time / 60)} min + ` : "") + (m.sec ? `${m.seccnt}×${m.sec}s` : "");
    return { server: this.name, id: g.id, name: null, width: g.n, height: g.n, black: players.black, white: players.white,
             initial: { black: g.stones.map((p) => [...p]), white: [] }, initial_player: g.hcap ? "white" : "black", handicap: g.hcap, free_handicap: false, komi: g.komi,
             rules: m.rules ?? "Korean", moves: g.moves.map((x) => [...x]), phase: g.phase === "ending" ? "play" : g.phase,
             removed: g.removedSorted(), outcome: resultCode(g.winner, g.outcome), winner: g.winner, clock: g.clockMsg(), speed: "live", time: tm,
             me: g.me, url: "https://www.tygem.com/", can_mark: g.phase === "stone removal", score: g.score,
             caps: { ...TYGEM_CAPS, undo: g.undoAllowed }, halted: g.halted, dropped: g.dropped, chat: g.chat, undo: g.undo, draw: g.draw, count: g.count,
             ...(g.phase === "stone removal" ? { score_note: this.marksNote(g), agree_by: g.agreeBy ? Math.round(g.agreeBy * 1000) : null,
                                                 accepted: !!g.resultMine } : {}) };
  }

  /** While counting: the count Gobana will report, with its breakdown. Normally that's Tygem's own count (the
   *  server counts the game and both players' apps show it); Gobana's own marks only count if Tygem's didn't come. */
  marksNote(g: HumanGame): string {
    // i18n
    const counting = "Tygem is counting the game…";
    if (g.countAsked && !g.tygemCount) return counting;
    let mine: Json;
    try { mine = g.marksScore(); } catch { return ""; }
    const s: Json = g.tygemCount ?? mine;
    // the breakdown, as one piece of text the page can translate
    // i18n
    const parts = `Black ${fmtG(s.black_terr)} territory + ${fmtG(s.black_pris)} prisoners = ${fmtG(s.black)}; White ${fmtG(s.white_terr)} + ${fmtG(s.white_pris)} + komi ${fmtG(s.komi ?? g.komi)} = ${fmtG(s.white)}`;
    const res = fmtResult(s), marks = fmtResult(mine);
    // i18n
    const same = `Tygem's count: ${res}. Your opponent sees the same count. Accept agrees to it.`;
    // i18n
    const differ = `Tygem's count: ${res}. Your marks give ${marks}, but Tygem's count is the one both players agree to, so Accept only works with its dead stones. Tap the stones back, or tap Don't accept to play on.`;
    // i18n
    const own = `Tygem's count didn't come. With Gobana's marks: ${res}. Check the dead stones (tap to change them): Accept reports this score.`;
    return `${g.tygemCount ? (g.marksMatchTygem() ? same : differ) : own} · ${parts}`;   // the page translates each part
  }

  async actHuman(op: string, gid: string, m: Json): Promise<Json> {
    const g = this.play.games.get(pyInt(gid.slice(1))) as HumanGame | undefined;
    if (!g) throw new Error("That Tygem game is gone (Gobana restarted or the connection dropped)");
    if (op === "open") return this.normHuman(g);
    if (op === "close") { if (g.phase === "finished" && this.play.online) await this.play.leaveFinished(); return null; }
    if (!this.play.online) throw new Error("Not connected to Tygem");
    if (op === "move") await g.play(pyInt(m.x), pyInt(m.y));
    else if (op === "pass") await g.play(-1, -1);
    else if (op === "resign") await g.resign();
    else if (op === "mark_dead") {
      g.toggleDead(pyInt(m.x), pyInt(m.y));
      await this.hub.broadcast({ ev: "removed", server: this.name, game_id: g.id, removed: g.removedSorted(), score_note: this.marksNote(g) });
    } else if (op === "accept_score") { await g.acceptScore(); return this.normHuman(g); }
    else if (op === "reject_score") await g.rejectScore();
    else if (op === "undo_request") await g.requestUndo();
    else if (op === "undo_accept" || op === "undo_decline") await g.answerUndo(op === "undo_accept");
    else if (op === "draw_offer") await g.requestDraw();
    else if (op === "draw_accept" || op === "draw_decline") await g.answerDraw(op === "draw_accept");
    else if (op === "count_request") await g.requestCount();
    else if (op === "count_accept" || op === "count_decline") await g.answerCount(op === "count_accept");
    else if (op === "count_cancel") await g.cancelCount();
    else if (op === "chat") {
      const text = String(m.text ?? "").trim().slice(0, 100);
      if (!text) throw new Error("Nothing to send");
      await g.sendChat(text);
    } else throw new Error(`${op} isn't available on Tygem`);
    return null;
  }

  /** What the people-playing session calls back into. */
  playOwner(): PlayOwner {
    return {
      hub: this.hub, name: this.name,
      readCred: () => this.hub.loginFor(this.name),
      playUrl: () => roomUrl(GLOBAL),
      refreshServers: () => refreshServers(this.hub),
      setAccount: (ok, error) => { this.acctOk = ok; this.acctError = error; },
      seeksMsg: () => this.seeksMsg(),
      refreshOverview: () => this.refreshOverview(),
      normHuman: (g) => this.normHuman(g),
      notice: async (text) => { await this.hub.broadcast({ ev: "notice", server: this.name, text: "Tygem: " + text }); },
    };
  }

  /** What AI games call back into. */
  aiOwner(): AIOwner {
    return {
      hub: this.hub, name: this.name,
      readCred: () => this.hub.loginFor(this.name),
      pushMove: async (a) => { await this.hub.broadcast({ ev: "game", server: this.name, game: this.normAi(a) }); await this.refreshOverview(); },
      pushGame: async (a) => { await this.hub.broadcast({ ev: "game", server: this.name, game: this.normAi(a) }); await this.refreshOverview(); },
      notice: async (text) => { await this.hub.broadcast({ ev: "notice", server: this.name, text: "Tygem: " + text }); },
    };
  }

  async refreshOverview() {
    const games: Json[] = [];
    for (const a of this.aiGames.values()) {
      if (a.phase === "play" || a.phase === "stone removal")
        games.push({ server: this.name, id: a.id, size: `${a.n}x${a.n}`, opponent: "Tygem KataGo", opponent_rank: gradeRank(a.level),
                     color: a.me, my_turn: a.phase === "stone removal" || a.toMove() === a.me, phase: a.phase, speed: "live", moves: a.moves.length });
    }
    for (const g of this.play.games.values()) {
      if (["play", "stone removal", "ending"].includes(g.phase))
        games.push({ server: this.name, id: g.id, size: `${g.n}x${g.n}`, opponent: g.opp.nick, opponent_rank: tygemRank(g.opp.geuk),
                     color: g.me, my_turn: g.phase === "stone removal" || (g.phase === "play" && g.toMove() === g.me),
                     phase: g.phase === "ending" ? "play" : g.phase, speed: "live", moves: g.moves.length });
    }
    if (!same(games, this.overview)) {
      this.overview = games;
      await this.hub.broadcast({ ev: "games", server: this.name, games });
    }
  }

  async actAi(op: string, gid: string, m: Json): Promise<Json> {
    const a = this.aiGames.get(gid);
    if (!a) throw new Error("That AI game is gone (Gobana restarted?)");
    if (op === "open") return this.normAi(a);
    if (op === "close") return null;
    if (op === "move") await a.playMine(pyInt(m.x), pyInt(m.y));
    else if (op === "pass") await a.playMine(-1, -1);
    else if (op === "resign") await a.resign();
    else if (op === "mark_dead") {
      a.toggleDead(pyInt(m.x), pyInt(m.y));
      await this.hub.broadcast({ ev: "removed", server: this.name, game_id: a.id, removed: a.removedSorted() });
    } else if (op === "accept_score") { await a.acceptScore(); return this.normAi(a); }
    else throw new Error(`${op} isn't available in games against the AI`);
    return null;
  }

  async challengeAi(m: Json): Promise<Json> {
    if (!(await this.hub.loginFor(this.name))) throw new Error("Save your Tygem login first (Me → Manage logins)");
    const level = pyInt(m.bot_id, 10);
    if (!LEVELS.includes(level)) throw new Error("Pick a strength from 18k to 1k");
    const size = pyInt(m.size, 19);
    if (size !== 9 && size !== 19) throw new Error("Tygem's AI plays 9×9 and 19×19");
    let color = m.color ?? "automatic";
    if (color !== "black" && color !== "white") color = Math.random() < 0.5 ? "black" : "white";
    // keep finished AI games for an hour (so they can still be opened), then let them go
    for (const [key, old] of [...this.aiGames])
      if (old.phase === "finished" && now() - (old.finishedAt ?? now()) > 3600) this.aiGames.delete(key);
    this.aiSeq += 1;
    const gid = `ai${Math.trunc(now()) % 100000}${this.aiSeq}`;
    const a = new AIGame(this.aiOwner(), gid, size, level, color, m.time ?? "10m");
    try { await a.start(); } catch (e) { await a.close(); throw e; }   // don't leave a half-open session behind
    this.aiGames.set(gid, a);
    await this.hub.broadcast({ ev: "game", server: this.name, game: this.normAi(a) });
    await this.refreshOverview();
    return { game_id: gid };
  }

  // ---------- actions ----------
  async act(op: string, m: Json): Promise<Json> {
    const gid = m.game_id;
    if (typeof gid === "string" && gid.startsWith("ai")) return this.actAi(op, gid, m);
    if (typeof gid === "string" && gid[0] === "r" && /^\d+$/.test(gid.slice(1))) return this.actHuman(op, gid, m);
    if (typeof gid === "string" && this.lobbies.has(gid[0]) && /^\d+$/.test(gid.slice(1)))
      return this.lobbies.get(gid[0])!.act(op, { ...m, game_id: pyInt(gid.slice(1)) });
    if (op === "games") { await this.refreshOverview(); return this.overview; }
    if (op === "seeks") { await this.play.ensure(); return this.play.seeks(); }
    if (op === "decline_invite") {           // the invitation card's Decline (a request to us)
      const cid = String(m.challenge_id || "");
      if (cid.startsWith("req:")) await this.play.answer(cid.slice(4), false);
      else if (cid.startsWith("set:")) await this.play.answerOffer(cid.slice(4), false);   // the settings card's Decline
      return null;
    }
    if (op === "accept_seek" || op === "cancel_seek") {
      await this.play.ensure();
      const cid = String(m.challenge_id || "");
      if (op === "cancel_seek") {
        if (cid.startsWith("req:")) await this.play.answer(cid.slice(4), false);
        else if (cid.startsWith("set:")) await this.play.answerOffer(cid.slice(4), false);
        else {
          this.play.outgoing.delete(cid.startsWith("out:") ? cid.slice(4) : cid);
          await this.hub.broadcast(this.seeksMsg());
        }
        return null;
      }
      if (cid.startsWith("req:")) { await this.play.answer(cid.slice(4), true); return { status: "accepted" }; }
      if (cid.startsWith("set:")) { await this.play.answerOffer(cid.slice(4), true); return { status: "accepted" }; }
      const settings = { size: pyInt(m.size, 19), time: m.time ?? "live", color: m.color ?? "automatic", ranked: Boolean(m.ranked) };
      await this.play.challenge(cid, settings);
      return { status: "sent" };
    }
    if (op === "find") { await this.play.ensure(); return this.play.find(String(m.uid || "")); }
    if (op === "presence") {
      await this.play.ensure();
      const out: Json = {};
      for (const n of (Array.isArray(m.names) ? m.names : []).map((x: unknown) => String(x).trim()).filter(Boolean).slice(0, 20)) {
        try { const r = await this.play.find(n); out[n] = { online: Boolean(r?.nick), rank: r?.nick ? r.rank : undefined }; }
        catch { out[n] = { online: null }; }
      }
      return out;
    }
    if (op === "bots") return this.bots();
    if (op === "challenge_bot") return this.challengeAi(m);
    if (!this.connected) throw new Error(this.error || "Tygem is not connected");
    if (op === "watchlist") return this.watchlist(m);
    if (op === "open") return this.open(pyInt(m.game_id));
    if (op === "close") {
      const room = pyInt(m.game_id);
      this.watching.delete(room);
      this.games.delete(room);
      try { await this.send(PK.UNJOIN_REQ, be([room, 2], [0, 1], [0, 1])); } catch { /* gone */ }
      return null;
    }
    throw new Error(`${op} isn't available on Tygem`);
  }

  /** One refresh in flight per lobby: a second caller shares it instead of restarting the half-built list. */
  freshList(): Promise<[Tygem, Json][]> {
    if (!this.listTask) this.listTask = this.doFreshList().finally(() => { this.listTask = null; });
    return this.listTask;
  }

  private async doFreshList(): Promise<[Tygem, Json][]> {
    if (!this.connected) return [];
    this.listWait = new Deferred<boolean>();
    this.acc = null;
    await this.send(PK.GAMES_REQ);
    const t0 = now();
    while (now() - t0 < 8 && !this.listWait.done) {
      await sleep(200);
      const a = this.acc;
      if (a && now() - (a.t ?? t0) > 1.2) break;    // no more chunks coming
    }
    return this.list.map((g) => [this as Tygem, g]);
  }

  async watchlist(m: Json): Promise<Json> {
    let got: Json[];
    if (this.wlCache && now() - this.wlCache[0] < 15 && pyInt(m.from, 0) > 0) got = this.wlCache[1];   // paging
    else {
      got = await Promise.all([this.freshList(), ...[...this.lobbies.values()].map((l) => l.freshList())].map((p) => p.catch((e) => e)));
      this.wlCache = [now(), got];
    }
    const size = String(m.size ?? "all");
    const rows: Json[] = [];
    for (const r of got) {
      if (!Array.isArray(r)) continue;
      for (const [src, g] of r) {
        const sz = `${g.board}x${g.board}`;
        if (size !== "all" && (size !== "other" ? sz !== size : [9, 13, 19].includes(g.board))) continue;
        if (tygemPrediction(g)) continue;                // (no game: a placeholder board)
        const row: Json = { id: src.gid(g.room), name: g.comment || null, size: sz,
                    black: { name: g.black_nick, rank: tygemRank(g.black_rank) }, white: { name: g.white_nick, rank: tygemRank(g.white_rank) },
                    moves: null, bot: false, ranked: true, handicap: 0,
                    stage: [src.roomLabel + " server", g.watchers ? `${g.watchers} watching` : ""].filter(Boolean).join(" · "),
                    _r: Math.max(g.black_rank, g.white_rank) };
        if (g.status === TYGEM_FINISHED) row.finished = true;   // (the list holds finished games too: marked, after the live)
        rows.push(row);
      }
    }
    rows.sort((a, b) => Number(Boolean(a.finished)) - Number(Boolean(b.finished)) || b._r - a._r);
    for (const r of rows) delete r._r;
    const start = pyInt(m.from, 0);
    return { total: rows.length, games: rows.slice(start, start + pyInt(m.limit, 50)) };
  }

  async open(room: number): Promise<Json> {
    const had = this.games.get(room);
    if (had && had.loaded) { this.watching.add(room); return this.norm(room); }
    let entry: Json, fut: Deferred<number>;
    const pending = this.joinWait.get(room);
    if (pending && !pending.done) { entry = this.games.get(room); fut = pending; }   // another open is joining: wait with it
    else {
      const info = this.list.find((g) => g.room === room) || {};
      if (tygemPrediction(info)) throw new Error(PREDICTION_ROOM);
      entry = { info, size: info.board || 19, moves: new Map(), loaded: false, phase: "play" };
      this.games.set(room, entry);
      fut = new Deferred<number>();
      this.joinWait.set(room, fut);
      await this.send(PK.JOIN_REQ, cat(be([room, 2], [0, 1], [0, 1]), new Uint8Array(12)));
    }
    const dropMine = () => { if (this.games.get(room) === entry) this.games.delete(room); };   // never another open's board
    let bok: number;
    try { bok = await withTimeout(fut.promise, 10000, "timeout"); }
    catch (e) {
      dropMine();
      if (errText(e) === "timeout") throw new Error("Tygem didn't answer the request to watch that game");
      throw e;
    }
    if (bok !== 1) { dropMine(); throw new Error("Tygem: " + (JOIN_ERRORS[bok] ?? `couldn't open that game (code ${bok})`)); }
    await sleep(this.loadWaitMs);            // the game so far streams in as move packets
    const g = this.games.get(room);
    if (!g) throw new Error("the game closed");
    // a result-prediction room (its notice says so), or a room that sent no game at all: say so, don't show a board
    // that never moves (round 32: a placeholder stayed at move 48 for 20 minutes; another opened with no moves)
    const leave = async (why: string) => {
      dropMine(); this.watching.delete(room);
      try { await this.send(PK.UNJOIN_REQ, be([room, 2], [0, 1], [0, 1])); } catch { /* gone */ }
      throw new Error(why);
    };
    if (g.prediction) await leave(PREDICTION_ROOM);
    if (!g.moves.size && !g.match && g.phase === "play") await leave(NOTHING_SENT);
    // the list says it's over but no result came: finished all the same (not "being played" for ever)
    if (g.phase === "play" && g.info?.status === TYGEM_FINISHED) { g.phase = "finished"; g.outcome = g.outcome || ""; }
    g.loaded = true;
    this.watching.add(room);
    return this.norm(room);
  }
}

/** Another Tygem room server, only for watching its games (guest session, no playing). */
export class TygemLobby extends Tygem {
  constructor(hub: Hub, tag: string, server: number, label: string) {
    super(hub);
    this.server = server; this.tag = tag; this.roomLabel = label;
  }
}
