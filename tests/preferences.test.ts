import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import {
  applyPreferences,
  defaultPreferences,
  loadPreferences,
  normalizePreferences,
  savePreferences,
  toSftpTransferPolicy,
} from "../apps/desktop/src/preferences.ts";
import { getTheme, getThemeTokens, resolveTerminalTheme, TERMINAL_THEMES, THEME_IDS } from "../apps/desktop/src/themes.ts";
import { resolveTerminalFontFamily, TERMINAL_FONTS } from "../apps/desktop/src/terminal-fonts.ts";

afterEach(() => {
  delete (globalThis as { document?: unknown }).document;
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

function createStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

function installDocument() {
  const properties = new Map<string, string>();
  (globalThis as { document?: unknown }).document = {
    documentElement: {
      dataset: {},
      style: {
        setProperty: (name: string, value: string) => properties.set(name, value),
      },
    },
  };
  return properties;
}

test("a fresh install uses the black workspace and terminal palette", () => {
  (globalThis as { localStorage?: unknown }).localStorage = createStorage();
  const properties = installDocument();
  const preferences = loadPreferences();
  applyPreferences(preferences);

  assert.equal(document.documentElement.dataset.theme, "black");
  assert.equal(properties.get("--bg-deep"), "#000000");
  assert.equal(resolveTerminalTheme("xsh-dark", preferences.theme, preferences.terminalTheme).background, "#000000");
});

test("migrates legacy v1 preferences with SFTP policy defaults", () => {
  (globalThis as { localStorage?: unknown }).localStorage = createStorage({
    "xsh.preferences.v1": JSON.stringify({ theme: "graphite", terminalFontSize: 16 }),
  });

  const loaded = loadPreferences();

  assert.equal(loaded.theme, "graphite");
  assert.equal(loaded.terminalFontSize, 16);
  assert.equal(loaded.globalSftpTransferConcurrency, 4);
  assert.equal(loaded.perHostSftpTransferConcurrency, 2);
  assert.equal(loaded.sftpUploadBandwidthLimitBps, 0);
  assert.equal(loaded.sftpDownloadBandwidthLimitBps, 0);
});

test("normalizes SFTP concurrency in global then per-host order", () => {
  const normalized = normalizePreferences({
    ...defaultPreferences,
    globalSftpTransferConcurrency: 1.4,
    perHostSftpTransferConcurrency: 31.8,
  });

  assert.equal(normalized.globalSftpTransferConcurrency, 1);
  assert.equal(normalized.perHostSftpTransferConcurrency, 1);

  const fallback = normalizePreferences({
    ...defaultPreferences,
    globalSftpTransferConcurrency: Number.NaN,
    perHostSftpTransferConcurrency: Number.POSITIVE_INFINITY,
  });
  assert.equal(fallback.globalSftpTransferConcurrency, 4);
  assert.equal(fallback.perHostSftpTransferConcurrency, 2);
});

test("upgrades the default UI font stack without replacing a custom font", () => {
  const storage = createStorage({
    "xsh.preferences.v1": JSON.stringify({ uiFontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif' }),
  });
  (globalThis as { localStorage?: unknown }).localStorage = storage;
  assert.equal(loadPreferences().uiFontFamily, defaultPreferences.uiFontFamily);
  storage.setItem("xsh.preferences.v1", JSON.stringify({ uiFontFamily: '"Custom UI", sans-serif' }));
  assert.equal(loadPreferences().uiFontFamily, '"Custom UI", sans-serif');
});

test("bundled display and terminal fonts have independent defaults, sizes and CSS properties", () => {
  (globalThis as { localStorage?: unknown }).localStorage = createStorage();
  const properties = installDocument();
  const defaults = loadPreferences();
  assert.equal(defaults.uiFontFamily, '"XSH Noto Sans SC", sans-serif');
  assert.equal(defaults.terminalFontFamily, '"XSH JetBrains Mono", "XSH Noto Sans SC", monospace');

  const chosen = {
    ...defaults, uiFontFamily: '"XSH Noto Serif SC", serif', uiFontSize: 15,
    terminalFontFamily: '"XSH Source Code Pro", "XSH Noto Sans SC", monospace', terminalFontSize: 19,
    useSessionTerminalFont: true,
  };
  savePreferences(chosen);
  assert.deepEqual(loadPreferences(), chosen);
  assert.equal(properties.get("--ui-font-family"), chosen.uiFontFamily);
  assert.equal(properties.get("--ui-font-size"), "15px");
  assert.equal(properties.get("--mono-font"), chosen.terminalFontFamily);
});

test("already saved system fonts and independent sizes survive an upgrade", () => {
  const stored = {
    terminalTheme: "xsh-dark",
    uiFontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Microsoft YaHei", sans-serif',
    terminalFontFamily: '"Cascadia Mono", "Cascadia Code", "SFMono-Regular", "SF Mono", Menlo, Consolas, "Courier New", monospace',
    uiFontSize: 15, terminalFontSize: 14,
  };
  (globalThis as { localStorage?: unknown }).localStorage = createStorage({
    "xsh.preferences.v1": JSON.stringify(stored),
  });
  assert.deepEqual(loadPreferences(), { ...defaultPreferences, ...stored });
});

test("the saved Monaco preset uses local Monaco with bundled Latin and Chinese fallbacks", () => {
  const legacy = '"Monaco", "SFMono-Regular", Menlo, Consolas, monospace';
  const meslo = '"XSH Meslo LG S", "XSH Noto Sans SC", monospace';
  const monaco = `"Monaco", ${meslo}`;
  const storage = createStorage();
  (globalThis as { localStorage?: unknown }).localStorage = storage;
  const properties = installDocument();

  assert.equal(TERMINAL_FONTS.find((font) => font.label === "Meslo LG S（内置）")?.value, meslo);
  assert.equal(TERMINAL_FONTS.find((font) => font.label === "Monaco")?.value, monaco);
  for (const terminalTheme of [undefined, "xsh-dark"]) {
    storage.setItem("xsh.preferences.v1", JSON.stringify({ terminalFontFamily: legacy, terminalTheme }));
    const loaded = loadPreferences();
    assert.equal(resolveTerminalFontFamily(loaded.terminalFontFamily), monaco);
    applyPreferences(loaded);
    assert.equal(properties.get("--mono-font"), monaco);
  }
  for (const family of [meslo, monaco, '"Monaco", Courier, monospace', "Menlo, Monaco, monospace"]) {
    assert.equal(resolveTerminalFontFamily(family), family);
  }
});

test("normalizes unlimited and bounded aggregate bandwidth values", () => {
  const normalized = normalizePreferences({
    ...defaultPreferences,
    sftpUploadBandwidthLimitBps: 1,
    sftpDownloadBandwidthLimitBps: 2 ** 40,
  });

  assert.equal(normalized.sftpUploadBandwidthLimitBps, 1024);
  assert.equal(normalized.sftpDownloadBandwidthLimitBps, 1024 ** 3);

  const unlimited = normalizePreferences({
    ...defaultPreferences,
    sftpUploadBandwidthLimitBps: -1,
    sftpDownloadBandwidthLimitBps: Number.NaN,
  });
  assert.equal(unlimited.sftpUploadBandwidthLimitBps, 0);
  assert.equal(unlimited.sftpDownloadBandwidthLimitBps, 0);
});

test("maps normalized byte values to the Rust SFTP policy contract", () => {
  const policy = toSftpTransferPolicy({
    ...defaultPreferences,
    globalSftpTransferConcurrency: 8,
    perHostSftpTransferConcurrency: 3,
    sftpUploadBandwidthLimitBps: 12_345_678,
    sftpDownloadBandwidthLimitBps: 87_654_321,
  });

  assert.deepEqual(policy, {
    globalConcurrency: 8,
    perHostConcurrency: 3,
    uploadLimitBytesPerSecond: 12_345_678,
    downloadLimitBytesPerSecond: 87_654_321,
  });
});

test("savePreferences returns and persists the normalized object", () => {
  const storage = createStorage();
  (globalThis as { localStorage?: unknown }).localStorage = storage;
  installDocument();

  const saved = savePreferences({
    ...defaultPreferences,
    globalSftpTransferConcurrency: 2.6,
    perHostSftpTransferConcurrency: 9,
    sftpUploadBandwidthLimitBps: 1,
  });

  assert.equal(saved.globalSftpTransferConcurrency, 3);
  assert.equal(saved.perHostSftpTransferConcurrency, 3);
  assert.equal(saved.sftpUploadBandwidthLimitBps, 1024);
  assert.deepEqual(JSON.parse(storage.getItem("xsh.preferences.v1") ?? "null"), saved);
});

test("all old and new theme IDs survive preference persistence", () => {
  for (const theme of THEME_IDS) {
    (globalThis as { localStorage?: unknown }).localStorage = createStorage({
      "xsh.preferences.v1": JSON.stringify({ theme, accent: "green", terminalFontSize: 16 }),
    });
    assert.equal(loadPreferences().theme, theme);
    assert.equal(loadPreferences().accent, "green");
  }
  (globalThis as { localStorage?: unknown }).localStorage = createStorage({
    "xsh.preferences.v1": JSON.stringify({ theme: "removed-theme", accent: "invalid" }),
  });
  assert.equal(loadPreferences().theme, defaultPreferences.theme);
  assert.equal(loadPreferences().accent, defaultPreferences.accent);
});

test("terminal color preferences survive reload and invalid values follow the app", () => {
  installDocument();
  (globalThis as { localStorage?: unknown }).localStorage = createStorage();
  for (const terminalTheme of ["xsh-dark", ...TERMINAL_THEMES.map((theme) => theme.value)] as const) {
    savePreferences({ ...defaultPreferences, theme: "ivory", terminalTheme });
    const loaded = loadPreferences();
    assert.equal(loaded.terminalTheme, terminalTheme);
    assert.equal(loaded.theme, "ivory");
  }
  localStorage.setItem("xsh.preferences.v1", JSON.stringify({ terminalTheme: "removed-color" }));
  assert.equal(loadPreferences().terminalTheme, "xsh-dark");
  localStorage.setItem("xsh.preferences.v1", JSON.stringify({ theme: "graphite" }));
  assert.equal(loadPreferences().terminalTheme, "xsh-dark");
});

test("saving explicit terminal fonts and weights does not trigger legacy migrations on reload", () => {
  installDocument();
  (globalThis as { localStorage?: unknown }).localStorage = createStorage();
  for (const terminalFontFamily of [
    '"Monaco", "SFMono-Regular", Menlo, Consolas, monospace',
    '"Custom Mono", Consolas, monospace',
  ]) {
    for (const [terminalFontWeight, terminalFontWeightBold] of [[300, 600], [400, 700], [700, 900]]) {
      savePreferences({ ...defaultPreferences, terminalFontFamily, terminalFontWeight, terminalFontWeightBold });
      const loaded = loadPreferences();
      assert.equal(loaded.terminalFontFamily, terminalFontFamily);
      assert.equal(loaded.terminalFontWeight, terminalFontWeight);
      assert.equal(loaded.terminalFontWeightBold, terminalFontWeightBold);
    }
  }
});

test("classic and extended themes apply the accent and preview colors to the workspace", () => {
  const properties = installDocument();
  for (const theme of ["nord", "forest", "sand", "ivory"] as const) {
    applyPreferences({ ...defaultPreferences, theme, accent: "purple" });
    assert.equal(document.documentElement.dataset.theme, theme);
    assert.equal(document.documentElement.dataset.palette, "extended");
    assert.equal(document.documentElement.dataset.scheme, getTheme(theme).scheme);
    for (const [property, value] of Object.entries(getThemeTokens(theme, "purple"))) assert.equal(properties.get(property), value);
  }
  applyPreferences({ ...defaultPreferences, theme: "graphite" });
  assert.equal(document.documentElement.dataset.palette, "classic");
  assert.equal(document.documentElement.dataset.scheme, "dark");
  for (const [property, value] of Object.entries(getThemeTokens("graphite"))) assert.equal(properties.get(property), value);
});

test("system appearance persists independently of the current OS colors", (context) => {
  const properties = installDocument();
  (globalThis as { localStorage?: unknown }).localStorage = createStorage();
  let light = true;
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true, value: () => ({ matches: light }),
  });
  context.after(() => Reflect.deleteProperty(globalThis, "matchMedia"));
  const saved = savePreferences({ ...defaultPreferences, theme: "system", accent: "purple" });
  assert.equal(loadPreferences().theme, "system");
  for (const expected of ["light", "midnight"] as const) {
    applyPreferences(saved);
    assert.equal(document.documentElement.dataset.theme, expected);
    assert.equal(properties.get("--accent"), getThemeTokens(expected, "purple")["--accent"]);
    assert.deepEqual(resolveTerminalTheme("xsh-dark", "system"), getTheme(expected).terminal);
    light = false;
  }
  applyPreferences({ ...saved, theme: "light" });
  assert.equal(document.documentElement.dataset.theme, "light");
});
