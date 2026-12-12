/** Study → Problems (OGS puzzle collections): answers listed as puzzles of their own aren't problems (gobana-reports#13). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const page = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "index.html"), "utf8");
function pzSplit(): (rows: { id: number; name: string }[]) => { ids: number[]; sol: Record<number, number> } {
  const m = /^function pzSplit\(rows\)\{[\s\S]*?\n\}$/m.exec(page);
  assert.ok(m, "pzSplit is in the page");
  const ctx: any = {};
  vm.createContext(ctx);
  vm.runInContext(m[0] + "\nthis.f=pzSplit;", ctx);
  return (rows) => JSON.parse(JSON.stringify(ctx.f(rows)));
}

test("OGS 'Exercises for Beginners' (collection 242): each '… - solution' goes with its exercise, the count is exercises only", () => {
  const split = pzSplit();
  // as OGS lists it (ids from the collection; 2793 is "Exercise 029 - solution" from the report)
  const rows = [{ id: 2625, name: "Exercise 001" }, { id: 2626, name: "Exercise 001 - solution" }, { id: 2627, name: "Exercise 002" },
    { id: 2628, name: "Exercise 002 - solution" }, { id: 2643, name: "Exercise 010" }, { id: 2647, name: "Exercise 010 - solution" },
    { id: 2792, name: "Exercise 029" }, { id: 2793, name: "Exercise 029 - solution" }];
  assert.deepEqual(split(rows), { ids: [2625, 2627, 2643, 2792], sol: { 2625: 2626, 2627: 2628, 2643: 2647, 2792: 2793 } });
});

test("the other ways collections name answers, and names that only look like one", () => {
  const split = pzSplit();
  const r = split([
    { id: 1, name: "Problem Set 1 - Question 1" }, { id: 2, name: "Problem Set 1 - Question 1 (Answer)" },
    { id: 3, name: "Question001" }, { id: 4, name: "Question002" }, { id: 5, name: "Answer001" }, { id: 6, name: "Answer 2" },
    { id: 7, name: "4-4, 6-3, Ogeima" }, { id: 8, name: "4-4, 6-3, Ogeima answer" }, { id: 9, name: "4-4, 6-3, Ogeima answer (1)" },
    { id: 10, name: "Cut here" }, { id: 11, name: "Solution" },
    { id: 12, name: "Ladder" }, { id: 13, name: "Solution to Ladder" }, { id: 14, name: "Snapback: SOLUTIONS" },
    // real problems that only look like answers
    { id: 20, name: "6. No solution" }, { id: 21, name: "only one answer" }, { id: 22, name: "Answer cap with knight's move" },
    { id: 23, name: "Lesson 7 - answering the low approach" }, { id: 24, name: "Exception to \"Answer cap with knight's move\"" },
    // an answer with no problem to go with: left out
    { id: 30, name: "Exercise 999 - solution" },
  ]);
  assert.deepEqual(r.ids, [1, 3, 4, 7, 10, 12, 20, 21, 22, 23, 24]);
  assert.deepEqual(r.sol, { 1: 2, 3: 5, 4: 6, 7: 8, 10: 11, 12: 13 });
});

test("the problem screen: N of M and Previous/Next go over problems; Show solution, and back", () => {
  assert.ok(page.includes("const {ids,sol}=pzSplit(rows);"), "the collection is split when opened");
  assert.ok(/for\(let page=1;page<=5;page\+\+\)/.test(page), "collections over 100 entries are read to the end (242 has 107)");
  assert.ok(page.includes("i=ids.indexOf(of??PZ.puz.id)"), "a solution shows its problem's place");
  assert.ok(page.includes('id="pzsol">Show solution</button>') && page.includes('id="pzback">Back to the problem</button>'));
  assert.ok(page.includes("if(PZ.puz.of!=null) return renderStudy();"), "playing through a solution doesn't count as solving");
});

test("gobana-reports#19: the source is a link to the puzzle on OGS, and to its collection", () => {
  const m = /^function pzSource\(\)\{[\s\S]*?\r?\n\}/m.exec(page);
  assert.ok(m, "pzSource is in the page");
  const ctx: any = { esc: (s: unknown) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"),
    trT: (k: string, v: unknown) => k.replace("{0}", String(v)), PZ: {} };
  vm.createContext(ctx);
  vm.runInContext(m[0] + "\nthis.f=pzSource;", ctx);
  ctx.PZ.coll = { id: 242, ids: [2625, 2627], name: "Exercises for Beginners" };
  ctx.PZ.puz = { id: 2626, of: 2625, coll: null };
  const html: string = ctx.f();
  assert.match(html, /<a href="https:\/\/online-go\.com\/puzzle\/2626" target="_blank" rel="noopener"[^>]*><span>puzzle 2626<\/span><\/a>/);
  assert.match(html, /<a href="https:\/\/online-go\.com\/puzzle-collection\/242" target="_blank"[^>]*><span data-noi18n>Exercises for Beginners<\/span><\/a>/);
  // opened on its own (Today's problem): the collection the puzzle names
  ctx.PZ.coll = null; ctx.PZ.puz = { id: 9, of: null, coll: { id: 7, name: "A <b>" } };
  assert.match(ctx.f(), /puzzle-collection\/7"[^>]*><span data-noi18n>A &lt;b><\/span>/);
  ctx.PZ.puz = { id: 9, of: null, coll: null };
  assert.doesNotMatch(ctx.f(), /puzzle-collection/);
  assert.ok(page.includes('href="https://online-go.com/joseki/${esc(encodeURIComponent(n.node_id??id))}"'), "Joseki: the position on OGS");
});

test("gobana-reports#27: the collection list counts problems, not their answers (collection_summary, kept per puzzle_count)", () => {
  const grab = (name: string) => {
    const m = new RegExp(`^(?:const ${name}=.*|function ${name}\\([^)]*\\)\\{[\\s\\S]*?\\r?\\n\\})$`, "m").exec(page);
    assert.ok(m, name + " is in the page");
    return m[0];
  };
  const store: Record<string, string> = {};
  const ctx: any = {
    localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; } },
    trT: (k: string, ...v: unknown[]) => k.replace(/\{(\d+)\}/g, (_, i) => String(v[+i] ?? "")),
    rankShow: (r: string) => r, PZ: {},
  };
  vm.createContext(ctx);
  vm.runInContext(["pzSplit", "pzStore", "pzSave", "pzRank", "pzCounts", "pzCountKeep", "pzN", "pzSubText"].map(grab).join("\n")
    + "\nthis.keep=pzCountKeep; this.sub=pzSubText; this.st=pzStore; this.save=pzSave;", ctx);
  const c = { id: 242, puzzle_count: 4, min_rank: 5, max_rank: 21, rating: 4.58, owner: { username: "mark5000" } };
  assert.equal(ctx.sub(c), "… problems · 25k–9k · ★ 4.6 · by mark5000", "not counted yet: no number from OGS's count");
  ctx.save({ solved: { 2625: 1, 2626: 1 } });   // an answer marked solved by an older version
  assert.equal(ctx.keep(c, [{ id: 2625, name: "Exercise 001" }, { id: 2626, name: "Exercise 001 - solution" },
    { id: 2627, name: "Exercise 002" }, { id: 2628, name: "Exercise 002 - solution" }]), 2);
  assert.equal(ctx.sub(c), "2 problems · 25k–9k · ★ 4.6 · by mark5000");
  assert.deepEqual(Object.keys(ctx.st().solved), ["2625"], "the answer is no longer counted as solved");
  assert.equal(ctx.sub({ ...c, puzzle_count: 6 }), "… problems · 25k–9k · ★ 4.6 · by mark5000", "the collection changed: counted again");
  ctx.PZ.countFail = { 242: 1 };
  assert.equal(ctx.sub({ ...c, puzzle_count: 6 }), "≤6 problems · 25k–9k · ★ 4.6 · by mark5000", "OGS couldn't be asked");
  assert.ok(!page.includes("${esc(c.puzzle_count)} problems"), "OGS's puzzle_count isn't shown as the problem count");
  assert.ok(page.includes("pzCountAll(list.slice(0,60));"));
});

test("gobana-reports#28: Pro games links are the ones that answered (https, opened in the browser)", () => {
  const m = /^const PRO_LIBS=\[[\s\S]*?\n\];/m.exec(page);
  assert.ok(m, "PRO_LIBS is in the page");
  const libs: string[][] = vm.runInNewContext(m[0].replace(/^const PRO_LIBS=/, "(") .replace(/;$/, ")"));
  assert.deepEqual(JSON.parse(JSON.stringify(libs.map((l) => l[1]))), ["https://gogodonline.co.uk/", "https://homepages.cwi.nl/~aeb/go/games/", "https://ps.waltheri.net/"]);
  for (const dead of ["go4go.net", "gobase.org", "gokifu.com"]) assert.ok(!m[0].includes(dead), dead + " is left out");
  assert.ok(page.includes('PRO_LIBS.map(([n,u,d])=>`<a class="card" href="${esc(u)}" target="_blank" rel="noopener"'), "opened outside the page, not framed");
});
