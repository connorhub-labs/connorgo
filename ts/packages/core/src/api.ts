/**
 * The page's HTTP endpoints (/api/...), as plain functions so every platform serves the same ones: the desktop server
 * maps them to routes (after its guard and same-origin checks); the phone app calls them directly.
 * Each returns {status, body}, or {status: 302, location} for a redirect.
 */
import { EXPERIMENTAL, type Hub } from "./hub";
import { applyModes } from "./experimental";
import { CATALOG, MODES, allModes, setModes } from "./servers";
import { OGS_OAUTH } from "./ogs";
import { parseJson, HttpSession } from "./session";
import { LOGIN_SERVERS } from "./store";
import { isObj, type Json } from "./util";

export interface ApiResult { status: number; body?: Json; location?: string }
const ok = (body: Json): ApiResult => ({ status: 200, body });
const bad = (status: number, error: string): ApiResult => ({ status, body: { ok: false, error } });

/** Which servers have a saved login (usernames only, never passwords). */
export async function logins(hub: Hub): Promise<ApiResult> {
  const out: Json = {};
  for (const k of LOGIN_SERVERS) {
    const c = await hub.store.readCred(k);
    out[k] = { saved: Boolean(c), username: c ? c[0] : null };
  }
  return ok(out);
}

/** Save, replace or remove one server's login, then make that adapter sign in again. */
/** A login is for playing: a server only watched as a guest switches to Play and signs in. True if it switched. */
async function switchToPlay(hub: Hub, srv: string): Promise<boolean> {
  if (hub.modes[srv] !== "watch") return false;
  const st = await hub.store.settings();
  setModes(st, { [srv]: "play" });
  await hub.store.saveSettings(st);
  await applyModes(hub);
  await hub.broadcast(hub.status());
  return true;
}

export async function login(hub: Hub, body: Json): Promise<ApiResult> {
  if (!isObj(body)) return bad(400, "bad request");
  const srv = String(body.server ?? "").toLowerCase();
  if (!(LOGIN_SERVERS as readonly string[]).includes(srv)) return bad(400, "unknown server");
  await hub.store.removeSession(srv);           // a kept sign-in token belongs to the login being replaced
  if (body.remove) {
    await hub.store.removeCred(srv);
    hub.platform.log.info(`login for ${srv} removed`);
  } else {
    const err = await hub.store.saveCred(srv, String(body.username ?? ""), String(body.password ?? ""));
    if (err) return bad(400, err);
    hub.platform.log.info(`login for ${srv} saved`);
    if (await switchToPlay(hub, srv)) return ok({ ok: true, mode: "play" });
  }
  await hub.adapters.get(srv)?.relogin();
  return ok({ ok: true });
}

/**
 * Server choices and the update check.
 *   server_modes: {server: "play"|"watch"|"hidden"}  — a server that stops being hidden starts now; one that becomes
 *                                                       hidden is disconnected now
 *   experimental_set / experimental                  — the older form (on = play, off = hidden), still accepted
 *   active: bool                                      — the big switch: take games (on the `accept` servers) or watch everywhere
 *   accept: [server] | null                           — the servers Active takes games on (null = every signed-in server)
 */
