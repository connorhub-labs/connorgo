/**
 * Close logging of the person's own games, for finding bugs. Port of gamelog.py; same files, same folder
 * (storage keys gamelogs/...), so logs written by either version read back in the other.
 *
 * One JSON-lines file per game: gamelogs/<YYYYMMDD>-<server>-<game id>.jsonl
 * Every line: {"t": unix time, "iso": local time, "kind": ..., ...}
 *   kind "event"  - what the page was sent (game snapshots, moves, clocks, phases, errors)
 *   kind "action" - what the page asked for (op + arguments), with ok/error/result and milliseconds
 *   kind "raw"    - adapter-level protocol traffic for the game
 *   kind "client" - warnings/errors the page itself showed (toasts)
 * Actions not tied to a game yet (posting a seek, starting a bot game) go to gamelogs/actions-<YYYYMM>.jsonl.
 * A game counts as "mine" once any adapter reports me = black/white for it, or it shows up on Home.
 */
import type { GameLog } from "./hub";
import type { Logger, Storage } from "./platform";
import { errText, isObj, type Json } from "./util";

const DIR = "gamelogs/";
const GAME_EVENTS = new Set(["game", "move", "clock", "phase", "removed", "gameerror"]);
const GAME_OPS = new Set(["move", "pass", "resign", "mark_dead", "accept_score", "reject_score", "open", "close"]);
const START_OPS = new Set(["challenge_bot", "create_seek", "accept_seek", "cancel_seek"]);

