/**
 * Diagnostics and problem reports (port of diag.py). The Me > Report a problem button builds a summary: versions, OS,
 * which servers are connected, and the last log lines, with personal details removed. A report is only sent when the
 * person confirms it, to the Gobana report relay (a Cloudflare Worker that files it in the private reports repo).
 */
import type { Hub } from "./hub";
import { EXPERIMENTAL } from "./hub";
import { CATALOG, SERVER_ORDER } from "./servers";
import { errText, isObj, type Json } from "./util";

export const REPORT_URL = "https://connorgo-report.cmconnor.workers.dev/report";
// the relay (worker/report.js) and its reports repo keep the old name: it requires this marker and source "connorgo"
export const MARKER = "## ConnorGo diagnostics";
export const PAYLOAD_MAX = 36000;       // bytes; the relay refuses requests over 40,000

/** What a platform knows about the device for a report. Every field optional. */
export interface DiagInfo {
  os?: string;
  runtime?: string;              // e.g. "Node: v20.11.0 (/usr/bin/node)"
  home?: string;                 // replaced by "~"
  user?: string;                 // the account name, replaced by "<user>"
  port?: number;
  autostart?: string;
  tools?: Record<string, boolean>;   // tools found on the device, e.g. {"git": true}
  logTail?: string[];
  updateTail?: string[];
}

export interface RedactContext { secrets: string[]; home?: string; user?: string }

const W = "[\\p{L}\\p{N}_]";
const B = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;   // Python's Unicode \b
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Is this an IPv6 address as Python's ipaddress would accept it (no embedded IPv4: the caller's pattern has no dots)? */
export function ipv6(s: string): "loopback" | "other" | null {
  const parts = s.split("::");
  if (parts.length > 2) return null;
  const groups = (x: string) => (x === "" ? [] : x.split(":"));
  const head = groups(parts[0]), tail = parts.length === 2 ? groups(parts[1]) : [];
  for (const g of [...head, ...tail]) if (!/^[0-9A-Fa-f]{1,4}$/.test(g)) return null;
  const n = head.length + tail.length;
  if (parts.length === 1 ? n !== 8 : n > 7) return null;
  const all = [...head, ...Array(8 - n).fill("0"), ...tail].map((g) => parseInt(g, 16));
  return all.slice(0, 7).every((v) => v === 0) && all[7] === 1 ? "loopback" : "other";
}

/** Strip what a bug report must not contain: saved logins and tokens, passwords, home folder paths, emails, account
 *  names, IP addresses, and @mentions (which would ping people on GitHub). */
export function redact(text: string, ctx: RedactContext): string {
  text = text.split(MARKER).join("\0MARKER\0");          // the relay requires this heading verbatim
  for (const s of [...ctx.secrets].sort((a, b) => b.length - a.length)) text = text.split(s).join("<saved login>");
  if (ctx.home) text = text.split(ctx.home).join("~");
  const user = ctx.user || "";
  if (user.length > 2)                                     // whole words only: "connor" must not eat "Gobana"
    text = text.replace(new RegExp(`(?<![A-Za-z0-9])${esc(user)}(?![A-Za-z0-9])`, "giu"), "<user>");
  const w = `[\\p{L}\\p{N}_]`;
  text = text.replace(new RegExp(`[\\p{L}\\p{N}_.+-]{1,64}@[\\p{L}\\p{N}_-]{1,63}(?:\\.[\\p{L}\\p{N}_-]{1,63}){1,8}`, "gu"), "<email>");
  text = text.replace(new RegExp(`${B}(password|passwd|pwd|pass|secret|token|api[_-]?key)\\s*[:=]\\s*\\S+`, "giu"), "$1=<secret>");
  text = text.replace(new RegExp(`${B}(eyJ[\\p{L}\\p{N}_-]+\\.[\\p{L}\\p{N}_-]+\\.[\\p{L}\\p{N}_-]+|[A-Za-z0-9_\\-]{40,})${B}`, "gu"), "<token>");
  text = text.replace(/\(user [^)\n]{0,200}\)/gu, "(user <name>)");
  text = text.replace(new RegExp(`${B}(signed in as|logged in as|connected as|watching as)\\s+[^\\s,;)]+`, "giu"), "$1 <name>");
  text = text.replace(new RegExp(`${B}(username|user|login|uid)\\s*[:=]\\s*[^\\s,;)]+`, "giu"), "$1=<name>");
  text = text.replace(new RegExp(`${B}uid\\s+\\d+`, "giu"), "uid <n>");
  text = text.replace(new RegExp(`${B}\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}${B}`, "gu"),
                      (m) => (m.startsWith("127.") || m.startsWith("0.") ? m : "<ip>"));
  text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}_:])[0-9A-Fa-f:]{2,39}(?:%${w}{1,16})?(?![\\p{L}\\p{N}_:])`, "gu"),
                      (m) => { const k = ipv6(m.split("%")[0]); return k === null || k === "loopback" ? m : "<ip>"; });
  text = text.replace(/(?<![\p{L}\p{N}_`])@(?=[A-Za-z0-9])/gu, "@​");   // "@name" won't notify anyone
  return text.split("\0MARKER\0").join(MARKER);
}

