#!/usr/bin/env node
// Collect every piece of English the person can see into gobana/static/i18n/en.json (the catalog the translations
// follow). The page translates text as it appears on screen (gobana/static/index.html, I18N): a key is a piece of
// text as it shows in one text node, with {0}, {1}… where the code puts a value in, e.g. "{0} games on {1}".
//   node tools/i18n-extract.js            write en.json
//   node tools/i18n-extract.js --check    list keys a language file is missing (exit 1 if any)
const ts = require("typescript");
const fs = require("node:fs");
const path = require("node:path");

const repo = path.resolve(__dirname, "..", "..");
const PAGE = path.join(repo, "gobana", "static", "index.html");
const CORE = path.join(repo, "ts", "packages", "core", "src");
const OUT = path.join(repo, "gobana", "static", "i18n");
const HOLE = "\u0001";

/** Is this a piece of UI text, not code (class names, CSS, event names, URLs)? */
function looksLikeText(t, plain) {
  if (!/[A-Za-z]{2,}/.test(t)) return false;
  if (/^(https?:|wss?:|\/|\.|#|data:)/.test(t) || /[{};]\s*$/.test(t) && /:/.test(t)) return false;
  if (/^[a-z0-9_$.-]+$/.test(t)) return false;                     // identifiers, css classes, event names
  if (/^[A-Z0-9_]+$/.test(t)) return false;                         // CONSTANTS, OGS
  if (/^[a-z]+[A-Z]\w*$/.test(t)) return false;                     // camelCase
  if (plain && /^[a-z][\w-]*(\s[a-z][\w-]*){0,4}$/.test(t) && /(^|\s)(b|pri|on|row|grow|sub|card|pill|sd|ok|off|bad|danger|f|mhead|mcard|seg|actions|wait|udot|sw)(\s|$)/.test(t)) return false;   // class lists
  if (/\d(px|em|rem|vh|vw|%)\b/.test(t) || /(var|rgba?|calc)\(/.test(t) || /:\s*[\w#-]+;/.test(t)) return false;   // inline css
  if (plain) {                                                      // a plain "string": a word with a capital, or a phrase
    if (!/\s/.test(t) && !/^[A-Z][a-z’'-]+[.!?…:]?$/.test(t) && !/^[A-Z][a-z]+(\s|$)/.test(t)) return false;
  }
  return true;
}

/** Split a literal (with HOLE where values go) at HTML tags into text pieces; keep translatable attribute values. */
function pieces(raw, plain, out) {
  for (const m of raw.matchAll(/\b(?:placeholder|title|aria-label|alt)="([^"]*)"/g)) add(m[1], false, out);
  const noTags = raw.replace(/<[^>]*>/g, "\u0002");
  for (const seg of noTags.split("\u0002")) add(seg, plain, out);
}
function add(seg, plain, out) {
  let t = seg.replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return;
  // a piece that is only values and punctuation isn't text
  if (!/[A-Za-z]{2,}/.test(t.split(HOLE).join(""))) return;
  let n = 0;
  t = t.replace(new RegExp(HOLE, "g"), () => `{${n++}}`);
  t = t.replace(/^[·•|,–—-]\s*/, "").replace(/\s*[·•|,–—-]$/, "").trim();
  if (!t || !looksLikeText(t.replace(/\{\d+\}/g, "x"), plain && n === 0)) return;
  // renumber after trimming so keys always start at {0}
  let k = 0; const map = {};
  t = t.replace(/\{(\d+)\}/g, (_, d) => `{${map[d] ?? (map[d] = k++)}}`);
  if (/^(\{\d+\}\s*)+$/.test(t)) return;
  out.add(t);
  if (n > 0) for (const part of seg.split(HOLE)) if (part !== seg) add(part, false, out);
}

function literalsOf(src, file, pick) {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  const found = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (pick(node)) found.push([node.text, ts.isStringLiteral(node)]);
    } else if (ts.isTemplateExpression(node)) {
      if (pick(node)) {
        let s = node.head.text;
        for (const span of node.templateSpans) s += HOLE + span.literal.text;
        found.push([s, false]);
      }
      // values inside ${…} can hold their own text (`${on?"Active":"Watching"}`)
      for (const span of node.templateSpans) visit(span.expression);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function pageKeys(out) {
  const html = fs.readFileSync(PAGE, "utf8");
  // static HTML outside scripts
  pieces(html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<style[\s\S]*?<\/style>/g, ""), false, out);
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    const js = m[1];
    for (const [text, plain] of literalsOf(js, "page.js", (node) => {
      const p = node.parent;
      // tables that are already per language (marked "no-i18n" in the comment above them)
      for (let q = p; q; q = q.parent) {
        if (ts.isVariableStatement(q)) { if (/no-i18n/.test(js.slice(q.getFullStart(), q.getStart()))) return false; break; }
        // and functions that write English for the developers, not the person (marked "no-i18n" the same way)
        if (ts.isFunctionDeclaration(q) && /no-i18n/.test(js.slice(q.getFullStart(), q.getStart()))) return false;
        if (ts.isFunctionLike(q) || ts.isSourceFile(q)) break;
      }
      // trT("{0} left", …): the page looks the key up itself, so it's a key exactly as written ("(B)", "{0} cap")
      if (p && ts.isCallExpression(p) && p.expression.getText() === "trT" && p.arguments[0] === node) {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.add(node.text);
        return false;
      }
      // not: keys of objects / imports / comparisons with codes / querySelector / event names / fetch paths
      if (p && ts.isBinaryExpression(p) && /^(===|!==|==|!=)$/.test(p.operatorToken.getText())) return false;
      if (p && ts.isElementAccessExpression(p) && p.argumentExpression === node) return false;
      if (p && ts.isPropertyAssignment(p) && p.name === node) return false;
      if (p && ts.isCallExpression(p)) {
        const f = p.expression.getText();
        if (/(querySelector|querySelectorAll|getElementById|\$|addEventListener|removeEventListener|setAttribute|getAttribute|getItem|setItem|removeItem|fetch|call|gcall|startsWith|endsWith|includes|split|replace|indexOf|match|test|toggle|contains|add|remove|createElement|has|get|set|delete|play|matchMedia|closest)$/.test(f)
            && p.arguments[0] === node && !/toast|confirm|prompt|alert/.test(f)) return false;
      }
      return true;
    })) pieces(text, plain, out);
  }
}

function coreKeys(out) {
  for (const f of fs.readdirSync(CORE)) {
    if (!f.endsWith(".ts")) continue;
    const src = fs.readFileSync(path.join(CORE, f), "utf8");
    for (const [text] of literalsOf(src, f, (node) => {
      // what reaches the page: errors, notices, and the text/error/note/why_not fields it shows
      // tables of text the page shows, marked with an "i18n" comment above the declaration
      for (let p = node.parent; p; p = p.parent) {
        if (ts.isVariableStatement(p) && /i18n/.test(src.slice(p.getFullStart(), p.getStart()))) return true;
        if (ts.isFunctionLike(p) || ts.isSourceFile(p)) break;
      }
      for (let p = node.parent, depth = 0; p && depth < 4; p = p.parent, depth++) {
        if (ts.isNewExpression(p) && /Error$/.test(p.expression.getText())) return true;
        if (ts.isCallExpression(p) && /(notice|bad|fail)$/.test(p.expression.getText())) return true;
        if (ts.isPropertyAssignment(p) && /^(text|error|note|why_not|message|reason|what|rank|time)$/.test(p.name.getText())) return true;
        if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && /\.(error|note|why_not|status_text|rank)$/.test(p.left.getText())) return true;
        if (ts.isReturnStatement(p) || ts.isBlock(p)) break;
      }
      return false;
    })) pieces(text, false, out);
  }
}

const keys = new Set();
pageKeys(keys);
coreKeys(keys);
const sorted = [...keys].sort((a, b) => a.localeCompare(b));
if (process.argv.includes("--check")) {
  let missing = 0;
  const cat = JSON.parse(fs.readFileSync(path.join(OUT, "en.json"), "utf8"));
  if (JSON.stringify(cat) !== JSON.stringify(sorted)) {
    const added = sorted.filter((k) => !cat.includes(k));
    console.log(`en.json is out of date (${added.length} new pieces, e.g. ${JSON.stringify(added.slice(0, 3))}): run node tools/i18n-extract.js, then translate them`);
    missing += Math.max(1, added.length);
  }
  for (const f of fs.readdirSync(OUT).filter((x) => /^[a-z]{2}(-[A-Za-z]+)?\.json$/.test(x) && x !== "en.json")) {
    const t = JSON.parse(fs.readFileSync(path.join(OUT, f), "utf8"));
    const miss = sorted.filter((k) => !(k in t));
    if (miss.length) { missing += miss.length; console.log(`${f}: ${miss.length} missing, e.g. ${JSON.stringify(miss.slice(0, 3))}`); }
  }
  process.exit(missing ? 1 : 0);
}
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, "en.json"), JSON.stringify(sorted, null, 0).replace(/","/g, '",\n"') + "\n");
const words = sorted.reduce((a, k) => a + k.split(/\s+/).length, 0);
console.log(`${sorted.length} keys, ${words} words → gobana/static/i18n/en.json`);
