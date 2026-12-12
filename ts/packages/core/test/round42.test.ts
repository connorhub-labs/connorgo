/** Round 42: KGS — Resume of an adjourned game we're still in opens it (no join KGS doesn't answer), every KGS reply
 *  during a Resume is logged, the brief "adjourned" while joining a new game leaves no Home row, a row goes when its
 *  game runs again or ends and only then, with its date and move number. IGS — a request sent while not taking games
 *  keeps us open until it's settled; requests for you are at the top of Play and on Home. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { KGS } from "../src/kgs";
import { IGS } from "../src/igs";
import { fakePlatform, fakeClient } from "./fake";

const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "gobana", "static", "index.html")).find((p) => existsSync(p))!, "utf8");
const rules = { rules: "japanese", size: 9, komi: 6.5, timeSystem: "byo_yomi", mainTime: 60, byoYomiTime: 10, byoYomiPeriods: 5 };
const players = { black: { name: "chris" }, white: { name: "bob" } };
const tick = () => new Promise((r) => setImmediate(r));

function kgs(quietMs = 0) {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  const k = new KGS(hub);
  hub.adapters.set("kgs", k);
  k.user = { id: "chris", username: "chris", rank: "5k" } as any;
  k.connected = true; (k as any).roomId = 3;
  k.presenceQuietMs = quietMs; k.resumeWaitMs = 80;
  const sent: any[] = [];
  (k as any).post = async (msg: any) => { if (msg.type !== "WAKE_UP") sent.push(msg); };
  hub.clients.add(fakeClient());
  return { k, sent, f };
}
const join2 = (k: KGS, cid: number, ts: string, extra: any = {}) => k.onMessage({ type: "GAME_JOIN", channelId: cid,
  gameSummary: { players, gameType: "free", timestamp: ts }, users: [{ name: "chris" }, { name: "bob" }],
  sgfEvents: [{ type: "PROP_GROUP_ADDED", nodeId: 0, props: [{ name: "RULES", ...rules }] }, { type: "ACTIVATED", nodeId: 0 },
              { type: "CHILD_ADDED", nodeId: 0, childNodeId: 1 }, { type: "PROP_ADDED", nodeId: 1, prop: { name: "MOVE", color: "black", loc: { x: 2, y: 2 } } },
              { type: "CHILD_ADDED", nodeId: 1, childNodeId: 2 }, { type: "PROP_ADDED", nodeId: 2, prop: { name: "MOVE", color: "white", loc: { x: 6, y: 6 } } },
              { type: "ACTIVATED", nodeId: 2 }],
  clocks: { black: { time: 50 }, white: { time: 55, running: true } }, ...extra });
const rows = (k: KGS) => k.overview.filter((g: any) => String(g.id).startsWith("adjourned:"));

test("KGS: the brief 'adjourned' while a new game is being joined leaves no Home row (and nothing kept)", async () => {
  const { k, f } = kgs(40);
  await join2(k, 50, "T-new", { adjourned: true });                    // KGS: "adjourned or paused" at JOIN_COMPLETE
  await k.onMessage({ type: "GAME_STATE", channelId: 50, clocks: { black: { time: 50, running: true }, white: { time: 55 } } });   // running
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(rows(k), []);
  assert.ok(!f.files.has("kgs-adjourned.json") || JSON.parse(f.files.get("kgs-adjourned.json")!).length === 0);
});

test("KGS: an adjourned game's row has its date and move number, stays when another game with the same player starts, and goes when it runs again", async () => {
  const { k, f } = kgs();
  await join2(k, 60, "T1");
  await k.onMessage({ type: "GAME_STATE", channelId: 60, adjourned: true, clocks: {} });
  await tick();
  let r = rows(k)[0];
  assert.deepEqual([r?.moves, r?.started], [2, "T1"], "move 2, and its date");
  await join2(k, 61, "T2");                                            // a new game with bob
  assert.equal(rows(k)[0]?.id, "adjourned:T1", "the old game's row stays");
  assert.equal(JSON.parse(f.files.get("kgs-adjourned.json")!)[0].key, "T1", "and stays kept");
  await k.onMessage({ type: "GAME_STATE", channelId: 60, clocks: { black: { time: 50, running: true }, white: { time: 55 } } });   // T1 running again
  assert.deepEqual(rows(k), [], "gone once it runs again");
  assert.deepEqual(JSON.parse(f.files.get("kgs-adjourned.json")!), []);
});

test("KGS: an adjourned game that ends goes from Home", async () => {
  const { k } = kgs();
  await join2(k, 70, "T7");
  await k.onMessage({ type: "GAME_STATE", channelId: 70, adjourned: true, clocks: {} });
  await tick();
  assert.equal(rows(k).length, 1);
  await k.onMessage({ type: "GAME_OVER", channelId: 70, score: "W+TIME" });
  assert.deepEqual(rows(k), []);
});

test("KGS Resume: a game we're still in is opened (no join KGS wouldn't answer), and KGS's replies meanwhile are logged", async () => {
  const { k, sent, f } = kgs();
  await join2(k, 80, "T8");
  await k.onMessage({ type: "GAME_STATE", channelId: 80, adjourned: true, clocks: {} });
  await tick();
  const r: any = await k.act("resume", { timestamp: "T8" });
  assert.deepEqual(r, { game_id: 80, waiting_for: "bob" });
  assert.ok(!sent.some((m) => m.type === "JOIN_REQUEST" || m.type === "ROOM_LOAD_GAME"));
  await k.onMessage({ type: "SOMETHING_KGS_SENT", channelId: 80 });
  assert.ok(f.logs.some((l) => l.startsWith("KGS resume reply: SOMETHING_KGS_SENT")), "logged for the next test");
});

test("IGS: a request sent while not taking games keeps us open until it's settled, after a reconnect too", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  hub.available = () => false;                                          // Watching: not taking games
  const g = new IGS(hub);
  g.user = { id: "chris", username: "chris" } as any; g.guest = false; g.connected = true;
  const sent: string[] = [];
  (g as any).cmd = async (text: string) => { sent.push(text); return []; };
  await g.act("accept_seek", { challenge_id: "player:bob", size: 19, time: "live" });
  assert.ok(sent.some((c) => c.startsWith("match bob ")), "the request went out");
  assert.equal(g.openForChallengeMs, 15 * 60_000, "kept open well beyond 2 minutes");
  sent.length = 0;
  await g.setAvailable(false);                                          // (the person's Watching state is applied again)
  assert.deepEqual(sent, ["toggle open true"], "still open: bob can accept");
  await g.onLine("9 bob declines your request for a match.");
  assert.ok(sent.includes("toggle open false"), "closed once it's settled");
});

test("the page: requests for you at the top of Play and on Home; the adjourned row's date and move", () => {
  const p = page();
  assert.ok(p.includes('el.innerHTML=`<div id="tinvites"></div><div id="reqtop"></div>`+activeCard()'));
  assert.ok(p.includes('top.innerHTML=reqs.length?`<div class="sect">${esc(tr("Requests for you"))}</div>`+reqs.map(row).join(""):""'));
  // (Home answers them in place now, with Accept and Decline: gobana-reports#24/#25, offers.test.ts)
  assert.ok(p.includes('o.seek?trT("{0} wants to play you",o.from)'));
  assert.ok(p.includes("const offers=homeOffersHTML();"));
  assert.ok(p.includes('${g.moves!=null?` · ${esc(trT("move {0}",g.moves))}`:""}'));
});
