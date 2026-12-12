/** The Report button (while Gobana is in testing): the request it sends, the relay fallback, the page's switch. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import {
  buildPageReport, capLog, checkShot, legacyPayload, reportPage, reportStatus, sendPageReport,
  LOG_MAX, MARKER, OLD_RELAY_NOTE, PAYLOAD_MAX, REPORT_URL, REQUEST_MAX, SHOT_MAX, TESTING_REPORTS,
} from "../src/report";
import { Hub } from "../src/hub";
import { fakePlatform } from "./fake";

const ctx = { secrets: ["s3cretPW"], home: "/home/tester", user: "tester" };
const DIAG = `${MARKER}\n\n- Gobana: 9.9.9`;
const shot = (bytes: number) => "data:image/jpeg;base64," + Buffer.alloc(bytes, 7).toString("base64");
const base = { what: "The board froze\nafter my move", page: "game", info: "- Page: game", diagnostics: DIAG, log: "", version: "9.9.9", ctx };

test("the request: the relay's fields, marker, title from the first line", () => {
  const r = buildPageReport({ ...base, log: "a\nb" });
  assert.equal(r.source, "gobana");
  assert.equal(r.version, "9.9.9");
  assert.equal(r.title, "The board froze");
  assert.equal(r.page, "game");
  assert.ok(r.body.startsWith("### What happened\n\nThe board froze\nafter my move\n\n### Page\n\n- Page: game\n\n"));
  assert.ok(r.body.includes(MARKER));
  assert.equal(r.log, "a\nb");
  assert.equal(buildPageReport({ ...base, what: "it broke ".repeat(40) }).title.length, 100);
  // a body too long still ends with the diagnostics heading the relay requires
  const long = buildPageReport({ ...base, what: "why ".repeat(1000), info: "z ".repeat(1000), diagnostics: "q ".repeat(20000) + "\n" + MARKER });
  assert.ok(long.body.includes(MARKER) && [...long.body].length <= 30000);
});

test("the request: the log is redacted and cut to 1 MB, keeping the newest lines", () => {
  const r = buildPageReport({ ...base, what: "mail me at a.b@example.com", info: "- Server: KGS (user tester)",
    log: "login s3cretPW ok\nfrom 203.0.113.9\nme@example.org\n/home/tester/.gobana\npassword=hunter2\n@someone" });
  assert.ok(!r.log.includes("s3cretPW") && r.log.includes("<saved login>"));
  assert.ok(!r.log.includes("203.0.113.9") && r.log.includes("<ip>"));
  assert.ok(!r.log.includes("me@example.org") && !r.log.includes("/home/tester") && !r.log.includes("hunter2"));
  assert.ok(r.log.includes("@​someone"));
  assert.ok(!r.body.includes("a.b@example.com") && !r.body.includes("tester"));
  const big = Array.from({ length: 60000 }, (_, i) => `line ${i} ${"x".repeat(10)}`).join("\n");
  assert.ok(Buffer.byteLength(big) > LOG_MAX);
  const c = buildPageReport({ ...base, log: big }).log;
  assert.ok(Buffer.byteLength(c) <= LOG_MAX && Buffer.byteLength(c) > LOG_MAX - 100);
  assert.ok(c.endsWith(`line 59999 ${"x".repeat(10)}`));
  assert.ok(c.startsWith("line "));                       // whole lines
  assert.equal(capLog("short"), "short");
  assert.equal(capLog("aaaa\nbbbb\ncccc", 10), "bbbb\ncccc");
  assert.equal(capLog("x".repeat(20), 5), "xxxxx");          // one huge line keeps its end
});

test("the request: the screenshot is optional, checked, and the whole stays under 6 MB", () => {
  assert.equal(buildPageReport(base).screenshot, undefined);
  assert.equal(buildPageReport({ ...base, screenshot: null }).screenshot, undefined);
  const s = shot(200_000);
  assert.equal(buildPageReport({ ...base, screenshot: s }).screenshot, s);
  assert.equal(checkShot("data:text/html;base64,AAAA"), null);
  assert.equal(checkShot("data:image/jpeg;base64,<script>"), null);
  assert.equal(checkShot(shot(SHOT_MAX + 3)), null);         // over 3 MB decoded
  assert.equal(checkShot(shot(SHOT_MAX)), shot(SHOT_MAX));
  const full = buildPageReport({ ...base, screenshot: shot(SHOT_MAX), log: "é".repeat(LOG_MAX) });
  assert.ok(Buffer.byteLength(JSON.stringify(full)) <= REQUEST_MAX);
  assert.ok(full.screenshot && full.log.length > 0);
});

function relay(answers: Array<{ status: number; text: string }>) {
  const sent: any[] = [];
  const f = fakePlatform([(r) => (r.url === REPORT_URL ? (sent.push(JSON.parse(r.body!)), answers.shift()) : undefined)]);
  return { hub: new Hub(f.platform), sent, f };
}

test("send: the relay's answer and report number", async () => {
  const { hub, sent } = relay([{ status: 200, text: '{"ok":true,"id":42,"url":"https://github.com/x/reports/issues/42"}' }]);
  const r = buildPageReport({ ...base, screenshot: shot(1000), log: "l" });
  assert.deepEqual(await sendPageReport(hub, r), { ok: true, id: 42, url: "https://github.com/x/reports/issues/42" });
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), ["body", "log", "page", "screenshot", "source", "title", "version"]);
  // the old relay answers only a url: the number comes from it
  const old = relay([{ status: 200, text: '{"ok":true,"url":"https://github.com/x/reports/issues/7"}' }]);
  assert.deepEqual(await sendPageReport(old.hub, r), { ok: true, id: 7, url: "https://github.com/x/reports/issues/7" });
});

test("send: the old relay (413 report too large, or not a ConnorGo report) gets it once more without screenshot and log", async () => {
  const r = buildPageReport({ ...base, screenshot: shot(100_000), log: "x\n".repeat(50_000) });
  for (const first of [{ status: 413, text: '{"ok":false,"error":"report too large"}' },
                       { status: 400, text: '{"ok":false,"error":"not a ConnorGo report"}' }]) {
    const { hub, sent } = relay([first, { status: 200, text: '{"ok":true,"url":"https://github.com/x/reports/issues/9"}' }]);
    const out = await sendPageReport(hub, r);
    assert.deepEqual(out, { ok: true, id: 9, url: "https://github.com/x/reports/issues/9", note: OLD_RELAY_NOTE });
    assert.equal(sent.length, 2);
    assert.deepEqual(Object.keys(sent[1]).sort(), ["body", "source", "title", "version"]);
    assert.equal(sent[1].source, "connorgo");
    assert.ok(sent[1].body.includes(MARKER));
    assert.ok(Buffer.byteLength(legacyPayload(r)) <= PAYLOAD_MAX);
  }
  // only once: a second refusal is the answer
  const twice = relay([{ status: 413, text: '{"ok":false,"error":"report too large"}' }, { status: 413, text: '{"ok":false,"error":"report too large"}' }]);
  assert.deepEqual(await sendPageReport(twice.hub, r), { ok: false, error: "report too large" });
  assert.equal(twice.sent.length, 2);
});

test("send: refusals and failures come back with a reason", async () => {
  const r = buildPageReport(base);
  const limit = relay([{ status: 429, text: '{"ok":false,"error":"rate limited"}' }]);
  assert.deepEqual(await sendPageReport(limit.hub, r), { ok: false, error: "today's limit of reports is reached; try again tomorrow" });
  assert.equal(limit.sent.length, 1);
  const bad = relay([{ status: 400, text: '{"ok":false,"error":"the diagnostics section is missing"}' }]);
  assert.deepEqual(await sendPageReport(bad.hub, r), { ok: false, error: "the diagnostics section is missing" });
  const down = fakePlatform([(q) => { if (q.url === REPORT_URL) throw new Error("ECONNREFUSED"); return undefined; }]);
  const out = await sendPageReport(new Hub(down.platform), r);
  assert.equal(out.ok, false);
  assert.match((out as any).error, /couldn't reach the report service \(.*ECONNREFUSED/);
});

test("the page's endpoint: the page's log (its server's lines), redacted; sending needs a description", async () => {
  const { hub, sent, f } = relay([{ status: 200, text: '{"ok":true,"id":5,"url":"u"}' }]);
  f.files.set("logins/kgs.cred", "chrisuser\nsecretpass\n");
  f.platform.recentLog = async () => ["2026 INFO kgs: login chrisuser secretpass ok", "2026 INFO ogs: connected", "2026 INFO KGS Go Server: room joined"];
  assert.equal((await reportStatus(hub)).body.testing, TESTING_REPORTS);
  const p = (await reportPage(hub, { what: "", page: "play", info: "- Server: KGS", servers: ["kgs"] })).body as any;
  assert.equal(p.ok, true);
  assert.ok(p.body.includes(MARKER) && p.body.includes("### Page\n\n- Server: KGS"));
  assert.match(p.log, /lines about kgs \(2 of 3\)/);
  assert.ok(!p.log.includes("secretpass") && !p.log.includes("chrisuser"));
  assert.equal(sent.length, 0);                                     // a preview sends nothing
  assert.equal((await reportPage(hub, { what: "  ", send: true })).status, 400);
  const s = await reportPage(hub, { what: "it broke", page: "me", send: true, screenshot: shot(500) });
  assert.deepEqual(s.body, { ok: true, id: 5, url: "u" });
  assert.equal(sent[0].page, "me");
  assert.ok(sent[0].screenshot.startsWith("data:image/jpeg;base64,"));
  assert.match(sent[0].log, /^# App log \(3 lines\)/);              // Me: the whole app log
});

test("the page's endpoint: a game's page sends that game's connection log", async () => {
  const { hub } = relay([]);
  hub.adapters.set("playok", { status: () => ({ connected: true }), framesFor: (id: string) => (id === "t1" ? [{ iso: "2026-12-11T10:00:00Z", dir: "out", data: { move: "D4" } }] : null) } as any);
  const p = (await reportPage(hub, { what: "x", page: "game", servers: ["playok"], game_id: "t1" })).body as any;
  assert.match(p.log, /^# Connection log: playok game t1 \(1 frames/);
  assert.ok(p.log.includes('2026-12-11 10:00:00 → {"move":"D4"}'));
});

// ---------- the page: the switch shows Report or Log ----------
const PAGE = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "index.html"), "utf8");

function fn(name: string): string {
  const m = new RegExp(`^function ${name}\\(`, "m").exec(PAGE);
  assert.ok(m, `${name} is in the page`);
  const rest = PAGE.slice(m.index);
  let depth = 0;
  for (let i = rest.indexOf("{"); i < rest.length; i++) {
    if (rest[i] === "{") depth++;
    else if (rest[i] === "}" && --depth === 0) return rest.slice(0, i + 1) + "\n";
  }
  throw new Error(`no end for ${name}`);
}

test("the switch: Report buttons while on, the Log button exactly as before while off", () => {
  // as the page starts (and on a Gobana that doesn't know the switch): Log shows, the Report buttons are hidden
  assert.match(PAGE, /<button class="b" id="glog" style="margin-left:6px" title="Connection log[^"]*">Log<\/button>/);
  assert.match(PAGE, /<button class="b" id="grep" hidden [^>]*aria-label="Report a bug in Gobana"[^>]*><span aria-hidden="true">🐞<\/span> Bug<\/button>/);
  assert.match(PAGE, /<button class="b" id="hrep" hidden [^>]*aria-label="Report a bug in Gobana"[^>]*><span aria-hidden="true">🐞<\/span> Bug<\/button>/);
  assert.ok(/<header>[\s\S]*id="hrep"[\s\S]*<\/header>/.test(PAGE), "Report is in the top bar");
  assert.match(PAGE, /fetch\("\/api\/report\/status"[^\n]*setReportMode\(d&&d\.testing===true\)/);
  const els: Record<string, { hidden: boolean }> = { glog: { hidden: false }, grep: { hidden: true }, hrep: { hidden: true } };
  const sb: any = { $: (s: string) => els[s.slice(1)] ?? null };
  vm.createContext(sb);
  vm.runInContext("var REPORT_ON=false;\n" + fn("setReportMode") + "this.on=()=>REPORT_ON;", sb);
  sb.setReportMode(true);
  assert.deepEqual([els.glog.hidden, els.grep.hidden, els.hrep.hidden, sb.on()], [true, false, false, true]);
  sb.setReportMode(false);
  assert.deepEqual([els.glog.hidden, els.grep.hidden, els.hrep.hidden, sb.on()], [false, true, true, false]);
});

test("it reads as a bug report about Gobana, not reporting a player or a game (gobana-reports#14)", () => {
  // the card's button and the dialog say "bug", and the dialog says where it goes
  assert.ok(PAGE.includes('r.innerHTML=`<span aria-hidden="true">🐞</span> ${esc(tr("Report a bug"))}`; r.title=tr("Report a bug in Gobana");'));
  assert.ok(PAGE.includes('sheet("repdlg","Report a bug in Gobana",'));
  assert.ok(PAGE.includes("It goes to Gobana's developers, not to the server or the other player."));
  assert.ok(PAGE.includes('id="repsend">Send bug report</button>'));
  for (const s of ['tr("Report")', ">Report</button>", '"Report a problem with this screen', "Sent ✓ Report {0}", '"Report {0} sent ✓"', '"Report not sent: {0}"'])
    assert.ok(!PAGE.includes(s), `no bare "Report": ${s}`);
  // the player card's own links stay "Report on OGS" (reporting a player there), a different thing
  assert.ok(PAGE.includes('trT("Report on {0}",LABEL[k]||k)'));
  // and every language has the new words
  for (const lang of ["de", "fr", "ru", "pl", "pt-BR", "ja", "zh-Hans"]) {
    const t = JSON.parse(readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "i18n", `${lang}.json`), "utf8"));
    for (const k of ["Bug", "Report a bug", "Report a bug in Gobana", "Send bug report"]) assert.ok(t[k], `${lang}: ${k}`);
  }
});

test("the screenshot tool is bundled with the page (no CDN)", () => {
  const lib = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "html-to-image.js"), "utf8");
  assert.match(lib, /MIT License/);
  assert.match(lib, /htmlToImage/);
  assert.match(PAGE, /s\.src="\/static\/html-to-image\.js"/);
  assert.ok(!/<script[^>]+src="https?:/.test(PAGE));
});
