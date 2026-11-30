import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { mergeRestoredWorkspaces, packExtras } from "../apps/desktop/src/session-migration.ts";
import { defaultPreferences } from "../apps/desktop/src/preferences.ts";
import { createNamedWorkspace, loadNamedWorkspaces, saveNamedWorkspaces } from "../apps/desktop/src/workspace-state.ts";

function useStorage() {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "window", { value: { localStorage: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  } }, configurable: true });
}
afterEach(() => { Reflect.deleteProperty(globalThis, "window"); });

test("portable settings export only selected display preferences and named workspaces", () => {
  useStorage();
  assert.deepEqual(packExtras(defaultPreferences, false, false), {});
  const extras = packExtras(defaultPreferences, true, true);
  assert.deepEqual(extras.workspaces, []);
  assert.equal(extras.display?.theme, defaultPreferences.theme);
  assert.equal(extras.display?.terminalFontSize, defaultPreferences.terminalFontSize);
  assert.ok(extras.display && !("copyOnSelect" in extras.display));
  assert.ok(extras.display && !("globalSftpTransferConcurrency" in extras.display));
});

test("retrying a pending workspace restore preserves existing workspaces and adds a single copy", () => {
  useStorage();
  const layout = { tabs: [], activeTabId: null, secondaryTabId: null, paneLayout: "single" } as const;
  const existing = createNamedWorkspace("Ops", { ...layout, tabs: [] });
  const incoming = { ...existing, id: crypto.randomUUID() };
  saveNamedWorkspaces([existing]);
  mergeRestoredWorkspaces([incoming]);
  mergeRestoredWorkspaces([incoming]);
  const spaces = loadNamedWorkspaces();
  assert.equal(spaces.length, 2);
  assert.equal(spaces.find(w => w.id === existing.id)?.name, "Ops");
  assert.equal(spaces.find(w => w.id === incoming.id)?.name, "Ops（导入 2）");
});
