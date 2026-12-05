/** A fake platform for tests: scripted HTTP, WebSockets we can push messages into, in-memory storage. */
import type { HttpRequest, HttpResponse, Platform, WebSocketConn } from "../src/platform";

export class FakeWs implements WebSocketConn {
  sent: unknown[] = [];
  /** what was sent while the socket was silently dead (nothing reaches the server) */
  lost: unknown[] = [];
  closed = false;
  /** a network that dropped without a close frame: sends go nowhere, nothing arrives, no close event */
  silent = false;
  private msgFns: ((t: string) => void)[] = [];
  private closeFns: ((r: string) => void)[] = [];
  constructor(public url: string, public headers: Record<string, string>) {}
  send(text: string) { (this.silent ? this.lost : this.sent).push(JSON.parse(text)); }
  close() { if (this.closed) return; this.closed = true; for (const f of this.closeFns) f("closed"); }
  onMessage(fn: (t: string) => void) { this.msgFns.push(fn); }
  onClose(fn: (r: string) => void) { this.closeFns.push(fn); }
  push(msg: unknown) { if (this.silent) return; for (const f of this.msgFns) f(JSON.stringify(msg)); }
}

export type Route = (req: HttpRequest) => Partial<HttpResponse> | undefined;

export function fakePlatform(routes: Route[]) {
  const files = new Map<string, string>();
  const mtimes = new Map<string, number>();
  let tick = 0;
  const requests: HttpRequest[] = [];
  const sockets: FakeWs[] = [];
  const logs: string[] = [];
  const platform: Platform = {
    kind: "desktop", version: "9.9.9-test",
    http: {
      async request(req) {
        requests.push(req);
        await new Promise((r) => setImmediate(r));    // a real network never answers in the same tick
        for (const r of routes) {
          const res = r(req);
          if (res) return { status: 200, url: req.url, headers: {}, setCookies: [], text: "", ...res };
        }
        return { status: 404, url: req.url, headers: {}, setCookies: [], text: "not found" };
      },
    },
    ws: { async connect(url, headers) { const s = new FakeWs(url, headers || {}); sockets.push(s); return s; } },
    sockets: { async connect() { throw new Error("no sockets in tests"); } },
    storage: {
      async get(k) { return files.get(k) ?? null; },
      async set(k, v) { files.set(k, v); },
      async remove(k) { files.delete(k); },
      async list(p) { return [...files.keys()].filter((k) => k.startsWith(p)); },
      async append(k, v) { files.set(k, (files.get(k) ?? "") + v); mtimes.set(k, ++tick); },
      async stat(k) { return files.has(k) ? { mtime: mtimes.get(k) ?? 0, size: files.get(k)!.length } : null; },
    },
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
  };
  return { platform, files, requests, sockets, logs };
}

export async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A page connected to the hub, keeping what it was sent. */
export function fakeClient() {
  const got: any[] = [];
  return { got, closed: false, send(t: string) { got.push(JSON.parse(t)); }, close() { this.closed = true; } };
}
