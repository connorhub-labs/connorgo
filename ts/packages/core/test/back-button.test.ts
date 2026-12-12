/** gobana-reports#18: Problems → Back a move, and Android's back button going back within Gobana before leaving it. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const ROOT = join(__dirname, "..", "..", "..", "..", "..");
const PAGE = readFileSync(join(ROOT, "gobana", "static", "index.html"), "utf8");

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

test("the back button: the top-most card, then a step within the screen, then Home, then leave on a second press", () => {
  const ctx: any = {};
  vm.createContext(ctx);
  vm.runInContext(fnSrc("backStep") + "this.f=backStep;", ctx);
  const at = (s: object) => ctx.f({ dialog: false, game: false, tab: "games", study: "reviews", puzzle: false, joseki: 0, gtab: "active", now: 10000, lastBack: 0, ...s });
  // a card (a player card, a confirm, the bug report) closes first, wherever it is
  assert.equal(at({ dialog: true, game: true, tab: "review", study: "problems", puzzle: true }), "dialog");
  assert.equal(at({ dialog: true }), "dialog");
  // a game goes back to where it was opened from
  assert.equal(at({ game: true, tab: "watch" }), "game");
  // Study: a problem → the collections, Joseki → a move back, another Study tab → Reviews, Reviews → Home
  assert.equal(at({ tab: "review", study: "problems", puzzle: true }), "puzzle");
  assert.equal(at({ tab: "review", study: "problems" }), "study");
  assert.equal(at({ tab: "review", study: "joseki", joseki: 3 }), "joseki");
  assert.equal(at({ tab: "review", study: "joseki", joseki: 0 }), "study");
  assert.equal(at({ tab: "review", study: "library" }), "study");
  assert.equal(at({ tab: "review", study: "reviews" }), "home");
  // Home's Completed → Active; any other page → Home
  assert.equal(at({ gtab: "done" }), "gtab");
  for (const tab of ["play", "bots", "local", "watch", "players", "profile"]) assert.equal(at({ tab }), "home", tab);
  // Home: the first press says how to leave, a second within 2 s leaves, a later one says it again
  assert.equal(at({}), "toast");
  assert.equal(at({ lastBack: 9000 }), "exit");
  assert.equal(at({ lastBack: 7500 }), "toast");
});

test("the page answers the app: 'exit' only from backStep's exit; every other step is done in the page", () => {
  assert.match(PAGE, /window\.GobanaBack=function\(\)\{/);
  assert.match(PAGE, /return step==="exit"\?"exit":"handled";/);
  assert.match(PAGE, /toast\("Press back again to exit","wait",2000\)/);
  const main = readFileSync(join(ROOT, "ts", "packages", "mobile", "src", "main.ts"), "utf8");
  assert.match(main, /App\.addListener\("backButton", \(\) => \{[\s\S]*?\(window as any\)\.GobanaBack[\s\S]*?if \(r === "exit"\) void App\.exitApp\(\);/);
});

test("Problems: Back a move takes back your move and the reply with it; a reply on its way doesn't come", () => {
  const ctx: any = { applied: 0 };
  vm.createContext(ctx);
  vm.runInContext(`var PZ={}; function pzApplyMarks(){ applied++; }
    function rvNode(rv,path){ let n=rv.root; for(const i of path||rv.path){ n=n.ch[i]; if(!n) return null; } return n; }
    ${fnSrc("pzUndo")} this.PZ=PZ; this.undo=pzUndo;`, ctx);
  const reply = { m: [4, 4], ch: [] }, mine = { m: [3, 3], ch: [reply] };
  const rv = { root: { ch: [mine] }, path: [0, 0] };
  Object.assign(ctx.PZ, { rv, node: "after-reply", state: "", msg: "reply text", seq: 5,
    hist: [{ path: [], node: "start", state: "", msg: "" }] });
  assert.equal(ctx.undo(), true);
  assert.equal(rv.path.length, 0);
  assert.equal(rv.root.ch.length, 0);               // both moves gone from the board
  assert.equal(ctx.PZ.node, "start");
  assert.equal(ctx.PZ.seq, 6);                      // the reply's timer sees it was taken back
  assert.equal(ctx.applied, 1);
  assert.equal(ctx.undo(), false);                  // nothing left to take back
  // the page: the button, its place in the solving row, and the reply's check
  assert.ok(PAGE.includes(`<button class="b" id="pzundo"\${PZ.hist?.length?"":" disabled"}>↶ Back a move</button><button class="b" id="pzretryp">Try again</button>`));
  assert.ok(PAGE.includes("setTimeout(()=>{ if(PZ.seq!==seq||!PZ.rv) return;"));
  assert.ok(PAGE.includes("PZ.hist=[]; PZ.seq=(PZ.seq||0)+1;"), "a new problem starts with nothing to take back");
});

test("gobana-reports#30: the logo and name in the header go Home from every screen", () => {
  assert.match(PAGE, /<header>\s*<h1><button type="button" id="hhome" title="Home"><svg[^>]*>[\s\S]*?<\/svg>Gobana<\/button><\/h1>/, "the logo is a button");
  assert.ok(PAGE.includes('$("#hhome").onclick=goHome;'));
  const calls: string[] = [];
  const ctx: any = { showTab: (t: string) => calls.push("tab:" + t), window: { scrollTo: (x: number, y: number) => calls.push(`top:${x},${y}`) } };
  vm.createContext(ctx);
  vm.runInContext(fnSrc("goHome") + "this.f=goHome;", ctx);
  ctx.f();
  assert.deepEqual(calls, ["tab:games", "top:0,0"]);
  assert.ok(fnSrc("showTab").includes("closeGame(true)"), "an open game closes on the way (the header is there in a game too)");
  assert.ok(/#hhome\{[^}]*min-height:44px/.test(PAGE), "a big enough target to tap");
});
