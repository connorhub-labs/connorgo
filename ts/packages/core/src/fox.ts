/**
 * Fox Weiqi (foxwq), experimental: watching live games, AI games and automatch. Port of fox.py (see its docstring
 * for the protocol). HTTP login to newframe.foxwq.com, then a binary gateway (FGW) over TCP: frames of
 * u16 len | i16 msgtype | u8 flag | raw | adler32, with protobuf heads and payloads.
 *
 * Capture 2026-12-04: the official Fox Android app V6.9.8's own outgoing gateway traffic during one game (game
 * 31000-43-4-1796401489, ~7.5 min, the app let its clock run out). FGW head field 1 = message id, 7 = server type,
 * 8 = server id. GameKey = {1: 31000, 2: 43, 3: 4, 4: 1796401489} (the game id's four parts; the last is a Unix time).
 *   - msg 200 -> the game server (31000/43), every ~0.67 s for the whole game (602 times):
 *       {1: client time in ms (1796401490307), 2: 1, 3: GameKey}. Fox's msg 200 every 20 s to us is the other side.
 *   - msg 5 -> 20001 (FGW heartbeat), 79 times.
 *   - msg 305 -> server type 20045, every 5 s: {1: GameKey}.     - msg 3 -> server type 30042, every 5 s: {1: GameKey}.
 *   - msg 110 -> the game server, every ~10 s: {1: GameKey}.
 *   - msg 103 -> 30022/5 (the chat server), every ~6-7 s: {1: counter}, +1 each time.
 *   - moves: msg 201 -> the game server {1: x, 2: y, 3: colour (2 = White), 4: {1: 1}}.
 *   - at its time-out the app sent nothing special ("my time ran out" doesn't exist); Fox's result 402 had field 4 = 2.
 *     Gobana's own time losses that day (it sent moves only, and msg 200 every 20 s with microseconds) got 402 field
 *     4 = 7, shown in the Fox app as a loss by disconnection. So 402 reason 2 = time, 7 = disconnection; Gobana now
 *     sends 200 every second (ms), 305/3 every 5 s and 110 every 10 s while a game of its is in play (gameBeat).
 */
import type { Adapter, Hub } from "./hub";
import { Liveness } from "./live";
import type { SocketConn } from "./platform";
import { HttpSession, parseJson } from "./session";
import { adler32, b64decode, ByteReader, cat, fBytes, fInt, md5, pb, pbList, pd, pn, readable, s64, txt, type PbVal } from "./bytes";
import { resultCode, toSnapshot } from "./sgf";
import { Deferred, errText, isObj, pyInt, same, Signal, sleep, withTimeout, type Json } from "./util";

export const FOX_HTTP = "https://newframe.foxwq.com";
const CLIENT_VERSION = "6.9.9";
const CLIENT_TYPE = 64;            // Android
const FGW_MSG = 26200;
const SVR_FGW = 20001, SVR_BCAST_MGR = 30016, SVR_GAME_MGR = 30006, SVR_AI = 30058;
const SVR_ONLINE = 30048, SVR_CHAT_MGR = 30021, SVR_CHAT = 30022;
/** server types the official app keeps alive during a game (msg 305 / msg 3, each {1: game key}); names are ours */
const SVR_GAME_STATE = 20045, SVR_GAME_PRESENCE = 30042;
/** What a live game against a person supports (AI games: none of these). */
const CHAT_ERRORS: Record<number, string> = {
  120103: "Fox doesn't let this account chat here", 120104: "Fox has muted this account's chat",
  120105: "Too many messages — wait a moment", 120106: "Fox won't send the same message twice in a row",
  120107: "That message is too long for Fox" };
// Fox takes undo requests only on your own turn: it takes back your last move and the reply to it
// and draw offers only on your turn too
export const FOX_CAPS = { undo: true, undo_my_turn: true, chat: true, draw: true, draw_my_turn: true, count: true, rematch: true };
const GAME_OPS = new Set([107, 108, 203, 206, 213, 402, 403, 405]);
// requests between the players (undo, draw, counting, rematch) and notices about the opponent
const REQUEST_MSGS = new Set([109, 207, 209, 212, 301, 303, 304, 306, 313, 315, 318, 503, 504, 505, 506, 507, 508, 512]);
const ROOM_KEY_FIELD: Record<number, number> = { 109: 3, 303: 10, 306: 3, 503: 4, 504: 2, 505: 2, 506: 1, 507: 2, 508: 2, 512: 1 };
const FOX_ERRORS: Record<number, string> = {
  109006: "it isn't your turn", 109009: "it's too early in the game", 109010: "you've used up your undos",
  109011: "two undos in a row aren't allowed", 109013: "you've used up your draw offers", 109020: "you asked to count too recently",
  109023: "you offered a draw too recently", 109025: "you've asked to count too many times", 109029: "you've used up your draw offers",
  109035: "that move can't be taken back", 109050: "the game is over", 109022: "your opponent is offline" };
const foxErr = (what: string, code: number) => `Fox wouldn't ${what}: ${FOX_ERRORS[code] ?? `code ${code}`}`;
// automatch "fields" (Chinese rules): (size, Gobana time preset) -> field id
const FIELDS: Record<string, number> = {
  "19,blitz": 108, "19,live_fast": 108, "19,live": 100, "19,correspondence": 101,
  "13,blitz": 104, "13,live_fast": 104, "13,live": 123, "13,correspondence": 123,
  "9,blitz": 103, "9,live_fast": 103, "9,live": 103, "9,correspondence": 103 };
const FIELD_TEXT: Record<number, string> = { 100: "19×19 · 5 min + 3×30s", 101: "19×19 · 20 min + 3×60s", 108: "19×19 · 1 min + 3×20s",
  103: "9×9 · 1 min + 3×20s", 104: "13×13 · 1 min + 3×20s", 123: "13×13 · 15 min + 3×30s" };
const AI_MAX: Record<number, number> = { 19: 26, 13: 20, 9: 18 };

export function frame(msgtype: number, raw: Uint8Array, flag = 0): Uint8Array {
  const head = new Uint8Array(3);
  new DataView(head.buffer).setInt16(0, msgtype);
  head[2] = flag;
  let body = cat(head, raw);
  const sum = new Uint8Array(4);
  new DataView(sum.buffer).setUint32(0, adler32(body));
  body = cat(body, sum);
  if (body.length > 0x7ffe) {
    const h = new Uint8Array(8);
    const dv = new DataView(h.buffer);
    dv.setInt16(0, 0x7fff); dv.setInt16(2, 11); dv.setInt32(4, body.length);
    return cat(h, body);
  }
  const h = new Uint8Array(2);
  new DataView(h.buffer).setInt16(0, body.length);
  return cat(h, body);
}

export function foxRank(grade: number | null | undefined): string {
  if (grade === null || grade === undefined) return "";
  if (grade >= 0 && grade < 18) return `${18 - grade}k`;
  if (grade >= 18 && grade <= 35) return `${grade - 17}d`;
  if (grade >= 100 && grade <= 117) return `${grade - 99}p`;
  return "";
}

/**
 * Fox's public game records (no sign-in), as Fox's own H5 pages and open SGF downloaders use them
 * (Drooxi/fox-go-api, SakuraGoH/FoxSgfsDownload):
 *   GET YHWQFetchChessList?srcuid=0&dstuid=<uid>&type=1&lastcode=0 -> {result: 0, chesslist: [{chessid, blackuid,
 *       blacknick, blackenname, blackdan, whiteuid, whitenick, …, winner (2 = White: checked against a record's RE),
 *       movenum, boardsize, starttime/endtime "YYYY-MM-DD HH:MM:SS" (China time), …}]}, newest first
 *   GET YHWQFetchChess?chessid=<id> -> {result: 0, chess: SGF (KM in hundredths of a stone under Chinese rules)}
 * chessid is a 19-digit number, past what a JS number holds, so it's read as text.
 */
export const FOX_H5 = "https://h5.foxwq.com/yehuDiamond/chessbook_local";
export function foxJson(text: string): Json {
  return parseJson(text.replace(/"chessid"\s*:\s*(\d+)/g, '"chessid":"$1"')) as Json;
}

/** QueryUserInfoPanel + the record list -> the shared player card. */
export function foxPlayerInfo(d: Json, list: Json[]): Json {
  const num = (v: unknown, dflt: number) => { const n = Number(v); return v !== null && v !== "" && Number.isFinite(n) ? Math.trunc(n) : dflt; };
  const uid = String(d.uid ?? "");
  const out: Json = { name: String(d.username || d.englishname || ""), id: uid, rank: foxRank(num(d.dan, -1)),
                      wins: num(d.totalwin, 0), losses: num(d.totallost, 0), draws: num(d.totalequal, 0) };
  if (typeof d.signature === "string" && d.signature.trim()) out.about = d.signature.trim();
  out.recent = list.filter(isObj).slice(0, 20).map((g: Json) => {
    const black = String(g.blackuid) === uid;
    const side = black ? "white" : "black";
    const winner = num(g.winner, 0), won = winner === 1 ? "B" : winner === 2 ? "W" : "";   // other values: not known
    const color = black ? "B" : "W";
    const out: Json = { opponent: String(g[`${side}nick`] || g[`${side}enname`] || ""), opponent_rank: foxRank(num(g[`${side}dan`], -1)),
                        color, result: won ? (won === color ? "won" : "lost") : "", utc: false, game_id: String(g.chessid ?? ""),
                        size: num(g.boardsize, 19) };
    if (typeof g.endtime === "string" && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(g.endtime)) out.ended = g.endtime;
    return out;
  });
  return out;
}

/** Fox's SGF -> komi in points: KM[375] under Chinese rules is 3.75 stones = 7.5 points. */
export function foxSgfKomi(km: number | null, rules: string): number | null {
  if (km === null || km < 50) return km;
  return km / 100 * (/chinese/i.test(rules) ? 2 : 1);
}

/** RoomKey bytes -> game id string. */
export function keyId(k: PbVal | undefined): string {
  const d = pd(k);
  return `${pn(d, 1)}-${pn(d, 2)}-${pn(d, 3)}-${pn(d, 4)}`;
}

/** a game id without a rematch number: the room key's four parts */
export const baseId = (gid: string) => String(gid).split("-").slice(0, 4).join("-");

export function idKey(gid: string): Uint8Array {
  const a = String(gid).split("-").map((x) => pyInt(x));
  return cat(fInt(1, a[0]), fInt(2, a[1]), fInt(3, a[2]), fInt(4, a[3]));
}

const now = () => Date.now() / 1000;
/** an invitation ended with Fox's "no" this long after it went out ran out (Fox gives about 30 s): no one says no that late */
const INVITE_LATE_S = 25;
const COLOR: Record<number, string> = { 1: "black", 2: "white" };
const opt = (m: Map<number, PbVal>, no: number): number | null => (m.has(no) ? pn(m, no) : null);
/** A player's name from a Fox user record: the first of these fields that is a real name. A label in angle brackets
 *  ("<Afox>" was shown as the winner instead of the player's name) is a placeholder, not a name. */
export function foxName(u: Map<number, PbVal>, fields: number[]): string {
  const names = fields.map((f) => txt(u.get(f)).trim()).filter(Boolean);
  return names.find((s) => !/^<.*>$/.test(s)) ?? names[0]?.replace(/^<(.*)>$/, "$1") ?? "";
}

