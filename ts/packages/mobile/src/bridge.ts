/**
 * In the app the page talks to the core in the same JavaScript, not to a server: this makes the page's
 * `new WebSocket(".../ws")` and `fetch("/api/...")` reach the hub and the api functions directly, so the page itself
 * is the very same file the desktop serves.
 */
import { api, copy, report, update as upd, type Hub, type Client } from "@gobana/core";
import qrcode from "qrcode-generator";

const realFetch = window.fetch.bind(window);
const RealWebSocket = window.WebSocket;
export const OAUTH_BASE = "com.gobana.app:/";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function apiRoute(hub: Hub, path: string, method: string, body: unknown): Promise<Response> {
  const post = method === "POST";
  const reply = (r: api.ApiResult) => jsonResponse(r.body, r.status);
  if (path === "/api/logins") return reply(await api.logins(hub));
  if (path === "/api/login" && post) return reply(await api.login(hub, body));
  if (path === "/api/settings") return reply(await api.settings(hub, method, post ? body : undefined));
  if (path === "/api/ogs-oauth") return reply(await api.ogsOauth(hub, OAUTH_BASE));
  if (path === "/api/ogs-oauth/start" && post) return reply(await api.ogsOauthStart(body, OAUTH_BASE));
  if (path === "/api/ogs-oauth/remove" && post) return reply(await api.ogsOauthRemove(hub));
  if (path === "/api/update") return jsonResponse({ ...hub.update, can_update: false, checks_on: await upd.updateChecksOn(hub),
                                                    why_not: "update the app from the App Store or Google Play (or the new APK)" });
  if (path === "/api/update/check" && post) { await upd.checkUpdate(hub); return jsonResponse({ ...hub.update, ok: !hub.update.error }); }
  if (path === "/api/update/run" && post) return jsonResponse({ ok: false, error: "update the app from its store" });
  // Android: the app's own updates (Me → Updates)
  if (path.startsWith("/api/app-update/") && post) {
    const u = hub.appUpdater;
    if (!u) return jsonResponse({ ok: false, error: "the app updates itself only on Android" }, 404);
    const b = (body ?? {}) as Record<string, unknown>;
    try {
      const what = path.slice("/api/app-update/".length);
      if (what === "check") await u.check(true);
      else if (what === "install") await u.installNow();
      else if (what === "allow") await u.allowInstalls();
      else if (what === "seen") u.seen(b.what);
      else if (what === "settings") {
        if ("channel" in b) await u.setChannel(b.channel);
        if ("auto" in b) await u.setAuto(Boolean(b.auto));
      } else return jsonResponse({ ok: false, error: "not available in the app" }, 404);
      return jsonResponse({ ok: true, app: u.state });
    } catch (e) { return jsonResponse({ ok: false, error: (e as Error).message || String(e) }); }
  }
  if (path === "/api/report/status")return reply(await report.reportStatus(hub));
  if (path === "/api/report/preview" && post) return reply(await report.reportPreview(hub, body));
  if (path === "/api/report/send" && post) return reply(await report.reportSend(hub, body));
  if (path === "/api/report/page" && post) return reply(await report.reportPage(hub, body as any));
  if (path === "/api/copy/receive" && post) return reply(await copy.receive(hub, (body as any)?.code, (body as any)?.passphrase));
  if (path === "/api/qr" && post) {
    const text = typeof (body as any)?.text === "string" ? (body as any).text : "";
    if (!text || text.length > 2000) return jsonResponse({ ok: false, error: "text: 1 to 2000 characters" }, 400);
    const qr = qrcode(0, "L");
    qr.addData(text);
    qr.make();
    return jsonResponse({ ok: true, svg: qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true }) });
  }
  if (path === "/api/copy/start" && post)
    return jsonResponse({ ok: false, error: "copy from a computer: open Gobana there, then Me → Copy to another device" });
  // the offline copy: a code (text or QR) and a passphrase, no computer needed (round 48)
  if (path === "/api/copy/offline" && post) {
    try {
      const r = await copy.offlineCode(hub);
      let svg = "";
      if (r.code.length <= 2900) {           // bigger doesn't fit a QR code: then it goes as text only
        try { const qr = qrcode(0, "L"); qr.addData(r.code); qr.make(); svg = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true }); } catch { svg = ""; }
      }
      return jsonResponse({ ok: true, ...r, svg });
    } catch (e) { return jsonResponse({ ok: false, error: (e as Error).message || String(e) }); }
  }
  return jsonResponse({ ok: false, error: "not available in the app" }, 404);
}

export function installBridge(hubReady: Promise<Hub>) {
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return realFetch(input, init);
    const method = (init?.method || "GET").toUpperCase();
    let body: unknown;
    try { body = init?.body ? JSON.parse(String(init.body)) : undefined; } catch { body = undefined; }
    return apiRoute(await hubReady, url.pathname, method, body);
  };

  /** What the page sees as its WebSocket to "/ws". */
  class AppSocket extends EventTarget {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    readyState = 0;
    url: string;
    onopen: ((e: Event) => void) | null = null;
    onmessage: ((e: MessageEvent) => void) | null = null;
    onclose: ((e: CloseEvent) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    private hub: Hub | null = null;
    private client: Client;
    constructor(url: string) {
      super();
      this.url = url;
      const self = this;
      this.client = {
        send: async (text: string) => { if (self.readyState === 1) self.fire("message", new MessageEvent("message", { data: text })); },
        close: () => self.close(),
        get closed() { return self.readyState !== 1; },
      };
      void hubReady.then(async (hub) => {
        if (this.readyState !== 0) return;
        this.hub = hub;
        this.readyState = 1;
        this.fire("open", new Event("open"));
        await hub.connect(this.client);
      });
    }
    private fire(type: string, e: Event) {
      const h = (this as any)["on" + type];
      // the page's handlers run like a real socket's: later, never inside the caller's stack
      setTimeout(() => { if (h) h.call(this, e); this.dispatchEvent(e); }, 0);
    }
    send(text: string) {
      if (this.readyState !== 1 || !this.hub) throw new Error("not open");
      let req: unknown;
      try { req = JSON.parse(text); } catch { return; }
      if (req && typeof req === "object") void this.hub.handle(this.client, req);
    }
    close() {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      this.hub?.disconnect(this.client);
      this.fire("close", new CloseEvent("close", { code: 1000 }));
    }
  }
  window.WebSocket = function (url: string | URL, protocols?: string | string[]) {
    const u = new URL(String(url), location.href);
    if (u.host === location.host && u.pathname === "/ws") return new AppSocket(u.href);
    return new RealWebSocket(url, protocols);
  } as unknown as typeof WebSocket;
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
}
