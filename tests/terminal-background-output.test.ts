import assert from "node:assert/strict";
import test from "node:test";
import { BackgroundOutputScheduler } from "../apps/desktop/src/terminal-background-output.ts";

function fixture() {
  const turns: (() => void)[] = [];
  const scheduler = new BackgroundOutputScheduler(run => turns.push(run));
  const admissions: string[] = [];
  const pane = (name: string) => {
    const callbacks: (() => void)[] = [];
    const write = (parsed: () => void) => {
      admissions.push(name);
      callbacks.push(parsed);
    };
    return { write, callbacks };
  };
  function runTurns() {
    while (turns.length) turns.shift()!();
  }
  return { scheduler, admissions, pane, runTurns };
}

test("background panes share two parser slots and rotate behind waiting peers", () => {
  const { scheduler, admissions, pane, runTurns } = fixture();
  const a = pane("a"), b = pane("b"), c = pane("c");
  for (const p of [a, a, b, c]) scheduler.schedule(p.write);
  runTurns();
  assert.deepEqual(admissions, ["a", "b"]);
  scheduler.schedule(a.write);
  b.callbacks[0]();
  runTurns();
  assert.deepEqual(admissions, ["a", "b", "c"]);
  c.callbacks[0]();
  runTurns();
  assert.deepEqual(admissions, ["a", "b", "c"]);
  a.callbacks[0]();
  runTurns();
  assert.deepEqual(admissions, ["a", "b", "c", "a"]);
});

test("visibility changes retain parser credit and disposal ignores stale callbacks", () => {
  const { scheduler, admissions, pane, runTurns } = fixture();
  const a = pane("a"), b = pane("b"), c = pane("c");
  for (const p of [a, b, c]) scheduler.schedule(p.write);
  scheduler.cancel(c.write);
  runTurns();
  scheduler.cancel(a.write);
  scheduler.schedule(a.write);
  runTurns();
  assert.deepEqual(admissions, ["a", "b"]);
  scheduler.disposePane(a.write);
  scheduler.schedule(a.write);
  runTurns();
  assert.deepEqual(admissions, ["a", "b", "a"]);
  scheduler.schedule(c.write);
  a.callbacks[0]();
  runTurns();
  assert.deepEqual(admissions, ["a", "b", "a"]);
  a.callbacks[1]();
  runTurns();
  assert.deepEqual(admissions, ["a", "b", "a", "c"]);
});

test("typing reserves a slot even when a second admission was already posted", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { scheduler, admissions, pane, runTurns } = fixture();
  const a = pane("a"), b = pane("b"), c = pane("c");
  scheduler.schedule(a.write);
  runTurns();
  scheduler.schedule(b.write);
  scheduler.noteForegroundInput();
  runTurns();
  assert.deepEqual(admissions, ["a"]);
  a.callbacks[0]();
  runTurns();
  assert.deepEqual(admissions, ["a", "b"]);
  now += 25;
  scheduler.schedule(c.write);
  runTurns();
  assert.deepEqual(admissions, ["a", "b", "c"]);
});
