/** The local web server: the page, its /ws connection and /api endpoints, all behind the guard. */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { WebSocketServer, type WebSocket } from "ws";
import qrcode from "qrcode-generator";
import { api, report, update as upd, type Hub, type Client } from "@connorgo/core";
import { howInstalled, runUpdate, RAW } from "./updater";
import { guard, sameOrigin } from "./guard";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json",
};

export interface ServerOptions { hub: Hub; staticDir: string; port: number; env?: NodeJS.ProcessEnv }

function send(res: ServerResponse, status: number, body: string | Buffer, type = "text/plain; charset=utf-8",
              extra: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": type, "X-Content-Type-Options": "nosniff", ...extra });
  res.end(body);
}
const json = (res: ServerResponse, status: number, body: unknown, noStore = false) =>
  send(res, status, JSON.stringify(body), "application/json; charset=utf-8", noStore ? { "Cache-Control": "no-store" } : {});

async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > limit) throw new Error("too large");
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks);
  let text = raw.toString("utf8");
  if (text.includes("\ufffd")) text = raw.toString("latin1");   // Windows PowerShell 5.1 sends ANSI by default
  return text ? JSON.parse(text) : {};
}

function publicBase(req: IncomingMessage): string {
  const proto = (req.headers["x-forwarded-proto"] as string) || "http";
  const host = (req.headers["x-forwarded-host"] as string) || req.headers.host || "localhost";
  return `${proto}://${host}`;
}