export class Fox implements Adapter {
  readonly name = "fox";
  readonly label = "Fox";
  connected = false;
  user: Json = null;              // set only for a real (non-guest) account
  guest: Json = null;
  error: string | null = null;
  uid: number | null = null;
  conn: SocketConn | null = null;
  seq = 0;
  pending = new Map<string, Deferred<Uint8Array>[]>();   // "msg,server" -> waiting requests
  games = new Map<string, Json>();
  bsvr = new Map<string, [number, number]>();            // game id -> broadcast server (type, id)
  brief = new Map<string, Json>();                       // game id -> watch-list entry
  watching = new Set<string>();
  overview: Json[] = [];
  mine = new Map<string, [number, number]>();            // my game id -> its game server (type, id)
  syn = new Map<string, number>();
  seeking: string | null = null;
  loginInfo: Json = {};
  kicked = false;
  /** Stepped aside: the account signed in on another device. */
  elsewhere = false;
  dev = "";
  /** per game: chat lines, the open undo request and the open draw offer */
  extra = new Map<string, { chat: Json[]; undo: Json | null; draw: Json | null; drawBy?: number; count: Json | null; rematch?: Json | null }>();
  /** finished games of mine: game id -> game server, for a rematch */
  ended = new Map<string, [number, number]>();
  /** invitations to us: session id -> details */
  invites = new Map<string, Json>();
  /** my game id -> its chat server (type, id) */
  chatSvr = new Map<string, [number, number]>();
  /** who our open invitation went to */
  invitee: string | null = null;
  inviteAt = 0;
  private kick = new Signal();
  private stopped = false;

  constructor(private hub: Hub) {}

  status(): Json {
    const st: Json = { label: this.label, connected: this.connected, user: this.user, error: this.error, signed_in: Boolean(this.user) };
    if (this.connected && !this.user)
      st.note = this.error ? this.error + " — watching as guest" : "watching as guest — save a Fox login to play";
    if (this.elsewhere) st.elsewhere = true;
    return st;
  }

  async takeBack() { this.elsewhere = false; await this.relogin(); }

  async deviceId(): Promise<string> {
    if (this.dev) return this.dev;
    let name = this.hub.platform.deviceName;
    if (!name) {
      name = (await this.hub.platform.storage.get("fox-device.txt")) ?? "";
      if (!name) { name = crypto.randomUUID(); await this.hub.platform.storage.set("fox-device.txt", name); }
    }
    this.dev = md5("connorgo-" + name);      // "connorgo-": from before the rename to Gobana, so Fox doesn't see a new device
    return this.dev;
  }

  async start() { this.stopped = false; await this.deviceId(); void this.run(); }
  async stop() { this.stopped = true; this.conn?.close(); this.kick.set(); }

  async relogin() {
    this.user = null;
    this.conn?.close();
    this.kick.set();
  }

  // ---------- HTTP login ----------
  async httpLogin(session: HttpSession): Promise<Json> {
    const base = { client_type: CLIENT_TYPE, client_version: CLIENT_VERSION, device_id_md5: this.dev, channel_id: "0" };
    const cred = await this.hub.loginFor(this.name);
    this.error = null;
    if (cred) {
      const r = await session.request("POST", FOX_HTTP + "/cgi/LoginByPassword", { json: { ...base, user_identifier: cred[0], password: md5(cred[1]) } });
      const d = parseJson(r.text) as Json;
      if (!isObj(d)) throw new Error("Fox sent something unexpected");
      if (d.result === 0) {
        this.user = { id: pyInt(d.uid), username: d.username || cred[0] };
        return d;
      }
      this.error = `Fox login failed (${d.result === 111228 ? "wrong username or password" : (d.result ?? "None")})`;
      this.hub.platform.log.warn(this.error);
    }
    this.user = null;
    const r = await session.request("POST", FOX_HTTP + "/cgi/LoginByAccessToken", { json: { ...base, account_type: 3,
      access_token: md5("foxwq" + this.dev), openid: this.dev, language: 1, area_code: "US" } });
    const d = parseJson(r.text) as Json;
    if (!isObj(d) || d.result !== 0) throw new Error(`Fox guest login failed: ${isObj(d) ? d.result ?? "None" : "?"}`);
    this.guest = d.username ?? null;
    return d;
  }

  // ---------- gateway ----------
  fgwPacket(msgId: number, serverType: number, payload: Uint8Array, serverId?: number): Uint8Array {
    this.seq += 1;
    const head = cat(fInt(1, msgId), fInt(2, this.seq), fInt(3, this.uid ?? 0), fInt(5, CLIENT_TYPE), fInt(7, serverType),
                     serverId !== undefined && serverId !== null ? fInt(8, serverId) : new Uint8Array(),
                     fBytes(14, CLIENT_VERSION), fBytes(16, this.dev), fInt(17, 0), fInt(20, 1), fBytes(21, "US"));
    const hl = new Uint8Array(2);
    new DataView(hl.buffer).setUint16(0, head.length);
    return frame(FGW_MSG, cat(hl, head, payload));
  }

  async send(msgId: number, serverType: number, payload: Uint8Array = new Uint8Array(), serverId?: number) {
    if (!this.conn) throw new Error("Fox is not connected");
    this.conn.write(this.fgwPacket(msgId, serverType, payload, serverId));
  }

  async request(msgId: number, serverType: number, payload: Uint8Array = new Uint8Array(), serverId?: number, timeoutMs = 12000,
                reconnect = true): Promise<Uint8Array> {
    const key = `${msgId},${serverType}`;
    const fut = new Deferred<Uint8Array>();
    if (!this.pending.has(key)) this.pending.set(key, []);
    this.pending.get(key)!.push(fut);
    const drop = () => { const l = this.pending.get(key) || []; if (l.includes(fut)) l.splice(l.indexOf(fut), 1); };
    try {
      await this.send(msgId, serverType, payload, serverId);
    } catch (e) {
      drop();                         // nothing went out, so no reply will come for this slot
      throw e;
    }
    try {
      return await withTimeout(fut.promise, timeoutMs, "timeout");
    } catch (e) {
      if (errText(e) !== "timeout") throw e;
      drop();
      if (!reconnect) throw new Error("Fox didn't answer");
      // its reply may still come and would be taken as the answer to the next request of this kind: reconnect
      this.hub.platform.log.warn(`Fox didn't answer message ${msgId}: reconnecting`);
      this.conn?.close();
      throw new Error("Fox didn't answer");
    }
  }

  async readFrame(r: ByteReader): Promise<[number, Uint8Array]> {
    let ln = new DataView((await r.readExactly(2)).buffer).getInt16(0);
    if (ln === 0x7fff) {
      await r.readExactly(2);
      ln = new DataView((await r.readExactly(4)).buffer).getInt32(0);
    }
    const body = await r.readExactly(ln);
    const mt = new DataView(body.buffer, body.byteOffset).getInt16(0);
    return [mt, body.slice(3, body.length - 4)];
  }

  private splitFgw(raw: Uint8Array): [Map<number, PbVal>, Uint8Array] {
    const hl = new DataView(raw.buffer, raw.byteOffset).getUint16(0);
    return [pd(raw.slice(2, 2 + hl)), raw.slice(2 + hl)];
  }

  async run() {
    let backoff = 5;
    while (!this.stopped) {
      let beat: ReturnType<typeof setInterval> | null = null, gbeat: ReturnType<typeof setInterval> | null = null;
      let pulse: Liveness | null = null;
      try {
        const d = await this.httpLogin(new HttpSession(this.hub.platform.http, { "User-Agent": "UnityPlayer" }));
        const uid = pyInt(d.uid);
        if (this.uid !== null && this.uid !== uid) {
          // a different account: the previous one's games, sync state and search aren't ours
          for (const gid of this.mine.keys()) { this.watching.delete(gid); this.games.delete(gid); }
          this.mine.clear(); this.syn.clear();
          this.overview = []; this.seeking = null;
        }
        this.uid = uid;
        // keep the account fields of the login reply (never the tokens) for the Profile tab
        this.loginInfo = Object.fromEntries(Object.entries(d).filter(([k]) =>
          !["token", "passw", "secret", "key", "sign", "ticket", "fgw"].some((x) => k.toLowerCase().includes(x))));
        const reader = new ByteReader();
        const conn = await this.hub.platform.sockets.connect(d.fgw_ip, pyInt(d.fgw_port), { timeoutMs: 15000 });
        this.conn = conn;
        conn.onData((b) => reader.push(b));
        conn.onClose((why) => reader.close(why));
        conn.write(this.fgwPacket(1, SVR_FGW, cat(fBytes(1, b64decode(d.token)), fInt(2, 1))));
        const [, raw] = await withTimeout(this.readFrame(reader), 15000, "Fox gateway didn't answer");
        const resp = pd(this.splitFgw(raw)[1]);
        if (pn(resp, 1) !== 0) throw new Error(`Fox gateway refused the login (${pn(resp, 1)})`);
        this.connected = true;
        backoff = 5;
        this.hub.platform.log.info(`Fox connected as ${(this.user || {}).username || this.guest} (uid ${this.uid})`);
        await this.hub.broadcast(this.hub.status());
        for (const gid of [...this.watching]) if (!this.mine.has(gid)) void this.enter(gid).catch(() => {});
        // our games from before the drop: this is a new session, so enter their rooms again and read the record
        // (moves played while we were away, or whose push went to the old session, would be missing otherwise)
        for (const gid of [...this.mine.keys()]) void this.rejoin(gid).catch(() => {});
        if (this.user) {
          // the online-state server: without this sign-in Fox treats the account as offline and invitations never arrive
          void this.send(1, SVR_ONLINE, fBytes(1, fBytes(1, ""))).catch(() => {});
          void this.gameMgrLogin();
        }
        let n = 0;
        beat = setInterval(() => void this.heartbeat(++n).catch(() => {}), 20000);
        let g = 0;
        gbeat = setInterval(() => void this.gameBeat(++g).catch(() => {}), 1000);
        // while a game of ours is in play Fox answers our in-game keepalive (110 every 10 s): 30 s with nothing at all
        // means a dead connection (a short network drop leaves it "open"), so close it and reconnect (which rejoins)
        pulse = new Liveness({ quietMs: this.deadMs, deadMs: this.deadMs, when: () => this.livePlay(),
          dead: () => { this.hub.platform.log.warn(`Fox: nothing for ${this.deadMs / 1000} s during our game — reconnecting`); this.deadAt = Date.now(); conn?.close(); } });
        pulse.start();
        for (;;) {
          const [mt, fr] = await this.readFrame(reader);
          pulse.seen();
          if (mt !== FGW_MSG) continue;
          const [head, payload] = this.splitFgw(fr);
          try { await this.onMessage(opt(head, 1), opt(head, 7), payload); }
          catch (e) { this.hub.platform.log.error(`Fox message ${opt(head, 1)}/${opt(head, 7)}`, e); }
        }
      } catch (e) {
        const msg = errText(e);
        if (/connection closed|ECONN|EPIPE|socket|closed/i.test(msg)) this.hub.platform.log.warn(`Fox connection lost: ${msg}`);
        else { this.hub.platform.log.warn(`Fox: ${msg}`); this.error = msg.slice(0, 200); }
      } finally {
        if (beat) clearInterval(beat);
        if (gbeat) clearInterval(gbeat);
        pulse?.stop();
      }
      this.connected = false;
      this.conn?.close();
      this.conn = null;
      for (const l of this.pending.values()) for (const f of l) f.reject(new Error("Fox disconnected"));
      this.pending.clear();
      await this.hub.broadcast(this.hub.status());
      if (this.stopped) break;
      this.kick.clear();
      if (this.kicked) {
        // another device (or the Fox app) took the account: wait until this one is used again, not a timer
        this.kicked = false;
        this.elsewhere = true;
        await this.hub.broadcast(this.hub.status());
        while (!this.stopped && !(await this.kick.wait(3600000))) { /* keep waiting */ }
        this.elsewhere = false;
        backoff = 3;
        continue;
      }
      if (this.deadAt && Date.now() - this.deadAt < 5000) { this.deadAt = 0; backoff = 3; continue; }   // found dead: straight back
      // with a game of ours in play, never wait long between tries (its clock runs; Fox gives about a minute to come back)
      if (!(await this.kick.wait(backoff * 1000))) backoff = Math.min(backoff * 2, this.livePlay() ? 10 : 300);
    }
  }

