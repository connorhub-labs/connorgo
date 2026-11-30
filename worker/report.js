// ConnorGo report relay: a Cloudflare Worker that turns a problem report from the app (or from an AI assistant
// during an install) into an issue in the project's private reports repo, so people don't need a GitHub account.
//
// Secrets / vars (wrangler.toml + `wrangler secret put ...`):
//   GITHUB_TOKEN  fine-grained token with "Issues: read and write" on the reports repo ONLY
//   REPORTS_REPO  "owner/connorgo-reports"
//   SALT          any random string, used to hash sender IPs for the rate limit
//   LIMITER       Durable Object binding (class Limiter below) that keeps the daily counts
//
// What it refuses: anything that isn't a JSON object from ConnorGo, bodies without the diagnostics marker, requests
// over 40,000 bytes (counted while reading, not from the header), more than 5 reports per IP per day, and more than
// 200 a day in total. It redacts again before filing. The sender's IP is never stored or forwarded: only a salted
// hash, inside the limiter, for the current day. Nothing that identifies the sender goes into the issue.

import { DurableObject } from "cloudflare:workers";

const MARKER = "## ConnorGo diagnostics";
const PER_IP_DAY = 5;
const TOTAL_DAY = 200;
const MAX_BYTES = 40000;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });
}

function redact(t) {
  return t
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
    .replace(/\b(eyJ[\w-]+\.[\w-]+\.[\w-]+|[A-Za-z0-9_\-]{40,})\b/g, "<token>")
    .replace(/(?:\/Users|\/home|C:\\Users)[\\/][^\\/\s]+/gi, "~")
    .replace(/\b(\d{1,3}\.){3}\d{1,3}\b/g, (m) => (m.startsWith("127.") || m.startsWith("0.") ? m : "<ip>"))
    // IPv6: a "::" or all eight groups. Clock times like 12:30:45 have neither, so they stay
    .replace(/(?<![\w:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?![\w:])/gi, (m) => (m !== "::1" && /[0-9a-f]/i.test(m) && (m.includes("::") || m.split(":").length === 8) ? "<ip>" : m))
    .replace(/(?:password|passwd|pwd|secret|token)\s*[:=]\s*\S+/gi, "<secret>")
    // "@name" would notify that GitHub user; a zero-width space after @ keeps the text readable without pinging
    .replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, "$1@\u200b");
}

async function hashIP(ip, salt) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + ip));
  return [...new Uint8Array(d)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Read at most `limit` bytes of the body; null if it is larger (the Content-Length header alone proves nothing).
async function readLimited(req, limit) {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > limit) {
      try { await reader.cancel(); } catch {}
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(n);
  let p = 0;
  for (const c of chunks) { all.set(c, p); p += c.byteLength; }
  return new TextDecoder().decode(all);
}

// One instance holds both daily counts. A Durable Object handles one request at a time with transactional storage,
// so two reports at the same moment can't both take the last slot (KV's read-then-write couldn't promise that).
export class Limiter extends DurableObject {
  async take(day, who) {
    const st = this.ctx.storage;
    if ((await st.get("day")) !== day) {          // a new day: forget yesterday's counts and hashes
      await st.deleteAll();
      await st.put("day", day);
    }
    const mine = (await st.get(`ip:${who}`)) || 0;
    if (mine >= PER_IP_DAY) return "ip";
    const all = (await st.get("all")) || 0;
    if (all >= TOTAL_DAY) return "all";
    await st.put({ [`ip:${who}`]: mine + 1, all: all + 1 });
    return "ok";
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") {
      return new Response(null, {
        headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type" },
      });
    }
    // liveness only: it doesn't check GitHub. To test delivery, send a test report (see README)
    if (url.pathname === "/health") return json({ ok: true, live: true });
    if (url.pathname !== "/report" || req.method !== "POST") return json({ ok: false, error: "not found" }, 404);

    const len = parseInt(req.headers.get("content-length") || "0", 10);
    if (len > MAX_BYTES) return json({ ok: false, error: "report too large" }, 413);
    const text = await readLimited(req, MAX_BYTES);
    if (text === null) return json({ ok: false, error: "report too large" }, 413);
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return json({ ok: false, error: "not JSON" }, 400);
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return json({ ok: false, error: "not a report" }, 400);
    if (data.source !== "connorgo") return json({ ok: false, error: "not a ConnorGo report" }, 400);
    let title = String(data.title || "Problem report").slice(0, 100);
    let body = String(data.body || "");
    if (!body.includes(MARKER)) return json({ ok: false, error: "the diagnostics section is missing" }, 400);
    if (body.length > 30000) return json({ ok: false, error: "report too large" }, 413);

    const day = new Date().toISOString().slice(0, 10);
    const who = await hashIP(req.headers.get("cf-connecting-ip") || "unknown", env.SALT || "connorgo");
    let verdict;
    try {
      verdict = await env.LIMITER.get(env.LIMITER.idFromName("limits")).take(day, who);
    } catch (e) {
      console.log("limiter", String(e).slice(0, 200));
      return json({ ok: false, error: "the report service is busy, try again in a minute" }, 503);
    }
    if (verdict === "ip") return json({ ok: false, error: "too many reports from here today, try again tomorrow" }, 429);
    if (verdict === "all") return json({ ok: false, error: "the report service is busy today, try again tomorrow" }, 429);

    title = redact(title).replace(/[\r\n]+/g, " ");
    body = redact(body);
    const version = String(data.version || "unknown").replace(/[^\w.+-]/g, "").slice(0, 20);
    const footer = `\n\n---\nSent through the ConnorGo report relay · version ${version}`;

    let gh;
    try {
      gh = await fetch(`https://api.github.com/repos/${env.REPORTS_REPO}/issues`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.GITHUB_TOKEN}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "connorgo-report-relay",
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: `[report] ${title}`, body: body + footer, labels: ["report", `v${version}`] }),
      });
    } catch (e) {
      // not retried here: the issue may already exist, and a retry could file it twice
      console.log("github fetch", String(e).slice(0, 200));
      return json({ ok: false, error: "couldn't file the report right now, try again later" }, 502);
    }
    if (!gh.ok) {
      let detail = "";
      try { detail = (await gh.text()).slice(0, 300); } catch {}
      console.log("github", gh.status, detail);
      return json({ ok: false, error: "couldn't file the report right now, try again later" }, 502);
    }
    let issue = {};
    try { issue = await gh.json(); } catch {}
    return json({ ok: true, id: issue.number, url: issue.html_url });
  },
};
