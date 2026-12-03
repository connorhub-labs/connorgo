/**
 * Wi-Fi play between ConnorGo devices on the same home network: lobbies anyone on the Wi-Fi can see, chat, game
 * offers and quick matching, then a direct connection between the two players for the game itself.
 *
 * - Finding lobbies: a lobby's host announces it by UDP broadcast every 2 s (port 37433); everyone listens.
 * - The lobby: members connect to the host over TCP and talk in JSON lines. The host keeps the member list, chat,
 *   offers and the matching queue, and sends the state to everyone.
 * - The host leaving: the earliest-joined remaining member takes over (everyone has the same ordered member list);
 *   the others reconnect to them. Chat, offers and the queue carry over.
 * - Games: once two people are matched, Black connects straight to White, so a game survives the host leaving.
 * Only private (home network) addresses are accepted, messages are small and nothing here touches logins.
 */
import type { Hub } from "./hub";
import type { LanListener, LanUdp, SocketConn } from "./platform";
import { errText, type Json } from "./util";
import { Clubs, canon, cleanRanks, type ClubDoc, type ResultBody } from "./clubs";

export const LAN_PORT = 37433;
const BEACON_MS = 2000, LOBBY_TTL_MS = 7000, SILENT_MS = 9000, MAX_LINE = 1_500_000, MAX_MEMBERS = 30, CHAT_KEEP = 100;

/** Home-network IPv4 addresses only: 10/8, 172.16/12, 192.168/16, 169.254/16 (not loopback, not CGNAT/VPN ranges). */
export function lanPeerOk(raw: string | null | undefined): boolean {
  const ip = String(raw || "").replace(/^::ffff:/i, "");
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, b, Number(m[3]), Number(m[4])].some((x) => x > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** Timers that never keep the program alive on their own (Node), plain timers elsewhere. */
const softTimeout = (f: () => void, ms: number) => soft(setTimeout(f, ms));
const soft = <T>(t: T): T => { (t as { unref?: () => void })?.unref?.(); return t; };
const rid = (n = 12) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
const clean = (s: unknown, max: number) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const cleanIds = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (v && typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 20))
    if (/^[a-z]{2,12}$/.test(k)) { const t = clean(x, 40); if (t && !t.includes("@")) out[k] = t; }
  return out;
};
const sizeOk = (n: unknown) => [9, 13, 19].includes(Number(n)) ? Number(n) : 0;
const komiFor = (n: number) => (n === 9 ? 5.5 : 6.5);

export interface LanMember { pid: string; name: string; ids: Record<string, string>; ranks?: Record<string, string>; ip: string; port: number; joined: number }
interface Seek { id: string; pid: string; name: string; size: number; color: "black" | "white" | "auto"; at: number }
interface ChatMsg { id: string; pid: string; name: string; text: string; at: number }
interface LobbyState { id: string; title: string; host: string; club?: { id: string; name: string }; members: LanMember[]; seeks: Seek[]; queue: { pid: string; size: number }[] }
interface GameInfo { gid: string; club?: string; at: number; size: number; komi: number; black: string; white: string; blackName: string; whiteName: string }

/** A connection that speaks JSON lines. */
class Line {
  private buf = "";
  private dec = new TextDecoder();
  private enc = new TextEncoder();
  closed = false;
  heard = Date.now();
  onMsg: (m: Json) => void = () => {};
  onClose: (why: string) => void = () => {};
  constructor(public conn: SocketConn, public from: string) {
    conn.onData((d) => {
      this.heard = Date.now();
      this.buf += this.dec.decode(d, { stream: true });
      if (this.buf.length > MAX_LINE * 3) { this.close("too much data"); return; }
      let i: number;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        if (line.length > MAX_LINE) { this.close("message too long"); return; }
        if (!line.trim()) continue;
        let m: Json; try { m = JSON.parse(line); } catch { continue; }
        if (m && typeof m === "object" && !Array.isArray(m) && m.t !== "ping") this.onMsg(m);
      }
    });
    conn.onClose((why) => { if (this.closed) return; this.closed = true; this.onClose(why); });
  }
  send(m: Json): void { if (!this.closed) this.conn.write(this.enc.encode(JSON.stringify(m) + "\n")); }
  close(why = "closed"): void { if (this.closed) return; this.closed = true; try { this.conn.close(); } catch { /* gone */ } this.onClose(why); }
}

export class LanLobby {
  me = { pid: rid(), name: "", ids: {} as Record<string, string>, ranks: {} as Record<string, string> };
  ip: string | null = null;
  port = 0;
  udpOk = false;
  error: string | null = null;
  private listener: LanListener | null = null;
  private udp: LanUdp | null = null;
  private started: Promise<void> | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  /** lobbies heard on the Wi-Fi */
  lobbies = new Map<string, { id: string; title: string; host: string; name: string; ip: string; port: number; n: number; seen: number; club?: { id: string; name: string } }>();
  lobby: LobbyState | null = null;
  role: "host" | "member" | null = null;
  chat: ChatMsg[] = [];
  private hostLine: Line | null = null;
  private members = new Map<string, Line>();       // host side: pid -> connection
  private leaving = false;
  private migrating = false;
  private joinedAt = 0;
  private lastChat = new Map<string, number>();
  /** host: direct challenges between members, waiting for an answer */
  private challenges = new Map<string, { from: string; to: string; size: number; color: "black" | "white" | "auto"; at: number }>();
  /** games: gid -> the peer and the connection */
  games = new Map<string, { info: GameInfo; peer: string; line: Line | null; ended: boolean; tries: number }>();
  private pushT: ReturnType<typeof setTimeout> | null = null;