  /** the time with nothing from Fox during our game after which the connection counts as dead (see live.ts) */
  deadMs = 30000;
  private deadAt = 0;
  /** A game of ours against a person in play (Fox answers our in-game keepalive then). */
  livePlay(): boolean {
    for (const gid of this.mine.keys()) { const g = this.games.get(gid); if (g && g.phase === "play" && !g.ai) return true; }
    return false;
  }

  async heartbeat(n: number) {
    await this.send(5, SVR_FGW, fInt(1, Date.now()));
    const bySvr = new Map<string, string[]>();
    for (const gid of this.watching) {
      const s = this.bsvr.get(gid);
      if (s && !this.mine.has(gid)) { const k = s.join(","); if (!bySvr.has(k)) bySvr.set(k, []); bySvr.get(k)!.push(gid); }
    }
    for (const [k, gids] of bySvr) {
      const [st, sid] = k.split(",").map(Number);
      await this.send(107, st, cat(fInt(1, n), ...gids.map((g) => fBytes(2, idKey(g)))), sid);
    }
    if (this.user) await this.send(100010, SVR_GAME_MGR, fInt(1, BigInt(Date.now()) * 1000n));
    if (this.user && n % 3 === 0) await this.send(2, SVR_ONLINE, fBytes(1, fBytes(1, "")));   // "still online", once a minute
    for (const [gid, [st, sid]] of this.chatSvr) await this.send(103, st, fBytes(2, idKey(gid)), sid);
    // (my games in play: gameBeat, every second)
  }

  /** The in-game keepalive, as the official Fox app sends it (capture 2026-12-04, see the top of this file): msg 200
   *  to the game server every second (the app: every 0.67 s), 305 to 20045 and 3 to 30042 every 5 s, 110 to the game
   *  server every 10 s. Without it Fox scored Gobana's time losses as losses by disconnection (402 reason 7).
   *  Only for my games in play: it stops when the game ends or its room is left. */
  async gameBeat(n: number) {
    for (const [gid, [st, sid]] of this.mine) {
      if (this.games.get(gid)?.phase !== "play") continue;
      const key = idKey(gid);
      await this.send(200, st, cat(fInt(1, Date.now()), fInt(2, 1), fBytes(3, key)), sid);   // client time in ms
      if (this.games.get(gid)?.ai) continue;
      if (n % 5 === 0) { await this.send(305, SVR_GAME_STATE, fBytes(1, key)); await this.send(3, SVR_GAME_PRESENCE, fBytes(1, key)); }
      if (n % 10 === 0) await this.send(110, st, fBytes(1, key), sid);
    }
  }

  /** A game id is its room key (st-sid-room-ts); a rematch in the same room gets "-2", "-3"… after it (idKey reads only
   *  the first four parts). This finds the newest game of ours for a room key from a message. */
  gameFor(id: string): string {
    if (!id) return id;
    let found: string | undefined;
    for (const g of this.games.keys()) if (g === id || baseId(g) === id) found = g;
    return found ?? id;
  }

  private mineByBase(base: string): string | undefined {
    for (const g of this.mine.keys()) if (baseId(g) === base) return g;
    return undefined;
  }

  private mineBySvr(svr: number | null): string | undefined {
    for (const [g, s] of this.mine) if (s[0] === svr) return g;
    return undefined;
  }

  async onMessage(msgId: number | null, svr: number | null, payload: Uint8Array) {
    if (msgId !== null && [201, 204, 323].includes(msgId) && ![SVR_FGW, SVR_GAME_MGR, SVR_BCAST_MGR, SVR_AI].includes(svr!)) {
      const gid = this.mineBySvr(svr);
      if (gid) {
        this.hub.gamelog.raw(this.name, gid, "in", { msg: msgId, svr, fields: readable(payload) });
        const d = pd(payload);
        if ((msgId === 201 || msgId === 204) && pn(d, 1) !== 0)
          await this.hub.broadcast({ ev: "gameerror", server: this.name, game_id: gid,
                                     error: `Fox rejected that (${msgId === 201 ? "move" : "pass"}, code ${pn(d, 1)})` });
      }
    }
    const lst = this.pending.get(`${msgId},${svr}`);
    if (lst && lst.length) { lst.shift()!.resolve(payload); return; }
    if (msgId === 100 && svr === SVR_FGW) {   // kicked out: the account signed in somewhere else
      this.kicked = true;
      this.error = "In use on another device (Fox allows one sign-in at a time)";
      this.conn?.close();
      return;
    }
    if (svr === SVR_CHAT && msgId === 105) { await this.onChat(payload); return; }
    if (msgId === 100143 && svr === SVR_GAME_MGR) { await this.onInvite(payload); return; }
    if (msgId === 100138 && svr === SVR_GAME_MGR) {   // how our invitation ended (a yes arrives as the room notice 100140)
      const code = pn(pd(payload), 1), who = this.invitee || "Your opponent";
      for (const [u, s] of this.sentInvites) if (s.name === this.invitee) this.sentInvites.delete(u);   // that one is over
      this.invitee = null;
      // Fox ends an unanswered invitation with the same code as a "no" (seen after about 37 s, the Fox app's box still
      // open): one that late ran out
      const late = now() - this.inviteAt >= INVITE_LATE_S;
      if (code !== 0)
        await this.hub.broadcast({ ev: "notice", server: this.name, text: code === 108081 ? (late ? `No answer in time — ${who} didn't answer your invitation` : `${who} declined your invitation`)
                                                                                         : `Your invitation to ${who} ended (Fox code ${code})` });
      return;
    }
    if (msgId !== null && REQUEST_MSGS.has(msgId) && ![SVR_FGW, SVR_GAME_MGR, SVR_BCAST_MGR, SVR_AI].includes(svr!)) {
      // room key in the message where it has one (a finished game is no longer "mine"), else the game on that server
      const rk = ROOM_KEY_FIELD[msgId];
      let gid = rk ? (pd(payload).has(rk) ? this.gameFor(keyId(pd(payload).get(rk))) : undefined) : undefined;
      if (!gid || !this.games.has(gid)) gid = this.mineBySvr(svr);
      if (gid && this.games.has(gid)) {
        this.hub.gamelog.raw(this.name, gid, "in", { msg: msgId, svr, fields: readable(payload) });
        await this.onRequestMsg(gid, msgId, pd(payload));
      }
      return;
    }
    if (msgId === 107 && !this.mineBySvr(svr)) {    // a game starting in a room we're in, not via the game manager: a rematch
      const d = pd(payload);
      const users = pbList(payload, 9);
      // The room key's last two parts: fields 6/7 come from our own capture of a rematch; openfoxwq's MatchStartEvent
      // (play.pbjson.dart) names 14/13 as room_id_3/room_id_4 instead and calls 6/7 "unknown_field_6"/"unix_ts". Only a
      // finished game of ours can match, so trying both can't open the wrong game.
      // TODO(capture): a Fox PC-client capture of one rematch (505 -> 506 -> 507 -> 105 -> 107 in the same room): the
      // 107's fields 6, 7, 13 and 14 next to the finished game's room key (from 100140 fields 2/3/4/7), to drop the guess.
      const candidates = [[6, 7], [14, 13]].filter(([a, b]) => d.has(a) && d.has(b))
        .map(([a, b]) => `${pn(d, 11)}-${pn(d, 12)}-${pn(d, a)}-${pn(d, b)}`);
      const endedFor = (c: string) => { let f: string | undefined; for (const e of this.ended.keys()) if (baseId(e) === c) f = e; return f; };
      const old = candidates.map(endedFor).find(Boolean);
      if (users.some((u) => opt(pd(u), 1) === this.uid) && d.has(11) && old) {
        // A rematch reuses the room, so its room key is the finished game's. It's a new game all the same: it gets its
        // own id (the room key and a rematch number), and the finished game stays as it ended.
        const base = baseId(old);
        let n = 2;
        while (this.games.has(`${base}-${n}`) || this.ended.has(`${base}-${n}`)) n++;
        const gid = `${base}-${n}`;
        if (!this.mineByBase(base)) {
          this.ended.delete(old);
          this.chatSvr.delete(old);
          this.hub.gamelog.writeActions({ server: this.name, op: "fox_rematch_start", game_id: gid, after: old });
          await this.startMyGame(gid, pn(d, 11), pn(d, 12), { users, size: pn(pd(d.get(1)), 1, 19) });
          // this message is the game-start record itself: komi, handicap, clocks and colours come from it (with the
          // players given, startMyGame doesn't read the record, so komi stayed unknown on one side)
          if (this.games.has(gid)) {
            await this.applyOp(gid, new Map<number, PbVal>([[2, 107], [3, payload]]));
            await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
          }
          await this.hub.broadcast({ ev: "notice", server: this.name, text: "The rematch has started — it's on Home" });
        }
      }
    }
    if (msgId !== null && GAME_OPS.has(msgId)) {   // pushes from the game server of one of my games
      const gid = this.mineBySvr(svr);
      if (gid) this.hub.gamelog.raw(this.name, gid, "in", { msg: msgId, svr, fields: readable(payload) });
      if (gid && this.games.has(gid)) {
        const d = pd(payload);
        if (msgId === 203 && d.has(5)) this.syn.set(gid, pn(pd(d.get(5)), 1, this.syn.get(gid) ?? 0));
        if (msgId === 206 && d.has(2)) this.syn.set(gid, pn(pd(d.get(2)), 1, this.syn.get(gid) ?? 0));
        if (msgId === 213 && d.has(4)) this.syn.set(gid, pn(pd(d.get(4)), 1, this.syn.get(gid) ?? 0));   // the undo counts as a step too
        await this.applyOp(gid, new Map<number, PbVal>([[2, msgId], [3, payload]]), true);
        if (msgId === 402 || msgId === 403 || msgId === 405) {
          const was = this.mine.get(gid);
          if (was) this.ended.set(gid, was);
          this.mine.delete(gid);
          this.chatSvr.delete(gid);
          const x = this.extra.get(gid);
          if (x) { x.undo = null; x.draw = null; x.count = null; }
        }
        await this.pushOverview();
      }
      return;
    }
    if (msgId === 200 && svr !== SVR_FGW) {
      const gid = this.mineBySvr(svr);
      const d = pd(payload);
      if (gid) this.hub.gamelog.raw(this.name, gid, "in", { msg: 200, svr, fields: readable(payload) });
      if (gid && d.has(3)) {
        const step = pn(pd(d.get(3)), 1, this.syn.get(gid) ?? 0);
        // the game is further on than what we've seen: a move didn't reach us. Read the record again.
        if (step > (this.syn.get(gid) ?? 0) && this.games.get(gid)?.phase === "play") void this.resync(gid, 30000).catch(() => {});
        this.syn.set(gid, step);
      }
      return;
    }
    if (msgId !== null && ([100132, 100135, 100140, 100141].includes(msgId) || (msgId > 100000 && msgId !== 100010 && svr === SVR_GAME_MGR)))
      this.hub.gamelog.writeActions({ server: this.name, op: "fox_push", msg: msgId, svr, fields: readable(payload) });
    if (msgId === 100135) {                    // automatch found someone: accept
      const d = pd(payload);
      await this.send(100136, SVR_GAME_MGR, cat(fInt(1, pn(d, 1)), fInt(2, 1), fInt(3, pn(d, 8))));
      return;
    }
    if (msgId === 100140) {                    // entering a game room
      const d = pd(payload);
      if (pn(d, 1) === 0 && pn(d, 2)) {
        const gid = `${pn(d, 2)}-${pn(d, 3)}-${pn(d, 4)}-${pn(d, 7)}`;
        this.seeking = null;
        await this.hub.broadcast(this.seeksMsg());
        await this.startMyGame(gid, pn(d, 2), pn(d, 3), { users: pbList(payload, 5) });
        await this.hub.broadcast({ ev: "notice", server: this.name, text: "Your Fox game has started — it's on Home" });
      }
      return;
    }
    if (msgId === 100132 || msgId === 100141) {   // automatch timed out / cancelled
      this.seeking = null;
      await this.hub.broadcast(this.seeksMsg());
      return;
    }
    if (msgId === 103) {                       // OperationNotify from a broadcast server
      const op = pd(pd(payload).get(1));
      const gid = this.gameFor(keyId(op.get(1)));    // (a rematch's room: its newest game, never the finished one)
      if (this.games.has(gid) && !this.mine.has(gid) && !this.ended.has(gid)) await this.applyOp(gid, op, true);   // my games: from the game server
      return;
    }
    // anything else from one of my games' servers (e.g. what Fox sends when a clock runs out, or a request type we
    // don't know yet): into the game's log, so a live test shows it
    // (110: the answer to gameBeat's 110 every 10 s, not worth a log line)
    if (msgId !== null && msgId !== 107 && msgId !== 110 && svr !== null && ![SVR_FGW, SVR_GAME_MGR, SVR_BCAST_MGR, SVR_AI, SVR_ONLINE, SVR_CHAT_MGR, SVR_CHAT].includes(svr)) {
      let gid = this.mineBySvr(svr);
      if (!gid) for (const [g, s] of this.ended) if (s[0] === svr) gid = g;
      if (gid) this.hub.gamelog.raw(this.name, gid, "in", { msg: msgId, svr, unhandled: true, fields: readable(payload) });
    }
  }