export async function settings(hub: Hub, method: string, body?: Json): Promise<ApiResult> {
  const st = await hub.store.settings();
  if (method !== "POST") return ok({ experimental: st.experimental ?? [], update_check: st.update_check ?? true,
                                     server_modes: allModes(st), active: st.active !== false, accept: st.accept ?? null });
  if (!isObj(body)) return bad(400, "bad request");
  if ("update_check" in body) st.update_check = Boolean(body.update_check);
  const want: Record<string, Json> = {};
  if (isObj(body.experimental_set))
    for (const [k, v] of Object.entries(body.experimental_set)) if (k in EXPERIMENTAL) want[k] = v ? "play" : "hidden";
  if ("experimental" in body) {
    const on = Array.isArray(body.experimental) ? body.experimental : [];
    for (const k of Object.keys(EXPERIMENTAL)) want[k] = on.includes(k) ? "play" : "hidden";
  }
  if (isObj(body.server_modes)) {
    for (const [k, v] of Object.entries(body.server_modes)) {
      if (!(k in CATALOG)) return bad(400, `unknown server: ${k}`);
      if (!(MODES as readonly string[]).includes(v)) return bad(400, `${k}: the choice is play, watch or hidden`);
      want[k] = v;
    }
  }
  let taking = false;
  if ("active" in body) { st.active = Boolean(body.active); taking = true; }
  if ("accept" in body) {
    if (body.accept === null) delete st.accept;
    else if (Array.isArray(body.accept) && body.accept.every((k: Json) => typeof k === "string" && k in CATALOG)) st.accept = [...new Set(body.accept)];
    else return bad(400, "accept is a list of servers");
    taking = true;
  }
  const changing = Object.keys(want).length > 0 || taking;
  if (changing) setModes(st, want);
  await hub.store.saveSettings(st);
  if (!changing) return ok({ ok: true });
  const { started, stopped, switched } = await applyModes(hub);
  await hub.broadcast(hub.status());
  return ok({ ok: true, started, stopped, switched, server_modes: allModes(st), active: hub.active,
              accept: hub.accept ? [...hub.accept] : null, restart_needed: [] });
}

// ---------- OGS sign-in with OGS's own OAuth (accounts made with Google, GitHub or Facebook) ----------
const pending = new Map<string, { verifier: string; client_id: string; redirect: string; t: number }>();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function ogsOauth(hub: Hub, base: string): Promise<ApiResult> {
  const d = (await hub.store.readOauth()) || {};
  return ok({ connected: Boolean(d.access_token), client_id: d.client_id ?? null, redirect_uri: base + "/oauth/ogs/callback" });
}

export async function ogsOauthStart(body: Json, base: string): Promise<ApiResult> {
  const cid = String((isObj(body) && body.client_id) || "").trim();
  if (!cid || cid.length > 200) return bad(400, "paste the Client ID from your OGS application");
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const redirect = base + "/oauth/ogs/callback";
  pending.clear();          // only the newest attempt may finish
  pending.set(state, { verifier, client_id: cid, redirect, t: Date.now() });
  const q = new URLSearchParams({ client_id: cid, response_type: "code", redirect_uri: redirect, scope: "read write",
                                  state, code_challenge: challenge, code_challenge_method: "S256" });
  return ok({ ok: true, url: OGS_OAUTH + "authorize/?" + q.toString() });
}

export async function ogsOauthCallback(hub: Hub, query: Record<string, string>): Promise<ApiResult> {
  const go = (frag: string): ApiResult => ({ status: 302, location: "/#ogs-oauth=" + frag });
  const p = pending.get(query.state ?? "");
  pending.delete(query.state ?? "");
  if (!p || Date.now() - p.t > 900000) return go("expired");
  if (query.error || !query.code) return go("denied");
  const s = new HttpSession(hub.platform.http);
  const r = await s.request("POST", OGS_OAUTH + "token/", { form: {
    grant_type: "authorization_code", code: query.code, redirect_uri: p.redirect, client_id: p.client_id,
    code_verifier: p.verifier } });
  const t = parseJson(r.text) as Json;
  if (r.status !== 200 || !isObj(t) || !t.access_token) {
    hub.platform.log.warn(`OGS token exchange failed: ${r.status} ${r.text.slice(0, 300)}`);
    return go("failed");
  }
  await hub.store.writeOauth({ client_id: p.client_id, access_token: t.access_token, refresh_token: t.refresh_token ?? null,
                               expires_at: Date.now() / 1000 + Number(t.expires_in ?? 2592000) });
  if (await switchToPlay(hub, "ogs")) return go("ok");
  await hub.adapters.get("ogs")?.relogin();
  return go("ok");
}

export async function ogsOauthRemove(hub: Hub): Promise<ApiResult> {
  await hub.store.removeOauth();
  await hub.adapters.get("ogs")?.relogin();
  return ok({ ok: true });
}
