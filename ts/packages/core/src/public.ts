/** Read-only public data from OGS that any ConnorGo user may browse without an account: puzzles (tsumego), the joseki
 *  explorer, ladders, tournaments and a player's rating history. GET only, a fixed list of paths, small cache. */
import type { Hub } from "./hub";
import { HttpSession, parseJson } from "./session";
import type { Json } from "./util";

const OGS = "https://online-go.com";
const ALLOWED: RegExp[] = [
  /^\/api\/v1\/puzzles\/collections\/(\d+\/)?(\?[\w=&%.+-]*)?$/,
  /^\/api\/v1\/puzzles\/\d+(\/collection_summary)?\/?$/,
  /^\/api\/v1\/puzzles\/\?[\w=&%.+-]*$/,
  /^\/oje\/positions\?id=(root|\d+)&mode=0$/,
  /^\/api\/v1\/ladders\/(\d+\/)?(\?[\w=&%.+-]*)?$/,
  /^\/api\/v1\/ladders\/\d+\/players\/?(\?[\w=&%.+-]*)?$/,
  /^\/api\/v1\/tournaments\/(\d+\/)?(\?[\w=&%.+-]*)?$/,
  /^\/api\/v1\/players\/?\?username=[\w%.+-]{1,40}$/,
  /^\/termination-api\/player\/\d+\/v5-rating-history\?speed=(overall|blitz|live|correspondence)&size=(0|9|13|19)$/,
];
const cache = new Map<string, { t: number; v: Json }>();

export function publicPathOk(path: string): boolean { return ALLOWED.some((r) => r.test(path)); }

export async function ogsPublic(hub: Hub, path: unknown): Promise<Json> {
  const p = String(path ?? "");
  if (p.length > 300 || !publicPathOk(p)) throw new Error("that isn't one of the public OGS pages ConnorGo reads");
  const hit = cache.get(p);
  if (hit && Date.now() - hit.t < 120000) return hit.v;
  const r = await new HttpSession(hub.platform.http, { "User-Agent": "ConnorGo" }).request("GET", OGS + p);
  if (r.status !== 200) throw new Error(`OGS answered ${r.status}`);
  const v = p.startsWith("/termination-api/") ? ratingRows(r.text) : (parseJson(r.text) as Json);
  if (v === null || v === undefined) throw new Error("OGS sent something ConnorGo couldn't read");
  cache.set(p, { t: Date.now(), v });
  if (cache.size > 300) cache.delete(cache.keys().next().value as string);
  return v;
}

/** OGS sends rating history as tab-separated text, newest first: keep the columns the page draws. */
export function ratingRows(text: string): Json {
  const lines = String(text || "").split("\n").filter((l) => l.trim());
  const head = (lines.shift() || "").split("\t");
  const col = (n: string) => head.indexOf(n);
  const [ti, ri, di, oi, ai, gi] = ["ended", "rating", "deviation", "outcome", "annulled", "game_id"].map(col);
  const rows = lines.slice(0, 2000).map((l) => {
    const c = l.split("\t");
    return { t: Number(c[ti]), rating: Number(c[ri]), deviation: Number(c[di]), won: c[oi] === "1", annulled: c[ai] === "1", game_id: Number(c[gi]) };
  }).filter((x) => Number.isFinite(x.t) && Number.isFinite(x.rating));
  return { rows } as unknown as Json;
}