export const safeName = (s: Json) => [...String(s)].map((c) => (/^[\p{L}\p{N}]$/u.test(c) || c === "-" || c === "_" ? c : "_")).join("").slice(0, 80);
const p2 = (n: number) => String(n).padStart(2, "0");
/** Local time as Python's time.strftime would give it. */
export function localStamp(d = new Date()) {
  return {
    day: `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`,
    month: `${d.getFullYear()}${p2(d.getMonth() + 1)}`,
    iso: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`,
    t: Math.round(d.getTime()) / 1000,
  };
}

/** (first iso, iso and time of the last record, game) from one log file's text. The game is the last full board for
 *  that game id, with the moves, phase changes and dead stones logged after it applied. */
export function readLog(text: string, gid: Json = null): [string | null, string | null, number | null, Json] {
  let first: string | null = null, lastIso: string | null = null, lastT: number | null = null, game: Json = null;
  const want = gid === null || gid === undefined ? null : String(gid);
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let r: Json;
    try { r = JSON.parse(line); } catch { continue; }
    if (typeof r !== "object" || r === null || Array.isArray(r)) continue;
    if (first === null) first = r.iso ?? null;
    if (r.kind !== "event") continue;
    const ev = r.ev;
    if (ev === "game") {
      const g = r.game || {};
      if (want !== null && String(g.id) !== want) continue;           // a different game that landed in this file
      // the side we played stays ours when a later snapshot of the same game lacks it (PlayOK after the game, once
      // it has unseated us: the game then had no colour and dropped out of Completed — round 29)
      const same = game !== null && String(game.id) === String(g.id);
      const was = same ? game.me : null;
      // a finished game saved again (a Rematch's status, the game opened again) ended when it first said so: its
      // end time stays (round 31: a row said 03:39, when the failed rematch was saved, for a game over at 03:36)
      const doneAlready = same && game.phase === "finished" && g.phase === "finished";
      game = { ...g };
      if ((game.me === null || game.me === undefined) && was) game.me = was;
      if (!doneAlready) { lastIso = r.iso ?? null; lastT = r.t ?? null; }
      continue;
    }
    if (game === null || (r.game_id !== null && r.game_id !== undefined && String(r.game_id) !== String(game.id))) continue;
    if (game.phase === "finished") {                                  // (later lines don't move a finished game's end)
      if (ev === "removed" && "removed" in r) game.removed = r.removed;
      else if (ev === "phase" && typeof r.phase === "string" && r.phase !== "finished") { game.phase = r.phase; lastIso = r.iso ?? null; lastT = r.t ?? null; }
      continue;
    }
    if (ev === "move") game.moves = [...(game.moves || []), [r.x ?? -1, r.y ?? -1]];
    else if (ev === "phase" && typeof r.phase === "string") game.phase = r.phase;
    else if (ev === "removed" && "removed" in r) game.removed = r.removed;
    else continue;
    lastIso = r.iso ?? null; lastT = r.t ?? null;
  }
  return [first, lastIso, lastT, game];
}

export function summarize(text: string): Json {
  const [first, lastIso, lastT, g] = readLog(text);
  if (!g) return null;
  const me = g.me;
  const opp = (me === "black" ? g.white : g.black) || {};
  const mine = (me === "black" || me === "white" ? g[me] : null) || {};
  const res = g.winner && g.winner === me ? "won" : g.winner ? "lost" : "";
  return { server: g.server ?? null, id: g.id ?? null, started: first, ended: lastIso, t: lastT, phase: g.phase ?? null,
           color: me ?? null, opponent: opp.name ?? null, opponent_rank: opp.rank ?? "", my_name: mine.name ?? null,
           result: res, outcome: g.outcome || "", winner: g.winner ?? null, size: `${g.width ?? "None"}x${g.height ?? "None"}`,
           moves: (g.moves || []).length, name: g.name ?? null };
}

const SECRET_WORDS = new Set(["password", "passwd", "pwd", "pw", "token", "secret", "auth", "authorization", "cookie",
  "session", "sessionid", "sid", "jwt", "credential", "csrf", "xsrf", "apikey", "otp", "signature"]);
const KEY_KINDS = new Set(["private", "api", "secret", "access", "signing", "session", "auth"]);

/** Does this key name a secret? By its words (camelCase, snake_case and kebab-case split), not by any substring:
 *  "user_jwt", "chatAuth", "IdToken", "csrf_token", "privateKey", "key" are; "private", "passes", "authorName" aren't. */
export function secretKey(k: string): boolean {
  const words = k.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase()
    .split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((w) => SECRET_WORDS.has(w) || SECRET_WORDS.has(w.replace(/s$/, "")) || /(token|secret|password|cookie|jwt)s?$/.test(w))) return true;
  const i = words.lastIndexOf("key");
  return i >= 0 && (words.length === 1 || KEY_KINDS.has(words[i - 1]));
}

/** Secrets out of a logged frame, for showing it: values under a key that names one (password, token, auth, cookie,
 *  secret, session, jwt, csrf, private/API key… — a yes/no flag under such a key stays) and anything that looks like
 *  a JWT. Long text is cut short. */
export function redact(v: Json, depth = 0): Json {
  if (depth > 8) return "…";
  if (typeof v === "string") {
    if (/^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(v) || /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/.test(v)) return "[redacted]";
    return v.length > 400 ? v.slice(0, 400) + "…" : v;
  }
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => redact(x, depth + 1));
  if (v && typeof v === "object") {
    const o: Json = {};
    for (const [k, x] of Object.entries(v))
      o[k] = secretKey(k) && typeof x !== "boolean" && x !== null ? "[redacted]" : redact(x, depth + 1);
    return o;
  }
  return v;
}

export class StorageGameLog implements GameLog {
  private mine = new Map<string, string>();        // "server|id" -> file name
  private names = new Set<string>();               // file names already in gamelogs/
  private queue: Promise<void> = Promise.resolve();
  private hcache = new Map<string, [number, Json]>();

  private constructor(private storage: Storage, private log: Logger, private clock: () => Date) {}

  static async open(storage: Storage, log: Logger, clock: () => Date = () => new Date()): Promise<StorageGameLog> {
    const g = new StorageGameLog(storage, log, clock);
    try {
      for (const k of await storage.list(DIR)) {
        const n = k.slice(DIR.length);
        if (!n.includes("/")) g.names.add(n);
      }
      await g.scrubLogins();
    } catch (e) { log.warn(`game log folder: ${errText(e)}`); }
    return g;
  }

  /** Versions before 0.9.5 wrote Tygem's login packet (account name and password, in hex) to the action log.
   *  Remove those lines once. */
  private async scrubLogins() {
    const mark = DIR + ".scrubbed-tygem-login";
    if (this.names.has(".scrubbed-tygem-login")) return;
    for (const n of this.names) {
      if (!n.startsWith("actions-") || !n.endsWith(".jsonl")) continue;
      const text = (await this.storage.get(DIR + n)) ?? "";
      const lines = text.split(/(?<=\n)/);
      const keep = lines.filter((l) => !(l.includes('"tygem_out"') && /"cmd": ?165,/.test(l)));
      if (keep.length !== lines.length) {
        await this.storage.set(DIR + n, keep.join(""));
        this.log.info(`removed ${lines.length - keep.length} logged Tygem login packets from ${n}`);
      }
    }
    await this.storage.set(mark, "done\n");
    this.names.add(".scrubbed-tygem-login");
  }

  private pathOf(server: Json, gid: Json): string {
    const key = `${server}|${String(gid)}`;
    let p = this.mine.get(key);
    if (!p) {
      const tail = `-${safeName(server)}-${safeName(gid)}.jsonl`;
      const existing = [...this.names].filter((n) => n.endsWith(tail) && /^[^-]+-/.test(n) && !n.startsWith("actions-")).sort();
      p = existing.length ? existing[existing.length - 1] : `${localStamp(this.clock()).day}${tail}`;
      this.mine.set(key, p);
    }
    return p;
  }

  isMine(server: string, gid: Json): boolean { return this.mine.has(`${server}|${String(gid)}`); }

  mineOf(server: string): Json[] {
    const out: Json[] = [];
    for (const k of this.mine.keys()) {
      const i = k.indexOf("|");
      if (k.slice(0, i) === server) out.push(k.slice(i + 1));
    }
    return out;
  }

  mark(server: Json, gid: Json, why = "") {
    if (gid === null || gid === undefined || this.isMine(server, gid)) return;
    this.pathOf(server, gid);
    this.write(server, gid, "note", { text: `started logging this game (${why})` });
  }

  private appendLine(name: string, rec: Json) {
    let line: string;
    try { line = JSON.stringify(rec) + "\n"; } catch (e) { this.log.warn(`game log write: ${errText(e)}`); return; }
    this.names.add(name);
    this.queue = this.queue.then(() => this.storage.append(DIR + name, line))
      .catch((e) => this.log.warn(`game log write: ${errText(e)}`));
  }

  write(server: Json, gid: Json, kind: string, data: Json = {}) {
    const s = localStamp(this.clock());
    const key = `${server}|${String(gid)}`;
    // A game still going whose id already has a log of a FINISHED game: a server that reuses ids (PlayOK's table
    // numbers, IGS's game numbers, KGS's channels) started a new game under it. It gets its own file, so the finished
    // game's record — and its row in Completed — is never overwritten (round 29: a new PlayOK table #128 replaced the
    // game played at the old #128). Viewing a finished game again only writes "finished", so it stays in its file.
    if (kind === "event" && data.ev === "game") this.reuseCheck(server, gid, data.game);
    this.appendTo(() => this.pathOf(server, gid), { t: s.t, iso: s.iso, kind, ...data });
  }

  /** (see write; also before the "started logging" note, so that goes into the new game's file too) */
  private reuseCheck(server: Json, gid: Json, game: Json) {
    const key = `${server}|${String(gid)}`;
    if (isObj(game) && game.phase && game.phase !== "finished" && !this.checked.has(key)) {
      this.checked.add(key);
      this.queue = this.queue.then(async () => {
        const was = this.pathOf(server, gid);        // (resolved in its turn: doesn't mark the game as ours by itself)
        if (!this.names.has(was) || !(await this.storage.stat(DIR + was).catch(() => null))) return;
        const sm = summarize((await this.storage.get(DIR + was)) ?? "");
        if (sm && sm.phase === "finished") {
          const fresh = this.freshName(server, gid);
          this.mine.set(key, fresh);
          this.names.add(fresh);
          this.log.info(`game log: ${key} is a new game under a used id — its own file ${fresh}`);
        }
      }).catch((e) => this.log.warn(`game log: ${errText(e)}`));
    } else if (isObj(game) && game.phase === "finished") {
      this.checked.delete(key);            // (the id may come back for another game later in this run)
    }
  }

  /** keys whose file was checked for a finished game this run (see write) */
  private checked = new Set<string>();

  /** A file name for this game that isn't taken: "<day>-<server>-<id>.jsonl", else "<day>.2-…", "<day>.3-…". */
  private freshName(server: Json, gid: Json): string {
    const day = localStamp(this.clock()).day, tail = `-${safeName(server)}-${safeName(gid)}.jsonl`;
    if (!this.names.has(day + tail)) return day + tail;
    for (let k = 2; ; k++) if (!this.names.has(`${day}.${k}${tail}`)) return `${day}.${k}${tail}`;
  }

  /** Append to the file the game has when the line's turn in the queue comes (a check before it may move the game). */
  private appendTo(nameOf: () => string, rec: Json) {
    let line: string;
    try { line = JSON.stringify(rec) + "\n"; } catch (e) { this.log.warn(`game log write: ${errText(e)}`); return; }
    this.queue = this.queue.then(() => { const name = nameOf(); this.names.add(name); return this.storage.append(DIR + name, line); })
      .catch((e) => this.log.warn(`game log write: ${errText(e)}`));
  }

  writeActions(data: Json) {
    const s = localStamp(this.clock());
    this.appendLine(`actions-${s.month}.jsonl`, { t: s.t, iso: s.iso, ...data });
  }

  /** Wait for every line so far to be written (history reads, tests). */
  flush(): Promise<void> { return this.queue; }

  // ---- hooks called by the hub ----
  onBroadcast(msg: Json) {
    const ev = msg?.ev, server = msg?.server;
    if (ev === "games") {                          // Home list: everything in it is mine
      for (const g of msg.games || []) this.mark(server, g?.id, "listed on Home");
      return;
    }
    if (!GAME_EVENTS.has(ev)) return;
    if (ev === "game") {
      const g = msg.game || {};
      if (g.me && !this.isMine(server, g.id)) { this.reuseCheck(server, g.id, g); this.mark(server, g.id, "I'm playing " + String(g.me)); }
      if (this.isMine(server, g.id)) this.write(server, g.id, "event", { ev: "game", game: g });
      return;
    }
    const gid = msg.game_id;
    if (this.isMine(server, gid)) {
      const rest: Json = {};
      for (const [k, v] of Object.entries(msg)) if (k !== "server") rest[k] = v;
      this.write(server, gid, "event", rest);
    }
  }

  onAction(req: Json, ok: boolean, result: Json, error: string | null, ms: number) {
    const server = req.server, op = req.op, gid = req.game_id;
    const args: Json = {};
    for (const [k, v] of Object.entries(req)) if (!["id", "op", "server", "password"].includes(k)) args[k] = v;
    const isDict = typeof result === "object" && result !== null && !Array.isArray(result);
    if (op === "open" && ok && isDict && result.me && !this.isMine(server, result.id ?? gid)) this.reuseCheck(server, result.id ?? gid, result);
    if (op === "open" && ok && isDict && result.me) this.mark(server, result.id ?? gid, "opened, I'm playing " + String(result.me));
    if (START_OPS.has(op)) {
      this.writeActions({ server, op, args, ok, error, result, ms });
      const newId = isDict ? result.game_id : null;
      if (ok && newId) {
        this.mark(server, newId, `created by ${op}`);
        this.write(server, newId, "action", { op, args, ok, result, ms });
      }
      return;
    }
    if (gid !== null && gid !== undefined && this.isMine(server, gid)
        && (GAME_OPS.has(op) || !["watchlist", "seeks", "bots", "games"].includes(op))) {
      const res = op !== "open" ? result : { snapshot: result };
      this.write(server, gid, "action", { op, args, ok, error, result: res, ms });
      if (op === "open" && ok && isDict && result.moves !== null && result.moves !== undefined)
        this.write(server, gid, "event", { ev: "game", game: result });     // so the game replays from the log
    }
  }

  raw(server: string, gid: Json, dir: "in" | "out", data: Json) {
    if (this.isMine(server, gid)) this.write(server, gid, "raw", { dir, ...data });
  }

  client(server: Json, gid: Json, text: string, extra: Json) {
    if (gid !== null && gid !== undefined && server && this.isMine(server, gid)) this.write(server, gid, "client", { text, extra: extra ?? null });
    else if (gid !== null && gid !== undefined && server) this.writeActions({ op: "client", server, game_id: gid, text, extra: extra ?? null });
    else this.writeActions({ op: "client", server: server ?? null, text, extra: extra ?? null });
  }

  // ---- completed games, read back from the logs ----
  async history(limit = 300): Promise<Json[]> {
    await this.flush();
    const files: [number, string][] = [];
    for (const n of this.names) {
      if (n.startsWith("actions-") || !n.endsWith(".jsonl")) continue;
      const st = await this.storage.stat(DIR + n).catch(() => null);
      if (st) files.push([st.mtime, n]);
    }
    files.sort((a, b) => b[0] - a[0]);
    const out: Json[] = [];
    for (const [mt, n] of files) {
      let c = this.hcache.get(n);
      if (!c || c[0] !== mt) {
        try { c = [mt, summarize((await this.storage.get(DIR + n)) ?? "")]; }
        catch (e) { this.log.warn(`history ${n}: ${errText(e)}`); continue; }
        this.hcache.set(n, c);
      }
      const s = c[1];
      // (a game IGS restarted under a new number isn't a completed game: it goes on under that one)
      // (nor is a PlayOK table that closed before its first move)
      if (s && s.phase === "finished" && s.color && s.outcome !== "continued"
          && !(s.moves === 0 && !s.winner && /closed before the game started/.test(String(s.outcome)))) out.push({ ...s, log: n });   // (log: which file: two games can share an id)
      if (out.length >= limit) break;
    }
    return out;
  }

  /** A server's games whose log still says they're going (in play or being counted), with their last board and when
   *  their log last had news of them (seconds), newest first. Games ConnorGo saw end aren't here. */
  async unfinished(server: string): Promise<{ id: string; log: string; t: number | null; iso: string | null; game: Json }[]> {
    await this.flush();
    const tail = `-${safeName(server)}-`;
    const out: { id: string; log: string; t: number | null; iso: string | null; game: Json }[] = [];
    for (const n of this.names) {
      if (n.startsWith("actions-") || !n.endsWith(".jsonl") || !n.includes(tail)) continue;
      // the summary (kept per file until it changes) says which are still going; only those are read again
      const st = await this.storage.stat(DIR + n).catch(() => null);
      if (!st) continue;
      let c = this.hcache.get(n);
      if (!c || c[0] !== st.mtime) {
        try { c = [st.mtime, summarize((await this.storage.get(DIR + n)) ?? "")]; } catch { continue; }
        this.hcache.set(n, c);
      }
      if (!c[1] || !c[1].phase || c[1].phase === "finished" || !c[1].color) continue;
      let text: string | null;
      try { text = await this.storage.get(DIR + n); } catch { continue; }
      const [, iso, t, g] = readLog(text ?? "");
      if (!g || String(g.server ?? server) !== server || !g.phase || g.phase === "finished") continue;
      if (g.me !== "black" && g.me !== "white") continue;          // (only the person's own games)
      if (!n.endsWith(`-${safeName(server)}-${safeName(g.id)}.jsonl`)) continue;
      out.push({ id: String(g.id), log: n, t: typeof t === "number" ? t : null, iso, game: g });
    }
    return out.sort((a, b) => (b.t ?? 0) - (a.t ?? 0));
  }

  /** Finish a game in its own log file (`log`, from unfinished()), with the board given. `at`: the time it's dated
   *  (its last news, so Completed shows when it ended rather than when ConnorGo found out). */
  closeLogged(log: string, game: Json, at: { t: number | null; iso: string | null }) {
    if (!this.names.has(log) || log.includes("/")) return;
    const s = localStamp(this.clock());
    this.appendTo(() => log, { t: at.t ?? s.t, iso: at.iso ?? s.iso, kind: "event", ev: "game", game });
    this.queue = this.queue.then(() => { this.hcache.delete(log); });
  }

  /** The last frames ConnorGo exchanged with the server for one game ("raw" lines, with what ConnorGo was asked to
   *  do), newest last, secrets taken out: the Connection log the person can look at. */
  async frames(server: Json, gid: Json, limit = 200): Promise<Json[]> {
    await this.flush();
    const tail = `-${safeName(server)}-${safeName(gid)}.jsonl`;
    const name = this.isMine(server, gid) ? this.pathOf(server, gid)
      : [...this.names].filter((n) => n.endsWith(tail) && !n.startsWith("actions-")).sort().pop();
    const text = name ? await this.storage.get(DIR + name) : null;
    if (text === null || text === undefined) return [];
    const out: Json[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let r: Json;
      try { r = JSON.parse(line); } catch { continue; }
      if (r.kind === "raw") { const { t, iso, kind, dir, ...rest } = r; void t; void kind; out.push({ iso, dir, data: redact(rest) }); }
      else if (r.kind === "action") out.push({ iso: r.iso, dir: "op", data: redact({ op: r.op, args: r.args, ok: r.ok, error: r.error ?? null }) });
    }
    return out.slice(-Math.max(1, Math.min(1000, limit)));
  }

  /** A logged game's board. `log`: the file a Completed row came from (two games can share an id: a server's reused
   *  table or game number), so that row opens that game. */
  async snapshot(server: Json, gid: Json, log?: Json): Promise<Json> {
    await this.flush();
    let name: string | undefined;
    const tail0 = `-${safeName(server)}-${safeName(gid)}.jsonl`;
    if (typeof log === "string" && this.names.has(log) && log.endsWith(tail0) && !log.includes("/")) name = log;
    else if (this.isMine(server, gid)) name = this.pathOf(server, gid);
    else {
      const tail = `-${safeName(server)}-${safeName(gid)}.jsonl`;
      name = [...this.names].filter((n) => n.endsWith(tail) && !n.startsWith("actions-")).sort()[0];
    }
    const text = name ? await this.storage.get(DIR + name) : null;
    if (text === null) throw new Error("No record of that game");
    const g = readLog(text, gid)[3];
    if (!g) throw new Error("That game's record has no board in it");
    return g;
  }
}