  /** results waiting for the other player's signature: gid -> our signed copy */
  private myResult = new Map<string, { body: ResultBody; sig: string; sgf?: string }>();
  private theirResult = new Map<string, { body: ResultBody; sig: string; sgf?: string }>();

  constructor(private hub: Hub, public clubs: Clubs) {}

  get available(): boolean { return !!this.hub.platform.lan; }

  // ---------- start / stop ----------
  async start(): Promise<void> {
    const lan = this.hub.platform.lan;
    if (!lan) throw new Error("Wi-Fi play isn't available in this version of ConnorGo");
    this.started ??= (async () => {
      await this.clubs.load();
      this.me.pid = this.clubs.me.pid;
      this.ip = await lan.address();
      this.listener = await lan.listen(0);
      this.port = this.listener.port;
      this.listener.onConnection((c, from) => this.incoming(new Line(c, from)));
      if (lan.udp) {
        try {
          this.udp = await lan.udp(LAN_PORT);
          this.udp.onMessage((t, from) => this.heard(t, from));
          this.udpOk = true;
        } catch (e) { this.udpOk = false; this.hub.platform.log.info(`lan: no broadcast (${errText(e)})`); }
      }
      this.timers.push(soft(setInterval(() => this.tick(), BEACON_MS)));
      this.hub.platform.log.info(`lan: listening on ${this.ip ?? "?"}:${this.port}${this.udpOk ? ", finding lobbies" : ""}`);
    })().catch((e) => { this.started = null; throw e; });
    return this.started;
  }

