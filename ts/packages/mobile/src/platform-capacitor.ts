/** The Platform for phones and tablets: network through the ConnorNet plugin, records in the app's private folder. */
import { Filesystem, Directory, Encoding } from "@capacitor/filesystem";
import { Capacitor } from "@capacitor/core";
import type { Platform, Storage, Logger, WebSocketConn, SocketConn, LanListener, LanUdp, report } from "@gobana/core";
import { ConnorNet, type NetEvent, type LanEvent } from "./connornet";

const b64 = (d: Uint8Array) => { let s = ""; for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode(...d.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s: string) => { const b = atob(s); const o = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) o[i] = b.charCodeAt(i); return o; };

/** One listener per event type, routed to the connection by id. */
const routes = { ws: new Map<string, (e: NetEvent) => void>(), tcp: new Map<string, (e: NetEvent) => void>(),
                 lan: new Map<string, (e: LanEvent) => void>() };
let listening: Promise<unknown> | null = null;
function listen() {
  listening ??= Promise.all([
    ConnorNet.addListener("ws", (e) => routes.ws.get(e.id)?.(e)),
    ConnorNet.addListener("tcp", (e) => routes.tcp.get(e.id)?.(e)),
    ConnorNet.addListener("lan", (e: LanEvent) => routes.lan.get(e.type === "accept" ? e.listener ?? "" : e.id)?.(e)),
  ]);
  return listening;
}

/** A connection by its plugin id: the same wrapper for ones we opened and ones a listener accepted. */
function tcpConn(id: string): SocketConn {
  let onData: (d: Uint8Array) => void = () => {};
  const closers: ((r: string) => void)[] = [];
  let closed = false;
  const fireClose = (r: string) => { if (closed) return; closed = true; routes.tcp.delete(id); for (const f of closers) f(r); };
  routes.tcp.set(id, (e) => { if (e.type === "data") onData(unb64(e.b64 ?? "")); else if (e.type === "close") fireClose(e.reason || "closed"); });
  return {
    write: (d) => { void ConnorNet.tcpWrite({ id, b64: b64(d) }).catch(() => fireClose("write failed")); },
    close: () => { void ConnorNet.tcpClose({ id }).catch(() => {}); fireClose("closed"); },
    onData: (fn) => { onData = fn; },
    onClose: (fn) => { if (closed) fn("closed"); else closers.push(fn); },
  };
}

/** Records under the app's private data folder ("gobana/<key>"): not visible to other apps or in backups' clear text. */
export function appStorage(): Storage {
  const dir = Directory.Data;
  const p = (k: string) => {
    if (k.includes("..") || k.startsWith("/") || k.includes("\0")) throw new Error(`bad storage key ${k}`);
    return `gobana/${k}`;
  };
  const parent = (k: string) => p(k).split("/").slice(0, -1).join("/");
  const ensure = async (k: string) => { try { await Filesystem.mkdir({ path: parent(k), directory: dir, recursive: true }); } catch { /* exists */ } };
  return {
    async get(k) {
      try { return String((await Filesystem.readFile({ path: p(k), directory: dir, encoding: Encoding.UTF8 })).data); }
      catch { return null; }
    },
    async set(k, v) {
      await ensure(k);
      await Filesystem.writeFile({ path: p(k) + ".tmp", directory: dir, data: v, encoding: Encoding.UTF8 });
      await Filesystem.rename({ from: p(k) + ".tmp", to: p(k), directory: dir, toDirectory: dir });
    },
    async remove(k) { try { await Filesystem.deleteFile({ path: p(k), directory: dir }); } catch { /* gone */ } },
    async list(prefix) {
      const out: string[] = [];
      const walk = async (rel: string) => {
        let r;
        try { r = await Filesystem.readdir({ path: rel ? `gobana/${rel}` : "gobana", directory: dir }); } catch { return; }
        for (const f of r.files) {
          const k = rel ? `${rel}/${f.name}` : f.name;
          if (f.type === "directory") await walk(k); else if (k.startsWith(prefix)) out.push(k);
        }
      };
      await walk(prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "");
      return out;
    },
    async append(k, v) {
      await ensure(k);
      try { await Filesystem.appendFile({ path: p(k), directory: dir, data: v, encoding: Encoding.UTF8 }); }
      catch { await Filesystem.writeFile({ path: p(k), directory: dir, data: v, encoding: Encoding.UTF8 }); }
    },
    async stat(k) {
      try { const s = await Filesystem.stat({ path: p(k), directory: dir }); return { mtime: Number(s.mtime), size: Number(s.size) }; }
      catch { return null; }
    },
  };
}

/** A log kept in memory (the last 400 lines) for problem reports and Me → App log, on the console, and passed to
 *  `sink` (the app: logcat with tag Gobana, and the log file gobana/gobana.log). */
export function memoryLogger(sink?: (lvl: string, line: string) => void): Logger & { lines: string[] } {
  const lines: string[] = [];
  const add = (lvl: string, m: string) => {
    const s = `${new Date().toISOString().replace("T", " ").slice(0, 23)} ${lvl} ${m}`;
    lines.push(s); if (lines.length > 400) lines.shift();
    (lvl === "ERROR" ? console.error : console.log)(s);
    try { sink?.(lvl, s); } catch { /* the log never stops the app */ }
  };
  return { lines, info: (m) => add("INFO", m), warn: (m) => add("WARNING", m),
           error: (m, e) => add("ERROR", e ? `${m}: ${(e as Error)?.stack || e}` : m) };
}

