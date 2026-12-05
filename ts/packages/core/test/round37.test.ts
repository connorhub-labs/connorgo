/** Round 37 (KGS against ShinKGS): a rematch answered unchanged starts — driven through the real Rematch call, where
 *  KGS keeps the private challenge as random colours (listed only in our room); our own open game shows on Play with
 *  Cancel and the page hears when it changes. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { KGS } from "../src/kgs";
import { fakePlatform, fakeClient } from "./fake";

const tick = () => new Promise((r) => setImmediate(r));
const rules = { rules: "japanese", size: 19, komi: 6.5, timeSystem: "byo_yomi", mainTime: 60, byoYomiTime: 10, byoYomiPeriods: 5 };

/** chris (black) just lost to bob; KGS answers a CHALLENGE_CREATE as configured */
function kgs(opts: { roomList?: boolean; createdHasProposal?: boolean } = {}) {
  const hub = new Hub(fakePlatform([]).platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" } as any;
  k.connected = true; (k as any).roomId = 3;
  hub.adapters.set("kgs", k);
  const sent: any[] = [];
  (k as any).message = async () => {};                               // (the invitation's private message)
  (k as any).post = async (msg: any) => {
    sent.push(msg);
    if (msg.type !== "CHALLENGE_CREATE") return;
    // KGS keeps the private challenge as random colours: "Player 1 / Player 2" on ShinKGS
    const kept = { ...structuredClone(msg.proposal), nigiri: true,
                   players: [{ role: "white", user: { name: "chris" } }, { role: "black" }] };
    setImmediate(async () => {
      await k.onMessage({ type: "CHALLENGE_CREATED", callbackKey: msg.callbackKey,
                          game: { channelId: 501, ...(opts.createdHasProposal ? { initialProposal: kept } : {}) } });
      if (opts.roomList) await k.onMessage({ type: "GAME_LIST", channelId: 3, games: [{ channelId: 501, gameType: "challenge", initialProposal: kept }] });
    });
  };
  (k as any).games.set(10, { tree: { find: () => rules }, summary: { gameType: "free", players: { black: { name: "chris" }, white: { name: "bob" } } },
                             state: { over: true } });
  const pg = fakeClient();
  hub.clients.add(pg);
  return { k, sent, pg };
}
const shinAnswer = (k: KGS, who = "bob") => k.onMessage({ type: "CHALLENGE_SUBMIT", channelId: 501, user: { name: who, rank: "6k" },
  proposal: { gameType: "free", nigiri: true, private: true, rules, players: [{ role: "white", user: { name: "chris" } }, { role: "black", user: { name: who } }] } });

test("KGS Rematch: the invitee's unchanged answer starts the game — KGS's copy from the room's list (private challenge)", async () => {
  const { k, sent, pg } = kgs({ roomList: true });
  const r: any = await k.act("rematch", { game_id: 10 });
  await tick(); await tick();
  assert.deepEqual(r, { challenge_id: 501 });
  const create = sent.find((m) => m.type === "CHALLENGE_CREATE");
  assert.equal(create.proposal.nigiri, false, "we sent fixed colours (swapped)");
  assert.equal(k.invitee, "bob");
  assert.equal(k.kgsTerms()?.nigiri, true, "KGS's copy: random colours");
  await shinAnswer(k);
  assert.equal(sent.at(-1).type, "CHALLENGE_PROPOSAL", "offered back: the game starts");
  assert.equal(k.answers.size, 0);
  assert.ok(pg.got.some((e: any) => e.ev === "notice" && /bob answered your KGS game — starting/.test(e.text)));
});

test("KGS Rematch: with no copy from KGS yet, random colours echoed by the invited player is still the same game", async () => {
  const { k, sent } = kgs({ roomList: false, createdHasProposal: false });
  await k.act("rematch", { game_id: 10 });
  await tick(); await tick();
  assert.equal(k.kgsTerms(), null);
  await shinAnswer(k);
  assert.equal(sent.at(-1).type, "CHALLENGE_PROPOSAL");
});

test("KGS: a stranger answering an open game with random colours where we asked for Black still waits for the person", async () => {
  const { k, sent } = kgs({ roomList: false });
  await k.act("create_seek", { size: 19, color: "black", main_time: 60, byo_time: 10, byo_periods: 5 });
  await tick(); await tick();
  sent.length = 0;
  await shinAnswer(k, "ann");
  assert.equal(sent.length, 0, "not started");
  assert.deepEqual(k.answers.get("ann")?.diff, ["random colours"]);
});

test("Android: the app's log goes to logcat (tag ConnorGo) and to connorgo/connorgo.log, not only the WebView console", () => {
  const mobile = [3, 4].map((n) => join(__dirname, ...Array(n).fill(".."), "mobile")).find((p) => existsSync(join(p, "src", "main.ts")))!;
  const main = readFileSync(join(mobile, "src", "main.ts"), "utf8");
  assert.ok(main.includes("const log = memoryLogger((lvl, line) => { ConnorNet.log({ level: lvl, text: line }).catch(() => {}); toFile(line); });"));
  const plat = readFileSync(join(mobile, "src", "platform-capacitor.ts"), "utf8");
  assert.ok(plat.includes('export function fileLog(storage: Storage, key = "connorgo.log", maxBytes = 400_000)'));
  assert.ok(plat.includes("try { sink?.(lvl, s); } catch"));
  const java = readFileSync(join(mobile, "android", "app", "src", "main", "java", "com", "connorgo", "app", "ConnorNetPlugin.java"), "utf8");
  assert.ok(java.includes('android.util.Log.i("ConnorGo", part);'));
  assert.ok(readFileSync(join(mobile, "src", "connornet.ts"), "utf8").includes("log(o: { level: string; text: string }): Promise<void>;"));
});

test("KGS: our open game is on Play (first, with Cancel) and the page hears when it's posted and taken down", async () => {
  const { k, pg } = kgs({ roomList: false });
  await k.act("rematch", { game_id: 10 });
  await tick(); await tick();
  const seeks = pg.got.filter((e: any) => e.ev === "seeks").at(-1);
  assert.deepEqual([seeks.seeks[0].id, seeks.seeks[0].mine, seeks.seeks[0].user], [501, true, "waiting for bob"]);
  const st = pg.got.filter((e: any) => e.ev === "status").at(-1);
  assert.equal(st.servers.kgs.my_seek.challenge_id, 501, "status carries my_seek at once");
  pg.got.length = 0;
  await k.act("cancel_seek", { challenge_id: 501 });
  assert.deepEqual(pg.got.find((e: any) => e.ev === "seeks").seeks, []);
  assert.equal(pg.got.find((e: any) => e.ev === "status").servers.kgs.my_seek ?? null, null);
});