  async stop(): Promise<void> {
    if (this.lobby) this.leave();
    for (const g of this.games.values()) g.line?.close("stopped");
    this.games.clear();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.pushT) clearTimeout(this.pushT);
    this.listener?.close(); this.listener = null;
    this.udp?.close(); this.udp = null;
    this.started = null;
  }

  private tick(): void {
    const now = Date.now();
    let changed = false;
    for (const [k, l] of this.lobbies) if (now - l.seen > LOBBY_TTL_MS) { this.lobbies.delete(k); changed = true; }
    if (this.role === "host" && this.lobby && this.udp) {
      const msg = JSON.stringify({ cg: 2, lobby: this.lobby.id, title: this.lobby.title, host: this.me.pid, name: this.me.name,
                                   port: this.port, n: this.lobby.members.length, club: this.lobby.club });
      for (const to of this.broadcastAddrs()) { try { this.udp.send(msg, to, LAN_PORT); } catch { /* next */ } }
    }
    for (const g of this.games.values()) if (!g.line && !g.ended && g.info.black === this.me.pid) void this.gameConnect(g.info.gid);
    // a device that vanished from the Wi-Fi never says goodbye: everyone pings, and silence ends the connection
    const lines = [this.hostLine, ...this.members.values(), ...[...this.games.values()].map((g) => g.line)];
    for (const l of lines) {
      if (!l || l.closed) continue;
      if (now - l.heard > SILENT_MS) l.close("lost touch");
      else l.send({ t: "ping" });
    }
    if (changed) this.push();
  }

  private broadcastAddrs(): string[] {
    const out = ["255.255.255.255"];
    const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(this.ip || "");
    if (m) out.push(`${m[1]}.255`);
    return out;
  }

  private heard(text: string, from: string): void {
    if (!lanPeerOk(from) || text.length > 1024) return;
    let j: Json; try { j = JSON.parse(text); } catch { return; }
    if (j?.cg !== 2 || typeof j.lobby !== "string" || !/^[0-9a-f]{12}$/.test(j.lobby)) return;
    const port = Number(j.port);
    if (!(port > 0 && port < 65536)) return;
    const fresh = !this.lobbies.has(j.lobby);
    const club = j.club && /^[0-9a-f]{12}$/.test(String(j.club.id)) ? { id: String(j.club.id), name: clean(j.club.name, 40) } : undefined;
    this.lobbies.set(j.lobby, { id: j.lobby, title: clean(j.title, 40) || "Lobby", host: clean(j.host, 12), name: clean(j.name, 24),
                                ip: from, port, n: Math.max(0, Math.min(99, Number(j.n) || 0)), seen: Date.now(), club });
    if (fresh) this.push();
  }

  // ---------- what the page sees ----------
  snapshot(): Json {
    return {
      available: this.available, on: !!this.started, me: this.me, ip: this.ip, port: this.port, find: this.udpOk, error: this.error,
      lobbies: [...this.lobbies.values()].filter((l) => l.id !== this.lobby?.id).sort((a, b) => b.seen - a.seen),
      lobby: this.lobby ? { ...this.lobby, role: this.role, chat: this.chat.slice(-CHAT_KEEP) } : null,
      games: [...this.games.values()].map((g) => ({ ...g.info, connected: !!g.line, ended: g.ended })),
    };
  }
  private push(): void {
    if (this.pushT) return;
    this.pushT = softTimeout(() => { this.pushT = null; void this.hub.broadcast({ ev: "lan", state: this.snapshot() }); }, 60);
  }
  private emit(ev: Json): void { void this.hub.broadcast(ev); }

  // ---------- profile ----------
  setProfile(name: unknown, ids: unknown, ranks?: unknown): void {
    if (ranks !== undefined) this.me.ranks = cleanRanks(ranks);
    this.me.name = clean(name, 24);
    this.me.ids = cleanIds(ids);
    void this.shareMyEntry();
    if (this.role === "member") this.hostLine?.send({ t: "profile", name: this.me.name, ids: this.me.ids, ranks: this.me.ranks });
    else if (this.role === "host" && this.lobby) {
      const m = this.lobby.members.find((x) => x.pid === this.me.pid);
      if (m) { m.name = this.me.name; m.ids = this.me.ids; m.ranks = this.me.ranks; this.sendState(); }
    }
    this.push();
  }
  private needName(): void { if (!this.me.name) throw new Error("Choose your lobby name first (Me → Lobby name)"); }

  // ---------- hosting ----------
  async host(title: unknown, clubId?: unknown): Promise<Json> {
    await this.start(); this.needName();
    const club = clubId ? this.clubs.need(String(clubId)) : null;
    if (this.lobby) this.leave();
    this.ip = (await this.hub.platform.lan!.address()) ?? this.ip;
    this.joinedAt = Date.now();
    this.lobby = { id: rid(), title: clean(title, 40) || (club ? `${club.info.body.name} meetup` : `${this.me.name}'s lobby`), host: this.me.pid, seeks: [], queue: [],
                   members: [this.selfMember()], club: club ? { id: club.id, name: club.info.body.name } : undefined };
    if (club) await this.clubs.join(club, this.me.name, this.me.ids, this.me.ranks);
    this.role = "host"; this.chat = []; this.leaving = false;
    this.tick();
    this.push();
    return this.snapshot();
  }
  private selfMember(): LanMember { return { pid: this.me.pid, name: this.me.name, ids: this.me.ids, ranks: this.me.ranks, ip: this.ip || "", port: this.port, joined: this.joinedAt }; }

  private sendState(): void {
    if (this.role !== "host" || !this.lobby) return;
    for (const l of this.members.values()) l.send({ t: "state", state: this.lobby });
    this.push();
  }
  private sendAll(m: Json): void { for (const l of this.members.values()) l.send(m); }

  /** A connection to this device: someone joining our lobby, or our opponent starting a game. */
  private incoming(l: Line): void {
    let said = false;
    const timer = softTimeout(() => { if (!said) l.close("no hello"); }, 8000);
    l.onMsg = (m) => {
      if (said) return;
      said = true; clearTimeout(timer);
      if (m.t !== "hi" || typeof m.pid !== "string" || !/^[0-9a-f]{12}$/.test(m.pid)) { l.close("bad hello"); return; }
      if (m.kind === "game") this.gameIncoming(l, m);
      else if (m.kind === "lobby") this.lobbyIncoming(l, m);
      else l.close("bad hello");
    };
  }

  private lobbyIncoming(l: Line, m: Json): void {
    // someone reconnecting after the host left, naming this device as next: take over now
    if (this.role === "member" && this.lobby && m.lobby === this.lobby.id && typeof m.gone === "string" && this.lobby.host === m.gone) {
      if (this.successorOf(m.gone) === this.me.pid) this.becomeHost(m.gone);
    }
    if (this.role !== "host" || !this.lobby || (m.lobby && m.lobby !== this.lobby.id)) { l.send({ t: "no", why: "this lobby isn't here any more" }); l.close(); return; }
    if (this.lobby.members.length >= MAX_MEMBERS && !this.lobby.members.some((x) => x.pid === m.pid)) { l.send({ t: "no", why: "the lobby is full" }); l.close(); return; }
    const port = Number(m.port);
    const old = this.members.get(m.pid); if (old) { old.onClose = () => {}; old.close("reconnected"); }
    let mem = this.lobby.members.find((x) => x.pid === m.pid);
    if (!mem) { mem = { pid: m.pid, name: "", ids: {}, ip: l.from, port: 0, joined: Number(m.joined) || Date.now() }; this.lobby.members.push(mem); }
    mem.name = clean(m.name, 24) || "Player"; mem.ids = cleanIds(m.ids); mem.ranks = cleanRanks(m.ranks); mem.ip = l.from; mem.port = port > 0 && port < 65536 ? port : 0;
    this.lobby.members.sort((a, b) => a.joined - b.joined);
    this.members.set(m.pid, l);
    l.onMsg = (x) => this.fromMember(m.pid, x);
    l.onClose = () => { if (this.members.get(m.pid) === l) this.memberGone(m.pid); };
    const doc = this.lobby.club ? this.clubs.clubs.get(this.lobby.club.id) : undefined;
    l.send({ t: "welcome", state: this.lobby, chat: this.chat.slice(-CHAT_KEEP), club: doc });
    this.sendState();
  }

  private memberGone(pid: string): void {
    this.members.delete(pid);
    if (!this.lobby) return;
    this.lobby.members = this.lobby.members.filter((x) => x.pid !== pid);
    this.lobby.seeks = this.lobby.seeks.filter((s) => s.pid !== pid);
    this.lobby.queue = this.lobby.queue.filter((q) => q.pid !== pid);
    this.sendState();
  }

  /** Host: one message from a member (or from this device, when the host acts). */
  private fromMember(pid: string, x: Json): void {
    const L = this.lobby; if (!L || this.role !== "host") return;
    const mem = L.members.find((m) => m.pid === pid); if (!mem) return;
    switch (x.t) {
      case "chat": {
        const text = clean(x.text, 300); if (!text) return;
        const now = Date.now(); if (now - (this.lastChat.get(pid) || 0) < 700) return;
        this.lastChat.set(pid, now);
        const msg: ChatMsg = { id: rid(8), pid, name: mem.name, text, at: now };
        this.chat.push(msg); if (this.chat.length > CHAT_KEEP) this.chat.shift();
        this.sendAll({ t: "chat", msg }); this.emit({ ev: "lan_chat", msg }); this.push();
        return;
      }
      case "profile": mem.name = clean(x.name, 24) || mem.name; mem.ids = cleanIds(x.ids); mem.ranks = cleanRanks(x.ranks); this.sendState(); return;
      case "seek": {
        const size = sizeOk(x.size); if (!size) return;
        const color = x.color === "black" || x.color === "white" ? x.color : "auto";
        L.seeks = L.seeks.filter((s) => s.pid !== pid);
        L.seeks.push({ id: rid(8), pid, name: mem.name, size, color, at: Date.now() });
        this.sendState(); return;
      }
      case "unseek": L.seeks = L.seeks.filter((s) => !(s.pid === pid && (!x.id || s.id === x.id))); this.sendState(); return;
      case "accept": {
        const s = L.seeks.find((k) => k.id === x.id); if (!s || s.pid === pid) return;
        L.seeks = L.seeks.filter((k) => k !== s && k.pid !== pid);
        L.queue = L.queue.filter((q) => q.pid !== pid && q.pid !== s.pid);
        const seekerBlack = s.color === "black" || (s.color === "auto" && Math.random() < 0.5);
        this.makeMatch(s.size, seekerBlack ? s.pid : pid, seekerBlack ? pid : s.pid);
        return;
      }
      case "match": {
        const size = Number(x.size) === 0 ? 0 : sizeOk(x.size);
        L.queue = L.queue.filter((q) => q.pid !== pid);
        const other = L.queue.find((q) => q.size === size || q.size === 0 || size === 0);
        if (other) {
          L.queue = L.queue.filter((q) => q !== other);
          L.seeks = L.seeks.filter((k) => k.pid !== pid && k.pid !== other.pid);
          const n = size || other.size || 19, black = Math.random() < 0.5;
          this.makeMatch(n, black ? pid : other.pid, black ? other.pid : pid);
        } else { L.queue.push({ pid, size }); this.sendState(); }
        return;
      }
      case "unmatch": L.queue = L.queue.filter((q) => q.pid !== pid); this.sendState(); return;
      case "club": void this.clubIn(x.doc, pid); return;
      case "challenge": {
        const size = sizeOk(x.size), to = String(x.to ?? "");
        if (!size || to === pid || !L.members.some((mm) => mm.pid === to)) return;
        const color = x.color === "black" || x.color === "white" ? x.color : "auto";
        const id = rid(8);
        this.challenges.set(id, { from: pid, to, size, color, at: Date.now() });
        for (const [k, c] of this.challenges) if (Date.now() - c.at > 120000) this.challenges.delete(k);
        const msg = { id, from: pid, name: mem.name, size, color };
        if (to === this.me.pid) this.emit({ ev: "lan_challenge", challenge: msg });
        else this.members.get(to)?.send({ t: "challenged", challenge: msg });
        return;
      }
      case "answer": {
        const c = this.challenges.get(String(x.id));
        if (!c || c.to !== pid) return;
        this.challenges.delete(String(x.id));
        if (!x.yes) {
          const no = { ev: "lan_notice", text: `${mem.name} said no to your game` };
          if (c.from === this.me.pid) this.emit(no); else this.members.get(c.from)?.send({ t: "notice", text: no.text });
          return;
        }
        const fromBlack = c.color === "black" || (c.color === "auto" && Math.random() < 0.5);
        L.seeks = L.seeks.filter((k) => k.pid !== c.from && k.pid !== c.to);
        L.queue = L.queue.filter((q) => q.pid !== c.from && q.pid !== c.to);
        this.makeMatch(c.size, fromBlack ? c.from : c.to, fromBlack ? c.to : c.from);
        return;
      }
      case "leave": { const l = this.members.get(pid); if (l) { l.onClose = () => {}; l.close("left"); } this.memberGone(pid); return; }
    }
  }

  private makeMatch(size: number, black: string, white: string): void {
    const L = this.lobby!; const name = (p: string) => L.members.find((m) => m.pid === p)?.name || "Player";
    const info: GameInfo = { gid: rid(), club: L.club?.id, at: Date.now(), size, komi: komiFor(size), black, white, blackName: name(black), whiteName: name(white) };
    for (const p of [black, white]) {
      if (p === this.me.pid) this.gotMatch(info);
      else this.members.get(p)?.send({ t: "match", game: info });
    }
    this.sendState();
  }

  // ---------- joining ----------
  async join(target: { lobby?: unknown; ip?: unknown; port?: unknown }): Promise<Json> {
    await this.start(); this.needName();
    let ip = String(target.ip ?? ""), port = Number(target.port), id: string | undefined;
    if (target.lobby) {
      const l = this.lobbies.get(String(target.lobby));
      if (!l) throw new Error("That lobby isn't on the Wi-Fi any more");
      ip = l.ip; port = l.port; id = l.id;
    }
    if (!lanPeerOk(ip) || !(port > 0 && port < 65536)) throw new Error("That isn't an address on your home network");
    if (this.lobby) this.leave();
    this.joinedAt = Date.now();
    await this.connectHost(ip, port, id, undefined);
    return this.snapshot();
  }

  private async connectHost(ip: string, port: number, lobbyId: string | undefined, gone: string | undefined): Promise<void> {
    const conn = await this.hub.platform.sockets.connect(ip, port, { timeoutMs: 4000 });
    const l = new Line(conn, ip);
    await new Promise<void>((resolve, reject) => {
      const timer = softTimeout(() => { l.close("no answer"); reject(new Error("The lobby didn't answer")); }, 6000);
      l.onClose = (why) => { clearTimeout(timer); reject(new Error(why === "closed" ? "The lobby closed the connection" : why)); };
      l.onMsg = (m) => {
        clearTimeout(timer);
        if (m.t === "no") { l.onClose = () => {}; l.close(); reject(new Error(clean(m.why, 120) || "The lobby said no")); return; }
        if (m.t !== "welcome" || !m.state) { l.close("bad answer"); reject(new Error("That isn't a ConnorGo lobby")); return; }
        this.hostLine = l; this.role = "member"; this.leaving = false; this.migrating = false;
        this.lobby = this.readState(m.state);
        if (Array.isArray(m.chat)) this.chat = m.chat.slice(-CHAT_KEEP).map((c: Json) => this.readChat(c)).filter(Boolean) as ChatMsg[];
        if (m.club && this.lobby.club) void this.clubs.join(m.club, this.me.name, this.me.ids, this.me.ranks).then((d) => {
          // send the host our copy (with our roster entry and anything they haven't seen); they pass on what's new
          if (d && d.id === this.lobby?.club?.id) { l.send({ t: "club", doc: d }); this.emit({ ev: "club", club: this.clubs.view(d) }); this.push(); }
        });
        l.onMsg = (x) => this.fromHost(x);
        l.onClose = () => { if (this.hostLine === l) this.hostGone(); };
        this.push();
        resolve();
      };
      l.send({ t: "hi", v: 2, kind: "lobby", lobby: lobbyId, gone, pid: this.me.pid, name: this.me.name, ids: this.me.ids, ranks: this.me.ranks, port: this.port, joined: this.joinedAt });
    });
  }

  private readState(s: Json): LobbyState {
    const club = s.club && /^[0-9a-f]{12}$/.test(String(s.club.id)) ? { id: String(s.club.id), name: clean(s.club.name, 40) } : undefined;
    const members: LanMember[] = (Array.isArray(s.members) ? s.members : []).slice(0, MAX_MEMBERS + 1).map((m: Json) => ({
      pid: clean(m.pid, 12), name: clean(m.name, 24) || "Player", ids: cleanIds(m.ids), ranks: cleanRanks(m.ranks), ip: lanPeerOk(m.ip) ? String(m.ip) : "",
      port: Number(m.port) > 0 && Number(m.port) < 65536 ? Number(m.port) : 0, joined: Number(m.joined) || 0 }));
    const seeks: Seek[] = (Array.isArray(s.seeks) ? s.seeks : []).slice(0, 60).map((k: Json) => ({
      id: clean(k.id, 12), pid: clean(k.pid, 12), name: clean(k.name, 24), size: sizeOk(k.size) || 19,
      color: k.color === "black" || k.color === "white" ? k.color : "auto", at: Number(k.at) || 0 }));
    const queue = (Array.isArray(s.queue) ? s.queue : []).slice(0, 60).map((q: Json) => ({ pid: clean(q.pid, 12), size: Number(q.size) === 0 ? 0 : sizeOk(q.size) }));
    return { id: clean(s.id, 12), title: clean(s.title, 40), host: clean(s.host, 12), members, seeks, queue, club };
  }
  private readChat(c: Json): ChatMsg | null {
    const text = clean(c?.text, 300); if (!text) return null;
    return { id: clean(c.id, 12), pid: clean(c.pid, 12), name: clean(c.name, 24), text, at: Number(c.at) || Date.now() };
  }

  private fromHost(x: Json): void {
    if (x.t === "state" && x.state) { this.lobby = this.readState(x.state); this.push(); }
    else if (x.t === "club") void this.clubIn(x.doc, null);
    else if (x.t === "challenged" && x.challenge) {
      const c = x.challenge, size = sizeOk(c.size);
      if (size) this.emit({ ev: "lan_challenge", challenge: { id: clean(c.id, 12), from: clean(c.from, 12), name: clean(c.name, 24), size, color: c.color === "black" || c.color === "white" ? c.color : "auto" } });
    } else if (x.t === "notice") this.emit({ ev: "lan_notice", text: clean(x.text, 200) });
    else if (x.t === "chat") { const msg = this.readChat(x.msg); if (msg) { this.chat.push(msg); if (this.chat.length > CHAT_KEEP) this.chat.shift(); this.emit({ ev: "lan_chat", msg }); this.push(); } }
    else if (x.t === "match" && x.game) {
      const g = x.game, size = sizeOk(g.size);
      if (!size || (g.black !== this.me.pid && g.white !== this.me.pid)) return;
      this.gotMatch({ gid: clean(g.gid, 12), club: /^[0-9a-f]{12}$/.test(String(g.club)) && g.club === this.lobby?.club?.id ? String(g.club) : undefined, at: Number(g.at) || 0, size, komi: Number(g.komi) || komiFor(size), black: clean(g.black, 12), white: clean(g.white, 12),
                      blackName: clean(g.blackName, 24), whiteName: clean(g.whiteName, 24) });
    } else if (x.t === "bye") {
      // the host is leaving on purpose: same as losing them, but now
      const gone = this.lobby?.host;
      const l = this.hostLine; this.hostLine = null;
      if (l) { l.onClose = () => {}; l.close("host left"); }
      if (gone) void this.migrate(gone);
    }
  }

  /** The next host after `gone`: the earliest-joined member still here. */
  private successorOf(gone: string): string | null {
    const rest = (this.lobby?.members || []).filter((m) => m.pid !== gone).sort((a, b) => a.joined - b.joined);
    return rest[0]?.pid ?? null;
  }

  private hostGone(): void {
    this.hostLine = null;
    if (this.leaving || !this.lobby) return;
    void this.migrate(this.lobby.host);
  }

  private async migrate(gone: string): Promise<void> {
    if (this.migrating || !this.lobby) return;
    this.migrating = true;
    const L = this.lobby;
    const order = L.members.filter((m) => m.pid !== gone).sort((a, b) => a.joined - b.joined);
    for (const cand of order) {
      if (this.leaving || this.lobby !== L) break;
      if (cand.pid === this.me.pid) { this.becomeHost(gone); this.migrating = false; return; }
      if (!cand.ip || !cand.port) continue;
      try {
        await this.connectHost(cand.ip, cand.port, L.id, gone);
        this.emit({ ev: "lan_notice", text: `The host left: ${cand.name} is hosting the lobby now` });
        this.migrating = false;
        return;
      } catch { L.members = L.members.filter((m) => m.pid !== cand.pid); }   // gone too: try the next one
    }
    this.migrating = false;
    if (this.lobby === L && this.role !== "host") { this.lobby = null; this.role = null; this.emit({ ev: "lan_notice", text: "The lobby closed" }); this.push(); }
  }

  private becomeHost(gone: string): void {
    if (!this.lobby || this.role === "host") return;
    const L = this.lobby;
    this.hostLine?.close("taking over"); this.hostLine = null;
    this.role = "host";
    L.host = this.me.pid;
    L.members = L.members.filter((m) => m.pid !== gone);
    const me = L.members.find((m) => m.pid === this.me.pid);
    if (me) { me.ip = this.ip || me.ip; me.port = this.port; } else L.members.unshift(this.selfMember());
    // until each member reconnects, keep them listed for a moment; drop those who don't come back
    L.seeks = L.seeks.filter((s) => s.pid !== gone);
    L.queue = L.queue.filter((q) => q.pid !== gone);
    softTimeout(() => {
      if (this.lobby !== L || this.role !== "host") return;
      const back = new Set([this.me.pid, ...this.members.keys()]);
      for (const m of [...L.members]) if (!back.has(m.pid)) this.memberGone(m.pid);
    }, 15000);
    this.emit({ ev: "lan_notice", text: "The host left: you're hosting the lobby now" });
    this.tick();
    this.sendState();
  }

  leave(): void {
    if (!this.lobby) return;
    this.leaving = true;
    if (this.role === "host") {
      const next = this.successorOf(this.me.pid);
      this.sendAll({ t: "bye", next });
      for (const l of this.members.values()) { l.onClose = () => {}; l.close("host left"); }
      this.members.clear();
    } else if (this.hostLine) {
      this.hostLine.send({ t: "leave" });
      const l = this.hostLine; this.hostLine = null; l.onClose = () => {}; softTimeout(() => l.close("left"), 200);
    }
    this.lobby = null; this.role = null; this.chat = [];
    this.push();
  }

  /** A lobby action by this device: as host it's applied here, as a member it goes to the host. */
  private act(m: Json): void {
    if (!this.lobby) throw new Error("Join a lobby first");
    if (this.role === "host") this.fromMember(this.me.pid, m);
    else if (this.hostLine) this.hostLine.send(m);
    else throw new Error("Reconnecting to the lobby: try again in a moment");
  }

  // ---------- games ----------
  private gotMatch(info: GameInfo): void {
    if (!info.gid || this.games.has(info.gid)) return;
    const peer = info.black === this.me.pid ? info.white : info.black;
    this.games.set(info.gid, { info, peer, line: null, ended: false, tries: 0 });
    this.emit({ ev: "lan_match", game: { ...info, me: info.black === this.me.pid ? 1 : 2 } });
    if (info.black === this.me.pid) this.gameConnect(info.gid);
    this.push();
  }

  private connecting = new Set<string>();
  private async gameConnect(gid: string): Promise<void> {
    const g = this.games.get(gid);
    if (!g || g.line || g.ended || this.connecting.has(gid)) return;
    const peer = this.lobby?.members.find((m) => m.pid === g.peer);
    if (!peer || !peer.ip || !peer.port) return;
    if (++g.tries > 40) { g.ended = true; this.emit({ ev: "lan_game_close", gid, reason: "couldn't reach your opponent" }); this.push(); return; }
    this.connecting.add(gid);
    try {
      const conn = await this.hub.platform.sockets.connect(peer.ip, peer.port, { timeoutMs: 4000 });
      const l = new Line(conn, peer.ip);
      l.send({ t: "hi", v: 2, kind: "game", gid, pid: this.me.pid });
      this.gameLine(g, l);
    } catch { /* tried again on the next tick */ } finally { this.connecting.delete(gid); }
  }

  private gameIncoming(l: Line, m: Json): void {
    const g = this.games.get(String(m.gid));
    if (!g || g.ended || g.peer !== m.pid) { l.close("not your game"); return; }
    this.gameLine(g, l);
  }

  private gameLine(g: { info: GameInfo; peer: string; line: Line | null; ended: boolean }, l: Line): void {
    if (g.line && g.line !== l) { g.line.onClose = () => {}; g.line.close("replaced"); }
    g.line = l;
    const gid = g.info.gid;
    l.onMsg = (x) => {
      if (x.t === "g" && x.msg && typeof x.msg === "object") this.emit({ ev: "lan_game", gid, msg: x.msg });
      else if (x.t === "res" && x.body && typeof x.sig === "string") { this.theirResult.set(gid, { body: x.body, sig: x.sig, sgf: typeof x.sgf === "string" ? x.sgf : undefined }); void this.tryResult(gid); }
      else if (x.t === "end") { g.ended = true; this.games.delete(gid); this.push(); }   // they closed it: the game is over on both sides
    };
    l.onClose = (why) => { if (g.line !== l) return; g.line = null; if (!g.ended) this.emit({ ev: "lan_game_close", gid, reason: why }); this.push(); };
    this.emit({ ev: "lan_game_open", gid });
    this.push();
  }

  gameSend(gid: unknown, msg: unknown): void {
    const g = this.games.get(String(gid));
    if (!g) throw new Error("That game isn't here any more");
    if (!g.line) throw new Error("Not connected to your opponent right now");
    const text = JSON.stringify(msg ?? null);
    if (text.length > 8000 || !msg || typeof msg !== "object") throw new Error("message too big");
    g.line.send({ t: "g", msg: msg as Json });
  }
  gameEnd(gid: unknown): void {
    const g = this.games.get(String(gid)); if (!g) return;
    g.ended = true; g.line?.send({ t: "end" });
    const l = g.line; softTimeout(() => l?.close("game over"), 500);
    this.games.delete(String(gid));
    this.push();
  }

  // ---------- clubs over the lobby ----------
  /** A club copy arrived (from a member, or from the host): merge it and pass on what changed. */
  private async clubIn(doc: unknown, from: string | null): Promise<void> {
    const want = this.lobby?.club?.id;
    if (!want || (doc as ClubDoc)?.id !== want) return;
    const before = canon(this.clubs.clubs.get(want) ?? null);
    const d = await this.clubs.merge(doc);
    if (!d) return;
    if (canon(d) === before) return;
    this.emit({ ev: "club", club: this.clubs.view(d) });
    if (this.role === "host") for (const [pid, l] of this.members) if (pid !== from) l.send({ t: "club", doc: d });
    this.push();
  }
  /** Our roster entry changed (name, usernames): sign it into the club and send it on. */
  private async shareMyEntry(): Promise<void> {
    const id = this.lobby?.club?.id; if (!id || !this.me.name) return;
    const d = await this.clubs.join(this.clubs.clubs.get(id), this.me.name, this.me.ids, this.me.ranks);
    if (!d) return;
    if (this.role === "host") for (const l of this.members.values()) l.send({ t: "club", doc: d });
    else this.hostLine?.send({ t: "club", doc: d });
  }
  /** The page says how a club game ended: sign it and send it to the opponent; it counts once both have signed. */
  async result(gid: unknown, winner: unknown, sgf: unknown): Promise<Json> {
    const g = this.games.get(String(gid));
    if (!g) throw new Error("That game isn't here any more");
    if (!g.info.club) return { club: false };
    if (winner !== "black" && winner !== "white") throw new Error("Who won?");
    const i = g.info;
    const body: ResultBody = { gid: i.gid, club: i.club!, size: i.size, komi: i.komi, black: i.black, white: i.white, winner, at: i.at, moves: 0 };
    const sig = await this.clubs.me.sign(body);
    const mine = { body, sig, sgf: typeof sgf === "string" && sgf.length <= 30000 ? sgf : undefined };
    this.myResult.set(i.gid, mine);
    g.line?.send({ t: "res", ...mine });
    return { club: true, recorded: await this.tryResult(i.gid) };
  }
  private async tryResult(gid: string): Promise<boolean> {
    const a = this.myResult.get(gid), b = this.theirResult.get(gid), g = this.games.get(gid);
    if (!a || !b || !g) return false;
    if (canon(a.body) !== canon(b.body)) { this.emit({ ev: "lan_notice", text: "You and your opponent counted this game differently, so it wasn't added to the club ladder" }); return false; }
    const iAmBlack = a.body.black === this.me.pid;
    const sigB = iAmBlack ? a.sig : b.sig, sigW = iAmBlack ? b.sig : a.sig;
    const ok = await this.clubs.addResult(a.body.club, a.body, sigB, sigW, a.sgf ?? b.sgf);
    this.myResult.delete(gid); this.theirResult.delete(gid);
    if (!ok) return false;
    const d = this.clubs.clubs.get(a.body.club)!;
    const part = { id: d.id, founder: d.founder, info: d.info, keys: d.keys, members: {}, posts: {}, results: { [gid]: d.results[gid] } };
    if (this.lobby?.club?.id === d.id) {
      if (this.role === "host") for (const l of this.members.values()) l.send({ t: "club", doc: part });
      else this.hostLine?.send({ t: "club", doc: part });
    }
    this.emit({ ev: "club", club: this.clubs.view(d) });
    if (iAmBlack) {
      const nm = (p: string) => d.members[p]?.body.name || (p === g.info.black ? g.info.blackName : g.info.whiteName);
      void this.clubs.sheetSend(d.id, { kind: "result", game: gid, size: a.body.size, black: nm(a.body.black), white: nm(a.body.white),
                                        winner: a.body.winner === "black" ? nm(a.body.black) : nm(a.body.white), at: new Date(a.body.at || Date.now()).toISOString() });
    }
    this.gameEnd(gid);      // both results are signed: nothing more to say over this game's connection
    return true;
  }

  // ---------- the page's ops ----------
  async op(op: string, r: Json): Promise<Json> {
    switch (op) {
      case "lan_status": return this.snapshot();
      case "lan_start": this.setProfile(r.name, r.ids, r.ranks); await this.start(); return this.snapshot();
      case "lan_stop": await this.stop(); return this.snapshot();
      case "lan_profile": this.setProfile(r.name, r.ids, r.ranks); return this.snapshot();
      case "lan_host": return this.host(r.title, r.club);
      case "lan_result": return this.result(r.gid, r.winner, r.sgf);
      case "lan_join": return this.join({ lobby: r.lobby, ip: r.ip, port: r.port });
      case "lan_leave": this.leave(); return this.snapshot();
      case "lan_chat": this.act({ t: "chat", text: r.text }); return null;
      case "lan_seek": this.act({ t: "seek", size: r.size, color: r.color }); return null;
      case "lan_unseek": this.act({ t: "unseek", id: r.seek }); return null;
      case "lan_accept": this.act({ t: "accept", id: r.seek }); return null;
      case "lan_match": this.act({ t: "match", size: r.size }); return null;
      case "lan_unmatch": this.act({ t: "unmatch" }); return null;
      case "lan_challenge": this.act({ t: "challenge", to: r.to, size: r.size, color: r.color }); return null;
      case "lan_answer": this.act({ t: "answer", id: r.challenge, yes: !!r.yes }); return null;   // not r.id: that's the request id
      case "lan_game_send": this.gameSend(r.gid, r.msg); return null;
      case "lan_game_end": this.gameEnd(r.gid); return null;
    }
    throw new Error(`unknown op ${op}`);
  }
}
