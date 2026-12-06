/**
 * Copy to another device: a one-time, encrypted copy of this Gobana's logins and settings (port of copyout.py; same
 * format, so a phone can receive from the Python version too).
 * The sending device shows a code (as a QR code): <its address>/api/copy/<id>#k=<key>. The receiver fetches
 * /api/copy/<id> once and decrypts it with the key after #, which never reaches any server. Each copy works once and
 * for 5 minutes. Payload: base64url(iv[12] + AES-256-GCM ciphertext), associated data "connorgo-copy-1", plaintext JSON
 * {"v": 1, "from": ..., "version": ..., "files": {name: text}}.
 *
 * The offline copy (round 48: from the phone app, or between two apps on one phone, with no computer): one string
 * "copy2:<salt>.<iv + ciphertext>" (base64url) that the person copies as text or shows as a QR code, plus a passphrase
 * shown on screen only (never on the clipboard). Key: PBKDF2-SHA256 (600,000 rounds, 16-byte random salt) of the
 * passphrase; AES-256-GCM with associated data "connorgo-copy-2"; plaintext gzip(JSON) of the same contents as above
 * plus "at" (when it was made): codes older than 15 minutes are refused.
 */
import type { Hub } from "./hub";
import { applyModes } from "./experimental";
import { errText, type Json } from "./util";

export const TTL_MS = 300_000;
const AAD = new TextEncoder().encode("connorgo-copy-1");   // from before the rename to Gobana: copies between old and new versions still open
export const FILE_RE = /^(logins\/[a-z0-9]+\.cred|logins\/ogs\.oauth\.json|settings\.json)$/;
const CODE_RE = /^(https?:\/\/[^\s#]+\/api\/copy\/([A-Za-z0-9_-]{16,64}))#k=([A-Za-z0-9_-]{43})$/;

export const OFFLINE_TTL_MS = 15 * 60_000;
export const KDF_ROUNDS = 600_000;
const AAD2 = new TextEncoder().encode("connorgo-copy-2");   // the offline format (same in ConnorGo's bridge build)
const OFFLINE_RE = /^copy2:([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{40,})$/;
// no 0/O, 1/I/L: easy to read and type; 12 characters ≈ 59 bits, slowed down by the 600,000 rounds
export const PASS_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PASS_LEN = 12;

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

/** Is this text an offline copy code (it needs the passphrase)? */
export const isOffline = (code: unknown) => OFFLINE_RE.test(String(code ?? "").replace(/\s+/g, ""));

export function newPassphrase(): string {
  const out: string[] = [];
  while (out.length < PASS_LEN) {
    for (const b of crypto.getRandomValues(new Uint8Array(32))) {
      if (b < 248 && out.length < PASS_LEN) out.push(PASS_ALPHABET[b % PASS_ALPHABET.length]);   // 248 = 8 × 31: no bias
    }
  }
  return out.join("");
}
/** The passphrase as typed: case, spaces and dashes don't matter. */
const normPass = (p: string) => String(p ?? "").toUpperCase().replace(/[\s-]+/g, "");

async function passKey(pass: string, salt: Uint8Array, use: "encrypt" | "decrypt") {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(normPass(pass)), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: salt as Uint8Array<ArrayBuffer>, iterations: KDF_ROUNDS },
                                 base, { name: "AES-GCM", length: 256 }, false, [use]);
}
async function gz(data: Uint8Array, how: "compress" | "decompress"): Promise<Uint8Array> {
  const s = new Blob([data as Uint8Array<ArrayBuffer>]).stream()
    .pipeThrough(how === "compress" ? new CompressionStream("gzip") : new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** Seal an offline copy: [code, passphrase]. `at` and the random parts can be given (tests). */
export async function sealOffline(obj: Json, pass = newPassphrase(), at = Date.now(),
                                  salt: Uint8Array = crypto.getRandomValues(new Uint8Array(16)),
                                  iv: Uint8Array = crypto.getRandomValues(new Uint8Array(12))): Promise<[string, string]> {
  const pt = await gz(new TextEncoder().encode(JSON.stringify({ ...obj, at })), "compress");
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as Uint8Array<ArrayBuffer>, additionalData: AAD2 },
                                                        await passKey(pass, salt, "encrypt"), pt as Uint8Array<ArrayBuffer>));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return [`copy2:${b64u(salt)}.${b64u(out)}`, pass];
}

