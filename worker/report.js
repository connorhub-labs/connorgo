// ConnorGo report relay: a Cloudflare Worker that turns a problem report from the app (or from an AI assistant
// during an install) into an issue in the project's private reports repo, so people don't need a GitHub account.
//
// Secrets / vars (wrangler.toml + `wrangler secret put GITHUB_TOKEN`):
//   GITHUB_TOKEN  fine-grained token with "Issues: read and write" on the reports repo ONLY
//   REPORTS_REPO  "owner/connorgo-reports"
//   RATE          KV namespace binding used for per-IP limits
//
// What it refuses: anything that isn't JSON from ConnorGo, bodies without the diagnostics marker, oversized
// reports, more than 5 reports per IP per day, and more than 200 a day in total. It redacts again before filing
// and never stores or forwards the sender's IP address.

const MARKER = "## ConnorGo diagnostics";
const PER_IP_DAY = 5;
const TOTAL_DAY = 200;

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
    .replace(/(?:password|passwd|pwd|secret)\s*[:=]\s*\S+/gi, "<secret>")
    // "@name" would notify that GitHub user; a zero-width space after @ keeps the text readable without pinging
    .replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, "$1@\u200b");
}

async function hashIP(ip, salt) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + ip));
  return [...new Uint8Array(d)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function bump(env, key, limit) {
  const n = parseInt((await env.RATE.get(key)) || "0", 10);
  if (n >= limit) return false;
  await env.RATE.put(key, String(n + 1), { expirationTtl: 90000 });
  return true;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") {
      return new Response(null, {
        headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type" },
      });
    }
    if (url.pathname === "/health") return json({ ok: true });
    if (url.pathname !== "/report" || req.method !== "POST") return json({ ok: false, error: "not found" }, 404);

    const len = parseInt(req.headers.get("content-length") || "0", 10);
    if (len > 40000) return json({ ok: false, error: "report too large" }, 413);
    let data;
    try {
      data = JSON.parse(await req.text());
    } catch {
      return json({ ok: false, error: "not JSON" }, 400);
    }
    if (data.source !== "connorgo") return json({ ok: false, error: "not a ConnorGo report" }, 400);
    let title = String(data.title || "Problem report").slice(0, 100);
    let body = String(data.body || "");
    if (!body.includes(MARKER)) return json({ ok: false, error: "the diagnostics section is missing" }, 400);
    if (body.length > 30000) return json({ ok: false, error: "report too large" }, 413);

    const day = new Date().toISOString().slice(0, 10);
    const ip = req.headers.get("cf-connecting-ip") || "unknown";
    const who = await hashIP(ip, env.SALT || "connorgo");
    if (!(await bump(env, `ip:${day}:${who}`, PER_IP_DAY)))
      return json({ ok: false, error: "too many reports from here today, try again tomorrow" }, 429);
    if (!(await bump(env, `all:${day}`, TOTAL_DAY)))
      return json({ ok: false, error: "the report service is busy today, try again tomorrow" }, 429);

    title = redact(title).replace(/[\r\n]+/g, " ");
    body = redact(body);
    const version = String(data.version || "unknown").replace(/[^\w.+-]/g, "").slice(0, 20);
    const footer = `\n\n---\nSent through the ConnorGo report relay · version ${version} · sender ${who.slice(0, 8)}`;

    const gh = await fetch(`https://api.github.com/repos/${env.REPORTS_REPO}/issues`, {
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
    if (!gh.ok) {
      console.log("github", gh.status, (await gh.text()).slice(0, 300));
      return json({ ok: false, error: "couldn't file the report right now, try again later" }, 502);
    }
    const issue = await gh.json();
    return json({ ok: true, id: issue.number, url: issue.html_url });
  },
};
