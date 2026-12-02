/** The desktop platform: Node's fetch, the ws package, net/tls sockets, files in ~/.connorgo. */
import { mkdirSync, openSync, fstatSync, writeSync, closeSync, renameSync, promises as fsp } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import * as net from "node:net";
import { hostname } from "node:os";
import * as tls from "node:tls";
import WebSocket from "ws";
import type { Platform, Storage, Logger, HttpResponse, WebSocketConn, SocketConn } from "@connorgo/core";

export function fileStorage(home: string): Storage {
  const root = resolve(home);
  const pathOf = (key: string) => {
    const p = resolve(root, key);
    if (!p.startsWith(root + sep) || key.includes("\0")) throw new Error(`bad storage key ${key}`);
    return p;
  };
  // logins stay private: their folder 0700 and files 0600 (same as the Python version)
  const secret = (key: string) => key.startsWith("logins/");
  return {
    async get(key) {
      try { return await fsp.readFile(pathOf(key), "utf8"); }
      catch (e: any) { if (e.code === "ENOENT") return null; throw e; }
    },
    async set(key, value) {
      const p = pathOf(key);
      await fsp.mkdir(dirname(p), { recursive: true, mode: 0o700 });
      const tmp = p + ".tmp";
      await fsp.writeFile(tmp, value, { encoding: "utf8", mode: secret(key) ? 0o600 : 0o644 });
      if (secret(key)) await fsp.chmod(tmp, 0o600).catch(() => {});
      await fsp.rename(tmp, p);
    },
    async remove(key) {
      await fsp.rm(pathOf(key), { force: true });
    },
    async append(key, text) {
      const p = pathOf(key);
      await fsp.mkdir(dirname(p), { recursive: true, mode: 0o700 });
      await fsp.appendFile(p, text, { encoding: "utf8", mode: secret(key) ? 0o600 : 0o644 });
    },
    async stat(key) {
      try { const s = await fsp.stat(pathOf(key)); return { mtime: s.mtimeMs, size: s.size }; }
      catch (e: any) { if (e.code === "ENOENT") return null; throw e; }
    },
    async list(prefix) {
      const out: string[] = [];
      const walk = async (rel: string) => {
        let ents;
        try { ents = await fsp.readdir(join(root, rel), { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          const k = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) await walk(k); else if (k.startsWith(prefix)) out.push(k);
        }
      };
      await walk(prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "");
      return out;
    },
  };
}

/** Log to the terminal (when there is one) and to ~/.connorgo/connorgo.log, kept under about 1 MB. */
export function fileLogger(home: string, quiet = false): Logger {
  const file = join(home, "connorgo.log");
  let fd: number | null = null, size = 0;
  const open = () => {
    try { fd = openSync(file, "a", 0o600); size = fstatSync(fd).size; } catch { fd = null; }   // read-only home: terminal only
  };
  try { mkdirSync(home, { recursive: true, mode: 0o700 }); } catch { /* reported by open() */ }
  open();
  const line = (level: string, msg: string) => {
    const s = `${new Date().toISOString().replace("T", " ").slice(0, 23)} ${level} ${msg}\n`;
    if (!quiet) process.stderr.write(s);
    if (fd === null) return;
    try {
      size += writeSync(fd, s);
      if (size > 1_000_000) {               // keep one old file, like the Python version
        closeSync(fd);
        try { renameSync(file, file + ".1"); } catch { /* another copy rotated it */ }
        open();
      }
    } catch { /* disk full: keep going */ }
  };
  return {
    info: (m) => line("INFO", m),
    warn: (m) => line("WARNING", m),
    error: (m, e) => line("ERROR", e ? `${m}: ${(e as Error)?.stack || e}` : m),
  };
}

export function nodePlatform(home: string, version: string, log: Logger): Platform {
  return {
    kind: "desktop",
    version,
    deviceName: hostname(),
    log,
    storage: fileStorage(home),
    http: {
      async request(req): Promise<HttpResponse> {
        const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body,
                                         signal: AbortSignal.timeout(req.timeoutMs ?? 20000) });
        const headers: Record<string, string> = {};
        r.headers.forEach((v, k) => { headers[k] = v; });
        return { status: r.status, url: r.url || req.url, headers, setCookies: r.headers.getSetCookie?.() ?? [], text: await r.text() };
      },
    },
    ws: {
      connect(url, headers): Promise<WebSocketConn> {
        return new Promise((resolve, reject) => {
          const ws = new WebSocket(url, { headers, maxPayload: 0, handshakeTimeout: 20000 });
          const closeFns: ((r: string) => void)[] = [];
          let closed = false;
          const fireClose = (why: string) => { if (closed) return; closed = true; for (const f of closeFns) f(why); };
          ws.once("open", () => resolve({
            send: (t) => ws.send(t),
            sendBinary: (b) => ws.send(b, { binary: true }),
            close: () => { try { ws.close(); } catch { /* already */ } fireClose("closed"); },
            onMessage: (fn) => ws.on("message", (d, isBinary) => { if (!isBinary) fn(d.toString()); }),
            onBinary: (fn) => ws.on("message", (d, isBinary) => {
              if (!isBinary) return;
              const b = Array.isArray(d) ? Buffer.concat(d) : Buffer.from(d as ArrayBuffer);
              fn(new Uint8Array(b.buffer, b.byteOffset, b.length));
            }),
            onClose: (fn) => { closeFns.push(fn); if (closed) fn("closed"); },
          }));
          ws.once("error", (e) => { reject(e); fireClose(String(e)); });
          ws.once("close", (code) => fireClose(`closed (${code})`));
        });
      },
    },
    sockets: {
      connect(host, port, opts = {}): Promise<SocketConn> {
        return new Promise((resolve, reject) => {
          const s = opts.tls ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
          const closeFns: ((r: string) => void)[] = [];
          let closed = false;
          const fireClose = (why: string) => { if (closed) return; closed = true; for (const f of closeFns) f(why); };
          const timer = setTimeout(() => { s.destroy(new Error("connection timed out")); }, opts.timeoutMs ?? 20000);
          s.once(opts.tls ? "secureConnect" : "connect", () => {
            clearTimeout(timer);
            resolve({
              write: (d) => { s.write(d); },
              close: () => { s.destroy(); fireClose("closed"); },
              onData: (fn) => s.on("data", (d: Uint8Array) => fn(d)),
              onClose: (fn) => { closeFns.push(fn); if (closed) fn("closed"); },
            });
          });
          s.once("error", (e) => { clearTimeout(timer); reject(e); fireClose(String(e)); });
          s.once("close", () => fireClose("closed"));
        });
      },
    },
  };
}
