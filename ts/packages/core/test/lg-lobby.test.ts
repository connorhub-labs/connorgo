/** gobana-reports#20, finished: Little Golem's Waiting Room in the app. The website's lobby ("Daily offers" on
 *  /web/lobby?tab=daily) is a JSON API behind the website cookie Gobana already gets for chat (/web/session). The fixture
 *  is the lobby as recorded 2026-12-11 with a test account just after it posted one 19×19 offer, trimmed to Go plus a
 *  few other games, with every player's name and id replaced (ours is "Me", 100001). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { Hub } from "../src/hub";
import { LittleGolem, lgLobby } from "../src/littlegolem";
import { fakePlatform } from "./fake";

const LOBBY = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "lg_daily_lobby.json"), "utf8"));

test("Little Golem lobby: the open Go offers Gobana plays, ours first, then the ones we can accept", () => {
  const l = lgLobby(LOBBY);
  assert.equal(l.url, "https://www.littlegolem.net/web/lobby?tab=daily");
  assert.deepEqual(l.offers.map((o: any) => [o.offer_id, o.size, o.name, o.mine, o.can_accept]), [
    [125678, 19, "Me", true, false],
    [125624, 19, "Player C", false, true],
    [125652, 19, "Player D", false, true],
    [125576, 13, "Player D", false, true],
    [125616, 9, "Player E", false, true],
    [125560, 19, "Player B", false, false],          // canAccept false on the site: shown without Accept
  ]);
  // other games, Go's other variants (Random100) and table games aren't listed
  assert.ok(!l.offers.some((o: any) => o.offer_id === 125541 || o.offer_id === 125565 || o.offer_id === 10));
  const mine = l.offers[0];
  assert.deepEqual([mine.rating, mine.rated, mine.rating_range], [1500, true, null]);   // 10000 = no limit
  assert.equal(l.offers[1].rating, 2110);
  assert.deepEqual([l.games, l.ranges], [[1, 2, 5, 10, 20, 50], [10000, 100, 200, 400]]);
  assert.equal(lgLobby({ player: 1, rows: [{ offerId: 5, game: "go19", variant: "GO9", id: 2, name: "x", rating: 1600, ratingRange: 200, rated: false, canAccept: true }] })
    .offers[0].rating_range, 200);
  assert.deepEqual(lgLobby(null).offers, []);
});

/** A fake Little Golem: the API, the website session and its lobby API; posting, withdrawing and accepting change the
 *  lobby the way the site did in the recording (or don't, with `deaf`). */
function lg(opts: { login?: boolean; deaf?: boolean; lapse?: boolean } = {}) {
  let rows: any[] = LOBBY.rows.filter((r: any) => r.id !== 100001);
  let next = 130000, lapsed = opts.lapse === true;
  const web: any[] = [];
  const f = fakePlatform([(r) => {
    let body: any = null; try { body = r.body ? JSON.parse(r.body) : null; } catch { body = r.body; }
    if (r.url.endsWith("/admin/loginPassword")) return { text: JSON.stringify({ token: "t0k", player: { plid: 100001, real_name: "Me" } }) };
    if (r.url.endsWith("/web/session")) { web.push({ path: "session", auth: r.headers?.Authorization }); return { text: "", setCookies: ["lg_web=c00kie; Path=/"] }; }
    if (r.url.includes("/web/api/")) {
      const path = r.url.split("/web/api/")[1];
      web.push({ method: r.method, path, body, cookie: r.headers?.Cookie, origin: r.headers?.Origin });
      if (lapsed) { lapsed = false; return { status: 401, text: "" }; }
      if (path === "daily/lobby") return { text: JSON.stringify({ player: 100001, rows }) };
      if (path === "daily/register") {
        if (opts.deaf) return { status: 204 };
        if (body.register) for (let i = 0; i < body.games; i++)
          rows.push({ canAccept: false, rating: 1500, offerId: next++, ratingRange: body.ratingRange, rated: body.rated, game: body.game, variant: body.variant, id: 100001, name: "Me" });
        else rows = rows.filter((x) => x.offerId !== body.offerId);
        return { status: 204 };
      }
      if (path === "daily/accept") {
        if (opts.deaf) return { text: "{}" };
        rows = rows.filter((x) => x.offerId !== body.offerId);
        return { text: JSON.stringify({ id: 4242 }) };
      }
    }
    if (r.url.endsWith("/games/mygames")) return { text: JSON.stringify({ onmove: [], waiting: [], recent: [] }) };
    if (r.url.endsWith("/invitations")) return { text: "[]" };
    return undefined;
  }]);
  const hub = new Hub(f.platform);
  const a = new LittleGolem(hub);
  hub.adapters.set("littlegolem", a);
  return { a, web, login: async () => { if (opts.login !== false) await hub.store.saveCred("littlegolem", "me@example.com", "pw"); } };
}

