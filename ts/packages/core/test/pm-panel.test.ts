/** The page's message panel: a message you send shows in the open panel at once, and stays after the server's
 *  answer. Runs the page's own pmDialog / pmAdd / pmSet in a small stand-in for the DOM. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const PAGE = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "connorgo", "static", "index.html"), "utf8");

/** A top-level function or const from the page, by name: up to its matching closing brace (or the end of the line). */
function piece(name: string): string {
  const m = new RegExp(`^(?:async )?(?:function ${name}\\(|const ${name}=)`, "m").exec(PAGE);
  assert.ok(m, `${name} is in the page`);
  const rest = PAGE.slice(m.index);
  if (m[0].startsWith("const ")) return rest.slice(0, rest.indexOf("\n") + 1);
  let depth = 0;
  for (let i = rest.indexOf("{"); i < rest.length; i++) {
    if (rest[i] === "{") depth++;
    else if (rest[i] === "}" && --depth === 0) return rest.slice(0, i + 1) + "\n";
  }
  throw new Error(`no end for ${name}`);
}

/** Elements: an element's children are made from the ids in the HTML it's given. */
class El {
  id = ""; tag = "div"; style: any = { cssText: "" }; dataset: any = {}; attrs: any = {}; kids: El[] = [];
  value = ""; disabled = false; scrollTop = 0; scrollHeight = 500; onclick: any = null; onkeydown: any = null;
  private html = ""; removed = false;
  get innerHTML() { return this.html; }
  set innerHTML(h: string) { this.html = h; this.kids = [...h.matchAll(/id="([^"]+)"/g)].map((x) => { const e = new El(); e.id = x[1]; return e; }); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener() {}
  focus() {}
  remove() { this.removed = true; }
  querySelector(sel: string): El | null { return sel.startsWith("#") ? this.kids.find((k) => k.id === sel.slice(1)) ?? null : null; }
}

function page() {
  const store = new Map<string, string>();
  const body: El[] = [];
  const document = {
    createElement: () => new El(),
    body: { appendChild: (e: El) => { body.push(e); } },
    querySelector: (sel: string): El | null => {
      for (const e of body.filter((x) => !x.removed)) { if (sel === "#" + e.id) return e; const k = e.querySelector(sel); if (k) return k; }
      return null;
    },
  };
  const calls: any[] = [];
  let answer: ((v: any) => void) | null = null;
  const ctx: any = {
    document, localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, String(v)); } },
    I18N: { lang: "en" }, S: { tab: "players" }, LABEL: { igs: "IGS" },
    esc: (s: unknown) => String(s), tr: (s: string) => s,
    trT: (k: string, ...v: unknown[]) => k.replace(/\{(\d+)\}/g, (_: string, i: string) => String(v[+i])),
    toast: () => {}, renderPlayersTab: () => {}, setTimeout: (f: () => void) => f(),
    call: (op: string, args: any) => { calls.push([op, args]); return new Promise((r) => { answer = r; }); },
    Date, JSON, Math, Array,
  };
  vm.createContext(ctx);
  ctx.$ = (s: string) => document.querySelector(s);      // the page's $ (const $ = s => document.querySelector(s))
  const code = ["uiLoc", "pms", "savePms", "pmUnread", "pmBadge", "pmAdd", "pmSet", "sheet", "PMH", "pmHistory", "pmDialog"].map(piece).join("\n");
  vm.runInContext(code + "\nthis.api={pmDialog,pmAdd,pms};", ctx);
  return { ctx, document, calls, reply: (v: any) => answer!(v) };
}

const shown = (p: ReturnType<typeof page>) => p.document.querySelector("#pmdlg")!.innerHTML;

test("a message sent from the open panel shows there at once, and stays after the server's answer", async () => {
  const p = page();
  p.ctx.api.pmAdd({ server: "igs", with: "aoeui1", text: "old one", at: Date.now() - 60000, mine: false, read: true });
  p.ctx.api.pmDialog("igs", "aoeui1");
  assert.match(shown(p), /old one/);
  p.document.querySelector("#pmtext")!.value = "test34 PM check";
  p.document.querySelector("#pmsend")!.onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(p.calls.at(-1))), ["pm", { server: "igs", name: "aoeui1", text: "test34 PM check" }]);
  assert.match(shown(p), /test34 PM check/, "in the open panel before the server answers");
  assert.match(shown(p), /Sending…/);
  p.reply(null);
  await new Promise((r) => setImmediate(r));
  assert.match(shown(p), /test34 PM check/, "still there after the answer");
  assert.doesNotMatch(shown(p), /Sending…/);
  assert.equal(p.ctx.api.pms().filter((m: any) => m.mine).length, 1, "stored once");
});