/** The saved Go server logins and OGS tokens, so a report can remove them by value wherever they appear. */
export async function savedSecrets(hub: Hub): Promise<string[]> {
  const out = new Set<string>();
  try {
    for (const k of await hub.platform.storage.list("logins/")) {
      if (k.endsWith(".session.json")) {          // a kept sign-in token (Little Golem)
        try { const s = JSON.parse((await hub.platform.storage.get(k)) ?? "{}"); if (typeof s.token === "string" && s.token.length >= 3) out.add(s.token); } catch { /* skip */ }
        continue;
      }
      if (!k.endsWith(".cred")) continue;
      for (const line of ((await hub.platform.storage.get(k)) ?? "").split(/\r?\n/).slice(0, 2))
        if (line.trim().length >= 3) out.add(line.trim());
    }
    const o = await hub.platform.storage.get("logins/ogs.oauth.json");
    if (o) { const d = JSON.parse(o); for (const k of ["access_token", "refresh_token"]) if (d[k]) out.add(String(d[k])); }
  } catch { /* best effort */ }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Every server Gobana knows, in its usual order: the ones running with their state (and whether they only watch),
 *  the others as off and why, so a report says why a server is missing (round 35: doctor listed four servers and
 *  nothing about the experimental ones, which stay off until turned on in Me > Servers). No usernames or tokens. */
function reportServers(hub: Hub): Json {
  const out: Json = {}, running = hub.status().servers;
  const keys = [...SERVER_ORDER, ...Object.keys(running).filter((k) => !SERVER_ORDER.includes(k))];
  for (const k of keys) {
    const st = running[k];
    if (st) out[k] = { label: st.label || CATALOG[k]?.label || k, connected: Boolean(st.connected), signed_in: Boolean(st.signed_in),
                       error: st.error ?? null, ...(hub.modes[k] === "watch" ? { mode: "watch" } : {}),
                       ...(CATALOG[k]?.experimental ? { experimental: true } : {}) };
    else if (CATALOG[k]) out[k] = { label: CATALOG[k].label, off: true, ...(CATALOG[k].experimental ? { experimental: true } : {}) };
  }
  return out;
}

/** The "### Servers" lines of a report, from reportServers (the page's endpoint gives the same to the desktop CLI). */
export function serverLines(servers: Json): string[] {
  const lines: string[] = [];
  for (const [k, st] of Object.entries<Json>(servers || {})) {
    if (st?.off) { lines.push(`- ${st.label || k}: off (${st.experimental ? "experimental: off until turned on" : "turned off"} in Me > Servers)`); continue; }
    const state = st?.signed_in ? "signed in" : st?.connected ? "connected (guest)" : "not connected";
    const extra = [st?.mode === "watch" ? "watching only" : "", st?.experimental ? "experimental" : ""].filter(Boolean).join(", ");
    lines.push(`- ${st?.label || k}: ${state}${extra ? ` (${extra})` : ""}` + (st?.error ? ` — ${String(st.error).slice(0, 160)}` : ""));
  }
  return lines;
}

/** The redacted diagnostics block (markdown). */
export async function summary(hub: Hub): Promise<string> {
  const d: DiagInfo = (await hub.platform.diagnostics?.().catch(() => ({}))) ?? {};
  const lines = [MARKER, "", `- Gobana: ${hub.platform.version} (${hub.platform.kind})`];
  if (d.os) lines.push(`- OS: ${d.os}`);
  if (d.runtime) lines.push(`- ${d.runtime}`);
  if (d.port !== undefined) lines.push(`- Port: ${d.port}`);
  lines.push("- Running: yes");
  if (d.autostart) lines.push(`- Autostart: ${d.autostart}`);
  if (d.tools && Object.keys(d.tools).length)
    lines.push("- " + Object.entries(d.tools).map(([k, v]) => `${k}: ${v ? "yes" : "no"}`).join(" · "));
  lines.push(`- Experimental servers on: ${Object.keys(EXPERIMENTAL).filter((k) => hub.adapters.has(k)).join(", ") || "none"}`);
  const servers = reportServers(hub);
  if (Object.keys(servers).length) lines.push("", "### Servers", ...serverLines(servers));
  lines.push("", "### Last log lines", "```", ...(d.logTail?.length ? d.logTail.slice(-40) : ["(no log yet)"]), "```");
  if (d.updateTail?.length) lines.push("", "### Last update", "```", ...d.updateTail.slice(-12), "```");
  return redact(lines.join("\n"), { secrets: await savedSecrets(hub), home: d.home, user: d.user });
}

const enc = new TextEncoder();
export function payload(title: string, body: string, version: string): string {
  return JSON.stringify({ title, body, version, source: "connorgo" });
}

/** Title and body as the person will see them before sending; trimmed (from the end) to what the relay accepts. */
export function buildReport(what: string, diagnostics: string, ctx: RedactContext, version: string): [string, string] {
  what = [...redact((what || "").trim(), ctx)].slice(0, 4000).join("");
  const title = [...(what ? what.split(/\r?\n/)[0] : "Problem report")].slice(0, 100).join("");
  let body = [...`### What happened\n\n${what || "(no description)"}\n\n${diagnostics}`].slice(0, 30000).join("");
  const note = "\n\n(trimmed to fit)";
  while (enc.encode(payload(title, body, version)).length > PAYLOAD_MAX && body.length > 200) {
    body = [...body].slice(0, Math.floor([...body].length * 0.9)).join("");
    if (!body.endsWith(note)) body = body.trimEnd() + note;
  }
  return [title, body];
}

// ---------- the page's endpoints ----------
export async function reportStatus(hub: Hub) { return { status: 200, body: { servers: reportServers(hub) } }; }

export async function reportPreview(hub: Hub, body: Json) {
  const what = String((isObj(body) && body.what) || "").slice(0, 4000);
  const d: DiagInfo = (await hub.platform.diagnostics?.().catch(() => ({}))) ?? {};
  const [title, text] = buildReport(what, await summary(hub), { secrets: await savedSecrets(hub), home: d.home, user: d.user }, hub.platform.version);
  return { status: 200, body: { ok: true, title, body: text, configured: true } };
}

/** Send exactly the report the person previewed (redacted again on the way out). */
export async function reportSend(hub: Hub, data: Json) {
  if (!isObj(data)) return { status: 400, body: { ok: false, error: "bad request" } };
  const d: DiagInfo = (await hub.platform.diagnostics?.().catch(() => ({}))) ?? {};
  const ctx = { secrets: await savedSecrets(hub), home: d.home, user: d.user };
  const title = [...redact(String(data.title || "Problem report"), ctx)].slice(0, 100).join("");
  const text = [...redact(String(data.body || ""), ctx)].slice(0, 30000).join("");
  if (!text.includes(MARKER)) return { status: 400, body: { ok: false, error: "the diagnostics section is missing" } };
  const p = payload(title, text, hub.platform.version);
  if (enc.encode(p).length > PAYLOAD_MAX + 4000) return { status: 200, body: { ok: false, error: "the report is too long to send; shorten the description" } };
  let out: Json;
  try {
    const r = await hub.platform.http.request({ method: "POST", url: REPORT_URL, body: p, timeoutMs: 20000,
      headers: { "Content-Type": "application/json", "User-Agent": `Gobana/${hub.platform.version}` } });
    try { out = JSON.parse(r.text); } catch { out = null; }
    if (r.status >= 400) return { status: 200, body: { ok: false, error: (isObj(out) && out.error) || `the report service answered ${r.status}` } };
    if (!isObj(out)) throw new Error("not an object");
  } catch (e) {
    return { status: 200, body: { ok: false, error: `couldn't reach the report service (${errText(e).slice(0, 80)})` } };
  }
  if (!out.ok) return { status: 200, body: { ok: false, error: out.error || "the report service refused it" } };
  hub.platform.log.info("problem report sent");
  return { status: 200, body: { ok: true, url: out.url ?? null } };
}
