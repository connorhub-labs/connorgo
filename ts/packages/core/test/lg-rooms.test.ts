/** gobana-reports#20: "How do I play on Little Golem without knowing another specific user id?" Play on Little Golem
 *  now starts with a line on the three ways, the Waiting Room (on Little Golem's website: its app's API has none), the
 *  Go ladders and championships (from the overview Little Golem's app shows, recorded 2026-12-12 and trimmed to Go plus
 *  two other games), with Join / Leave for a ladder, then the invitation by name. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { Hub } from "../src/hub";
import { LittleGolem, lgTournaments } from "../src/littlegolem";
import { fakePlatform } from "./fake";

const OVERVIEW = readFileSync(join(__dirname, "..", "..", "test", "fixtures", "lg_tournaments_overview.json"), "utf8");

test("Little Golem tournaments: Go's ladder and championship for each size, from the recorded overview", () => {
  const t = lgTournaments(JSON.parse(OVERVIEW), false);
  assert.deepEqual(t.rows.map((r: any) => r.size), [19, 13, 9]);
  const [r19, r13, r9] = t.rows;
  assert.deepEqual(r19.ladder, { players: 76, registered: false, leader: "Crelo", url: "https://www.littlegolem.net/web/ladder/go19/DEFAULT" });
  assert.deepEqual([r13.ladder.players, r13.ladder.leader], [34, "Force majeure"]);
  assert.deepEqual([r9.ladder.players, r9.ladder.leader, r9.ladder.url], [50, "Bernhard Herwig", "https://www.littlegolem.net/web/ladder/go19/GO9"]);
  assert.deepEqual([r19.championship.season, r19.championship.state, r19.championship.players], [21, "Finished", 86]);
  assert.equal(r19.championship.url, "https://www.littlegolem.net/web/results?gtid=go19&type=ch&variant=DEFAULT");
  assert.deepEqual([r9.championship.season, r9.championship.state, r9.championship.players], [63, "In progress", 58]);
  assert.equal(r13.championship.url, "https://www.littlegolem.net/web/results?gtid=go19&type=cv&variant=GO13");
  assert.equal(t.waiting_room_url, "https://www.littlegolem.net/web/lobby?tab=daily");   // /web/waiting-room is gone (404)
  // the other games in the overview (chess, …) and Go's other variants (toroidal, 37×37) aren't listed
  assert.equal(t.rows.length, 3);
  assert.deepEqual(lgTournaments(null, false).rows.map((r: any) => [r.ladder, r.championship]), [[null, null], [null, null], [null, null]]);
});

function lg(opts: { login?: boolean; joinWorks?: boolean } = {}) {
  let overview = JSON.parse(OVERVIEW);
  const reqs: any[] = [];
  const f = fakePlatform([(r) => {
    let body: any = null; try { body = r.body ? JSON.parse(r.body) : null; } catch { body = r.body; }
    if (r.url.includes("api.littlegolem.net")) reqs.push({ method: r.method, path: r.url.replace("https://api.littlegolem.net", ""), auth: r.headers?.Authorization, body });
    if (r.url.endsWith("/admin/loginPassword")) return { text: JSON.stringify({ token: "t0k", player: { plid: 178302, real_name: "aoeui1" } }) };
    if (r.url.includes("/tournaments/overview")) return { text: JSON.stringify(overview) };
    if (r.url.endsWith("/trn/register")) {
      if (opts.joinWorks !== false)
        overview = { ...overview, ladders: overview.ladders.map((l: any) => l.gtype === body.gtype && l.variant === body.variant ? { ...l, registered: body.register } : l) };
      return { text: "{}" };
    }
    if (r.url.endsWith("/games/mygames")) return { text: JSON.stringify({ onmove: [], waiting: [], recent: [] }) };
    if (r.url.endsWith("/invitations")) return { text: "[]" };
    return undefined;
  }]);
  const hub = new Hub(f.platform);
  const a = new LittleGolem(hub);
  hub.adapters.set("littlegolem", a);
  return { hub, a, reqs, login: async () => { if (opts.login !== false) await hub.store.saveCred("littlegolem", "me@example.com", "pw"); } };
}

test("Little Golem tournaments: public without a login, kept 10 minutes; signed in it asks with the account", async () => {
  const x = lg();
  const t = await x.a.act("lg_tournaments", {});
  assert.equal(t.signed_in, false);
  assert.equal(x.reqs.filter((q) => q.path.startsWith("/tournaments/overview")).length, 1);
  assert.equal(x.reqs[0].auth, undefined);
  await x.a.act("lg_tournaments", {});                               // kept: Little Golem limits requests
  assert.equal(x.reqs.filter((q) => q.path.startsWith("/tournaments/overview")).length, 1);
  const y = lg();
  await y.login();
  const t2 = await y.a.act("lg_tournaments", {});
  assert.equal(t2.signed_in, true);
  assert.equal(y.reqs.find((q) => q.path.startsWith("/tournaments/overview"))?.auth, "Bearer t0k");
});

test("Little Golem ladder: Join and Leave are the app's one call, and the overview is asked again to confirm", async () => {
  const x = lg();
  await x.login();
  const t = await x.a.act("lg_ladder", { size: 9, join: true });
  const reg = x.reqs.filter((q) => q.path === "/trn/register");
  assert.deepEqual(reg.map((q) => [q.method, q.auth, q.body]), [["POST", "Bearer t0k", { gtype: "go19", register: true, trntyp: "ld", variant: "GO9" }]]);
  assert.equal(t.rows.find((r: any) => r.size === 9).ladder.registered, true);
  const t2 = await x.a.act("lg_ladder", { size: 9, join: false });
  assert.equal(x.reqs.filter((q) => q.path === "/trn/register").at(-1).body.register, false);
  assert.equal(t2.rows.find((r: any) => r.size === 9).ladder.registered, false);
  await assert.rejects(x.a.act("lg_ladder", { size: 7, join: true }), /9×9, 13×13 and 19×19/);
  // Little Golem took the call but didn't sign us up: that's a failure, not "done"
  const y = lg({ joinWorks: false });
  await y.login();
  await assert.rejects(y.a.act("lg_ladder", { size: 19, join: true }), /didn't add you to the ladder/);
  // no login: nothing is sent
  const z = lg({ login: false });
  await assert.rejects(z.a.act("lg_ladder", { size: 19, join: true }), /login/i);
  assert.equal(z.reqs.filter((q) => q.path === "/trn/register").length, 0);
});

// the page
const PAGE = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "index.html"), "utf8");
function fnSrc(name: string): string {
  const m = new RegExp(`^(async )?function ${name}\\(`, "m").exec(PAGE);
  assert.ok(m, `${name} is in the page`);
  const rest = PAGE.slice(m.index);
  let depth = 0;
  for (let i = rest.indexOf("{"); i < rest.length; i++) {
    if (rest[i] === "{") depth++;
    else if (rest[i] === "}" && --depth === 0) return rest.slice(0, i + 1) + "\n";
  }
  throw new Error(`no end for ${name}`);
}

test("Play on Little Golem: the line on the three ways, the Waiting Room first, then ladders, then inviting by name", () => {
  const i = PAGE.indexOf('else if(k==="littlegolem") top=');
  assert.ok(i > 0);
  const block = PAGE.slice(i, PAGE.indexOf("else if(k===\"playok\") top=", i));
  const at = (s: string) => { const n = block.indexOf(s); assert.ok(n >= 0, s); return n; };
  assert.ok(at("Three ways to start a game here") < at('id="lgwr"'));
  assert.ok(at('id="lgwr"') < at('id="lgtour"'));
  assert.ok(at('id="lgtour"') < at('id="lginv"'));
  assert.match(block, /href="https:\/\/www\.littlegolem\.net\/web\/lobby\?tab=daily" target="_blank" rel="noopener"/);
});

test("Play on Little Golem: the ladders and championships card (Join / Leave only when signed in; submissions show sending, done, failed)", async () => {
  const els: Record<string, any> = {};
  const mk = () => { const o: any = { innerHTML: "", btns: [] as any[] }; o.querySelectorAll = () => o.btns; return o; };
  els.lgtourb = mk();
  const toasts: string[] = [];
  const ctx: any = { els, toasts, mk };
  vm.createContext(ctx);
  vm.runInContext(`const $=s=>els[s.slice(1)]||null; const esc=s=>String(s??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/"/g,"&quot;");
    const tr=t=>t, trT=(k,...v)=>k.replace(/\\{(\\d+)\\}/g,(_,i)=>v[+i]??"");
    let answer=null, fail=null; this.setCall=(a,f)=>{answer=a;fail=f;};
    async function call(op,a){ this.lastCall=[op,a]; if(fail) throw new Error(fail); return answer; }
    async function submit(label,op,args,ok){ toasts.push(label+"…"); try{ const d=await call(op,args); toasts.push(ok); return d; }catch(e){ toasts.push(label+" failed: "+e.message); throw e; } }
    const LG_STATE={"In progress":"in progress","Finished":"finished","Not started":"not started"};
    ${fnSrc("loadLgTournaments")}${fnSrc("drawLgTournaments")} this.load=loadLgTournaments; this.draw=drawLgTournaments;`, ctx);
  const pub = lgTournaments(JSON.parse(OVERVIEW), false);
  ctx.setCall(pub, null);
  await ctx.load(false);
  let h = els.lgtourb.innerHTML;
  assert.match(h, /19×19 ladder/); assert.match(h, /76 players · top: Crelo/);
  assert.match(h, /9×9 championship/); assert.match(h, /season 63 · in progress · 58 players/);
  assert.doesNotMatch(h, /data-lglad/);                               // not signed in: no Join
  assert.match(h, /Save a Little Golem login/);
  assert.match(h, /href="https:\/\/www\.littlegolem\.net\/web\/tournaments\?tab=ladder"/);
  const signed = { ...lgTournaments(JSON.parse(OVERVIEW), true) };
  signed.rows[2].ladder.registered = true;
  ctx.draw(signed);
  h = els.lgtourb.innerHTML;
  assert.match(h, /data-lglad="19" data-join="1">Join</);
  assert.match(h, /data-lglad="9" data-join="0">Leave</);
  assert.match(h, /9×9 ladder<\/b><div class="sub">50 players · top: Bernhard Herwig · <b>you're on it/);
  // a Join press: sending, then done; and a failure says so
  const btn: any = { dataset: { lglad: "13", join: "1" }, disabled: false };
  els.lgtourb.btns = [btn];
  ctx.draw(signed);
  btn.onclick();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.lastCall)), ["lg_ladder", { server: "littlegolem", size: 13, join: true }]);
  assert.deepEqual([...toasts.slice(-2)], ["Joining the 13×13 ladder…", "On the 13×13 ladder ✓ — Little Golem starts your ladder games; they show on Home"]);
  ctx.setCall(null, "Little Golem didn't add you to the ladder — try on its website");
  btn.onclick();
  await new Promise((r) => setTimeout(r, 10));
  assert.match(toasts.at(-1)!, /Joining the 13×13 ladder failed: Little Golem didn't add you/);
  assert.equal(btn.disabled, false);
  // the overview couldn't be had: say so, with the link to the website
  ctx.setCall(null, "Little Golem answered 503");
  await ctx.load(true);
  assert.match(els.lgtourb.innerHTML, /Couldn't load Little Golem's ladders and championships: Little Golem answered 503/);
});