  // ---------- game state ----------
  newState(gid: string): Json {
    const b = this.brief.get(gid) || {};
    return { size: b.width ?? 19, moves: [], players: { black: b.black || {}, white: b.white || {} },
             komi: null, handicap: 0, initial: { black: [], white: [] }, clock: {}, phase: "play",
             winner: null, outcome: "", title: b.title ?? "", period_time: 0, main_time: 0, periods: 0,
             last_move: now(), to_move_uid: null, uids: new Map<number, string>() };
  }

  setClock(g: Json, cd: PbVal | undefined) {
    const c = pd(cd);
    const col = g.uids.get(opt(c, 5));
    if (!col) return;
    const pt = pn(c, 4) || g.period_time;          // 0 = the byo-yomi period was reset to full after a move
    // field 6 = the time bank once main time is gone (in Fox blitz ONE bank that doesn't reset between moves, never more
    // than one period: 30 -> 24 -> 21, captured in a "10m + 3×30s" game). In real byo-yomi it's the byo-yomi time left,
    // more than one period at first (3 × 30 = 90): from then on it's shown as periods ("0:30 ×3", as the Fox app does),
    // not as a 90 s bank (live test: "1:30 left" where Fox showed 0:30 ×3)
    if ((g.periods ?? 0) > 1 && (g.period_time ?? 0) > 0 && pn(c, 6) > g.period_time) g.byo6 = true;
    const byo = Boolean(g.byo6);
    let periods = pn(c, 3);
    if (byo && !periods && pn(c, 6)) periods = Math.max(1, Math.round(pn(c, 6) / g.period_time));
    g.clock[col] = { main: pn(c, 2), periods, period_time: pt, bank: byo ? null : opt(c, 6) };
    if (!byo && pn(c, 6)) g.bank_max = Math.max(g.bank_max ?? 0, pn(c, 6));
    g.last_move = now();
  }

  async applyOp(gid: string, op: Map<number, PbVal>, live = false) {
    const g = this.games.get(gid);
    const t = opt(op, 2), data = pb(op, 3);
    if (t === 107) {                           // game start: rules, players, setup stones
      const d = pd(data);
      const rule = pd(d.get(1));
      g.size = rule.has(1) ? pn(rule, 1) : g.size;
      g.handicap = pn(rule, 3);
      // Chinese rules (9 = 1, Fox's default) count in stones: komi 375 = 3.75 stones = 7.5 points
      g.chinese = pn(rule, 9, 1) !== 2;
      if (rule.has(4)) g.komi = pn(rule, 4) / 100 * (g.chinese ? 2 : 1);
      g.main_time = pn(rule, 6); g.period_time = pn(rule, 7); g.periods = pn(rule, 8);
      for (const ub of pbList(data, 9)) {
        const u = pd(ub);
        const col = COLOR[pn(u, 6, -1)];
        if (col) {
          g.players[col] = { id: opt(u, 1), name: foxName(u, [3, 19]), rank: foxRank(opt(u, 4)) };
          g.uids.set(opt(u, 1), col);
          g.clock[col] = { main: u.has(7) ? pn(u, 7) : g.main_time, periods: u.has(8) ? pn(u, 8) : g.periods,
                           period_time: u.has(9) ? pn(u, 9) : g.period_time };
        }
      }
      for (const smb of pbList(data, 18)) {
        const sm = pd(smb);
        if (pn(sm, 1) === 3) g.initial[pn(sm, 4) === 1 ? "black" : "white"].push([opt(sm, 2), opt(sm, 3)]);   // E_HANDICAP
      }
    } else if (t === 203) {                    // a move
      const d = pd(data);
      if (pn(d, 6) && !g.uids.has(pn(d, 6)) && (pn(d, 3) === 1 || pn(d, 3) === 2)) g.uids.set(pn(d, 6), pn(d, 3) === 1 ? "black" : "white");
      g.moves.push([pn(d, 1), pn(d, 2)]);
      if (d.has(4)) this.setClock(g, d.get(4));
      g.last_move = now();
      if (live) {
        await this.hub.broadcast({ ev: "move", server: this.name, game_id: gid, x: pn(d, 1), y: pn(d, 2) });
        await this.hub.broadcast({ ev: "clock", server: this.name, game_id: gid, clock: this.clock(gid) });
        // whose move it is in my games changed: Home (and the "your move" notification) hear it (gobana-reports#31)
        if (this.mine.has(gid)) await this.pushOverview();
      }
    } else if (t === 206) {                    // pass
      const d = pd(data);
      g.moves.push([-1, -1]);
      if (d.has(1)) this.setClock(g, d.get(1));
      if (live) await this.hub.broadcast({ ev: "move", server: this.name, game_id: gid, x: -1, y: -1 });
      if (live && this.mine.has(gid)) await this.pushOverview();
    } else if (t === 213) {                    // undo
      const d = pd(data);
      // step = how many moves come off (a game against a person: 2, your move and the reply to it)
      const step = opt(d, 2);
      g.moves.splice(Math.max(0, g.moves.length - (step !== null && step > 0 ? step : 1)));
      if (live) await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
    } else if (t === 108) {                    // clock update
      this.setClock(g, data);
      if (live) await this.hub.broadcast({ ev: "clock", server: this.name, game_id: gid, clock: this.clock(gid) });
    } else if (t === 402 || t === 403 || t === 405) {   // game over
      const d = pd(data);
      g.phase = "finished";
      g.winner = COLOR[pn(d, 2, -1)] ?? null;
      const pts = s64(d.get(3));               // -1 (sent as 2^64-1) = no score, e.g. a resignation
      const reason = opt(d, 4);
      if (pts && pts > 0) g.outcome = pts > 50 ? `${Number((pts / 100 * (g.chinese === false ? 1 : 2)).toPrecision(6))} points` : `${pts} points`;
      // 2 = a loss on time (the official app's own time-out, capture 2026-12-04); 7 = Fox scored it as a loss by
      // disconnection (what Gobana's time-outs got while it didn't keep the game alive the way the app does)
      else if (reason !== null) g.outcome = ({ 1: "resignation", 2: "time", 3: "resignation", 7: "by disconnection (Fox)" } as Json)[reason] ?? "";
      if (reason === 4) { g.winner = null; g.outcome = "draw (agreed)"; }
      if (reason === 8) { g.winner = null; g.outcome = "no result (Fox voids very short games)"; }
      if (live) await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
    }
  }

  clock(gid: string): Json {
    const g = this.games.get(gid);
    let toMove: string | null = null;
    if (g.phase === "play") {
      const n = g.moves.length;
      const firstWhite = g.initial.black.length > 0 && g.handicap > 1;
      toMove = firstWhite ? (n % 2 === 0 ? "white" : "black") : (n % 2 === 0 ? "black" : "white");
    }
    const out: Json = { to_move: toMove, elapsed: Math.max(0, now() - g.last_move), last_move: toMove ? 1 : null, paused: false };
    for (const col of ["black", "white"]) {
      const c = g.clock[col] || { main: g.main_time, periods: g.periods, period_time: g.period_time };
      if (c.bank !== undefined && c.bank !== null) {
        // the real rule: main time, then one non-resetting bank (counts down after main runs out)
        out[col] = (c.main ?? 0) > 0 ? { main: c.main, periods: 1, period_time: c.bank, bank: true }
                                     : { main: c.bank, periods: 0, period_time: 0, bank: true };
      } else {
        out[col] = { main: c.main ?? 0, periods: c.periods ?? 0, period_time: c.period_time ?? 0 };
      }
    }
    return out;
  }

  norm(gid: string): Json {
    const g = this.games.get(gid);
    let tc = "";
    if (g.main_time || g.period_time) {
      tc = `${Math.floor(g.main_time / 60)}m` + (g.period_time ? ` + ${g.periods}×${g.period_time}s` : "");
      if (g.bank_max) tc = `${Math.floor(g.main_time / 60)}m + one ${g.bank_max}s bank (doesn't reset)`;
    }
    const p = (col: string) => { const x = g.players[col] || {}; return { id: x.id ?? null, name: x.name || "?", rank: x.rank ?? "" }; };
    const first = g.initial.black.length && g.handicap > 1 ? "white" : "black";
    return {
      server: this.name, id: gid, name: g.title || null, width: g.size, height: g.size,
      black: p("black"), white: p("white"), initial: g.initial, initial_player: first,
      handicap: g.handicap, free_handicap: false, komi: g.komi, rules: "",
      moves: [...g.moves], phase: g.phase, removed: [], outcome: resultCode(g.winner, g.outcome),   // "W+Resign", "B+6.5"…
      winner: g.winner, clock: this.clock(gid), speed: "live", time: tc,
      me: this.mine.has(gid) || g.mine ? (g.uids.get(this.uid) ?? null) : null,
      caps: (this.mine.has(gid) || g.mine || this.ended.has(gid)) && !g.ai ? FOX_CAPS : {},
      chat: this.extra.get(gid)?.chat ?? [], undo: this.extra.get(gid)?.undo ?? null, draw: this.extra.get(gid)?.draw ?? null,
      count: this.extra.get(gid)?.count ?? null,
      url: "https://www.foxwq.com/", can_mark: false,
    };
  }

  // ---------- my games ----------
  async gameMgrLogin() {
    let raw: Uint8Array;
    try { raw = await this.request(100008, SVR_GAME_MGR, fInt(2, 1)); }
    catch (e) { this.hub.platform.log.info(`Fox game manager login: ${errText(e)}`); return; }
    const lock = pd(pd(raw).get(2));
    const st = opt(lock, 2), sid = opt(lock, 3), room = opt(lock, 4);
    if (pn(lock, 1, 1) === 0 && st && st < 2 ** 32 && room !== null && room < 2 ** 32) {
      const gid = `${st}-${sid}-${room}-${pn(lock, 7)}`;
      if (!this.mineByBase(gid)) {                 // (a rematch going on in that room is already ours, under its own id)
        this.hub.platform.log.info(`Fox: resuming game ${gid}`);
        await this.startMyGame(gid, st, sid ?? 0);
      }
    }
  }

