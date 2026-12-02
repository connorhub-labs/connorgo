/**
 * Amazon Cognito sign-in (USER_SRP_AUTH and refresh), for PlayGo. A port of what the Python version gets from pycognito
 * (aws_srp.py), on BigInt and Web Crypto only so it runs on desktop and phones alike. The password never leaves the
 * device: SRP proves it to Cognito without sending it. Tested against pycognito's own output (test/cognito.test.ts).
 */
import type { Http } from "./platform";
import { parseJson } from "./session";
import { isObj, type Json } from "./util";

const N_HEX =
  "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DD" +
  "EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED" +
  "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F" +
  "83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B" +
  "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA0510" +
  "15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7" +
  "ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200C" +
  "BBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF";
const N = BigInt("0x" + N_HEX);
const G = 2n;

const enc = new TextEncoder();
const hexOf = (n: bigint) => n.toString(16);
function bytesOfHex(hex: string): Uint8Array {
  const b = new Uint8Array(hex.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return b;
}
const hexOfBytes = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

/** pycognito pad_hex: even length, and a leading 00 when the top bit is set (so it reads as positive). */
export function padHex(v: bigint | string): string {
  let s = typeof v === "string" ? v : hexOf(v);
  if (s.length % 2 === 1) s = "0" + s;
  else if ("89ABCDEFabcdef".includes(s[0])) s = "00" + s;
  return s;
}

async function sha256Hex(b: Uint8Array): Promise<string> {
  return hexOfBytes(new Uint8Array(await crypto.subtle.digest("SHA-256", b))).padStart(64, "0");
}
const hexHash = (hex: string) => sha256Hex(bytesOfHex(hex));

async function hmac(key: Uint8Array, msg: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, msg));
}

export function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n, b = ((base % mod) + mod) % mod, e = exp;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return r;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Mon Nov 30 8:45:01"-style UTC timestamp Cognito wants: day without a leading zero. */
export function cognitoTimestamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${WEEKDAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC ${d.getUTCFullYear()}`;
}

export interface SrpState { a: bigint; A: bigint }

export function srpStart(a?: bigint): SrpState {
  if (a === undefined) {
    const r = crypto.getRandomValues(new Uint8Array(128));
    a = BigInt("0x" + hexOfBytes(r)) % N;
  }
  const A = modPow(G, a, N);
  if (A % N === 0n) throw new Error("Safety check for A failed");
  return { a, A };
}

/** The PASSWORD_VERIFIER answer, exactly as pycognito's process_challenge builds it. */
export async function srpRespond(poolId: string, password: string, st: SrpState, params: Record<string, string>,
                                 username: string, timestamp: string): Promise<Record<string, string>> {
  const userId = params.USER_ID_FOR_SRP;
  const B = BigInt("0x" + params.SRP_B);
  const k = BigInt("0x" + (await hexHash("00" + N_HEX + "0" + "2")));
  const u = BigInt("0x" + (await hexHash(padHex(st.A) + padHex(B))));
  if (u === 0n) throw new Error("U cannot be zero.");
  const pool = poolId.split("_")[1];
  const upHash = await sha256Hex(enc.encode(`${pool}${userId}:${password}`));
  const x = BigInt("0x" + (await hexHash(padHex(params.SALT) + upHash)));
  const S = modPow(B - k * modPow(G, x, N), st.a + u * x, N);
  const prk = await hmac(bytesOfHex(padHex(hexOf(u))), bytesOfHex(padHex(S)));
  const key = (await hmac(prk, concat(enc.encode("Caldera Derived Key"), new Uint8Array([1])))).slice(0, 16);
  const secret = Uint8Array.from(atob(params.SECRET_BLOCK), (c) => c.charCodeAt(0));
  const sig = await hmac(key, concat(enc.encode(pool), enc.encode(userId), secret, enc.encode(timestamp)));
  let b64 = "";
  for (const x8 of sig) b64 += String.fromCharCode(x8);
  return { TIMESTAMP: timestamp, USERNAME: params.USERNAME ?? username, PASSWORD_CLAIM_SECRET_BLOCK: params.SECRET_BLOCK,
           PASSWORD_CLAIM_SIGNATURE: btoa(b64) };
}

export interface CognitoTokens { IdToken: string; AccessToken: string; RefreshToken?: string; ExpiresIn?: number }

async function call(http: Http, region: string, target: string, body: Json): Promise<Json> {
  const r = await http.request({
    method: "POST", url: `https://cognito-idp.${region}.amazonaws.com/`, timeoutMs: 20000,
    headers: { "Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": `AWSCognitoIdentityProviderService.${target}` },
    body: JSON.stringify(body),
  });
  const d = parseJson(r.text);
  if (r.status >= 400 || !isObj(d)) {
    const ty = isObj(d) ? String(d.__type || "").split("#").pop() : "";
    const msg = isObj(d) ? (d.message || d.Message || "") : r.text.slice(0, 200);
    throw new Error(`An error occurred (${ty || r.status}) when calling the ${target} operation: ${msg}`);
  }
  return d;
}

/** Sign in with a username and password (USER_SRP_AUTH). */
export async function authenticate(http: Http, pool: { poolId: string; clientId: string; region: string },
                                   username: string, password: string): Promise<CognitoTokens> {
  const st = srpStart();
  const r = await call(http, pool.region, "InitiateAuth", { AuthFlow: "USER_SRP_AUTH", ClientId: pool.clientId,
    AuthParameters: { USERNAME: username, SRP_A: hexOf(st.A) } });
  if (r.ChallengeName !== "PASSWORD_VERIFIER") throw new Error(`Cognito wants ${r.ChallengeName || "something else"}, which ConnorGo can't answer`);
  const answer = await srpRespond(pool.poolId, password, st, r.ChallengeParameters, username, cognitoTimestamp(new Date()));
  const t = await call(http, pool.region, "RespondToAuthChallenge", { ClientId: pool.clientId,
    ChallengeName: "PASSWORD_VERIFIER", ChallengeResponses: answer });
  if (!t.AuthenticationResult) throw new Error(`Cognito wants ${t.ChallengeName || "another step"}, which ConnorGo can't answer`);
  return t.AuthenticationResult;
}

/** New id/access tokens from a refresh token (REFRESH_TOKEN_AUTH). */
export async function refresh(http: Http, pool: { clientId: string; region: string }, refreshToken: string): Promise<CognitoTokens> {
  const r = await call(http, pool.region, "InitiateAuth", { AuthFlow: "REFRESH_TOKEN_AUTH", ClientId: pool.clientId,
    AuthParameters: { REFRESH_TOKEN: refreshToken } });
  if (!r.AuthenticationResult) throw new Error("Cognito didn't renew the sign-in");
  return { RefreshToken: refreshToken, ...r.AuthenticationResult };
}
