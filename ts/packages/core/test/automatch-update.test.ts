/** gobana-reports#15: changing a running automatch's settings replaces the search: the old request is cancelled and a
 * new one sent (OGS, IGS, KGS); if the new one fails, the page hears that nothing is searching any more. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { OGS } from "../src/ogs";
import { IGS, seekConfigs } from "../src/igs";
import { KGS } from "../src/kgs";
import { fakePlatform, fakeClient } from "./fake";

const offs = (page: any) => page.got.filter((e: any) => e.ev === "automatch" && e.on === false).length;

test("OGS: a second automatch_start cancels the running request, then asks with the new settings", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const ogs = new OGS(hub);
  ogs.user = { id: 7, username: "chris", ranking: 25 };
  const sent: any[] = [];
  let refuse = false;
  (ogs as any).send = async (cmd: string, data: any) => { sent.push([cmd, data]); if (refuse && cmd === "automatch/find_match") throw new Error("OGS said no"); return null; };
  const page = fakeClient();
  hub.clients.add(page);
  await ogs.act("automatch_start", { sizes: ["19x19"], speeds: ["rapid"], rank_range: 3 });
  const first = sent.at(-1)[1].uuid;
  await ogs.act("automatch_start", { sizes: ["9x9", "13x13"], speeds: ["blitz"], rank_range: 5, handicap: false });
  assert.deepEqual(sent.slice(-2).map((s) => s[0]), ["automatch/cancel", "automatch/find_match"]);
  assert.equal(sent.at(-2)[1].uuid, first);
  const req = sent.at(-1)[1];
  assert.notEqual(req.uuid, first);
  assert.deepEqual(req.size_speed_options.map((o: any) => o.size + "/" + o.speed), ["9x9/blitz", "13x13/blitz"]);
  assert.deepEqual([req.lower_rank_diff, req.handicap.value], [5, "disabled"]);
  assert.equal(ogs.status().automatch, true);
  // settings it can't take: the running search stays as it was
  await assert.rejects(ogs.act("automatch_start", { sizes: ["7x7"], speeds: ["blitz"] }), /at least one board size/);
  assert.equal(sent.at(-1)[0], "automatch/find_match");
  assert.equal(ogs.status().automatch, true);
  // OGS refuses the new one: the old one is gone, and the page hears it
  refuse = true;
  await assert.rejects(ogs.act("automatch_start", { sizes: ["19x19"], speeds: ["rapid"] }), /OGS said no/);
  assert.equal(ogs.status().automatch, false);
  assert.equal(offs(page), 1);
});

test("IGS: a new seek entry replaces the running one; refused, it says so", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const g = new IGS(hub);
  g.user = { id: "chris", username: "chris" }; g.guest = false; g.connected = true;
  const answers: Record<string, string[]> = {
    "seek config_list": ["63 CONFIG_LIST_START 2", "63 CONFIG_LIST 0 60 600 25", "63 CONFIG_LIST 1 600 600 25", "63 CONFIG_LIST_END"],
    "seek entry 1 19 2 2 0": ["63 ENTRY_LIST_START 1", "63 ENTRY_LIST chris 600 600 25 2 2 0", "63 ENTRY_LIST_END"],
    "seek entry 0 19 5 5 0": ["63 ENTRY_LIST_START 1", "63 ENTRY_LIST chris 60 600 25 5 5 0", "63 ENTRY_LIST_END"],
    "seek entry 0 19 9 9 0": ["63 ERROR You are not allowed to seek now."],
  };
  const sent: string[] = [];
  (g as any).cmd = async (text: string) => { sent.push(text); return [...(answers[text] ?? [])]; };
  const page = fakeClient();
  hub.clients.add(page);
  g.seekConfigs = seekConfigs(await g.cmd("seek config_list"));
  await g.act("automatch_start", { config: 1, rank_range: 2 });
  assert.deepEqual(await g.act("automatch_start", { config: 0, rank_range: 5 }), { searching: true });
  assert.deepEqual(sent.slice(-2), ["seek entry_cancel", "seek entry 0 19 5 5 0"]);
  assert.equal(g.status().automatch, true);
  await assert.rejects(g.act("automatch_start", { config: 0, rank_range: 9 }), /not allowed to seek/);
  assert.deepEqual(sent.slice(-2), ["seek entry_cancel", "seek entry 0 19 9 9 0"]);
  assert.equal(g.status().automatch, false);
  assert.equal(offs(page), 1);
});

test("KGS: AUTOMATCH_CANCEL, then AUTOMATCH_CREATE with the new settings", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" };
  k.connected = true;
  const posted: any[] = [];
  let refuse = false;
  (k as any).post = async (msg: any) => { if (msg.type !== "WAKE_UP") posted.push(msg); if (refuse && msg.type === "AUTOMATCH_CREATE") throw new Error("KGS is gone"); };
  const page = fakeClient();
  hub.clients.add(page);
  await k.act("automatch_start", { rank: "5k", speeds: ["fast"], max_handicap: 2 });
  assert.deepEqual(posted.map((m) => m.type), ["AUTOMATCH_CREATE"]);           // nothing to cancel the first time
  await k.act("automatch_start", { rank: "5k", speeds: ["blitz", "medium"], max_handicap: 0, robots: true });
  assert.deepEqual(posted.slice(-2).map((m) => m.type), ["AUTOMATCH_CANCEL", "AUTOMATCH_CREATE"]);
  assert.deepEqual([posted.at(-1).blitzOk, posted.at(-1).fastOk, posted.at(-1).mediumOk, posted.at(-1).robotOk, posted.at(-1).maxHandicap], [true, false, true, true, 0]);
  await assert.rejects(k.act("automatch_start", { rank: "5k", speeds: [] }), /at least one speed/);   // checked before anything is cancelled
  assert.equal(posted.at(-1).type, "AUTOMATCH_CREATE");
  refuse = true;
  await assert.rejects(k.act("automatch_start", { rank: "5k", speeds: ["fast"] }), /KGS is gone/);
  assert.equal(offs(page), 1);
});

test("the page: Update search while searching, once a setting differs from the running search", () => {
  const PAGE = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "index.html"), "utf8");
  assert.ok(PAGE.includes('const amUpd=on=>on?`<button class="b pri" id="am_upd" hidden>Update search</button>`:"";'));
  assert.equal((PAGE.match(/id="am_go">\$\{on\?"Stop searching":"Start automatch"\}<\/button>\$\{amUpd\(on\)\}/g) || []).length, 3, "OGS, IGS and KGS cards");
  assert.ok(PAGE.includes('const check=()=>{ if(!upd.disabled) upd.hidden=!(on()&&amChanged(k,amVals(k))); };'));
  assert.ok(PAGE.includes('submit("Updating the search","automatch_start",o,`Search updated ✓'), "sending / done / failed");
});

test("gobana-reports#29: KGS automatch is 19x19 only; the page says so before searching, and the server refuses another size", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const k = new KGS(hub);
  k.user = { id: "chris", username: "chris", rank: "5k" };
  k.connected = true;
  const posted: any[] = [];
  (k as any).post = async (msg: any) => { if (msg.type !== "WAKE_UP") posted.push(msg); };
  hub.clients.add(fakeClient());
  assert.deepEqual((k.status() as any).play_caps.automatch_sizes, [19], "the page learns KGS automatch has no other size");
  await assert.rejects(k.act("automatch_start", { rank: "5k", speeds: ["fast"], size: 9 }), /only plays 19×19/);
  assert.equal(posted.length, 0, "nothing was asked for: no 19x19 game instead of the 9x9 one");
  await k.act("automatch_start", { rank: "5k", speeds: ["fast"], size: 19 });
  assert.deepEqual(posted.map((m) => m.type), ["AUTOMATCH_CREATE"]);
  assert.ok(!("size" in posted[0]) && !("boardSize" in posted[0]), "AUTOMATCH_CREATE has no size field to fill in");
  const PAGE = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "index.html"), "utf8").replace(/\r\n/g, "\n");
  assert.ok(PAGE.includes('${amOnly19(k)?`<div class="sub" style="margin-bottom:8px"><b>Board: 19×19 only</b>'), "the card says 19x19 only");
  assert.ok(PAGE.includes('if(on()) return submit("Stopping automatch","automatch_stop",{},"Automatch stopped ✓").catch(()=>{});\n    if(!await amSizeOk(k)) return;'),
    "Start automatch asks first when the board picked above isn't 19x19");
  assert.ok(PAGE.includes("upd.onclick=async()=>{\n    if(!await amSizeOk(k)) return;"), "so does Update search");
  assert.ok(PAGE.includes('const z=+($("#s_size")?.value||19); if(z===19) return true;'));
});
