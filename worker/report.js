// ConnorGo report relay: a Cloudflare Worker that turns a problem report from the app (or from an AI assistant
// during an install) into an issue in the project's private reports repo, so people don't need a GitHub account.
//
// Secrets / vars (wrangler.toml + `wrangler secret put ...`):
//   GITHUB_TOKEN  fine-grained token on the reports repo ONLY: "Issues: read and write" (the issue) and
//                 "Contents: read and write" (the screenshot and page log, saved as files next to it)
//   REPORTS_REPO  "owner/gobana-reports"
//   REPORTS_BRANCH  optional, default "main"
//   SALT          any random string, used to hash sender IPs for the rate limit
//   LIMITER       Durable Object binding (class Limiter below) that keeps the daily counts
//
// A report can carry a screenshot of the page (JPEG/PNG data URL, up to 3 MB) and that page's log (up to 1 MB). They
// are saved as files under reports/<day>/<id>/ in the reports repo and linked from the issue.
//
// What it refuses: anything that isn't a JSON object from Gobana/ConnorGo, bodies without the diagnostics marker,
// requests over 6 MB (counted while reading, not from the header), more than 100 reports per IP per day, and more
// than 300 a day in total. It redacts again before filing. The sender's IP is never stored or forwarded: only a salted
// hash, inside the limiter, for the current day. Nothing that identifies the sender goes into the issue.

import { DurableObject } from "cloudflare:workers";

const MARKER = "## ConnorGo diagnostics";
const PER_IP_DAY = 100;
const TOTAL_DAY = 300;
const MAX_BYTES = 6_000_000;
const MAX_SHOT = 3_000_000;   // decoded screenshot bytes
const MAX_LOG = 1_000_000;    // page log characters (the newest are kept)
const SOURCES = ["gobana", "connorgo"];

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

function ghHeaders(env) {
  return {
    authorization: `Bearer ${env.GITHUB_TOKEN}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "gobana-report-relay",
    "content-type": "application/json",
  };
}

function b64utf8(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Save one file in the reports repo (Contents API). False if it couldn't (e.g. the token has no Contents permission):
// the issue is still filed, saying the file is missing.
async function putFile(env, path, b64, message) {
  try {
    const r = await fetch(`https://api.github.com/repos/${env.REPORTS_REPO}/contents/${path}`, {
      method: "PUT",
      headers: ghHeaders(env),
      body: JSON.stringify({ message, content: b64, branch: env.REPORTS_BRANCH || "main" }),
    });
    if (!r.ok) console.log("github file", r.status, (await r.text()).slice(0, 200));
    return r.ok;
  } catch (e) {
    console.log("github file", String(e).slice(0, 200));
    return false;
  }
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
    if (!SOURCES.includes(data.source)) return json({ ok: false, error: "not a Gobana report" }, 400);
    let title = String(data.title || "Problem report").slice(0, 100);
    let body = String(data.body || "");
    if (!body.includes(MARKER)) return json({ ok: false, error: "the diagnostics section is missing" }, 400);
    if (body.length > 30000) return json({ ok: false, error: "report too large" }, 413);
    let shot = null;
    if (data.screenshot != null && data.screenshot !== "") {
      const m = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(data.screenshot));
      if (!m) return json({ ok: false, error: "the screenshot isn't a JPEG or PNG" }, 400);
      if (Math.floor(m[2].length * 3 / 4) > MAX_SHOT) return json({ ok: false, error: "screenshot too large" }, 413);
      shot = { ext: m[1] === "png" ? "png" : "jpg", b64: m[2] };
    }
    let log = data.log == null ? "" : String(data.log);
    if (log.length > MAX_LOG) log = log.slice(-MAX_LOG);
    const page = String(data.page || "").replace(/[^\w.-]/g, "").slice(0, 30);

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
    const footer = `\n\n---\nSent through the Gobana report relay · version ${version}` + (page ? ` · page ${page}` : "");

    // the screenshot and page log go in as files first, so the issue can link them
    const extra = [];
    if (shot || log) {
      const rid = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const dir = `reports/${day}/${rid}`;
      const blob = (f) => `https://github.com/${env.REPORTS_REPO}/blob/${env.REPORTS_BRANCH || "main"}/${dir}/${f}`;
      if (shot) {
        const ok = await putFile(env, `${dir}/screenshot.${shot.ext}`, shot.b64, `report ${rid}: screenshot`);
        extra.push(ok ? `### Screenshot\n\n![screenshot](${blob(`screenshot.${shot.ext}`)}?raw=true)` : "### Screenshot\n\n(couldn't be saved)");
      }
      if (log) {
        const clean = redact(log);
        const ok = await putFile(env, `${dir}/page-log.txt`, b64utf8(clean), `report ${rid}: page log`);
        const tail = clean.split("\n").slice(-40).join("\n").replace(/`{3}/g, "``\u200b`");
        extra.push(`### Page log\n\n${ok ? `Full log: [page-log.txt](${blob("page-log.txt")})\n\n` : "(the full log couldn't be saved)\n\n"}` +
          "<details><summary>Last 40 lines</summary>\n\n```\n" + tail + "\n```\n</details>");
      }
    }
    const full = (body + (extra.length ? "\n\n" + extra.join("\n\n") : "")).slice(0, 64000) + footer;
    const labels = ["report", `v${version}`].concat(page ? [`page:${page}`] : []);

    let gh;
    try {
      gh = await fetch(`https://api.github.com/repos/${env.REPORTS_REPO}/issues`, {
        method: "POST",
        headers: ghHeaders(env),
        body: JSON.stringify({ title: `[report] ${title}`, body: full, labels }),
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