/** True when this page was opened through some other address (a reverse proxy, a LAN name, Tailscale). */
function openedRemotely(req: IncomingMessage): boolean {
  const h = (req.headers.host || "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return !["localhost", "127.0.0.1", "::1"].includes(h);
}

function tailscaleExe(): string | null {
  for (const p of ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe"])
    if (existsSync(p)) return p;
  return "tailscale";
}

/** Run tailscale with no console window. [stdout, null] or [null, error]. */
function tailscale(args: string[], timeoutMs = 8000): Promise<[string | null, string | null]> {
  return new Promise((resolve) => {
    execFile(tailscaleExe()!, args, { timeout: timeoutMs, windowsHide: true }, (err, out, errOut) => {
      if (err && (err as any).code === "ENOENT") return resolve([null, "Tailscale isn't installed on this computer"]);
      if (err && (err as any).killed) return resolve([null, "tailscale didn't answer in time"]);
      if (err) return resolve([null, (String(errOut || out).trim().slice(0, 300)) || `tailscale exited with ${(err as any).code}`]);
      resolve([out, null]);
    });
  });
}

export function makeServer(o: ServerOptions): Server {
  const env = o.env ?? process.env;
  const { hub } = o;
  const staticRoot = resolve(o.staticDir);

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", "http://x");
    const path = url.pathname, method = req.method || "GET";
    const post = method === "POST";
    if (post && !sameOrigin(req, env)) return json(res, 403, { ok: false, error: "bad origin" });
    const body = async () => { try { return await readBody(req); } catch { return undefined; } };
    const reply = (r: api.ApiResult) => r.location ? send(res, 302, "", "text/plain", { Location: r.location })
                                                    : json(res, r.status, r.body, true);

    if (path === "/" && method === "GET") {
      return send(res, 200, await readFile(join(staticRoot, "index.html")), MIME[".html"], { "Cache-Control": "no-cache" });
    }
    if (path.startsWith("/static/") && method === "GET") {
      const p = resolve(staticRoot, decodeURIComponent(path.slice("/static/".length)));
      if (!p.startsWith(staticRoot + sep)) return send(res, 404, "not found");
      try { return send(res, 200, await readFile(p), MIME[extname(p)] || "application/octet-stream"); }
      catch { return send(res, 404, "not found"); }
    }
    if (path === "/api/logins" && method === "GET") return reply(await api.logins(hub));
    if (path === "/api/login" && post) {
      const b = await body();
      return b === undefined ? json(res, 400, { ok: false, error: "bad request" }) : reply(await api.login(hub, b));
    }
    if (path === "/api/settings") return reply(await api.settings(hub, method, post ? await body() : undefined));
    if (path === "/api/ogs-oauth" && method === "GET") return reply(await api.ogsOauth(hub, publicBase(req)));
    if (path === "/api/ogs-oauth/start" && post) return reply(await api.ogsOauthStart(await body(), publicBase(req)));
    if (path === "/api/ogs-oauth/remove" && post) return reply(await api.ogsOauthRemove(hub));
    if (path === "/oauth/ogs/callback" && method === "GET")
      return reply(await api.ogsOauthCallback(hub, Object.fromEntries(url.searchParams)));
    if (path === "/api/qr" && method === "GET") {
      const u = url.searchParams.get("u") || "";
      if (!/^https?:\/\//.test(u) || u.length > 300) return send(res, 400, "u must be an http(s) link of 300 characters or fewer");
      const qr = qrcode(0, "M");
      qr.addData(u);
      qr.make();
      return send(res, 200, qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true }), "image/svg+xml", { "Cache-Control": "no-store" });
    }
    if (path === "/api/phone" && method === "GET") {
      if (openedRemotely(req)) return json(res, 200, { already: true, url: publicBase(req) }, true);
      const [out, err] = await tailscale(["status", "--json"]);
      if (out === null) return json(res, 200, { installed: !(err || "").includes("isn't installed"), error: err }, true);
      let st: any;
      try { st = JSON.parse(out); } catch { return json(res, 200, { installed: true, error: "couldn't read tailscale status" }, true); }
      const dns = String(st?.Self?.DNSName || "").replace(/\.$/, "");
      const [sout] = await tailscale(["serve", "status", "--json"]);
      const serving = Boolean(sout && [`:${o.port}`, `127.0.0.1:${o.port}`, `localhost:${o.port}`].some((x) => sout.includes(x)));
      return json(res, 200, { installed: true, running: st?.BackendState === "Running", dns_name: dns, serving,
                              url: dns ? `https://${dns}` : null, command: `tailscale serve --bg ${o.port}` }, true);
    }
    if (path === "/api/phone/serve" && post) {
      if (openedRemotely(req))
        return json(res, 200, { ok: false, error: "ConnorGo is already reachable at this address; set up phone access from the computer itself" });
      const [out, err] = await tailscale(["serve", "--bg", String(o.port)], 20000);
      if (out === null) {
        const e = (err || "failed").toLowerCase();
        const hint = e.includes("access denied") || e.includes("permission")
          ? " — on Linux, run it once yourself with sudo, or first run: sudo tailscale set --operator=$USER" : "";
        return json(res, 200, { ok: false, error: (err || "failed") + hint });
      }
      return json(res, 200, { ok: true });
    }
    if (path === "/api/update" && method === "GET") {
      const [can, why] = howInstalled();
      return json(res, 200, { ...hub.update, can_update: can, why_not: why, checks_on: await upd.updateChecksOn(hub) }, true);
    }
    if (path === "/api/update/check" && post) {
      await upd.checkUpdate(hub, RAW);
      return json(res, 200, { ...hub.update, ok: !hub.update.error });
    }
    if (path === "/api/update/run" && post) return json(res, 200, await runUpdate(hub));
    if (path === "/api/report/status" && method === "GET") return reply(await report.reportStatus(hub));
    if (path === "/api/report/preview" && post) return reply(await report.reportPreview(hub, await body()));
    if (path === "/api/report/send" && post) {
      const b = await body();
      return b === undefined ? json(res, 400, { ok: false, error: "bad request" }) : reply(await report.reportSend(hub, b));
    }
    return send(res, 404, "not found");
  }

  const server = createServer((req, res) => {
    const refused = guard(req, env);
    if (refused) {
      if (!refused.includes("is private")) hub.platform.log.warn(`refused a request for unknown host ${JSON.stringify((req.headers.host || "").slice(0, 80))}`);
      return send(res, 403, refused, "text/html; charset=utf-8");
    }
    route(req, res).catch((e) => {
      hub.platform.log.error(`${req.method} ${req.url}`, e);
      if (!res.headersSent) send(res, 500, "error");
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url || "/", "http://x").pathname;
    // stops other websites using your accounts: only ConnorGo's own page may connect
    if (path !== "/ws" || guard(req, env) || !sameOrigin(req, env)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nConnorGo only accepts its own page");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attach(hub, ws));
  });
  return server;
}

function attach(hub: Hub, ws: WebSocket) {
  const client: Client = {
    send: (text) => new Promise<void>((resolve, reject) => ws.send(text, (e) => (e ? reject(e) : resolve()))),
    close: () => ws.close(),
    get closed() { return ws.readyState !== ws.OPEN; },
  };
  // ping every 25 s (like the Python heartbeat=25) and drop pages that stopped answering
  let alive = true;
  ws.on("pong", () => { alive = true; });
  const beat = setInterval(() => { if (!alive) ws.terminate(); else { alive = false; ws.ping(); } }, 25000);
  ws.on("close", () => { clearInterval(beat); hub.disconnect(client); });
  ws.on("message", (d, isBinary) => {
    if (isBinary) return;
    let req: unknown;
    try { req = JSON.parse(d.toString()); } catch { return; }
    if (req && typeof req === "object") void hub.handle(client, req);
  });
  hub.connect(client).catch(() => ws.close());
}