  async startMyGame(gid: string, st: number, sid: number, o: { users?: PbVal[]; ai?: number; color?: string; size?: number } = {}) {
    this.mine.set(gid, [st, sid]);
    if (!this.syn.has(gid)) this.syn.set(gid, 0);
    this.watching.add(gid);
    const g = this.games.get(gid) || this.newState(gid);
    g.mine = true;
    if (o.size) g.size = o.size;
    if (o.ai !== undefined) g.ai = true;
    for (const ub of o.users || []) {
      const u = pd(ub);
      const col = COLOR[pn(u, 6, -1)];
      if (col) {
        g.players[col] = { id: opt(u, 1), name: foxName(u, [3, 19]), rank: foxRank(opt(u, 4)) };
        g.uids.set(opt(u, 1), col);
        // a game with this player has begun: our invitation to them is over (and no new one goes out while it lasts)
        const was = this.sentInvites.get(Number(opt(u, 1)));
        if (was) { this.sentInvites.delete(Number(opt(u, 1))); if (this.invitee === was.name) this.invitee = null; }
      }
    }
    if (o.ai !== undefined && o.color) {
      const other = o.color === "black" ? "white" : "black";
      g.players[o.color] = { id: this.uid, name: (this.user || {}).username ?? "me", rank: "" };
      g.players[other] = { id: null, name: `Fox AI ${foxRank(o.ai)}`, rank: foxRank(o.ai) };
      g.uids.set(this.uid, o.color);
    }
    this.games.set(gid, g);
    try { await this.send(200, st, cat(fInt(1, Date.now()), fInt(2, 1), fBytes(3, idKey(gid))), sid); } catch { /* reconnect will */ }
    await this.pushOverview();
    await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
    // an automatch room: the match message has no board size or colours, so read the game-start record (107)
    if (o.ai === undefined && !g.moves.length && !g.uids.size) void this.fetchSetup(gid);
    if (o.ai === undefined) void this.joinChat(gid);
  }

  /** Back after a dropped connection: enter the game's room again (new session), its chat too, and read the record. */
  async rejoin(gid: string) {
    const s = this.mine.get(gid);
    if (!s) return;
    this.hub.gamelog.raw(this.name, gid, "out", { msg: "rejoin after reconnect" });
    this.chatSvr.delete(gid);
    try { await this.send(200, s[0], cat(fInt(1, Date.now()), fInt(2, 1), fBytes(3, idKey(gid))), s[1]); } catch { /* the next try will */ }
    if (this.games.get(gid)?.ai) return;
    await this.resync(gid, 0);
    void this.joinChat(gid);
  }

  private resynced = new Map<string, number>();
  /** Read a game's whole record again and show it if it differs from ours (at most once per minGapMs). */
  /** How long a move of ours may go unconfirmed (0: don't wait; old tests) */
  moveWaitMs = 10000;

  /** Wait for Fox to show our move (or pass) back: the game gets the move, or ends. A move Fox never takes (live test:
   *  a game started from a stale invitation — Fox still had Black to move) fails here instead of waiting forever, and
   *  the game is read again from Fox so the board is Fox's. */
  async confirmMove(gid: string, before: number) {
    if (!this.moveWaitMs) return;
    const until = Date.now() + this.moveWaitMs;
    for (;;) {
      const g = this.games.get(gid);
      if (!g || g.moves.length > before || g.phase !== "play") return;
      if (Date.now() >= until) break;
      await sleep(Math.min(100, this.moveWaitMs));
    }
    this.hub.platform.log.warn(`Fox didn't confirm our move in ${gid} within ${this.moveWaitMs / 1000} s: reading the game again`);
    void this.resync(gid, 0).catch((e) => this.hub.platform.log.info(`Fox resync ${gid}: ${errText(e)}`));
    throw new Error("Fox didn't take the move — try again");
  }

  async resync(gid: string, minGapMs: number) {
    const t = Date.now();
    if (t - (this.resynced.get(gid) ?? 0) < minGapMs) return;
    this.resynced.set(gid, t);
    this.bsvr.delete(gid);            // its broadcast server may be another one now
    await this.fetchSetup(gid, true);
  }

  // ---------- requests inside a game: undo, draw ----------
  ex(gid: string) {
    let x = this.extra.get(gid);
    if (!x) { x = { chat: [], undo: null, draw: null, count: null }; this.extra.set(gid, x); }
    return x;
  }

  private who(gid: string, uid: number): { role: string | null; by: string | null } {
    const g = this.games.get(gid);
    const role = g?.uids.get(uid) ?? null;
    return { role, by: role ? (g.players[role] || {}).name ?? null : null };
  }

  /** the opponent in one of my games */
  private whoElse(gid: string): { role: string | null; by: string | null } {
    const g = this.games.get(gid);
    const role = g?.uids.get(this.uid) === "black" ? "white" : g?.uids.get(this.uid) === "white" ? "black" : null;
    return { role, by: role ? (g.players[role] || {}).name ?? null : null };
  }

  private uidOf(gid: string, role: string): number {
    for (const [u, c] of this.games.get(gid)?.uids ?? []) if (c === role) return u;
    return 0;
  }

  /** how long Fox gives the other player to answer a request (s), learned from their requests to us; these defaults
   *  are what the Fox app showed (its undo box closes after about 9 s) */
  limits = new Map<string, number>([["undo", 10], ["draw", 10], ["count", 10]]);
  /** `${gid}:${kind}` -> when our request went out / when Fox said a request ran out (109) */
  askedAt = new Map<string, number>();
  ranOut = new Map<string, number>();
  /** how long to wait after a "no" for Fox's "ran out" (109) that tells a timeout from a refusal */
  ranOutWaitMs = 800;

  /** Our request got a "no". Fox sends the same "no" when the other side lets it run out, then 109 with the reason:
   *  wait a moment for that, and also go by how long the request was open. */
  async saidNo(gid: string, kind: string, say: (late: boolean) => Promise<void>) {
    const k = `${gid}:${kind}`, at = this.askedAt.get(k);
    this.askedAt.delete(k);
    const t = now();
    await sleep(this.ranOutWaitMs);
    const r = this.ranOut.get(k);
    const late = (r !== undefined && now() - r < 5) || (at !== undefined && t - at >= (this.limits.get(kind) ?? 10) - 1.5);
    this.ranOut.delete(k);
    await say(late);
  }

  /** our counting request: sent at, until Fox shows it back (303) or refuses it (301) */
  countSent = new Map<string, number>();
  /** how long Fox may take to show our counting request back before we say it went nowhere */
  countEchoMs = 6000;

  countText(winner: string | null, n: number | null): string {
    if (!winner) return n === 0 ? "Fox's count: a draw" : "Fox's count is ready";
    const pts = n === null ? "" : ` by ${Number((n / 100).toPrecision(6))}`;
    return `Fox's count: ${winner === "black" ? "Black" : "White"} wins${pts}`;
  }

