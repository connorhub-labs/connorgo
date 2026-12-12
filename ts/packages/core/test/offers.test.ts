/** Game offers to you, answered outside Play (gobana-reports#23, #24, #25): the rematch pop-up on a finished game's
 *  screen and Home's list, each with Accept and Decline that say sending / done / failed; an answered offer isn't
 *  offered again; and the hub hands the offers still open to a page that connects later. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { Hub } from "../src/hub";
import { fakePlatform } from "./fake";

const PAGE = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "index.html"), "utf8");

function pagePiece(name: string): string {
  const m = new RegExp(`^(?:async )?(?:function ${name}\\(|const ${name}=)`, "m").exec(PAGE);
  assert.ok(m, `${name} is in the page`);
  const rest = PAGE.slice(m.index), line = rest.slice(0, rest.indexOf("\n") + 1);
  const oneLine = (line.match(/\{/g) || []).length === (line.match(/\}/g) || []).length;   // (a function on one line)
  return m[0].startsWith("const ") || oneLine ? line : rest.slice(0, rest.search(/\n}\s*\n/) + 2);
}

/** an element whose buttons come from the HTML it's given */
function fakeBox() {
  const box: any = { _html: "", hidden: true, buttons: [] as any[] };
  Object.defineProperty(box, "innerHTML", {
    get: () => box._html,
    set: (v: string) => {
      box._html = v;
      box.buttons = [...v.matchAll(/<button class="b[^"]*" data-(oacc|odec)="(\d+)" ?(disabled)?>([^<]*)<\/button>/g)]
        .map((m) => ({ kind: m[1], dataset: { oacc: m[2], odec: m[2] }, disabled: !!m[3], textContent: m[4], onclick: null as any }));
    },
  });
  box.querySelectorAll = (sel: string) => box.buttons.filter((b: any) => sel === `[data-${b.kind}]`);
  return box;
}

function page() {
  const boxes: Record<string, any> = { "#goffer": fakeBox(), "#goffx": { onclick: null } };
  const calls: any[] = [], opened: any[] = [];
  const answers: { resolve: (v: any) => void; reject: (e: Error) => void }[] = [];
  const store: Record<string, string> = {};
  const ctx: any = {
    S: { srv: "ogs", invites: [], seeks: new Map(), offerSt: new Map(), offerHidden: new Set(), offerDone: new Set(), game: null, tab: "games", gtab: "active" },
    LABEL: { ogs: "OGS", igs: "IGS", fox: "Fox", tygem: "Tygem" }, SPEED_WORD: { live: "Live" },
    $: (sel: string) => boxes[sel] ?? null,
    esc: (s: unknown) => String(s), tr: (s: string) => s, partsText: (s: string) => s,
    trT: (k: string, ...v: unknown[]) => k.replace(/\{(\d+)\}/g, (_: string, i: string) => String(v[+i])),
    submit: (label: string, op: string, args: any, ok: string) => { calls.push({ label, op, args, ok }); return new Promise((resolve, reject) => answers.push({ resolve, reject })); },
    openGame: (s: string, id: unknown) => opened.push([s, id]), renderInvites: () => {},
    localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; } },
    Date, setTimeout: (f: () => void) => { ctx._later = f; }, JSON,
  };
  vm.createContext(ctx);
  vm.runInContext(["offerKey", "isRematchOffer", "invLeft", "oppName", "offerAnswered", "offersToMe", "offerTitle", "offerHTML", "answerOffer",
                   "bindOffers", "offerForGame", "renderOffer", "homeOffersHTML"].map(pagePiece).join("\n")
                  + "\nthis.api={offersToMe,renderOffer,homeOffersHTML,answerOffer,offerForGame};", ctx);
  const reply = async (ok: boolean, v: any = null, err = "OGS said 500") => {
    const a = answers.shift()!; if (ok) a.resolve(v); else a.reject(new Error(err));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  return { ctx, boxes, calls, opened, reply, store };
}
const plain = (x: unknown) => JSON.parse(JSON.stringify(x));

const finished = { server: "ogs", id: 81234567, phase: "finished", me: "white", black: { name: "rival" }, white: { name: "chris" } };
const ogsRematch = { ev: "invite", server: "ogs", from: "rival", challenge_id: 555, direct: true, speed: "live", text: "9x9 game, free", rematch_of: 81234567 };

