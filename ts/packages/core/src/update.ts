/**
 * Update check (port of updater.py's check). A release is a version bump in pyproject.toml on main, with notes under a
 * matching "## x.y.z" heading in CHANGELOG.md. Two plain HTTPS GETs to GitHub about once a day: nothing about the
 * person is sent. Applying an update is platform work (desktop: updater.ts; phones: their app stores).
 */
import type { Hub } from "./hub";
import { errText } from "./util";

export const REPO = "connorhub-labs/connorgo";
export const RAW = `https://raw.githubusercontent.com/${REPO}/main`;
export const CHECK_EVERY_MS = 24 * 3600 * 1000;

export function parseVersion(v: string | null | undefined): [number, number, number] {
  const nums = (v || "").match(/\d+/g)?.slice(0, 3).map((n) => parseInt(n, 10)) ?? [];
  while (nums.length < 3) nums.push(0);
  return nums as [number, number, number];
}

export function cmpVersion(a: string | null | undefined, b: string | null | undefined): number {
  const x = parseVersion(a), y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

export function remoteVersion(pyproject: string | null | undefined): string | null {
  return /^version\s*=\s*"([^"]+)"/m.exec(pyproject || "")?.[1] ?? null;
}

/** Bullet lines from CHANGELOG.md sections newer than current, up to latest. */
export function notesBetween(changelog: string, current: string, latest: string, limit = 12): string[] {
  const out: string[] = [];
  let take = false;
  for (const line of (changelog || "").split(/\r\n|\r|\n/)) {
    const h = /^##\s*\[?v?(\d+\.\d+(?:\.\d+)?)/.exec(line);
    if (h) { take = cmpVersion(current, h[1]) < 0 && cmpVersion(h[1], latest) <= 0; continue; }
    const t = line.trim();
    if (take && (t.startsWith("-") || t.startsWith("*"))) out.push(t.replace(/^[-* ]+/, "").trim());
  }
  return out.slice(0, limit);
}

/** raw: where main's files are (tests point it at a local copy). */
export async function checkUpdate(hub: Hub, raw = RAW): Promise<void> {
  const u = hub.update;
  const get = (path: string) => hub.platform.http.request({ method: "GET", url: `${raw}/${path}`, timeoutMs: 15000,
                                                            headers: { "User-Agent": `ConnorGo/${hub.platform.version}` } });
  try {
    const r = await get("pyproject.toml");
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    const latest = remoteVersion(r.text);
    if (!latest) throw new Error("no version in pyproject.toml");
    let notes = "";
    try { const c = await get("CHANGELOG.md"); if (c.status === 200) notes = c.text; } catch { /* notes are optional */ }
    Object.assign(u, { latest, error: null, checked: Math.floor(Date.now() / 1000),
                       available: cmpVersion(latest, hub.platform.version) > 0, notes: notesBetween(notes, hub.platform.version, latest) });
    if (u.available) hub.platform.log.info(`update available: ${hub.platform.version} -> ${latest}`);
  } catch (e) {
    Object.assign(u, { error: `couldn't check (${errText(e).slice(0, 60)})`, checked: Math.floor(Date.now() / 1000) });
  }
  await hub.broadcast(hub.status());
}

export async function updateChecksOn(hub: Hub): Promise<boolean> {
  return (await hub.store.settings()).update_check ?? true;
}