  async onRequestMsg(gid: string, msgId: number, d: Map<number, PbVal>) {
    const x = this.ex(gid);
    const undo = (u: Json, extra: Json = {}) => { x.undo = u; return this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: u, ...extra }); };
    const draw = (v: Json, extra: Json = {}) => { x.draw = v; return this.hub.broadcast({ ev: "draw", server: this.name, game_id: gid, draw: v, ...extra }); };
    const count = (v: Json, extra: Json = {}) => { x.count = v; return this.hub.broadcast({ ev: "count", server: this.name, game_id: gid, count: v, ...extra }); };
    const mine = this.games.get(gid)?.uids.get(this.uid) ?? null;
    if (msgId === 207) {                       // the answer to our undo request: refused outright?
      if (pn(d, 1) !== 0) {
        await undo(null);
        await this.hub.broadcast({ ev: "gameerror", server: this.name, game_id: gid, error: pn(d, 1) === 109006
          ? "Fox takes undo requests only on your own turn (it takes back your last move and your opponent's reply)"
          : foxErr("send the undo request", pn(d, 1)) });
      }
    } else if (msgId === 209) {                // the opponent asks for an undo
      if (opt(d, 2)) this.limits.set("undo", pn(d, 2));
      if (opt(d, 1) !== this.uid) await undo({ ...this.who(gid, pn(d, 1)), state: "asked", timeout: opt(d, 2) });
    } else if (msgId === 212) {                // the undo request was answered (213 does the takeback)
      const mine = x.undo && x.undo.role === this.games.get(gid).uids.get(this.uid);
      if (mine && !pn(d, 1)) {
        // a "no" is also what comes when the request's time ran out: say which
        x.undo = null;
        void this.saidNo(gid, "undo", async (late) => {
          await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null, ...(late ? { timed_out: true } : { declined: true }) });
          await this.hub.broadcast({ ev: "notice", server: this.name, text: late ? "No answer in time — your undo request ran out" : "Your opponent declined the undo" });
        });
      } else await undo(null, mine ? { accepted: true } : {});
    } else if (msgId === 313) {                // the answer to our draw offer
      if (pn(d, 1) !== 0) {
        await draw(null);
        await this.hub.broadcast({ ev: "gameerror", server: this.name, game_id: gid, error: pn(d, 1) === 109006
          ? "Fox takes draw offers only on your own turn" : foxErr("send the draw offer", pn(d, 1)) });
      }
    } else if (msgId === 315) {                // the opponent offers a draw
      if (opt(d, 2)) this.limits.set("draw", pn(d, 2));
      // An offer from the Fox app never showed when field 1 was our own id (it may name the one it's for, not the one
      // offering): only our own open offer coming back is ours; anything else is the opponent's.
      const ours = x.draw?.role === mine && x.draw?.state === "asked" && (opt(d, 1) === this.uid || !d.has(1));
      if (!ours) {
        const o = this.whoElse(gid);
        x.drawBy = opt(d, 1) !== null && opt(d, 1) !== this.uid ? pn(d, 1) : (o.role ? this.uidOf(gid, o.role) : 0);
        await draw({ ...o, state: "asked", timeout: opt(d, 2) });
      }
    } else if (msgId === 318) {                // the draw offer was answered (a yes ends the game with 402/403)
      if (!pn(d, 1) && x.draw?.role === mine && x.draw?.state === "asked") {
        x.draw = null;
        void this.saidNo(gid, "draw", async (late) => {
          await this.hub.broadcast({ ev: "draw", server: this.name, game_id: gid, draw: null, ...(late ? { timed_out: true } : { declined: true }) });
        });
      } else await draw(null, { declined: !pn(d, 1) });
    } else if (msgId === 301) {                // the answer to our counting request
      this.countSent.delete(gid);              // Fox answered it, whatever the answer
      if (pn(d, 1) !== 0) {
        await count(null);
        await this.hub.broadcast({ ev: "gameerror", server: this.name, game_id: gid, error: foxErr("start counting", pn(d, 1)) });
      }
    } else if (msgId === 304) {                // the answer to our yes/no
      if (pn(d, 1) !== 0) await this.hub.broadcast({ ev: "gameerror", server: this.name, game_id: gid, error: foxErr("take that answer", pn(d, 1)) });
    } else if (msgId === 303) {                // counting: type 1 = someone asks to count, type 2 = Fox's count to accept
      const type = pn(d, 2, 1);
      if (type === 1) {
        if (x.count?.role === mine && x.count?.state === "asked") { this.countSent.delete(gid); return; }   // our own request coming back
        if (opt(d, 7)) this.limits.set("count", pn(d, 7));
        await count({ ...this.whoElse(gid), state: "asked", timeout: opt(d, 7) });
      } else {
        const wc = opt(d, 8);
        const f = d.get(9);                    // a float: the margin in stones (Chinese) or points
        const stones = f instanceof Uint8Array && f.length === 4 ? new DataView(f.buffer, f.byteOffset, 4).getFloat32(0, true) : null;
        const g = this.games.get(gid);
        const n = stones === null ? null : Math.round(stones * (g.chinese === false ? 1 : 2) * 100);
        const winner = COLOR[wc ?? -1] ?? null;
        await count({ state: "result", winner, margin: n === null ? null : n / 100, text: this.countText(winner, n),
                      timeout: opt(d, 7), accepted: false });
      }
    } else if (msgId === 306) {                // someone answered a counting step
      if (!pn(d, 1)) {
        const ours = pn(d, 2, 1) === 1 && x.count?.role === mine && x.count?.state === "asked";
        this.countSent.delete(gid);
        if (ours) {
          x.count = null;
          void this.saidNo(gid, "count", async (late) => {
            await this.hub.broadcast({ ev: "count", server: this.name, game_id: gid, count: null, ...(late ? { timed_out: true } : { declined: true }) });
            await this.hub.broadcast({ ev: "notice", server: this.name, text: late ? "No answer in time — the request to count ran out; play goes on" : "The request to count was declined — play goes on" });
          });
          return;
        }
        await count(null, { declined: true });
        await this.hub.broadcast({ ev: "notice", server: this.name, text: pn(d, 2, 1) === 2 ? "Fox's count wasn't accepted — play goes on" : "The request to count was declined — play goes on" });
      } else if (pn(d, 2, 1) === 1 && x.count?.state === "asked") {
        await count({ state: "counting" });
      }
    } else if (msgId === 109) {                // the clock runs again: a request ended without agreement
      const why = pn(d, 1);
      // i18n: shown on the page as "<this> — play goes on"
      const what: Json = { 2: "The request to count timed out", 3: "The request to count was declined", 6: "Nobody accepted Fox's count in time",
                           7: "Fox's count wasn't accepted", 21: "The draw offer timed out", 25: "The undo request timed out" };
      // a request of ours that ran out: a "no" that came just before is that, not a refusal (see saidNo)
      const kind = ({ 2: "count", 21: "draw", 25: "undo" } as Json)[why];
      if (kind) this.ranOut.set(`${gid}:${kind}`, now());
      if (kind === "count") this.countSent.delete(gid);
      // only say so if the request was still open here (a "no" already said it)
      let open = false;
      if ([2, 3, 4, 5, 6, 7].includes(why) && x.count) { open = true; await count(null); }
      if ([20, 21, 22].includes(why) && x.draw) { open = true; await draw(null); }
      if ([23, 24, 25, 26].includes(why) && x.undo) { open = true; await undo(null); }
      if (open && what[why]) await this.hub.broadcast({ ev: "notice", server: this.name, text: `${what[why]} — play goes on` });
    } else if (msgId === 503) {
      if (opt(d, 1) !== this.uid)
        await this.hub.broadcast({ ev: "notice", server: this.name, text: `Your Fox opponent lost their connection — they have ${pn(d, 2)}s to come back` });
    } else if (msgId === 504) {
      if (opt(d, 1) !== this.uid) await this.hub.broadcast({ ev: "notice", server: this.name, text: "Your Fox opponent is back" });
    } else if (msgId === 505) {
      if (pn(d, 1) !== 0) await this.hub.broadcast({ ev: "gameerror", server: this.name, game_id: gid, error: foxErr("ask for a rematch", pn(d, 1)) });
    } else if (msgId === 506) {                // the opponent asks for a rematch: show it like an invitation
      const g = this.games.get(gid), opp = this.whoElse(gid);
      const cid = "rematch:" + gid;
      this.invites.set(cid, { rematch: gid, until: now() + 60 });
      await this.hub.broadcast({ ev: "invite", server: this.name, from: opp.by || "Your opponent", challenge_id: cid, direct: true,
                                 rematch_of: gid, text: `Rematch: ${g.size}×${g.size}, same settings` });
    } else if (msgId === 507 || msgId === 508) {   // 507: the answer to our yes/no; 508: the opponent's answer to ours
      if (msgId === 508 && !pn(d, 1)) { await this.hub.broadcast({ ev: "notice", server: this.name, text: "Your opponent declined the rematch" }); return; }
      if (msgId === 507 && pn(d, 1) !== 0) { await this.hub.broadcast({ ev: "gameerror", server: this.name, game_id: gid, error: foxErr("start the rematch", pn(d, 1)) }); return; }
      // a rematch is played in the same room: say we're ready
      const svr = this.ended.get(gid);
      if (svr) await this.send(105, svr[0], new Uint8Array(), svr[1]);
    } else if (msgId === 512) {
      this.invites.delete("rematch:" + gid);
      await this.hub.broadcast({ ev: "invite_gone", server: this.name, challenge_id: "rematch:" + gid });
      await this.hub.broadcast({ ev: "notice", server: this.name, text: "The rematch request was withdrawn" });
    }
  }

  // ---------- game chat (its own chat server per game room) ----------
  async joinChat(gid: string) {
    if (this.chatSvr.has(gid)) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const key = idKey(gid);
        const at = pd(pd(await this.request(100, SVR_CHAT_MGR, fBytes(1, key), undefined, 10000, false)).get(3));
        const st = pn(at, 1, SVR_CHAT), sid = pn(at, 2);
        const r = pd(await this.request(100, st, fBytes(1, key), sid, 10000, false));
        if (pn(r, 1) !== 0) throw new Error(`code ${pn(r, 1)}`);
        if (!this.mine.has(gid)) return;
        this.chatSvr.set(gid, [st, sid]);
        return;
      } catch (e) {
        this.hub.gamelog.raw(this.name, gid, "in", { msg: "chat join", error: errText(e).slice(0, 200) });
        await sleep(2000);
      }
    }
  }

  async onChat(payload: Uint8Array) {
    const d = pd(payload);
    const gid = this.gameFor(keyId(d.get(1)));
    if (!this.games.has(gid)) return;
    const c = pd(d.get(2));
    const uid = opt(c, 1);
    const line = { user: txt(c.get(5)) || txt(c.get(4)), text: txt(c.get(8)), mine: uid === this.uid, t: Date.now() };
    if (!line.text) return;
    const x = this.ex(gid);
    x.chat.push(line);
    if (x.chat.length > 200) x.chat.splice(0, x.chat.length - 200);
    await this.hub.broadcast({ ev: "chat", server: this.name, game_id: gid, line });
  }

  // ---------- invitations ----------
  ruleText(rule: Map<number, PbVal>): string {
    const size = pn(rule, 1, 19), main = pn(rule, 6), byo = pn(rule, 7), per = pn(rule, 8), hc = pn(rule, 3);
    return [`${size}×${size}`, `${Math.floor(main / 60)} min` + (byo ? ` + ${per}×${byo}s` : ""),
            hc > 1 ? `${hc} stones` : "", "friendly"].filter(Boolean).join(", ");
  }

  async onInvite(payload: Uint8Array) {
    const d = pd(payload);
    const sid = String(d.get(4) ?? "");
    if (!sid || this.invites.has(sid)) return;
    const neg = pd(d.get(5)), rule = pd(d.get(2));
    let from = txt(neg.get(1));
    for (const ub of pbList(payload, 6)) {
      const u = pd(pd(ub).get(2));
      if (opt(u, 1) === opt(d, 1)) from = txt(u.get(3)) || txt(u.get(2)) || from;
    }
    const timeout = pn(d, 3, 30);
    const inv = { from: from || "someone", uid: opt(d, 1), challenge_id: sid, direct: true,
                  text: this.ruleText(rule) + ` — answer within ${timeout}s`, until: now() + timeout };
    this.invites.set(sid, inv);
    const t: any = setTimeout(() => this.invites.delete(sid), timeout * 1000 + 5000);
    t?.unref?.();
    await this.hub.broadcast({ ev: "invite", server: this.name, from: inv.from, challenge_id: sid, direct: true, text: inv.text });
  }

  async answerInvite(sid: string, accept: boolean) {
    const inv = this.invites.get(sid);
    this.invites.delete(sid);
    if (!inv || inv.until < now()) throw new Error("That invitation isn't open any more");
    if (inv.rematch) {
      const svr = this.ended.get(inv.rematch);
      if (!svr) throw new Error("That invitation isn't open any more");
      await this.send(507, svr[0], cat(fInt(1, accept ? 1 : 0), fBytes(2, idKey(inv.rematch))), svr[1]);
      return;
    }
    const d = pd(await this.request(100144, SVR_GAME_MGR, cat(fInt(1, accept ? 1 : 0), fInt(2, BigInt(sid)))));
    if (accept && pn(d, 1) !== 0) throw new Error(`Fox wouldn't start that game (code ${pn(d, 1)}) — the invitation may have expired`);
  }

  async userByName(name: string): Promise<Json> {
    const s = new HttpSession(this.hub.platform.http, { "User-Agent": "UnityPlayer" });
    const r = await s.request("GET", `${FOX_HTTP}/cgi/QueryUserInfoPanel?srcuid=0&dstuid=0&username=${encodeURIComponent(name)}`, { timeoutMs: 15000 });
    const d = parseJson(r.text) as Json;
    if (!isObj(d) || d.result !== 0 || !pyInt(d.uid, 0)) throw new Error(`No Fox player called ${name}`);
    return d;
  }

  /** The shared player card: Fox's player panel and the public list of their recent games. */
  async playerInfo(m: Json): Promise<Json> {
    const name = String(m.name ?? "").trim();
    if (!name) throw new Error("Name the Fox player");
    const d = await this.userByName(name);
    let list: Json[] = [];
    if (!pyInt(d.hide_game_record, 0)) {
      try {
        const s = new HttpSession(this.hub.platform.http, { "User-Agent": "Mozilla/5.0" });
        const r = await s.request("GET", `${FOX_H5}/YHWQFetchChessList?srcuid=0&dstuid=${encodeURIComponent(String(d.uid))}&type=1&lastcode=0`, { timeoutMs: 15000 });
        const l = foxJson(r.text);
        if (isObj(l) && l.result === 0 && Array.isArray(l.chesslist)) list = l.chesslist;
      } catch (e) { this.hub.platform.log.info(`Fox game list: ${errText(e)}`); }
    }
    return foxPlayerInfo(d, list);
  }

  /** A finished game from Fox's public records (a player card's recent games), as a finished board. */
  async openRecord(chessid: string): Promise<Json> {
    const s = new HttpSession(this.hub.platform.http, { "User-Agent": "Mozilla/5.0" });
    const r = await s.request("GET", `${FOX_H5}/YHWQFetchChess?chessid=${chessid}`, { timeoutMs: 15000 });
    const d = foxJson(r.text);
    if (!isObj(d) || d.result !== 0 || typeof d.chess !== "string" || !d.chess) throw new Error("Fox doesn't have that game record");
    const g = toSnapshot(d.chess, this.name, chessid, this.user?.username ?? null, null);
    g.komi = foxSgfKomi(g.komi, String(g.rules || ""));
    return g;
  }

  /** Our invitations Fox may still hold open (uid -> when sent, the name): one per player at a time, none while a game
   *  with them is going on. Fox keeps an invitation alive on its side after Gobana stops waiting (round 24: stale
   *  invitations piled up in the Fox app; round 26: a second, different invitation reached the opponent minutes into a
   *  game), and there's no known message to withdraw one — so Gobana makes sure it never creates an extra one. */
  sentInvites = new Map<number, { at: number; name: string }>();
  private inviting = new Set<string>();
  static INVITE_OPEN_S = 60;

  /** The game with this player that's going on, if any. */
  private playingWith(uid: number): string | null {
    for (const gid of this.mine.keys()) {
      const g = this.games.get(gid);
      if (g && g.phase !== "finished" && [...(g.uids?.keys?.() ?? [])].some((k: Json) => Number(k) === uid)) return gid;
    }
    return null;
  }

  async invite(m: Json): Promise<Json> {
    const name = String(m.opponent).trim();
    const key = name.toLowerCase();
    // the same invitation twice at once (a double tap, a page that sent it again): only one goes to Fox
    if (this.inviting.has(key)) throw new Error(`Your invitation to ${name} is being sent`);
    this.inviting.add(key);
    try { return await this.inviteOnce(m, name); } finally { this.inviting.delete(key); }
  }

  private async inviteOnce(m: Json, name: string): Promise<Json> {
    const u = await this.userByName(name);
    const uid = pyInt(u.uid);
    if (uid === this.uid) throw new Error("That's you");
    if (this.playingWith(uid)) throw new Error(`You're already playing ${name} on Fox — finish that game first`);
    const open = this.sentInvites.get(uid);
    if (open && now() - open.at < Fox.INVITE_OPEN_S)
      throw new Error(`Your invitation to ${name} is still open — wait for their answer (about ${Math.ceil(Fox.INVITE_OPEN_S - (now() - open.at))} s)`);
    const size = [9, 13, 19].includes(pyInt(m.size, 19)) ? pyInt(m.size, 19) : 19;
    const main = Math.max(0, Math.min(7200, pyInt(m.main_time, 300)));
    const byo = Math.max(10, Math.min(120, pyInt(m.byo_time, 30)));
    const per = Math.max(1, Math.min(10, pyInt(m.byo_periods, 3)));
    const hc = Math.max(0, Math.min(9, pyInt(m.handicap, 0)));
    // Black: as chosen; otherwise in a handicap game the weaker player (higher Fox grade = stronger), else Fox picks (-1)
    const meWeaker = pyInt(this.loginInfo.dan, 0) <= pyInt(u.dan, 0);
    const black: number | bigint = m.color === "black" ? (this.uid ?? 0) : m.color === "white" ? uid
      : hc > 1 ? (meWeaker ? this.uid ?? 0 : uid) : (1n << 64n) - 1n;
    const rule = cat(fInt(1, size), fInt(2, 2), fInt(3, hc > 1 ? hc : 0), fInt(4, hc > 1 ? 0 : 375), fInt(5, black),
                     fInt(6, main), fInt(7, byo), fInt(8, per), fInt(9, 1), fInt(17, 0));
    const me = this.user || {};
    const neg = cat(fBytes(1, String(me.username ?? me.englishname ?? "")), fInt(2, this.uid ?? 0), fBytes(5, String(u.username || name)),
                    fInt(6, uid), fInt(9, 1), fInt(11, pyInt(this.loginInfo.dan, 0)), fInt(12, pyInt(u.dan, 0)));
    const raw = await this.request(100133, SVR_GAME_MGR, cat(fInt(1, uid), fBytes(2, rule), fBytes(3, neg), fBytes(4, "")));
    const d = pd(raw);
    this.hub.gamelog.writeActions({ server: this.name, op: "fox_invite", to: name, fields: readable(raw) });
    if (pn(d, 1) !== 0) throw new Error(`Fox wouldn't send the invitation (code ${pn(d, 1)}) — ${name} may be offline or in a game`);
    this.invitee = String(u.username || name);
    this.inviteAt = now();
    this.sentInvites.set(uid, { at: now(), name: this.invitee });
    return { session_id: String(d.get(2) ?? "") };
  }

  async fetchSetup(gid: string, quiet = false) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const [st, sid] = await this.lookupBsvr(gid);
        const raw = await this.request(100, st, fBytes(1, idKey(gid)), sid, 10000);
        const d = pd(raw);
        const det = pd(d.get(2));
        const ops = pbList(det.get(2), 2).map((o) => pd(o));
        this.hub.gamelog.raw(this.name, gid, "in", { msg: "setup", code: opt(d, 1), ops: ops.map((o) => opt(o, 2)) });
        try { await this.send(101, st, fBytes(1, idKey(gid)), sid); } catch { /* fine */ }
        const start = ops.filter((o) => opt(o, 2) === 107);
        if (start.length && this.games.has(gid)) {
          // the whole record so far: a game picked up again after a restart already has moves (the record is complete,
          // so it replaces whatever arrived live meanwhile)
          const g = this.games.get(gid);
          const before = JSON.stringify([g.moves, g.initial, g.phase]);
          g.moves = []; g.initial = { black: [], white: [] };
          for (const o of ops.sort((x, y) => pn(x, 4) - pn(y, 4))) {
            const t = opt(o, 2);
            if (t === null || ![107, 203, 206, 213].includes(t)) continue;
            await this.applyOp(gid, o);
            const od = pd(pb(o, 3));
            const synAt = t === 203 ? 5 : t === 206 ? 2 : t === 213 ? 4 : 0;
            if (synAt && od.has(synAt)) this.syn.set(gid, pn(pd(od.get(synAt)), 1, this.syn.get(gid) ?? 0));
          }
          // a check that finds nothing new leaves the page alone (redrawing would drop a point being chosen)
          if (quiet && JSON.stringify([g.moves, g.initial, g.phase]) === before) return;
          if (quiet) this.hub.gamelog.raw(this.name, gid, "in", { msg: "resync: the record had moves we were missing" });
          await this.pushOverview();
          await this.hub.broadcast({ ev: "game", server: this.name, game: this.norm(gid) });
          return;
        }
      } catch (e) {
        this.hub.gamelog.raw(this.name, gid, "in", { msg: "setup", error: errText(e).slice(0, 200) });
        this.bsvr.delete(gid);
      }
      await sleep(1500);
    }
  }

  /** Fox's own player panel: rank, win/loss totals, ranked vs friendly. */
  async profile(): Promise<Json> {
    const s = new HttpSession(this.hub.platform.http, { "User-Agent": "UnityPlayer" });
    const r = await s.request("GET", `${FOX_HTTP}/cgi/QueryUserInfoPanel?srcuid=0&dstuid=${this.uid}`, { timeoutMs: 15000 });
    const d = parseJson(r.text) as Json;
    if (!isObj(d) || d.result !== 0) throw new Error(`Fox player panel said ${isObj(d) ? d.result : "?"}`);
    const out: Json = { username: d.englishname || d.username, rank: foxRank(d.dan), wins: d.totalwin ?? 0, losses: d.totallost ?? 0,
                        extra: [], url: "https://www.foxwq.com/" };
    out.extra.push(["Ranked games", `${d.promotion_win ?? 0}–${d.promotion_lost ?? 0}`]);
    out.extra.push(["Friendly games", `${d.friendly_win ?? 0}–${d.friendly_lost ?? 0}`]);
    if (d.totalequal) out.extra.push(["Draws", String(d.totalequal)]);
    const recent = d.danrecentroundinfo || "";
    if (recent) out.extra.push(["Recent ranked results", [...String(recent)].map((c) => (c === "1" ? "W" : "L")).join(" ")]);
    if (d.registertime) {
      const t = new Date(pyInt(d.registertime) * 1000);
      out.extra.push(["Joined", `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][t.getMonth()]} ${t.getFullYear()}`]);
    }
    return out;
  }

  myOverview(): Json[] {
    const out: Json[] = [];
    for (const gid of this.mine.keys()) {
      const g = this.games.get(gid);
      if (!g || g.phase !== "play") continue;
      const n = this.norm(gid);
      const me = n.me || "black";
      const opp = n[me === "black" ? "white" : "black"];
      out.push({ server: this.name, id: gid, size: `${n.width}x${n.width}`, opponent: opp.name, opponent_rank: opp.rank,
                 color: me, my_turn: n.clock.to_move === me, phase: "play", speed: "live", moves: n.moves.length });
    }
    return out;
  }

  async pushOverview() {
    const ov = this.myOverview();
    if (!same(ov, this.overview)) {
      this.overview = ov;
      await this.hub.broadcast({ ev: "games", server: this.name, games: ov });
    }
  }

  seeksMsg(): Json {
    const out: Json[] = [];
    if (this.seeking)
      out.push({ id: "seek", user: "Searching for an opponent…", rank: "", size: this.seeking, width: null, ranked: true,
                 handicap: 0, rules: "", speed: "live", time: "automatch", mine: true, name: "" });
    return { ev: "seeks", server: this.name, seeks: out };
  }

  botsMsg(): Json {
    const bots: Json[] = [];
    for (let gr = 26; gr >= 0; gr--)
      bots.push({ id: gr, name: `Fox AI ${foxRank(gr)}`, rank: foxRank(gr), sizes: [9, 13, 19].filter((s) => gr <= AI_MAX[s]) });
    return { ev: "bots", server: this.name, bots };
  }

  needLogin() {
    if (!this.user) throw new Error("Save a Fox login first (Me → Manage logins)");
  }

  async lookupBsvr(gid: string): Promise<[number, number]> {
    const had = this.bsvr.get(gid);
    if (had) return had;
    const raw = await this.request(122, SVR_BCAST_MGR, fBytes(1, idKey(gid)));
    const infos = pbList(raw, 2).map((x) => pd(x));
    if (!infos.length) throw new Error("Fox doesn't know that game (it may have ended)");
    const v: [number, number] = [pn(infos[0], 1), pn(infos[0], 2)];
    this.bsvr.set(gid, v);
    return v;
  }

  async enter(gid: string): Promise<Json> {
    const [st, sid] = await this.lookupBsvr(gid);
    const raw = await this.request(100, st, fBytes(1, idKey(gid)), sid, 20000);
    const d = pd(raw);
    if (pn(d, 1) !== 0) throw new Error(`Fox wouldn't open that game (${pn(d, 1)})`);
    this.games.set(gid, this.newState(gid));
    const det = pd(d.get(2));
    const ops = pbList(det.get(2), 2).map((o) => pd(o)).sort((a, b) => pn(a, 4) - pn(b, 4));
    for (const o of ops) await this.applyOp(gid, o);
    return this.norm(gid);
  }

  // ---------- actions ----------
  async act(op: string, m: Json): Promise<Json> {
    const gid = String(m.game_id || "");
    // Fox's public web pages: no gateway needed
    if (op === "player_info") return this.playerInfo(m);
    if (/^\d{12,}$/.test(gid) && op === "open") return this.openRecord(gid);
    if (/^\d{12,}$/.test(gid) && op === "close") return null;
    if (!this.connected) throw new Error(this.error || "Fox is not connected");
    if (op === "watchlist") return this.watchlist(m);
    if (op === "open") {
      this.watching.add(gid);
      if (this.mine.has(gid) && this.games.has(gid)) {
        // opening it again also checks it against Fox's record (a move that never reached us shows up)
        if (!this.games.get(gid).ai && this.games.get(gid).phase === "play") void this.resync(gid, 5000).catch(() => {});
        return this.norm(gid);
      }
      return this.enter(gid);
    }
    if (op === "move" || op === "pass" || op === "resign") {
      this.needLogin();
      const svr = this.mine.get(gid);
      if (!svr) throw new Error("That isn't one of your Fox games");
      const [st, sid] = svr;
      const g = this.games.get(gid);
      const key = idKey(gid);
      this.hub.gamelog.raw(this.name, gid, "out", { op, x: m.x ?? null, y: m.y ?? null, syn: this.syn.get(gid) ?? 0,
        my_color: g.uids.get(this.uid) ?? null, moves: g.moves.length, svr: st, sid });
      const before = g.moves.length;
      if (op === "move") {
        const n = pyInt(g.size || 19), x = pyInt(m.x), y = pyInt(m.y);
        if (!(x >= 0 && x < n && y >= 0 && y < n)) throw new Error("That point isn't on the board");
        const col = g.uids.get(this.uid) === "black" ? 1 : 2;
        await this.send(201, st, cat(fInt(1, x), fInt(2, y), fInt(3, col), fBytes(4, fInt(1, this.syn.get(gid) ?? 0)), fBytes(6, key)), sid);
        await this.confirmMove(gid, before);
      } else if (op === "pass") {
        await this.send(204, st, cat(fBytes(1, fInt(1, this.syn.get(gid) ?? 0)), fBytes(2, key)), sid);
        await this.confirmMove(gid, before);
      } else if (g.ai) {
        await this.send(323, st, cat(fBytes(1, key), fInt(2, g.moves.length)), sid);
      } else {
        await this.send(311, st, cat(fInt(1, 0), fBytes(2, key)), sid);   // GiveUpRequest
      }
      return null;
    }
    if (op === "rematch") {
      this.needLogin();
      const svr = this.ended.get(gid);
      if (!svr) throw new Error("A rematch is only possible right after a Fox game you played");
      await this.send(505, svr[0], fBytes(1, idKey(gid)), svr[1]);
      return null;
    }
    if (["count_request", "count_accept", "count_decline"].includes(op)) {
      this.needLogin();
      const svr = this.mine.get(gid);
      const g = this.games.get(gid);
      if (!svr || !g || g.phase !== "play" || g.ai) throw new Error("That isn't one of your Fox games in progress");
      const x = this.ex(gid), key = idKey(gid);
      this.hub.gamelog.raw(this.name, gid, "out", { op, moves: g.moves.length, count: x.count });
      if (op === "count_request") {
        if (x.count) throw new Error(x.count.state === "asked" && x.count.role === g.uids.get(this.uid)
          ? "Your request to count is still open — wait for your opponent's answer" : "Counting is already under way");
        await this.send(301, svr[0], cat(fInt(1, 0), fBytes(2, key)), svr[1]);
        x.count = { role: g.uids.get(this.uid) ?? null, by: (g.players[g.uids.get(this.uid) ?? ""] || {}).name ?? null, state: "asked" };
        this.askedAt.set(`${gid}:count`, now());
        const sent = now();
        this.countSent.set(gid, sent);
        await this.hub.broadcast({ ev: "count", server: this.name, game_id: gid, count: x.count });
        // Fox answers the request (301) and shows it back to us (303). A second request soon after a refused one was
        // seen to go nowhere: with no answer at all, say so rather than leave it hanging.
        const t: any = setTimeout(() => {
          if (this.countSent.get(gid) !== sent) return;
          this.countSent.delete(gid);
          const y = this.extra.get(gid);
          if (!y?.count || y.count.state !== "asked") return;
          y.count = null;
          this.hub.gamelog.raw(this.name, gid, "in", { msg: "count request: no answer from Fox" });
          void this.hub.broadcast({ ev: "count", server: this.name, game_id: gid, count: null });
          void this.hub.broadcast({ ev: "gameerror", server: this.name, game_id: gid,
            error: "Fox didn't answer the request to count — it may not allow asking again so soon. Try again after a few more moves" });
        }, this.countEchoMs);
        t?.unref?.();
      } else {
        const c = x.count;
        if (!c || c.state === "counting" || (c.state === "asked" && c.role === g.uids.get(this.uid))) throw new Error("Nothing to answer");
        const type = c.state === "result" ? 2 : 1, yes = op === "count_accept";
        await this.send(304, svr[0], cat(fInt(1, yes ? 1 : 0), fInt(2, type), fBytes(3, key)), svr[1]);
        x.count = yes ? (type === 2 ? { ...c, accepted: true } : { state: "counting" }) : null;
        await this.hub.broadcast({ ev: "count", server: this.name, game_id: gid, count: x.count });
      }
      return null;
    }
    if (["undo_request", "undo_accept", "undo_decline", "draw_offer", "draw_accept", "draw_decline", "chat"].includes(op)) {
      this.needLogin();
      const svr = this.mine.get(gid);
      const g = this.games.get(gid);
      if (!svr || !g || g.phase !== "play") throw new Error("That isn't one of your Fox games in progress");
      if (g.ai && op !== "chat") throw new Error("Fox's AI games don't take undo or draw requests");
      const [st, sid] = svr;
      const key = idKey(gid), x = this.ex(gid), mine = g.uids.get(this.uid) ?? null;
      const me = { role: mine, by: (g.players[mine ?? ""] || {}).name ?? null };
      this.hub.gamelog.raw(this.name, gid, "out", { op, moves: g.moves.length, syn: this.syn.get(gid) ?? 0 });
      if (op === "undo_request") {
        if (!g.moves.length) throw new Error("There's no move to take back yet");
        if (x.undo) throw new Error("There's already an undo request open");
        await this.send(207, st, cat(fBytes(1, fInt(1, this.syn.get(gid) ?? 0)), fBytes(2, key)), sid);
        x.undo = { ...me, state: "asked" };
        this.askedAt.set(`${gid}:undo`, now());
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: x.undo });
      } else if (op === "undo_accept" || op === "undo_decline") {
        if (!x.undo || x.undo.role === mine) throw new Error("No undo request to answer");
        await this.send(210, st, cat(fInt(1, op === "undo_accept" ? 1 : 0), fBytes(2, key)), sid);
        x.undo = null;
        await this.hub.broadcast({ ev: "undo", server: this.name, game_id: gid, undo: null });
      } else if (op === "draw_offer") {
        if (x.draw) throw new Error("There's already a draw offer open");
        await this.send(313, st, cat(fInt(1, 0), fBytes(2, key)), sid);
        x.draw = { ...me, state: "asked" };
        this.askedAt.set(`${gid}:draw`, now());
        await this.hub.broadcast({ ev: "draw", server: this.name, game_id: gid, draw: x.draw });
      } else if (op === "draw_accept" || op === "draw_decline") {
        if (!x.draw || x.draw.role === mine) throw new Error("No draw offer to answer");
        await this.send(316, st, cat(fInt(1, op === "draw_accept" ? 1 : 0), fBytes(2, key), fInt(3, x.drawBy ?? 0)), sid);
        x.draw = null;
        await this.hub.broadcast({ ev: "draw", server: this.name, game_id: gid, draw: null });
      } else {
        const text = String(m.text ?? "").trim().slice(0, 200);
        if (!text) throw new Error("Nothing to send");
        if (!this.chatSvr.has(gid)) await this.joinChat(gid);
        const cs = this.chatSvr.get(gid);
        if (!cs) throw new Error("Fox's game chat isn't reachable right now");
        const u = this.user || {}, nm = String(u.username ?? u.englishname ?? "");
        const info = cat(fInt(1, this.uid ?? 0), fInt(2, 1), fInt(3, 1), fBytes(4, nm), fBytes(5, nm), fInt(6, pyInt(this.loginInfo.dan, 0)),
                         fInt(7, 1), fBytes(8, text), fInt(9, 0));
        const r = pd(await this.request(104, cs[0], cat(fBytes(1, key), fBytes(2, info)), cs[1], 10000, false));
        if (pn(r, 1) !== 0) throw new Error(CHAT_ERRORS[pn(r, 1)] ?? `Fox didn't take that message (code ${pn(r, 1)})`);
      }
      return null;
    }
    if (op === "accept_seek" && m.challenge_id && this.invites.has(String(m.challenge_id))) {
      this.needLogin();
      await this.answerInvite(String(m.challenge_id), true);
      return null;                       // the game arrives as a room notice (100140) and opens on Home
    }
    if (op === "decline_invite") {
      const cid = String(m.challenge_id ?? "");
      if (this.invites.has(cid)) await this.answerInvite(cid, false).catch(() => {});
      return null;
    }
    if (op === "close") {
      // keep following my own games; and stay in a finished game's room: leaving it greys out the Fox app's rematch
      // button (suspected from a live test: the room is kept while a rematch is possible)
      if (this.mine.has(gid) || this.ended.has(gid)) return null;
      this.watching.delete(gid);
      const b = this.bsvr.get(gid);
      if (b) { try { await this.send(101, b[0], fBytes(1, idKey(gid)), b[1]); } catch { /* gone */ } }
      this.games.delete(gid);
      return null;
    }
    if (op === "games") return this.myOverview();
    if (op === "seeks") return this.seeksMsg().seeks;
    if (op === "bots") return this.botsMsg().bots;
    if (op === "challenge_bot") {
      this.needLogin();
      const grade = pyInt(m.bot_id, 0), size = pyInt(m.size, 19);
      if (grade > (AI_MAX[size] ?? 26)) throw new Error(`Fox's AI only goes up to ${foxRank(AI_MAX[size])} on ${size}×${size}`);
      let color = m.color;
      if (color !== "black" && color !== "white") color = Math.trunc(now()) % 2 ? "black" : "white";
      const body = cat(fInt(1, this.uid ?? 0), fInt(2, grade), fInt(3, size), fInt(4, color === "black" ? 1 : 2),
                       fInt(5, 0), fInt(6, 1), fInt(8, 1), fBytes(9, "US"), fBytes(10, "0"));
      const d = pd(await this.request(2, SVR_AI, body, undefined, 20000));
      if (pn(d, 1) !== 0 || !d.has(2))
        throw new Error(`Fox wouldn't start an AI game (${d.has(1) ? pn(d, 1) : "None"}) — the free AI games may be used up for today`);
      const ng = keyId(d.get(2));
      const k = pd(d.get(2));
      await this.startMyGame(ng, pn(k, 1), pn(k, 2), { ai: grade, color, size });
      return { game_id: ng };
    }
    if (op === "create_seek" && String(m.opponent ?? "").trim()) {
      this.needLogin();
      return this.invite(m);
    }
    if (op === "create_seek") {
      this.needLogin();
      const size = pyInt(m.size, 19);
      const field = FIELDS[`${size},${m.time ?? "live"}`] ?? 100;
      const d = pd(await this.request(100130, SVR_GAME_MGR, cat(fInt(1, field), fInt(2, 0), fBytes(4, "en"))));
      if (pn(d, 1) !== 0) throw new Error(`Fox wouldn't start matching (${pn(d, 1)})`);
      this.seeking = FIELD_TEXT[field] ?? `field ${field}`;
      await this.hub.broadcast(this.seeksMsg());
      return { field };
    }
    if (op === "cancel_seek") {
      await this.request(100139, SVR_GAME_MGR, new Uint8Array());   // on failure the search stays visible to retry
      this.seeking = null;
      await this.hub.broadcast(this.seeksMsg());
      return null;
    }
    if (op === "mark_dead" || op === "accept_score" || op === "reject_score")
      throw new Error("On Fox, use Ask to count: Fox counts the board itself and both players accept its count");
    throw new Error(`${op} isn't available on Fox`);
  }

  async watchlist(m: Json): Promise<Json> {
    // The home list (110) plus the "Game" room list (111, room_type 1): Fox's featured broadcasts
    let out: Json[] = [];
    const seen = new Set<string>();
    for (const [msg, rt] of [[110, null], [111, 1]] as [number, number | null][]) await this.watchRooms(msg, rt, out, seen);
    const size = String(m.size ?? "all");
    if (size === "other") out = out.filter((g) => ![9, 13, 19].includes(g.width));
    else if (size !== "all") out = out.filter((g) => g.size === size);
    return { total: out.length, games: out };
  }

  async watchRooms(msg: number, roomType: number | null, out: Json[], seen: Set<string>) {
    for (let start = 0; start < 300; ) {
      const body = roomType === null ? cat(fInt(1, start), fInt(2, 50), fBytes(3, CLIENT_VERSION))
                                     : cat(fBytes(1, cat(fInt(1, roomType), fInt(2, start), fInt(3, 50))), fBytes(2, CLIENT_VERSION));
      const raw = await this.request(msg, SVR_BCAST_MGR, body);
      const frb = pb(pd(raw), 2);
      const fr = pd(frb), rooms = pbList(frb, 5);
      for (const rb of rooms) {
        const r = pd(rb);
        const info = pd(r.get(2));
        const gid = keyId(info.get(1));
        const b = pd(r.get(3));
        if (b.size) this.bsvr.set(gid, [pn(b, 1), pn(b, 2)]);
        const players: Json = {};
        for (const ub of pbList(r.get(2), 2)) {
          const u = pd(ub);
          const col = COLOR[pn(u, 8, -1)];
          if (col) players[col] = { id: opt(u, 1), name: txt(u.get(16)) || txt(u.get(2)), rank: foxRank(opt(u, 3)) };
        }
        const size = pd(info.get(3)).has(1) ? pn(pd(info.get(3)), 1) : 19;
        const show = pd(info.get(8));
        const state = opt(info, 4);
        const title = txt(show.get(2));
        const entry = { id: gid, size: `${size}x${size}`, width: size, moves: pn(info, 16) || pn(info, 17) || 0,
                        black: players.black || { name: "?", rank: "" }, white: players.white || { name: "?", rank: "" },
                        bot: false, ranked: false, handicap: 0, title, finished: state === 4,
                        stage: [title.slice(0, 60), pn(info, 10) ? `${pn(info, 10)} watching` : "",
                                ({ 1: "opening", 3: "endgame", 4: "finished", 6: "review" } as Json)[state ?? -1] ?? ""].filter(Boolean).join(" · ") };
        this.brief.set(gid, entry);
        if (!seen.has(gid)) { seen.add(gid); out.push(entry); }
      }
      const total = pn(fr, 3);
      start += 50;
      if (!rooms.length || start >= total) break;
    }
  }
}
