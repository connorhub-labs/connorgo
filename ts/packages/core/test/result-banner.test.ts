/** gobana-reports#16: a finished game's result is obvious and says which colour won, in the same words on every
 * server and in Study. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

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
function page() {
  const ctx: any = {};
  vm.createContext(ctx);
  vm.runInContext(`const tr=t=>t, trT=(k,...v)=>k.replace(/\\{(\\d+)\\}/g,(_,i)=>v[+i]??"");
    const PNAMES=new Set(["Black","White","You","Friend","Practice bot"]), pName=n=>n;
    const capFirst=s=>String(s||"").replace(/^\\p{Ll}/u,c=>c.toUpperCase());
    const esc=s=>String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;");
    ${fnSrc("outcomeWord")}${fnSrc("gameResult")}${fnSrc("resultText")}${fnSrc("resultBanner")}
    this.R=gameResult; this.T=resultText; this.B=resultBanner;`, ctx);
  return ctx;
}

test("the colour and the player that won, then how, from each server's own result", () => {
  const { R } = page();
  const n = { black: "OppPlayer", white: "aoeui1" };
  const line = (w: string | null, o: string, me?: string) => { const r = R(w, n, o, me); return [r.line, r.mine]; };
  assert.deepEqual(line("white", "Resignation", "white"), ["White (aoeui1) wins by resignation", "won"]);     // OGS, the report's game
  assert.deepEqual(line("white", "Resignation", "black"), ["White (aoeui1) wins by resignation", "lost"]);
  assert.deepEqual(line("black", "6.5 points"), ["Black (OppPlayer) wins by 6.5 points", ""]);
  assert.deepEqual(line("black", "B+12.5"), ["Black (OppPlayer) wins by 12.5 points", ""]);                  // IGS / SGF style
  assert.deepEqual(line("black", "B+R"), ["Black (OppPlayer) wins by resignation", ""]);
  assert.deepEqual(line("white", "Timeout", "black"), ["White (aoeui1) wins on time", "lost"]);
  assert.deepEqual(line("black", ""), ["Black (OppPlayer) wins", ""]);
  assert.deepEqual(line(null, "Cancellation"), ["Game over · Game cancelled", ""]);
  assert.deepEqual(line(null, ""), ["Game over", ""]);
  // a game on this device: its players are only Black and White, or You
  assert.equal(R("black", { black: "Black", white: "White" }, "resignation").line, "Black wins by resignation");
  assert.equal(R("black", { black: "You", white: "Practice bot" }, "resignation", "black").line, "Black wins by resignation");
  assert.equal(R("white", { black: "You", white: "Practice bot" }, "W+3.5", "black").line, "White (Practice bot) wins by 3.5 points");
});

test("the toast and the banner say the same", () => {
  const { T, B, R } = page();
  const g = { black: { name: "OppPlayer" }, white: { name: "aoeui1" }, winner: "white", outcome: "Resignation", me: "white" };
  assert.equal(T(g), "You won — White (aoeui1) wins by resignation");
  assert.equal(T({ ...g, me: null }), "Game over — White (aoeui1) wins by resignation");
  assert.equal(T({ ...g, winner: null, outcome: "Cancellation", me: null }), "Game over · Game cancelled");
  const won = B(R("white", { black: "OppPlayer", white: "aoeui1" }, "Resignation", "white"));
  assert.match(won, /^<div class="rbanner won" role="status" data-noi18n><div class="rbig">You won<\/div><div class="rline"><span aria-hidden="true" class="rstone white"><\/span>White \(aoeui1\) wins by resignation<\/div><\/div>$/);
  assert.match(B(R("black", { black: "x", white: "y" }, "B+R", null)), /class="rbanner seen"[\s\S]*<div class="rbig"><span aria-hidden="true" class="rstone black"><\/span>Black \(x\) wins by resignation<\/div>/);
  assert.match(B(R("black", { black: "x", white: "y" }, "B+R", "white")), /class="rbanner lost"[\s\S]*You lost/);
});

test("where it shows: over the board in a game, in Study's result line and on a local game", () => {
  assert.ok(PAGE.includes('<div id="gresult" hidden></div>\r\n    <div class="pl" id="ptop">') || PAGE.includes('<div id="gresult" hidden></div>\n    <div class="pl" id="ptop">'), "the banner sits above the board");
  assert.match(fnSrc("renderActions"), /res=g\.phase==="finished"\?gameResult\(g\.winner,\{black:g\.black\?\.name,white:g\.white\?\.name\},g\.outcome,g\.me\):null;\s*if\(gr\)\{ gr\.hidden=!res;/);
  assert.match(fnSrc("renderReviewInner"), /gameResult\(src\.winner,\{black:rv\.black\.name,white:rv\.white\.name\},src\.outcome,src\.me\)/);
  assert.match(fnSrc("renderLocalGame"), /resultBanner\(localResult\(rv\)\)/);
  assert.match(fnSrc("localResult"), /gameResult\(winner,\{black:rv\.black\.name,white:rv\.white\.name\},outcome,L\.kind==="two"\?null:L\.me===1\?"black":"white"\)/);
  // opening another game doesn't show the last one's result
  assert.equal((PAGE.match(/\$\("#gstatus"\)\.textContent=""; \$\("#gresult"\)\.hidden=true;/g) || []).length, 3);
});
