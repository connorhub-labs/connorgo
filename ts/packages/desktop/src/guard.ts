/**
 * Safety: ConnorGo has no password of its own and holds the Go server logins, so it only answers on this computer,
 * the home network and Tailscale, only to host names a website can't control (DNS rebinding), and requests that
 * change something must come from its own page. Port of guard / host_allowed / same_origin in server.py.
 */
import { isIP } from "node:net";
import { hostname } from "node:os";
import type { IncomingMessage } from "node:http";

export const PUBLIC_HEADERS = ["tailscale-funnel-request", "cf-connecting-ip", "cf-ray", "fly-client-ip", "true-client-ip"];
const FORWARD_HEADERS = ["x-forwarded-for", "x-real-ip", "forwarded"];

export const PUBLIC_PAGE = `<!doctype html><meta name=viewport content="width=device-width"><title>ConnorGo</title>
<body style="font:16px system-ui;background:#14171c;color:#e8ebef;padding:24px;max-width:560px;margin:auto">
<h2>ConnorGo is private</h2><p>This page was opened through a public link (for example Tailscale Funnel or a Cloudflare
Tunnel). ConnorGo has no password of its own and holds your Go server logins, so it only answers on this computer, your
home network and your Tailscale network.</p><p>Use <b>tailscale serve</b> (not funnel) to reach it from your phone.
If you really want a public link, put your own sign-in in front of it and start ConnorGo with
<code>CONNORGO_ALLOW_PUBLIC=1</code>.</p></body>`;

export const HOST_PAGE = `<!doctype html><meta name=viewport content="width=device-width"><title>ConnorGo</title>
<body style="font:16px system-ui;background:#14171c;color:#e8ebef;padding:24px;max-width:560px;margin:auto">
<h2>ConnorGo doesn't know this address</h2><p>ConnorGo only answers to addresses it knows: localhost, IP addresses,
Tailscale names, <code>.local</code> names and this computer's name. That stops other websites from reaching it by
pointing their own name at your computer.</p><p>If you opened it through your own domain (for example a reverse proxy),
add that name to <code>CONNORGO_HOSTS</code> (comma-separated, like <code>CONNORGO_HOSTS=go.example.com</code>) and
restart ConnorGo.</p></body>`;

/** IPv4 dotted string -> number, or null. */
function v4(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((x) => x > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}
const in4 = (n: number, base: string, bits: number) => {
  const b = v4(base)!;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((n & mask) >>> 0) === ((b & mask) >>> 0);
};

/** Expand an IPv6 address to 8 groups, or null. */
function v6(ip: string): number[] | null {
  if (isIP(ip) !== 6) return null;
  let s = ip.toLowerCase();
  const tail4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail4) {
    const n = v4(tail4[1]);
    if (n === null) return null;
    s = s.slice(0, -tail4[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [a, b] = s.split("::");
  const left = a ? a.split(":") : [], right = b !== undefined && b ? b.split(":") : [];
  const fill = s.includes("::") ? 8 - left.length - right.length : 0;
  const groups = [...left, ...Array(fill).fill("0"), ...right].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

/** Like Python's ipaddress is_loopback / is_private / is_link_local, plus the Tailscale range 100.64.0.0/10. */
export function privateIp(raw: string | undefined): boolean {
  const ip = (raw || "").split("%")[0];
  const n = v4(ip);
  if (n !== null) {
    return [["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["169.254.0.0", 16],
            ["100.64.0.0", 10], ["0.0.0.0", 8], ["192.0.0.0", 24], ["192.0.2.0", 24], ["198.18.0.0", 15],
            ["198.51.100.0", 24], ["203.0.113.0", 24], ["240.0.0.0", 4], ["255.255.255.255", 32]]
      .some(([b, bits]) => in4(n, b as string, bits as number));
  }
  const g = v6(ip);
  if (!g) return false;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {      // IPv4-mapped: judge the IPv4 address
    return privateIp(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if (g.every((x, i) => x === (i === 7 ? 1 : 0))) return true;        // ::1
  if (g.every((x) => x === 0)) return true;                           // ::
  if ((g[0] & 0xfe00) === 0xfc00) return true;                        // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true;                        // fe80::/10 link local
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;                // documentation
  return false;
}

/** 'name:port', '[v6]:port' or 'name' -> lowercase name without port or trailing dot. */
export function hostName(host: string | undefined): string {
  let h = (host || "").trim().toLowerCase();
  if (h.startsWith("[")) h = h.includes("]") ? h.slice(1, h.indexOf("]")) : h.slice(1);
  else if ((h.match(/:/g) || []).length === 1) h = h.split(":")[0];
  while (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

export function hostAllowed(host: string | undefined, env = process.env): boolean {
  const h = hostName(host);
  if (!h) return false;
  if (isIP(h.split("%")[0])) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".ts.net") || h.endsWith(".local")) return true;
  const me = hostname().toLowerCase();
  if (h === me || h === me.split(".")[0]) return true;
  const extra = (env.CONNORGO_HOSTS || "").split(",").filter((x) => x.trim()).map(hostName);
  return extra.includes(h);
}

function header(req: IncomingMessage, name: string): string[] {
  const v = req.headers[name];
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

/** Client addresses a proxy on this computer passed along (ngrok, nginx, Caddy, localtunnel...). */
export function forwardedIps(req: IncomingMessage): string[] {
  const out: string[] = [];
  for (const name of FORWARD_HEADERS) {
    for (const part of header(req, name)) {
      for (let item of part.split(",")) {
        item = item.trim();
        if (name === "forwarded") {
          const kv = item.split(";").map((x) => x.trim()).find((x) => x.toLowerCase().startsWith("for="));
          if (!kv) continue;
          item = kv.slice(4).replace(/^"|"$/g, "");
        }
        if (item.startsWith("[")) item = item.includes("]") ? item.slice(1, item.indexOf("]")) : item.slice(1);
        else if ((item.match(/:/g) || []).length === 1 && item.includes(".")) item = item.split(":")[0];
        if (item) out.push(item);
      }
    }
  }
  return out;
}

export function fromInternet(req: IncomingMessage): boolean {
  if (PUBLIC_HEADERS.some((h) => h in req.headers) || !privateIp(req.socket.remoteAddress)) return true;
  // a proxy on this computer makes everything look local; what it says about the real client decides
  for (const ip of forwardedIps(req)) {
    if (!isIP(ip.split("%")[0])) continue;    // "unknown" or an obfuscated name: nothing to judge
    if (!privateIp(ip)) return true;
  }
  return false;
}

/** The guard: null to go on, or the refusal page. */
export function guard(req: IncomingMessage, env = process.env): string | null {
  if (env.CONNORGO_ALLOW_PUBLIC !== "1" && fromInternet(req)) return PUBLIC_PAGE;
  if (!hostAllowed(req.headers.host, env)) return HOST_PAGE;
  return null;
}

/** Requests that change something must come from ConnorGo's own page (Origin's host = the request's host). */
export function sameOrigin(req: IncomingMessage, env = process.env): boolean {
  const origin = header(req, "origin")[0] || "";
  const host = req.headers.host || "";
  const rest = origin.includes("://") ? origin.slice(origin.indexOf("://") + 3) : origin;
  return Boolean(origin) && rest === host && hostAllowed(host, env);
}
