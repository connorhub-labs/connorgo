/** The page's invitation cards: a Tygem request (14 s to answer) shows at the top of Play with a countdown and
 *  Accept / Decline, whichever server Play is showing, and goes when it's answered or runs out. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const PAGE = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "connorgo", "static", "index.html"), "utf8");

/** One top-level function or const from the page, by name (up to its closing brace at the start of a line). */
function pagePiece(name: string): string {
  const m = new RegExp(`^(?:async )?(?:function ${name}\\(|const ${name}=)`, "m").exec(PAGE);
  assert.ok(m, `${name} is in the page`);
  const rest = PAGE.slice(m.index);
  return rest.slice(0, m[0].startsWith("const ") ? rest.indexOf("\n") + 1 : rest.search(/\n}\s*\n/) + 2);
}

/** A card container: its buttons come from the HTML it's given. */
function fakeBox() {
  const box: any = { _html: "", buttons: [] as any[] };
  Object.defineProperty(box, "innerHTML", {
    get: () => box._html,
    set: (v: string) => {
      box._html = v;
      box.buttons = [...v.matchAll(/<button class="b[^"]*" data-(inv|ign)="(\d+)">([^<]*)<\/button>/g)]
        .map((m) => ({ kind: m[1], dataset: { inv: m[2], ign: m[2] }, textContent: m[3], disabled: false, onclick: null as any }));
    },
  });
  box.querySelectorAll = (sel: string) => sel === "button" ? box.buttons
    : box.buttons.filter((b: any) => (sel === "[data-inv]" && b.kind === "inv") || (sel === "[data-ign]" && b.kind === "ign"));
  return box;
}

function page() {
  const boxes: Record<string, any> = { "#invites": fakeBox(), "#tinvites": fakeBox() };
  const calls: any[] = [];
  let answer: { resolve: (v: any) => void; reject: (e: Error) => void } | null = null;
  const ctx: any = {
    S: { srv: "fox", invites: [] }, LABEL: { tygem: "Tygem", fox: "Fox" }, SPEED_WORD: {},
    $: (sel: string) => boxes[sel] ?? null,
    esc: (s: unknown) => String(s), tr: (s: string) => s, partsText: (s: string) => s,
    trT: (k: string, ...v: unknown[]) => k.replace(/\{(\d+)\}/g, (_: string, i: string) => String(v[+i])),
    submit: (label: string, op: string, args: any, ok: string) => { calls.push({ label, op, args, ok }); return new Promise((resolve, reject) => { answer = { resolve, reject }; }); },
    openGame: () => {}, Date,
  };
  vm.createContext(ctx);
  vm.runInContext(["invLeft", "renderInvites", "inviteCards"].map(pagePiece).join("\n") + "\nthis.api={renderInvites};", ctx);
  return { ctx, boxes, calls, reply: (ok: boolean, v: any = null) => { const a = answer!; answer = null; if (ok) a.resolve(v); else a.reject(new Error("That request has expired")); } };
}

/** an object made in the page's context, as plain data (its prototypes are the context's) */
const plain = (x: unknown) => JSON.parse(JSON.stringify(x));

const tygemCard =(secs = 14) => ({ ev: "invite", server: "tygem", from: "aoeui1", challenge_id: "req:aoeui1", direct: true,
  text: "19×19 · 7k", secs, silent: true, accepted: "Accepted ✓ — their game settings come next", _until: Date.now() + secs * 1000 });

test("a Tygem request is a card at the top of Play (even with another server picked) with a countdown, Accept and Decline", async () => {
  const { ctx, boxes, calls, reply } = page();
  ctx.S.invites.push(tygemCard());
  ctx.api.renderInvites();
  const html = boxes["#tinvites"].innerHTML;
  assert.match(html, /aoeui1 invites you to play/);
  assert.match(html, /Tygem/, "names the server when Play shows another one");
  assert.match(html, /1[34] s left to answer/);
  assert.equal(boxes["#invites"].innerHTML, "", "not in the other server's own list");
  assert.notEqual(ctx.S.srv, "tygem", "Play shows another server, so the card must name its own");
  const [acc, dec] = boxes["#tinvites"].buttons;
  assert.deepEqual([acc.textContent, dec.textContent], ["Accept", "Decline"]);
  // Accept: "Sending…" and both buttons off while it goes; done: the card goes
  const p = acc.onclick();
  assert.deepEqual(plain(calls.at(-1)), { label: "Accepting the invitation", op: "accept_seek", args: { server: "tygem", challenge_id: "req:aoeui1", direct: true },
                                         ok: "Accepted ✓ — their game settings come next" });
  assert.equal(acc.textContent, "Sending…"); assert.equal(acc.disabled, true); assert.equal(dec.disabled, true);
  reply(true, { status: "accepted" }); await p;
  assert.equal(ctx.S.invites.length, 0); assert.equal(boxes["#tinvites"].innerHTML, "");
});

test("a Tygem host's game settings are a card in the same box: all the terms, its countdown, Accept / Decline to Tygem", async () => {
  const { ctx, boxes, calls, reply } = page();
  const terms = "19×19 · 10 min + 3×20s · friendly · you play Black · 4 handicap stones for you";
  ctx.S.invites.push({ ev: "invite", server: "tygem", from: "aoeui1", challenge_id: "set:aoeui1", direct: true, kind: "settings",
                       text: terms, secs: 120, silent: true, accepted: "Accepted ✓ — the game starts when Tygem opens it", _until: Date.now() + 120000 });
  ctx.api.renderInvites();
  const html = boxes["#tinvites"].innerHTML;
  assert.match(html, /aoeui1's game settings — accept to start the game/);
  assert.ok(html.includes(terms), "every term is on the card");
  assert.match(html, /Tygem/);
  assert.match(html, /1(19|20) s left to answer/);
  const [acc, dec] = boxes["#tinvites"].buttons;
  assert.deepEqual([acc.textContent, dec.textContent], ["Accept", "Decline"]);
  const p = acc.onclick();
  assert.deepEqual(plain([calls.at(-1).op, calls.at(-1).args, calls.at(-1).ok]),
    ["accept_seek", { server: "tygem", challenge_id: "set:aoeui1", direct: true }, "Accepted ✓ — the game starts when Tygem opens it"]);
  assert.equal(acc.textContent, "Sending…");
  reply(true, { status: "accepted" }); await p;
  assert.equal(ctx.S.invites.length, 0);
  // Decline goes to Tygem too
  ctx.S.invites.push({ ev: "invite", server: "tygem", from: "aoeui1", challenge_id: "set:aoeui1", kind: "settings", text: terms, _until: Date.now() + 120000 });
  ctx.api.renderInvites();
  void dec;
  boxes["#tinvites"].buttons[1].onclick();
  assert.deepEqual(plain([calls.at(-1).op, calls.at(-1).args]), ["decline_invite", { server: "tygem", challenge_id: "set:aoeui1" }]);
  reply(true); await new Promise((r) => setTimeout(r, 0));
  assert.equal(ctx.S.invites.length, 0);
});

test("Decline sends decline_invite and the card goes; an Accept that comes too late drops it; a run-out card goes", async () => {
  const { ctx, boxes, calls, reply } = page();
  ctx.S.invites.push(tygemCard());
  ctx.api.renderInvites();
  boxes["#tinvites"].buttons[1].onclick();
  assert.deepEqual(plain([calls.at(-1).op, calls.at(-1).args]), ["decline_invite", { server: "tygem", challenge_id: "req:aoeui1" }]);
  reply(true); await new Promise((r) => setTimeout(r, 0));
  assert.equal(ctx.S.invites.length, 0);
  // Accept fails because it ran out on the server: the card goes
  ctx.S.invites.push(tygemCard()); ctx.api.renderInvites();
  const acc = boxes["#tinvites"].buttons[0];
  const p = acc.onclick(); reply(false); await p;
  assert.equal(ctx.S.invites.length, 0);
  // 14 s later with no answer: gone at the next render
  const old = tygemCard(); old._until = Date.now() - 1; ctx.S.invites.push(old);
  ctx.api.renderInvites();
  assert.equal(ctx.S.invites.length, 0); assert.equal(boxes["#tinvites"].innerHTML, "");
});
