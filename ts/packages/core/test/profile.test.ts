/** Shared profiles: every install has its own id from the first launch, and the code it shares is readable. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { Hub } from "../src/hub";
import { fakePlatform } from "./fake";

const PAGE = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "connorgo", "static", "index.html"), "utf8");

/** One top-level function or const from the page, by name (up to its closing brace at the start of a line). */
function pagePiece(name: string): string {
  const m = new RegExp(`^(?:async )?(?:function ${name}\\(|const ${name}=)`, "m").exec(PAGE);
  assert.ok(m, `${name} is in the page`);
  const rest = PAGE.slice(m.index);
  return rest.slice(0, m[0].startsWith("const ") ? rest.indexOf("\n") : rest.search(/\n}\s*\n/) + 2);
}

/** The page's profile code functions on a fresh install: nothing stored, no Wi-Fi lobby or club opened. */
function freshPage(device?: { me?: string }) {
  const store = new Map<string, string>();
  const ctx: any = {
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, String(v)); } },
    LANS: { st: null, clubs: device ?? null },
    PROF: { name: "Ann", share: {} },
    LABEL: { ogs: "OGS", kgs: "KGS" },
    myIds: () => ({ ogs: "ann" }),
    shareRanks: () => ({ ogs: "5k" }),
    crypto: globalThis.crypto, btoa, atob, escape, unescape, encodeURIComponent, decodeURIComponent,
  };
  vm.createContext(ctx);
  const code = ["PID_RE", "myPid", "cleanPerson", "myProfileCode", "readProfileCode", "oldProfileCode"].map(pagePiece).join("\n");
  vm.runInContext(`${code}\nthis.api={myPid,myProfileCode,readProfileCode,oldProfileCode};`, ctx);
  return { api: ctx.api as { myPid(): string; myProfileCode(): string; readProfileCode(t: string): any; oldProfileCode(t: string): boolean }, store };
}

test("a fresh install's shared profile code is readable", () => {
  const { api, store } = freshPage();
  const code = api.myProfileCode();
  const p = api.readProfileCode(`Ann on ConnorGo: add me as a contact.\n\n${code}`);
  assert.ok(p, "readProfileCode accepts it");
  assert.match(p.pid, /^[0-9a-f]{12}$/);
  assert.equal(p.name, "Ann");
  assert.equal(JSON.stringify(p.ids), JSON.stringify({ ogs: "ann" }));   // (made in the page's own realm)
  assert.equal(api.myPid(), p.pid, "the id stays the same");
  assert.equal(store.get("cg_pid"), p.pid, "and is kept");
  assert.equal(api.readProfileCode(api.myProfileCode()).pid, p.pid);
});

test("the shared id is the device's own (the one Wi-Fi lobbies and clubs use) once known", () => {
  const { api } = freshPage({ me: "0123456789ab" });
  assert.equal(api.readProfileCode(api.myProfileCode()).pid, "0123456789ab");
});

test("a code from before every install had an id is told apart", () => {
  const { api } = freshPage();
  const old = "connorgo-profile:" + Buffer.from(JSON.stringify({ v: 1, pid: "", name: "Bo", ids: {}, at: 1 })).toString("base64url");
  assert.equal(api.readProfileCode(old), null);
  assert.equal(api.oldProfileCode(old), true);
  assert.equal(api.oldProfileCode(api.myProfileCode()), false);
});

test("every install has its own id from the first launch, kept, and the Wi-Fi lobby uses it", async () => {
  const f = fakePlatform([]);
  f.platform.lan = { async address() { return "192.168.1.9"; }, async listen() { return { port: 40001, onConnection() {}, close() {} }; } };
  const call = async (hub: Hub, op: string, args: any = {}) => {
    let out: any;
    await hub.handle({ send: (t: string) => { out = JSON.parse(t); }, close() {}, closed: false }, { id: 1, op, ...args });
    if (!out.ok) throw new Error(out.error);
    return out.data;
  };
  const a = new Hub(f.platform);
  const me = (await call(a, "club_list")).me;
  assert.match(me, /^[0-9a-f]{12}$/);
  const b = new Hub(f.platform);                    // the app started again
  assert.equal((await call(b, "club_list")).me, me);
  const st = await call(b, "lan_start", { name: "Ann", ids: {} });
  assert.equal(st.me.pid, me);
  assert.equal(b.lan!.me.pid, me);
});