test("Little Golem lobby: read with the website cookie (one sign-in), and again after a lapsed cookie", async () => {
  const x = lg();
  await x.login();
  const l = await x.a.act("lg_lobby", {});
  assert.equal(l.offers.length, 5);
  assert.deepEqual(x.web.map((q) => q.path), ["session", "daily/lobby"]);
  assert.equal(x.web[0].auth, "Bearer t0k");
  assert.match(x.web[1].cookie, /lg_web=c00kie/);
  assert.equal(x.web[1].origin, "https://www.littlegolem.net");
  const y = lg({ lapse: true });
  await y.login();
  assert.equal((await y.a.act("lg_lobby", {})).offers.length, 5);
  assert.deepEqual(y.web.map((q) => q.path), ["session", "daily/lobby", "session", "daily/lobby"]);
  const z = lg({ login: false });
  await assert.rejects(z.a.act("lg_lobby", {}), /login/i);
  assert.equal(z.web.length, 0);
});

test("Little Golem lobby: post, withdraw and accept send what the website sends, then read the lobby to confirm", async () => {
  const x = lg();
  await x.login();
  const posted = await x.a.act("lg_offer", { size: 13, games: 2, rating_range: 200, rated: false });
  const reg = x.web.filter((q) => q.path === "daily/register");
  assert.deepEqual(reg.map((q) => [q.method, q.body]), [["POST", { game: "go19", variant: "GO13", register: true, games: 2, ratingRange: 200, rated: false }]]);
  const mine = posted.offers.filter((o: any) => o.mine);
  assert.deepEqual(mine.map((o: any) => [o.size, o.rated, o.rating_range]), [[13, false, 200], [13, false, 200]]);
  assert.equal(x.web.at(-1).path, "daily/lobby");                      // read again after the post
  // anything else falls back to the website's defaults: 1 game, no limit, rated
  await x.a.act("lg_offer", { size: 19, games: 3, rating_range: 7 });
  assert.deepEqual(x.web.filter((q) => q.path === "daily/register").at(-1).body, { game: "go19", variant: "DEFAULT", register: true, games: 1, ratingRange: 10000, rated: true });
  await assert.rejects(x.a.act("lg_offer", { size: 7 }), /9×9, 13×13 and 19×19/);

  const id = mine[0].offer_id;
  const after = await x.a.act("lg_withdraw", { offer_id: id });
  assert.deepEqual(x.web.filter((q) => q.path === "daily/register").at(-1).body, { game: "go19", variant: "GO13", register: false, offerId: id });
  assert.ok(!after.offers.some((o: any) => o.offer_id === id));
  await assert.rejects(x.a.act("lg_withdraw", { offer_id: 125624 }), /isn't yours/);     // never someone else's
  await assert.rejects(x.a.act("lg_withdraw", { offer_id: 1 }), /gone/);

  const acc = await x.a.act("lg_accept", { offer_id: 125616 });
  assert.deepEqual(x.web.filter((q) => q.path === "daily/accept").map((q) => q.body), [{ game: "go19", variant: "GO9", offerId: 125616 }]);
  assert.equal(acc.game_id, "4242");
  await assert.rejects(x.a.act("lg_accept", { offer_id: 125560 }), /doesn't let you accept/);   // canAccept false
  await assert.rejects(x.a.act("lg_accept", { offer_id: mine[1].offer_id }), /doesn't let you accept/);   // our own
  assert.equal(x.web.filter((q) => q.path === "daily/accept").length, 1);
});

test("Little Golem lobby: a call the website answered but didn't act on is a failure", async () => {
  const x = lg({ deaf: true });
  await x.login();
  await assert.rejects(x.a.act("lg_offer", { size: 19 }), /didn't post the offer/);
  await assert.rejects(x.a.act("lg_accept", { offer_id: 125624 }), /didn't start the game/);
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

test("Play on Little Golem: the Waiting Room card lists offers, and each press shows sending, done or failed", async () => {
  const els: Record<string, any> = {};
  const mk = () => { const o: any = { innerHTML: "", textContent: "", btns: [] as any[] }; o.querySelectorAll = (s: string) => o.btns.filter((b: any) => s === "button" || s === "select" ? b.tag === s : b.dataset?.[s.slice(6, -1)] !== undefined); return o; };
  els.lgwrb = mk(); els.lgwrs = mk();
  for (const id of ["lgo_size", "lgo_games", "lgo_range", "lgo_rated"]) els[id] = { value: "" };
  els.lgopost = { textContent: "Post offer", tag: "button", dataset: {} }; els.lgwrref = { tag: "button", dataset: {} };
  const toasts: string[] = [], opened: any[] = [];
  const ctx: any = { els, toasts, opened };
  vm.createContext(ctx);
  vm.runInContext(`const $=s=>els[s.slice(1)]||null; const esc=s=>String(s??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/"/g,"&quot;");
    const tr=t=>t, trT=(k,...v)=>k.replace(/\\{(\\d+)\\}/g,(_,i)=>v[+i]??"");
    let answer=null, fail=null; this.setCall=(a,f)=>{answer=a;fail=f;};
    async function call(op,a){ this.lastCall=[op,a]; if(fail) throw new Error(fail); return answer; }
    async function submit(label,op,args,ok){ toasts.push(label+"…"); try{ const d=await call(op,args); toasts.push(ok); return d; }catch(e){ toasts.push(label+" failed: "+e.message); throw e; } }
    function openGame(s,id){ opened.push([s,id]); }
    const LGO={size:19,games:1,range:10000,rated:1};
    ${fnSrc("loadLgLobby")}${fnSrc("drawLgLobby")} this.load=loadLgLobby; this.draw=drawLgLobby;`, ctx);
  const l = lgLobby(LOBBY);
  ctx.setCall(l, null);
  await ctx.load();
  const h = els.lgwrb.innerHTML;
  assert.match(h, /<b>Your offer<\/b><div class="sub">19×19 · 1500 · Rated<\/div>/);
  assert.match(h, /data-lgwd="125678">Withdraw</);
  assert.match(h, /<b>Player E<\/b><div class="sub">9×9 · 1500 · Rated<\/div><\/div>\s*<button class="b pri" data-lgacc="125616">Accept</);
  assert.match(h, /<b>Player B<\/b><div class="sub">19×19 · 1989 · Rated · not open to you<\/div><\/div>\s*<\/div>/);   // no Accept
  assert.doesNotMatch(h, /Player A|Player H/);
  assert.match(h, /<option value="10000" selected>No limit<\/option><option value="100">±100<\/option>/);
  assert.match(h, /<option value="50">50<\/option>/);

  // Accept: Sending… on the button, every button waits, then the game opens and the list is the one read after it
  const acc: any = { tag: "button", dataset: { lgacc: "125616" }, textContent: "Accept", disabled: false };
  const wd: any = { tag: "button", dataset: { lgwd: "125678" }, textContent: "Withdraw", disabled: false };
  els.lgwrb.btns = [acc, wd, els.lgopost, els.lgwrref];
  ctx.draw(l);
  ctx.setCall({ ...lgLobby({ player: 100001, rows: [] }), game_id: "4242" }, null);
  acc.onclick();
  assert.equal(acc.textContent, "Sending…");
  assert.equal(wd.disabled, true);
  assert.equal(els.lgwrs.textContent, "Accepting Player E's offer…");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.lastCall)), ["lg_accept", { server: "littlegolem", offer_id: 125616 }]);
  assert.deepEqual(toasts.slice(-2), ["Accepting Player E's offer…", "Game started ✓ — it opens in a moment"]);
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [["littlegolem", "4242"]]);
  assert.match(els.lgwrb.innerHTML, /No open Go offers right now/);

  // Withdraw that fails: says so on the card, and the buttons come back
  els.lgwrb.btns = [acc, wd, els.lgopost, els.lgwrref];
  ctx.draw(l);
  ctx.setCall(null, "Little Golem didn't withdraw the offer — try on its website");
  wd.onclick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(els.lgwrs.textContent, "Withdrawing your offer failed: Little Golem didn't withdraw the offer — try on its website");
  assert.deepEqual([wd.disabled, wd.textContent, acc.disabled], [false, "Withdraw", false]);

  // Post: the chosen board, games, rating difference and rating
  ctx.setCall(l, null);
  Object.assign(els, { lgo_size: { value: "13" }, lgo_games: { value: "5" }, lgo_range: { value: "400" }, lgo_rated: { value: "0" } });
  els.lgopost.onclick.call(els.lgopost);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.lastCall)), ["lg_offer", { server: "littlegolem", size: 13, games: 5, rating_range: 400, rated: false }]);
  assert.equal(els.lgwrs.textContent, "Offer posted ✓ — it's in the Waiting Room until someone accepts it");

  // no login: the card says how to add one
  ctx.setCall(null, "Save a Little Golem login first (Me → Manage logins)");
  await ctx.load();
  assert.match(els.lgwrb.innerHTML, /Save a Little Golem login \(Me → Manage logins\) to see and answer the offers here/);
});
