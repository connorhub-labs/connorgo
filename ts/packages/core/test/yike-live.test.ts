/** gobana-reports#22: Yike's Live tab showed only finished games ("30 games on Yike", every one Finished) on a
 *  morning when no pro game was being played. The Live tab and the "Yike pros" count now have the games in progress
 *  only; the recently finished ones come apart, under their own heading, and what Yike's list said is logged.
 *  Responses recorded from api.yikeweiqi.com on 2026-12-12 01:46 UTC (13 games live, Korean league and Japanese
 *  practice games). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { Hub } from "../src/hub";
import { Yike } from "../src/yike";
import { fakePlatform } from "./fake";

const FX = join(__dirname, "..", "..", "test", "fixtures");
const fx = (n: string) => readFileSync(join(FX, n), "utf8");
const P1 = fx("yike_list_p1.json"), P2 = fx("yike_list_p2.json"), DTL = fx("yike_dtl_200319.json");
const EMPTY = JSON.stringify({ Status: 1200, Result: { since: 0, list: [] } });

function yike(pages: [string, string]) {
  const f = fakePlatform([(r) => {
    if (r.url.includes("/v2/golive/list")) return { text: /[?&]p=1(&|$)/.test(r.url) ? pages[0] : pages[1] };
    if (r.url.includes("/v2/golive/dtl/") && r.url.includes("id=200319")) return { text: DTL };
    return undefined;                       // other games' details: not recorded (the list's word is kept)
  }]);
  const hub = new Hub(f.platform);
  const a = new Yike(hub);
  hub.adapters.set("yike", a);
  return { f, hub, a };
}

test("Yike Live: only the games in progress, with their move numbers; the finished ones apart", async () => {
  const { f, a } = yike([P1, P2]);
  const wl = await a.act("watchlist", { size: "all" });
  assert.equal(wl.total, 13);
  assert.equal(wl.games.length, 13);
  assert.ok(wl.games.every((g: any) => !g.finished && Number.isInteger(g.moves) && g.moves > 0));
  const g = wl.games.find((x: any) => x.id === "200319");
  assert.deepEqual([g.black.name, g.white.name, g.moves], ["金多彬", "韩雄奎", 57]);
  // 7 finished on page 1 and 20 on page 2: offered apart, newest first, at most 30
  assert.equal(wl.recent.length, 27);
  assert.ok(wl.recent.every((x: any) => x.finished));
  assert.equal(wl.recent[0].id, "200281");
  const line = f.logs.find((l: string) => l.startsWith("Yike list:"));
  assert.equal(line, "Yike list: 40 entries — 13 live, 0 not started, 27 finished, 0 other; 13 live after checking 12 of them");
});

test("Yike Live with nothing being played: no live games, the count is 0, the finished ones still offered", async () => {
  const { f, hub, a } = yike([P2, EMPTY]);
  const wl = await a.act("watchlist", { size: "all" });
  assert.deepEqual([wl.total, wl.games.length, wl.recent.length], [0, 0, 20]);
  assert.match(f.logs.find((l: string) => l.startsWith("Yike list:"))!, /20 entries — 0 live, 0 not started, 20 finished/);
  // the stage filters: nothing live in any stage; "Finished" has the recent ones; the count stays the live one
  const fin = await hub.watchFiltered({ server: "yike", phase: "finished" });
  assert.equal(fin.games.length, 20);
  assert.equal(fin.counts.yike.total, 0);
  const open = await hub.watchFiltered({ server: "yike", phase: "opening" });
  assert.equal(open.games.length, 0);
  // and "All live" across servers doesn't list finished Yike games
  const all = await hub.watchFiltered({ server: "all", phase: "all" });
  assert.ok(!(all.games || []).some((x: any) => x.server === "yike" && x.finished));
});

test("Yike Live: the stage filters work on the live games' move numbers", async () => {
  const { hub } = yike([P1, P2]);
  const late = await hub.watchFiltered({ server: "yike", phase: "late" });       // 19x19: moves 100-149
  assert.deepEqual(late.games.map((g: any) => g.moves).sort(), [102, 117, 122]);
  const early = await hub.watchFiltered({ server: "yike", phase: "early" });     // 40-99
  assert.equal(early.games.length, 9);
  assert.equal(early.counts.yike.total, 13);
});

// the page: a count of live games, "No Yike pro games are live right now", and the finished ones under a heading
const PAGE = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "index.html"), "utf8");
function fnSrc(name: string): string {
  const m = new RegExp(`^function ${name}\\(`, "m").exec(PAGE);
  assert.ok(m, `${name} is in the page`);
  const rest = PAGE.slice(m.index);
  let depth = 0;
  for (let i = rest.indexOf("{"); i < rest.length; i++) {
    if (rest[i] === "{") depth++;
    else if (rest[i] === "}" && --depth === 0) return rest.slice(0, i + 1) + "\n";
  }
  throw new Error(`no end for ${name}`);
}
function drawn(d: any, phase = "all") {
  const els: Record<string, any> = {};
  const el = (id: string) => (els[id] ||= { innerHTML: "", textContent: "", querySelectorAll: () => [] });
  const ctx: any = { d, phase, el };
  vm.createContext(ctx);
  vm.runInContext(`const $=s=>el(s.slice(1));
    const tr=t=>t, trT=(k,...v)=>k.replace(/\\{(\\d+)\\}/g,(_,i)=>v[+i]??""), srvName=l=>l, esc=s=>String(s??"");
    const LABEL={yike:"Yike"}, WATCHERS=[["yike","Yike"]], PHASE_LABEL={all:"All games",finished:"Finished"};
    const rankShow=r=>r, stageText=s=>s||"", fstar=()=>"", friendsFirst=g=>g, openGame=()=>{};
    const W={srv:"yike",phase:this.phase,data:this.d,list:"live"};
    ${fnSrc("drawWatch")} drawWatch();`, ctx);
  return els;
}

test("Yike Live page: the count is of live games; nothing live says so and shows the finished ones under a heading", async () => {
  const live = await yike([P1, P2]).a.act("watchlist", { size: "all" });
  let els = drawn(live);
  assert.match(els.wcount.textContent, /^13 live games on Yike/);
  assert.match(els.wl.innerHTML, /move 57/);
  assert.match(els.wl.innerHTML, /id="wrecent">Recently finished on Yike</);
  assert.ok(els.wl.innerHTML.indexOf("move 57") < els.wl.innerHTML.indexOf("wrecent"), "live games first");
  const none = await yike([P2, EMPTY]).a.act("watchlist", { size: "all" });
  els = drawn(none);
  assert.match(els.wcount.textContent, /^0 live games on Yike/);
  assert.match(els.wl.innerHTML, /No Yike pro games are live right now\./);
  assert.match(els.wl.innerHTML, /Recently finished on Yike/);
  assert.equal((els.wl.innerHTML.match(/data-w=/g) || []).length, 20);
  assert.doesNotMatch(els.wl.innerHTML, /No games match/);
});
