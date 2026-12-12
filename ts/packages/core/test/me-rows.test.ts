/** gobana-reports#10: Me → Settings rows. The text keeps its room; when the controls don't fit beside it (long
 * languages, narrow phones) they go below it at full width instead of squeezing it to a word per line. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGE = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "index.html"), "utf8");

function fn(name: string): string {
  const m = new RegExp(`^function ${name}\\(`, "m").exec(PAGE);
  assert.ok(m, `${name} is in the page`);
  const rest = PAGE.slice(m.index);
  const end = rest.slice(1).search(/\n(function |const |let |\/\*)/);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

test("the settings row: wraps, the text keeps 10em, wrapped controls take the full width", () => {
  assert.match(PAGE, /\.srow\{flex-wrap:wrap;/);
  assert.match(PAGE, /\.srow>\.grow\{flex:999 1 10em;min-width:min\(10em,100%\)\}/);
  assert.match(PAGE, /\.srow>\.ctl\{flex:1 1 auto;display:flex;flex-wrap:wrap;/);
  assert.match(PAGE, /\.srow>\.ctl>select,\.srow>\.ctl>button\.b\{flex:1 1 auto;/);
  assert.match(PAGE, /\.srow>\.ctl>\.sw\{flex:none\}/);
});

test("every Me settings row uses it, with its controls in one .ctl", () => {
  const ids: [string, string[]][] = [
    ["meExtras", ["msnd", "maich"]],
    ["lookCard", ["lklang", "lkboard", "lkcoords", "lkvoice"]],
    ["notifyRow", ["lknotify"]],
    ["updateCard", ["uChk", "uAuto"]],
  ];
  for (const [f, list] of ids) {
    const src = fn(f);
    for (const id of list) {
      const at = src.indexOf(`id="${id}"`);
      assert.ok(at > 0, `${f}: #${id}`);
      const before = src.slice(0, at);
      const row = before.lastIndexOf('class="row srow"'), ctl = before.lastIndexOf('<div class="ctl">');
      assert.ok(row >= 0 && ctl > row, `${f}: #${id} sits in a .ctl inside a settings row`);
    }
  }
  // the board and stones selects share one .ctl, so they go below together
  const look = fn("lookCard");
  assert.match(look, /<div class="ctl"><select id="lkboard"[\s\S]*?<\/select>\s*<select id="lkstones"/);
  // no old squeezing rows left in these
  for (const f of ["meExtras", "lookCard", "notifyRow"]) assert.doesNotMatch(fn(f), /class="row" style="margin-top:12px/);
});

test("the pro broadcasts rows too", () => {
  assert.match(fn("proCard"), /class="row srow"[^>]*><div class="grow">[\s\S]*?<div class="ctl">\$\{btn\}<\/div>/);
});
