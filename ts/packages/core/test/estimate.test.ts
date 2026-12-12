/** The score estimate without AI (study → review → Estimate score): which groups it counts as dead (gobana-reports#9). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const page = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "index.html"), "utf8");
/** A top-level function of the page: from "function name(" to the next line that starts at the left edge. */
const fn = (name: string) => {
  const i = page.search(new RegExp(`^function ${name}\\(`, "m"));
  assert.ok(i >= 0, `${name} is in the page`);
  const end = page.slice(i).search(/\n(?=[^\s}])/);
  return page.slice(i, i + end);
};
const ctx: any = {};
vm.createContext(ctx);
vm.runInContext(["nb", "group", "influence", "estimateScore"].map(fn).join("\n") + "\nthis.est=estimateScore;", ctx);

const COLS = "ABCDEFGHJKLMNOPQRST";
/** A 19×19 board from rows written top (19) to bottom (1), "X" black, "O" white, "." empty; missing rows/columns empty. */
function board(rows: Record<number, string>): number[][] {
  const b = Array.from({ length: 19 }, () => Array(19).fill(0));
  for (const [r, s] of Object.entries(rows)) [...s.replace(/ /g, "")].forEach((ch, x) => { b[19 - +r][x] = ch === "X" ? 1 : ch === "O" ? 2 : 0; });
  return b;
}
const pt = (p: string) => `${COLS.indexOf(p[0])},${19 - +p.slice(1)}`;
const deadList = (e: any) => [...e.dead].map((k: string) => { const [x, y] = k.split(",").map(Number); return COLS[x] + (19 - y); }).sort();

test("IGS review at move 221: White's lower-left group (no real eye) is dead, Black's A2/A3 inside it alive (gobana-reports#9)", () => {
  // the corner from the report (A–H, rows 1–6), closed off: Black's wall on row 7, White's walls on row 8 and column J;
  // the rest of the board is White's
  const b = board({
    8: "O O O O O O O O O",
    7: "X X X X X X X O O",
    6: ". X X X . O X O O",
    5: ". X O . X X X X O",
    4: "O O . O X . X O O",
    3: "X . O X . . X O O",
    2: "X O O X X X . . O",
    1: ". O . O . . . . O",
  });
  const e = ctx.est(b, 19, 19, { 1: 0, 2: 0 }, 6.5, "japanese");
  const dead = deadList(e);
  for (const p of ["A4", "B4", "D4", "C5", "C3", "B2", "C2", "B1", "D1"]) assert.ok(dead.includes(p), `${p} (White's corner group) is dead: ${dead}`);
  for (const p of ["A2", "A3"]) assert.ok(!dead.includes(p), `${p} (Black) is alive: ${dead}`);
  assert.ok(dead.includes("F6"), "the lone White stone F6 is dead too");
  assert.ok(!dead.some((p) => /^[A-H]7$|^[A-H]8$|^J/.test(p) || ["B5", "B6", "D3", "D2", "G4"].includes(p)), `walls are alive: ${dead}`);
  // the corner is Black's: its points and the dead stones' points
  for (const p of ["A1", "C1", "B3", "C4", "D5", "A5", "A6", "E6"]) { const [x, y] = pt(p).split(",").map(Number); assert.equal(e.own[y][x], 1, `${p} is Black's`); }
  assert.equal(e.deadOf[2], 10);
});

test("the estimate keeps what it got right: a group with two real eyes lives in the other side's area; a lone stone in it is dead", () => {
  // White lives with two eyes (B2, D2) inside Black's lower left; Black's lone stone at Q10 is in White's area above its wall
  const b = board({
    10: ". . . . . . . . . . . . . . . X",
    8: "O O O O O O O O O O O O O O O O O O O",
    7: "X X X X X X X X X X X X X X X X X X X",
    4: "X X X X X X . . . . . . . . . . . . .",
    3: "O O O O O X . . . . . . . . . . . . .",
    2: "O . O . O X . . . . . . . . . . . . .",
    1: "O O O O O X . . . . . . . . . . . . .",
  });
  const e = ctx.est(b, 19, 19, { 1: 0, 2: 0 }, 6.5, "japanese");
  const dead = deadList(e);
  assert.deepEqual(dead, ["Q10"]);
  // a group whose only "eyes" are false (an opponent stone on two diagonals) has none
  const f = board({
    8: "O O O O O O O O O",
    7: "X X X X X X X X O",
    6: "X . . . . . . X O",
    5: "X . X O X . . X O",
    4: "X . O . O . . X O",
    3: "X . X O X . . X O",
    2: "X . . . . . . X O",
    1: "X X X X X X X X O",
  });
  assert.deepEqual(deadList(ctx.est(f, 19, 19, { 1: 0, 2: 0 }, 6.5, "japanese")), ["C4", "D3", "D5", "E4"]);
});