test("#23: the opponent's rematch offer pops up on the finished game with Accept; sending, then done, and the new game opens", async () => {
  const { ctx, boxes, calls, opened, reply } = page();
  ctx.S.game = finished; ctx.S.invites.push(ogsRematch);
  ctx.api.renderOffer();
  const box = boxes["#goffer"];
  assert.equal(box.hidden, false);
  assert.match(box.innerHTML, /rival offers a rematch/);
  assert.match(box.innerHTML, /9x9 game, free · Live/);
  assert.deepEqual(box.buttons.map((b: any) => b.textContent), ["Accept", "Decline"]);
  box.buttons[0].onclick();
  assert.deepEqual(plain(calls.at(-1)), { label: "Accepting the invitation", op: "accept_seek",
                                          args: { server: "ogs", challenge_id: 555, direct: true }, ok: "Game accepted ✓" });
  assert.match(box.innerHTML, /Accepting…/);
  assert.deepEqual(box.buttons.map((b: any) => [b.textContent, b.disabled]), [["Sending…", true], ["Decline", true]]);
  box.buttons[0].onclick();                          // a second tap while it goes sends nothing more
  assert.equal(calls.length, 1);
  await reply(true, { game_id: 81239999 });
  assert.match(box.innerHTML, /Accepted ✓/);
  assert.deepEqual(plain(opened), [["ogs", 81239999]]);
  assert.ok(ctx.S.offerDone.has("ogs|555"));
  ctx._later();                                     // a moment later the pop-up goes, and isn't offered again
  assert.equal(ctx.api.offersToMe().length, 0);
  ctx.S.invites.push({ ...ogsRematch });             // (OGS sends it again on reconnecting)
  ctx.api.renderOffer();
  assert.equal(box.hidden, true);
});