/** Open an offline copy with its passphrase; refuses it after 15 minutes. */
export async function openOffline(code: string, pass: string, now = Date.now()): Promise<Json> {
  const m = OFFLINE_RE.exec(String(code ?? "").replace(/\s+/g, ""));
  if (!m) throw new Error("that isn't a Gobana copy code");
  let salt: Uint8Array, raw: Uint8Array;
  try { salt = unb64u(m[1]); raw = unb64u(m[2]); } catch { throw new Error("that copy code is damaged (check it was copied whole)"); }
  if (salt.length !== 16 || raw.length < 29) throw new Error("that copy code is damaged (check it was copied whole)");
  if (!normPass(pass)) throw new Error("Type the passphrase shown with the code");
  let pt: ArrayBuffer;
  try {
    pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) as Uint8Array<ArrayBuffer>, additionalData: AAD2 },
                                     await passKey(pass, salt, "decrypt"), raw.slice(12) as Uint8Array<ArrayBuffer>);
  } catch { throw new Error("That passphrase doesn't match"); }
  let data: Json;
  try { data = JSON.parse(new TextDecoder().decode(await gz(new Uint8Array(pt), "decompress"))); }
  catch { throw new Error("that copy code is damaged (check it was copied whole)"); }
  const at = Number(data?.at);
  if (!Number.isFinite(at) || now - at > OFFLINE_TTL_MS || at - now > OFFLINE_TTL_MS)
    throw new Error("That copy code is older than 15 minutes: make a new one");
  return data;
}

/** Make an offline copy code of this device's logins and settings (the phone app's Copy to another device). */
export async function offlineCode(hub: Hub) {
  const b = await bundle(hub);
  const [code, passphrase] = await sealOffline(b);
  hub.platform.log.info(`offline copy code made (${Object.keys(b.files).length} files)`);
  return { code, passphrase, expires_in: OFFLINE_TTL_MS / 1000, ...describe(b.files) };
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
export async function receive(hub: Hub, code: unknown, passphrase?: unknown) {
  if (isOffline(code)) {
    if (!normPass(String(passphrase ?? ""))) return { status: 200, body: { ok: false, need_passphrase: true, error: "Type the passphrase shown with the code" } };
    let data: Json;
    try { data = await openOffline(String(code), String(passphrase)); } catch (e) { return { status: 200, body: { ok: false, error: errText(e) } }; }
    return save(hub, data);
  }
  const m = CODE_RE.exec(String(code ?? "").trim());
  if (!m) return { status: 200, body: { ok: false, error: "that isn't a Gobana copy code" } };
  let r;
  try { r = await hub.platform.http.request({ method: "GET", url: m[1], timeoutMs: 15000 }); }
  catch (e) { return { status: 200, body: { ok: false, error: `couldn't reach the other device (${errText(e).slice(0, 80)}): is it on the same network?` } }; }
  if (r.status === 404) return { status: 200, body: { ok: false, error: "that code was used or has expired: make a new one" } };
  if (r.status !== 200) return { status: 200, body: { ok: false, error: `the other device answered ${r.status}` } };
  let data: Json;
  try { data = await open(r.text, unb64u(m[3])); } catch (e) { return { status: 200, body: { ok: false, error: errText(e) } }; }
  return save(hub, data);
}

/** Save what a copy brought (logins for the same servers are replaced) and sign in again with it. */
async function save(hub: Hub, data: Json) {
  if (!data || data.v !== 1 || typeof data.files !== "object") return { status: 200, body: { ok: false, error: "that copy is from a newer Gobana: update this one" } };
  const files: Record<string, string> = {};
  for (const [k, v] of Object.entries<Json>(data.files)) if (FILE_RE.test(k) && typeof v === "string" && v.length < 100_000) files[k] = v;
  for (const [k, v] of Object.entries(files)) await hub.platform.storage.set(k, v);
  const d = describe(files);
  hub.platform.log.info(`copy received: ${d.servers.length} logins${d.ogs_oauth ? " + OGS sign-in" : ""}${d.settings ? " + settings" : ""}`);
  const started = new Set<string>();
  if (d.settings) for (const k of (await applyModes(hub)).started) started.add(k);
  const relog = new Set(d.servers);
  if (d.ogs_oauth) relog.add("ogs");
  // servers just started read the copied login as they start; the others sign in again with it
  for (const s of relog) if (!started.has(s)) await hub.adapters.get(s)?.relogin().catch(() => {});
  await hub.broadcast(hub.status());
  return { status: 200, body: { ok: true, ...d } };
}
