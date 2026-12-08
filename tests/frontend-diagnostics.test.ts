import assert from "node:assert/strict";
import test from "node:test";
import {
  createReportState,
  MAX_MESSAGE_BYTES,
  MAX_REPORTED_MESSAGES,
  shouldReport,
} from "../apps/desktop/src/frontend-diagnostics.ts";

test("reports a new message once and remembers it", () => {
  const state = createReportState();
  assert.equal(shouldReport(state, "error", "终端渲染失败"), "error:终端渲染失败");
  assert.equal(shouldReport(state, "error", "终端渲染失败"), null);
});

test("the same text at a different level is a distinct report", () => {
  const state = createReportState();
  assert.ok(shouldReport(state, "warn", "某处失败"));
  assert.ok(shouldReport(state, "error", "某处失败"));
});

test("whitespace-only messages are ignored", () => {
  const state = createReportState();
  assert.equal(shouldReport(state, "error", "   \n\t "), null);
});

test("an error loop stops at the per-session cap", () => {
  const state = createReportState();
  for (let index = 0; index < MAX_REPORTED_MESSAGES; index += 1) {
    assert.ok(shouldReport(state, "error", `failure ${index}`), `report ${index}`);
  }
  assert.equal(shouldReport(state, "error", "one more"), null);
});

test("oversized payloads are dropped rather than truncated", () => {
  const state = createReportState();
  const message = "x".repeat(MAX_MESSAGE_BYTES + 1);
  assert.equal(shouldReport(state, "error", message), null);
  assert.equal(state.reported.size, 0);
});

test("the stack counts toward the size limit", () => {
  const state = createReportState();
  const message = "short message";
  const stack = "s".repeat(MAX_MESSAGE_BYTES);
  assert.equal(shouldReport(state, "error", message, stack), null);
});

test("a message within the limit is accepted with its stack", () => {
  const state = createReportState();
  const message = "TypeError: cannot read property";
  const stack = "    at render (App.tsx:1:1)";
  assert.ok(shouldReport(state, "error", message, stack));
});
