/** gobana-reports#31: a notification when the opponent moves in one of your games that isn't the one on screen (live
 * games too, with Gobana on screen); a tap opens that game; once per move; the Me switch turns it off; the app asks
 * Android for permission once there's a game to hear about. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const ROOT = join(__dirname, "..", "..", "..", "..", "..");
const PAGE = readFileSync(join(ROOT, "gobana", "static", "index.html"), "utf8").replace(/\r\n/g, "\n");

function load(opts: { hidden?: boolean; notify?: boolean; native?: boolean; refuse?: boolean } = {}) {
  const a = PAGE.indexOf('/* ---------- "your move" notifications');
  const b = PAGE.indexOf("function notifyRow(){");
  assert.ok(a > 0 && b > a, "the notifications block is in the page");
  const notes: any[] = [], toasts: string[] = [], opened: any[] = [], asked: boolean[] = [], store: Record<string, string> = {};
  const chip: any = { hidden: true, dataset: {} };
  const ctx: any = {
    S: { games: new Map(), gamesLoaded: new Set(), game: null as any, status: { servers: { kgs: {}, ogs: {} } } },
    LOOK: { notify: opts.notify },
    LABEL: { kgs: "KGS", ogs: "OGS" },
    document: { hidden: !!opts.hidden },
    $: (s: string) => (s === "#turnchip" ? chip : null),
    esc: (s: unknown) => String(s), tr: (s: string) => s,
    trT: (k: string, ...v: unknown[]) => k.replace(/\{(\d+)\}/g, (_, i) => String(v[+i] ?? "")),
    toast: (t: string) => toasts.push(t),
    openGame: (k: string, id: unknown) => opened.push([k, id]),
    localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; } },
    setTimeout: () => 0, clearTimeout: () => {},
    Date,
  };
  ctx.window = ctx;
  if (opts.native !== false) {
    ctx.GobanaNotify = (id: number, title: string, text: string, open?: string) => {
      notes.push({ id, title, text, open });
      return opts.refuse ? Promise.reject(Object.assign(new Error("off"), { code: "NO_PERMISSION" })) : Promise.resolve();
    };
    ctx.GobanaNotifyCancel = () => Promise.resolve();
    ctx.GobanaNotifyPermission = (ask: boolean) => { asked.push(ask); return Promise.resolve({ granted: true }); };
  }
  vm.createContext(ctx);
  vm.runInContext(PAGE.slice(a, b), ctx);
  const set = (k: string, games: any[]) => { ctx.S.games.set(k, games); ctx.S.gamesLoaded.add(k); ctx.turnWatch(); };
  return { ctx, notes, toasts, opened, asked, chip, set };
}
const tick = () => new Promise((r) => setImmediate(r));

test("a live game on Home: the opponent moves → one notification that opens that game; not again for the same move", async () => {
  const t = load();
  const g = (my: boolean) => ({ id: 110234291, my_turn: my, opponent: "rival", speed: "live", phase: "play" });
  t.set("kgs", [g(false)]);                       // first list: nothing to tell (Gobana just started)
  t.set("kgs", [g(true)]);                        // they moved
  t.set("kgs", [g(true)]);                        // the same move, the list sent again
  await tick();
  assert.equal(t.notes.length, 1);
  assert.deepEqual({ ...t.notes[0], id: 0 }, { id: 0, title: "Your move on KGS", text: "against rival", open: "kgs/110234291" });
  t.set("kgs", [g(false)]);                       // we played
  t.set("kgs", [g(true)]);                        // their next move: a new notification
  await tick();
  assert.equal(t.notes.length, 2);
  // the tap: Android hands the page "kgs/110234291"
  t.ctx.GobanaOpenGame("kgs/110234291");
  assert.deepEqual(t.opened, [["kgs", 110234291]]);
  assert.deepEqual(t.asked, [true], "Android's permission question once there's a game to hear about");
  t.set("kgs", [g(false)]); t.set("kgs", [g(true)]);
  assert.equal(t.asked.length, 1, "asked once");
});

test("not for the game on screen; for another game while one is open (with the chip too)", async () => {
  const t = load();
  t.set("ogs", [{ id: 1, my_turn: false, speed: "live" }, { id: 2, my_turn: false, speed: "live" }]);
  t.ctx.S.game = { server: "ogs", id: 1 };
  t.set("ogs", [{ id: 1, my_turn: true, speed: "live" }, { id: 2, my_turn: false, speed: "live" }]);
  await tick();
  assert.equal(t.notes.length, 0, "the open game: no notification");
  t.set("ogs", [{ id: 1, my_turn: true, speed: "live" }, { id: 2, my_turn: true, speed: "live", opponent: "x" }]);
  await tick();
  assert.deepEqual(t.notes.map((n) => n.open), ["ogs/2"]);
  assert.equal(t.chip.hidden, false, "the in-app chip as well");
});

test("Me → \"Your move\" alerts off: nothing; notifications turned off in Android: one toast saying so", async () => {
  const off = load({ notify: false });
  off.set("kgs", [{ id: 5, my_turn: false }]); off.set("kgs", [{ id: 5, my_turn: true }]);
  await tick();
  assert.equal(off.notes.length, 0);
  assert.equal(off.asked.length, 0, "no permission question with alerts off");
  const refused = load({ refuse: true });
  refused.set("kgs", [{ id: 5, my_turn: false }, { id: 6, my_turn: false }]);
  refused.set("kgs", [{ id: 5, my_turn: true }, { id: 6, my_turn: true }]);
  await tick(); await tick();
  assert.equal(refused.toasts.filter((x) => /Notifications are off for Gobana/.test(x)).length, 1);
});

test("the page and the app: GobanaNotify carries the game; a tap at a cold start waits for the page", () => {
  const main = readFileSync(join(ROOT, "ts", "packages", "mobile", "src", "main.ts"), "utf8");
  assert.ok(main.includes("ConnorNet.notify({ id, title, text, open })"));
  assert.ok(main.includes('ConnorNet.addListener("openGame", () => void takeOpen())'));
  assert.ok(main.includes("w.__cgOpen = r.open"));
  assert.ok(PAGE.includes("if(window.__cgOpen){"));
  const java = readFileSync(join(ROOT, "ts", "packages", "mobile", "android", "app", "src", "main", "java", "com", "gobana", "app", "ConnorNetPlugin.java"), "utf8");
  assert.ok(java.includes("open.putExtra(OPEN_EXTRA, game);") && java.includes('notifyListeners("openGame", new JSObject(), true);'));
  assert.ok(java.includes("public void takeOpen(PluginCall call)") && java.includes("public void notifyPermission(PluginCall call)"));
});