test("#23: a challenge from the opponent without OGS's rematch_of is a rematch too; Decline that fails says so and can be tried again", async () => {
  const { ctx, boxes, calls, reply } = page();
  ctx.S.game = finished; ctx.S.invites.push({ ...ogsRematch, rematch_of: undefined, from: "Rival" });
  ctx.api.renderOffer();
  const box = boxes["#goffer"];
  assert.match(box.innerHTML, /Rival offers a rematch/);
  box.buttons[1].onclick();
  assert.deepEqual(plain([calls.at(-1).op, calls.at(-1).args]), ["decline_invite", { server: "ogs", challenge_id: 555 }]);
  assert.match(box.innerHTML, /Declining…/);
  await reply(false, null, "OGS said 500");
  assert.match(box.innerHTML, /Couldn't decline: OGS said 500/);
  assert.deepEqual(box.buttons.map((b: any) => b.disabled), [false, false]);
  box.buttons[1].onclick();
  await reply(true);
  assert.match(box.innerHTML, /Declined ✓/);
  assert.ok(ctx.S.offerDone.has("ogs|555"));
});

test("#23: an offer from someone else doesn't pop up on the game; a game still being played shows none; Not now closes it", () => {
  const { ctx, boxes } = page();
  ctx.S.game = finished; ctx.S.invites.push({ ...ogsRematch, from: "stranger", rematch_of: undefined });
  ctx.api.renderOffer();
  assert.equal(boxes["#goffer"].hidden, true);
  ctx.S.invites = [ogsRematch];
  ctx.S.game = { ...finished, phase: "play" };
  ctx.api.renderOffer();
  assert.equal(boxes["#goffer"].hidden, true);
  ctx.S.game = finished;
  ctx.api.renderOffer();
  assert.equal(boxes["#goffer"].hidden, false);
  boxes["#goffx"].onclick();
  assert.equal(boxes["#goffer"].hidden, true);
  assert.equal(ctx.api.offersToMe().length, 1, "still offered on Home and Play");
});

test("#23: an IGS rematch (a request from the opponent) and a Fox one (rematch:<game>) pop up too", () => {
  const { ctx, boxes } = page();
  ctx.S.game = { server: "igs", id: 77, phase: "finished", me: "black", black: { name: "chris" }, white: { name: "kato" } };
  ctx.S.seeks.set("igs", [{ id: "kato", user: "kato", request: true, size: "19×19 · 10 min" }]);
  ctx.api.renderOffer();
  assert.match(boxes["#goffer"].innerHTML, /kato offers a rematch/);
  ctx.S.seeks.clear();
  ctx.S.game = { server: "fox", id: "r1", phase: "finished", me: "white", black: { name: "狐狸" }, white: { name: "chris" } };
  ctx.S.invites.push({ ev: "invite", server: "fox", from: "狐狸", challenge_id: "rematch:r1", rematch_of: "r1", direct: true, text: "Rematch: 19×19, same settings" });
  ctx.api.renderOffer();
  assert.match(boxes["#goffer"].innerHTML, /狐狸 offers a rematch/);
});

test("#24/#25: Home lists every offer with Accept and Decline; an IGS request's Decline is cancel_seek, an invitation's decline_invite", async () => {
  const { ctx, calls, reply } = page();
  ctx.S.invites.push(ogsRematch, { ev: "invite", server: "tygem", from: "aoeui1", challenge_id: "req:aoeui1", direct: true, text: "19×19 · 7k", _until: Date.now() + 14000 });
  ctx.S.seeks.set("igs", [{ id: "kato", user: "kato", request: true, size: "19×19" }, { id: "x", user: "x", player: true }]);
  ctx.S.seeks.set("tygem", [{ id: "req:aoeui1", user: "aoeui1", request: true }]);       // (also an invitation: listed once)
  const html = ctx.api.homeOffersHTML();
  assert.equal(ctx.S.homeOffers.length, 3);
  assert.match(html, /rival offers a rematch/);
  assert.match(html, /aoeui1 invites you to play/);
  assert.match(html, /1[34] s left to answer/);
  assert.match(html, /kato wants to play you/);
  assert.match(html, /<span class="pill">IGS<\/span>/);
  assert.equal((html.match(/data-oacc=/g) || []).length, 3);
  assert.equal((html.match(/data-odec=/g) || []).length, 3);
  const redraw = () => {};
  const igs = ctx.S.homeOffers.find((o: any) => o.server === "igs");
  void ctx.api.answerOffer(igs, false, redraw);
  assert.deepEqual(plain([calls.at(-1).label, calls.at(-1).op, calls.at(-1).args]), ["Declining", "cancel_seek", { server: "igs", challenge_id: "kato" }]);
  assert.equal(ctx.S.offerSt.get("igs|kato").st, "dec");
  await reply(true);
  assert.equal(ctx.S.offerSt.get("igs|kato").st, "decd");
  const tg = ctx.S.homeOffers.find((o: any) => o.server === "tygem");
  void ctx.api.answerOffer(tg, true, redraw);
  assert.deepEqual(plain([calls.at(-1).op, calls.at(-1).args]), ["accept_seek", { server: "tygem", challenge_id: "req:aoeui1", direct: true }]);
  // the offer ran out on the server meanwhile: it goes instead of offering a retry
  await reply(false, null, "That request has expired");
  assert.equal(ctx.S.offerSt.has("tygem|req:aoeui1"), false);
  assert.ok(!ctx.api.offersToMe().some((o: any) => o.server === "tygem"));
});

test("the hub hands open invitations to a page that connects later, quietly; answered, withdrawn or run-out ones aren't", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  (hub as any).adapters.set("ogs", { name: "ogs", overview: [], status: () => ({}), act: async () => ({ game_id: 1 }) });
  (hub as any).adapters.set("tygem", { name: "tygem", overview: [], status: () => ({}), act: async () => null });
  hub.modes = { ogs: "play", tygem: "play" };
  await hub.broadcast(ogsRematch);
  await hub.broadcast({ ev: "invite", server: "tygem", from: "aoeui1", challenge_id: "req:aoeui1", secs: 14, silent: true });
  await hub.broadcast({ ev: "invite", server: "ogs", from: "other", challenge_id: 600, text: "19x19" });
  const got = async () => { const sent: any[] = []; await hub.connect({ send: async (d: string) => { sent.push(JSON.parse(d)); }, close() {}, closed: false } as any);
                            return sent.filter((m) => m.ev === "invite"); };
  let inv = await got();
  assert.deepEqual(inv.map((m) => m.challenge_id), [555, "req:aoeui1", 600]);
  assert.ok(inv.every((m) => m.silent && m.replay));
  assert.ok(inv[1].secs <= 14 && inv[1].secs >= 13);
  assert.equal(inv[0].rematch_of, 81234567);
  // answered from a page; withdrawn on the server
  const c = { send: async () => {}, close() {}, closed: false } as any;
  await hub.handle(c, { id: 1, op: "accept_seek", server: "ogs", challenge_id: 555 });
  await hub.broadcast({ ev: "invite_gone", server: "ogs", challenge_id: 600 });
  inv = await got();
  assert.deepEqual(inv.map((m) => m.challenge_id), ["req:aoeui1"]);
  // its answer window over: gone too
  assert.deepEqual(hub.pendingInvites(Date.now() + 15000), []);
});
