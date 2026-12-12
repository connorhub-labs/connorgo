/** gobana-reports#17: in a game on this device (Study → Reviews, "Local 9×9") the tabs above the board, their × and
 * + New did nothing; and the page's own errors never reached a bug report. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { Hub } from "../src/hub";
import { reportPage, pageErrorsArg } from "../src/report";
import { fakePlatform } from "./fake";

const PAGE = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "gobana", "static", "index.html"), "utf8");

test("a local game binds the review tabs, × and + New like any review", () => {
  assert.match(PAGE, /if\(rv&&rv\.local\)\{ rvLiveSub\(null\); renderLocalGame\(el,chips,rv\); rvBind\(null\); return; \}/);
});

test("the page keeps its last 20 uncaught errors and unhandled rejections, once each in a row", () => {
  const m = /var PAGE_ERRS=\[\];\r?\n[\s\S]*?function pageErr\(e\)\{[\s\S]*?\r?\n\}\r?\n/.exec(PAGE);
  assert.ok(m, "pageErr is in the page");
  const ctx: any = { location: { origin: "http://127.0.0.1:8765" } };
  vm.createContext(ctx);
  vm.runInContext(m[0] + "this.E=PAGE_ERRS; this.f=pageErr;", ctx);
  const err = { type: "error", message: "Uncaught", error: { message: "x is not defined", stack: "ReferenceError: x is not defined\n    at renderLocalGame (http://127.0.0.1:8765/:2900:5)" } };
  ctx.f(err); ctx.f(err);
  assert.equal(ctx.E.length, 1);
  assert.match(ctx.E[0], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d error: x is not defined @ ReferenceError: x is not defined \| at renderLocalGame \(\/:2900:5\)$/);
  ctx.f({ type: "error", message: "Script error.", error: null, filename: "", lineno: 0, colno: 0 });
  assert.match(ctx.E[1], /error: Script error\. @ :0:0$/);
  for (let i = 0; i < 30; i++) ctx.f({ type: "unhandledrejection", reason: i % 2 ? new Error("failed " + i) : "plain " + i });
  assert.equal(ctx.E.length, 20);
  assert.match(ctx.E[19], /unhandled rejection: failed 29 @ Error: failed 29/);
  assert.match(ctx.E[18], /unhandled rejection: plain 28$/);
  assert.ok(PAGE.includes(`window.addEventListener("error",pageErr); window.addEventListener("unhandledrejection",pageErr);`));
  assert.ok(PAGE.includes("page_errors:PAGE_ERRS.slice()"), "the report asks with them");
});

test("the report's log ends with the page errors, redacted", async () => {
  const f = fakePlatform([]);
  f.platform.recentLog = async () => ["2026 INFO ogs: connected"];
  const hub = new Hub(f.platform);
  const p = (await reportPage(hub, { what: "", page: "study", page_errors: ["2026-12-11 10:00:00 error: boom for chris@example.com @ at x (/:1:1)", 7, ""] })).body as any;
  assert.match(p.log, /# Page errors \(1\)\n2026-12-11 10:00:00 error: boom for \S+ @ at x \(\/:1:1\)$/);
  assert.ok(!p.log.includes("chris@example.com"));
  const none = (await reportPage(hub, { what: "", page: "me" })).body as any;
  assert.match(none.log, /# Page errors \(0\)\n\(none\)$/);
  assert.equal(pageErrorsArg(Array.from({ length: 30 }, (_, i) => `e${i}\nmore`)).length, 20);
  assert.equal(pageErrorsArg(["a\nb"])[0], "a b");
  assert.deepEqual(pageErrorsArg("nope"), []);
});
