/**
 * Copy to another device: a one-time, encrypted copy of this ConnorGo's logins and settings (port of copyout.py; same
 * format, so a phone can receive from the Python version too).
 * The sending device shows a code (as a QR code): <its address>/api/copy/<id>#k=<key>. The receiver fetches
 * /api/copy/<id> once and decrypts it with the key after #, which never reaches any server. Each copy works once and
 * for 5 minutes. Payload: base64url(iv[12] + AES-256-GCM ciphertext), associated data "connorgo-copy-1", plaintext JSON
 * {"v": 1, "from": ..., "version": ..., "files": {name: text}}.
 */
import type { Hub } from "./hub";
import { startExperimental } from "./experimental";
import { errText, type Json } from "./util";

export const TTL_MS = 300_000;
const AAD = new TextEncoder().encode("connorgo-copy-1");
export const FILE_RE = /^(logins\/[a-z0-9]+\.cred|logins\/ogs\.oauth\.json|settings\.json)$/;
const CODE_RE = /^(https?:\/\/[^\s#]+\/api\/copy\/([A-Za-z0-9_-]{16,64}))#k=([A-Za-z0-9_-]{43})$/;

export function b64u(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64u(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  const o = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) o[i] = b.charCodeAt(i);
  return o;
}

const aesKey = (raw: Uint8Array, use: "encrypt" | "decrypt") =>
  crypto.subtle.importKey("raw", raw as Uint8Array<ArrayBuffer>, { name: "AES-GCM" }, false, [use]);

export async function seal(obj: Json, key: Uint8Array = crypto.getRandomValues(new Uint8Array(32)),
                           iv: Uint8Array = crypto.getRandomValues(new Uint8Array(12))): Promise<[Uint8Array, string]> {
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as Uint8Array<ArrayBuffer>, additionalData: AAD },
    await aesKey(key, "encrypt"), new TextEncoder().encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return [key, b64u(out)];
}

export async function open(blob: string, key: Uint8Array): Promise<Json> {
  const raw = unb64u(blob.trim());
  if (raw.length < 29) throw new Error("that copy is damaged");
  let pt: ArrayBuffer;
  try {
    pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) as Uint8Array<ArrayBuffer>, additionalData: AAD },
                                     await aesKey(key, "decrypt"), raw.slice(12) as Uint8Array<ArrayBuffer>);
  } catch { throw new Error("that code doesn't match this copy (check it was copied whole)"); }
  return JSON.parse(new TextDecoder().decode(pt));
}

/** What a copy carries: saved logins, the OGS sign-in, and settings. */
export async function bundle(hub: Hub): Promise<Json> {
  const files: Record<string, string> = {};
  for (const k of (await hub.platform.storage.list("logins/")).sort()) {
    if (!FILE_RE.test(k)) continue;
    const v = await hub.platform.storage.get(k);
    if (v !== null) files[k] = v;
  }
  const st = await hub.platform.storage.get("settings.json");
  if (st !== null) files["settings.json"] = st;
  return { v: 1, from: hub.platform.kind, version: hub.platform.version, files };
}

export function describe(files: Record<string, string>) {
  return { servers: Object.keys(files).filter((n) => n.endsWith(".cred")).map((n) => n.slice(7, -5)).sort(),
           ogs_oauth: "logins/ogs.oauth.json" in files, settings: "settings.json" in files };
}

const offers = new WeakMap<Hub, Map<string, [string, number]>>();

/** Keep an encrypted copy for one fetch within TTL. Returns the id, the key and what it holds. */
export async function offer(hub: Hub) {
  const b = await bundle(hub);
  const [key, blob] = await seal(b);
  const id = b64u(crypto.getRandomValues(new Uint8Array(16)));
  let m = offers.get(hub);
  if (!m) offers.set(hub, (m = new Map()));
  const now = Date.now();
  for (const [k, v] of m) if (v[1] < now) m.delete(k);
  m.set(id, [blob, now + TTL_MS]);
  hub.platform.log.info(`copy to another device offered (${Object.keys(b.files).length} files)`);
  return { id, key: b64u(key), ...describe(b.files) };
}

/** The encrypted copy, once; null if it was taken or has expired. */
export function take(hub: Hub, id: string): string | null {
  const m = offers.get(hub);
  const v = m?.get(id);
  m?.delete(id);
  if (!v || v[1] < Date.now()) return null;
  hub.platform.log.info("copy to another device collected");
  return v[0];
}

export function pending(hub: Hub): boolean {
  const now = Date.now();
  return [...(offers.get(hub)?.values() ?? [])].some((v) => v[1] >= now);
}

/** Receive a copy from its code: fetch it, decrypt it, save the logins and settings, sign in again. */
export async function receive(hub: Hub, code: unknown) {
  const m = CODE_RE.exec(String(code ?? "").trim());
  if (!m) return { status: 200, body: { ok: false, error: "that isn't a ConnorGo copy code" } };
  let r;
  try { r = await hub.platform.http.request({ method: "GET", url: m[1], timeoutMs: 15000 }); }
  catch (e) { return { status: 200, body: { ok: false, error: `couldn't reach the other device (${errText(e).slice(0, 80)}): is it on the same network?` } }; }
  if (r.status === 404) return { status: 200, body: { ok: false, error: "that code was used or has expired: make a new one" } };
  if (r.status !== 200) return { status: 200, body: { ok: false, error: `the other device answered ${r.status}` } };
  let data: Json;
  try { data = await open(r.text, unb64u(m[3])); } catch (e) { return { status: 200, body: { ok: false, error: errText(e) } }; }
  if (!data || data.v !== 1 || typeof data.files !== "object") return { status: 200, body: { ok: false, error: "that copy is from a newer ConnorGo: update this one" } };
  const files: Record<string, string> = {};
  for (const [k, v] of Object.entries<Json>(data.files)) if (FILE_RE.test(k) && typeof v === "string" && v.length < 100_000) files[k] = v;
  for (const [k, v] of Object.entries(files)) await hub.platform.storage.set(k, v);
  const d = describe(files);
  hub.platform.log.info(`copy received: ${d.servers.length} logins${d.ogs_oauth ? " + OGS sign-in" : ""}${d.settings ? " + settings" : ""}`);
  const started = new Set<string>();
  if (d.settings) {
    const on: string[] = (await hub.store.settings()).experimental ?? [];
    for (const k of on) if (await startExperimental(hub, k).catch(() => false)) started.add(k);
  }
  const relog = new Set(d.servers);
  if (d.ogs_oauth) relog.add("ogs");
  // servers just started read the copied login as they start; the others sign in again with it
  for (const s of relog) if (!started.has(s)) await hub.adapters.get(s)?.relogin().catch(() => {});
  await hub.broadcast(hub.status());
  return { status: 200, body: { ok: true, ...d } };
}