/** The app's log file (gobana/gobana.log in the app's data): lines written in batches every 2 s, the file cut to
 *  its last half once it passes 400 KB. */
export function fileLog(storage: Storage, key = "gobana.log", maxBytes = 400_000): (line: string) => void {
  let buf: string[] = [], timer: ReturnType<typeof setTimeout> | null = null, busy = Promise.resolve();
  const flush = () => {
    timer = null;
    const text = buf.join(""); buf = [];
    if (!text) return;
    busy = busy.then(async () => {
      await storage.append(key, text);
      const st = await storage.stat(key);
      if (st && st.size > maxBytes) {
        const all = (await storage.get(key)) ?? "";
        const keep = all.slice(-Math.floor(maxBytes / 2));
        await storage.set(key, keep.slice(keep.indexOf("\n") + 1));
      }
    }).catch(() => {});
  };
  return (line) => { buf.push(line + "\n"); if (!timer) timer = setTimeout(flush, 2000); };
}

export function capacitorPlatform(version: string, log: ReturnType<typeof memoryLogger>): Platform {
  return {
    kind: "mobile",
    version,
    deviceName: undefined,
    storage: appStorage(),
    log,
    http: {
      async request(req) {
        return ConnorNet.httpRequest({ method: req.method, url: req.url, headers: req.headers ?? {}, body: req.body, timeoutMs: req.timeoutMs ?? 20000 });
      },
    },
    ws: {
      async connect(url, headers): Promise<WebSocketConn> {
        await listen();
        const { id } = await ConnorNet.wsConnect({ url, headers: headers ?? {} });
        let onText: (t: string) => void = () => {}, onBin: (d: Uint8Array) => void = () => {};
        const closers: ((r: string) => void)[] = [];
        let closed = false;
        const fireClose = (r: string) => { if (closed) return; closed = true; routes.ws.delete(id); for (const f of closers) f(r); };
        routes.ws.set(id, (e) => {
          if (e.type === "text") onText(e.text ?? "");
          else if (e.type === "binary") onBin(unb64(e.b64 ?? ""));
          else if (e.type === "close") fireClose(e.reason || "closed");
        });
        return {
          send: (text) => { void ConnorNet.wsSend({ id, text }).catch(() => fireClose("send failed")); },
          sendBinary: (d) => { void ConnorNet.wsSend({ id, b64: b64(d) }).catch(() => fireClose("send failed")); },
          close: () => { void ConnorNet.wsClose({ id }).catch(() => {}); fireClose("closed"); },
          onMessage: (fn) => { onText = fn; },
          onBinary: (fn) => { onBin = fn; },
          onClose: (fn) => { if (closed) fn("closed"); else closers.push(fn); },
        };
      },
    },
    sockets: {
      async connect(host, port, opts): Promise<SocketConn> {
        await listen();
        const { id } = await ConnorNet.tcpConnect({ host, port, tls: Boolean(opts?.tls), timeoutMs: opts?.timeoutMs ?? 15000 });
        return tcpConn(id);
      },
    },
    lan: {
      async address() { try { return (await ConnorNet.lanAddress()).ip ?? null; } catch { return null; } },
      async listen(port): Promise<LanListener> {
        await listen();
        const { id, port: p } = await ConnorNet.lanListen({ port });
        let onConn: (c: SocketConn, from: string) => void = (c) => c.close();
        routes.lan.set(id, (e) => {
          if (e.type !== "accept") return;
          // wrap first, then let the plugin start reading, so no data arrives before there's someone to take it
          const c = tcpConn(e.id);
          onConn(c, e.from ?? "");
          void ConnorNet.lanRead({ id: e.id }).catch(() => c.close());
        });
        return { port: p, onConnection: (fn) => { onConn = fn; }, close: () => { routes.lan.delete(id); void ConnorNet.lanUnlisten({ id }).catch(() => {}); } };
      },
      async udp(port): Promise<LanUdp> {
        await listen();
        const { id } = await ConnorNet.udpOpen({ port });
        let onMsg: (t: string, from: string) => void = () => {};
        routes.lan.set(id, (e) => { if (e.type === "udp") onMsg(e.text ?? "", e.from ?? ""); });
        return {
          send: (text, host, p) => { void ConnorNet.udpSend({ id, text, host, port: p }).catch(() => {}); },
          onMessage: (fn) => { onMsg = fn; },
          close: () => { routes.lan.delete(id); void ConnorNet.udpClose({ id }).catch(() => {}); },
        };
      },
    },
    diagnostics: async (): Promise<report.DiagInfo> => ({
      os: `${Capacitor.getPlatform()} (${navigator.userAgent.slice(0, 120)})`, runtime: "App (Capacitor)", logTail: log.lines.slice(-40),
    }),
    recentLog: async () => log.lines.slice(),     // the last 400 lines (the Report button)
  };
}
