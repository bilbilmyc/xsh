export const DEFAULT_UI_FONT_FAMILY = '"XSH Noto Sans SC", sans-serif';
export const DEFAULT_TERMINAL_FONT_FAMILY = '"XSH JetBrains Mono", "XSH Noto Sans SC", monospace';
export const SYSTEM_TERMINAL_FONT_FAMILY = '"Cascadia Mono", "Cascadia Code", "SFMono-Regular", "SF Mono", Menlo, Consolas, "Courier New", monospace';
const MESLO_FONT_FAMILY = '"XSH Meslo LG S", "XSH Noto Sans SC", monospace';
const MONACO_FONT_FAMILY = `"Monaco", ${MESLO_FONT_FAMILY}`;
const LEGACY_MONACO_PRESET = '"Monaco", "SFMono-Regular", Menlo, Consolas, monospace';

export function resolveTerminalFontFamily(value: string): string {
  return value === LEGACY_MONACO_PRESET ? MONACO_FONT_FAMILY : value;
}

export const UI_FONTS = [
  { label: "思源黑体 · Noto Sans SC（内置）", value: DEFAULT_UI_FONT_FAMILY },
  { label: "思源宋体 · Noto Serif SC（内置）", value: '"XSH Noto Serif SC", serif' },
  { label: "系统界面字体", value: '-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Microsoft YaHei", sans-serif' },
  { label: "苹方 / PingFang SC", value: '"PingFang SC", -apple-system, sans-serif' },
  { label: "微软雅黑 / Microsoft YaHei", value: '"Microsoft YaHei", "Segoe UI", sans-serif' },
  { label: "Segoe UI", value: '"Segoe UI", Arial, sans-serif' },
] as const;

export const TERMINAL_FONTS = [
  { label: "JetBrains Mono（内置）", value: DEFAULT_TERMINAL_FONT_FAMILY },
  { label: "Source Code Pro（内置）", value: '"XSH Source Code Pro", "XSH Noto Sans SC", monospace' },
  { label: "Meslo LG S（内置）", value: MESLO_FONT_FAMILY },
  { label: "系统等宽字体", value: SYSTEM_TERMINAL_FONT_FAMILY },
  { label: "Cascadia Mono", value: '"Cascadia Mono", Consolas, monospace' },
  { label: "Cascadia Code", value: '"Cascadia Code", Consolas, monospace' },
  { label: "Consolas", value: 'Consolas, "Courier New", monospace' },
  { label: "JetBrains Mono（本机）", value: '"JetBrains Mono", Menlo, monospace' },
  { label: "Fira Code", value: '"Fira Code", Consolas, monospace' },
  { label: "Source Code Pro（本机）", value: '"Source Code Pro", Consolas, monospace' },
  { label: "IBM Plex Mono", value: '"IBM Plex Mono", Consolas, monospace' },
  { label: "Hack", value: 'Hack, Menlo, Consolas, monospace' },
  { label: "Inconsolata", value: 'Inconsolata, Consolas, monospace' },
  { label: "Ubuntu Mono", value: '"Ubuntu Mono", Consolas, monospace' },
  { label: "DejaVu Sans Mono", value: '"DejaVu Sans Mono", Consolas, monospace' },
  { label: "SF Mono", value: '"SFMono-Regular", Menlo, monospace' },
  { label: "Menlo", value: 'Menlo, Monaco, monospace' },
  { label: "Monaco", value: MONACO_FONT_FAMILY },
  { label: "Courier New", value: '"Courier New", Courier, monospace' },
] as const;

export const TERMINAL_FONT_WEIGHTS = [
  { value: 100, label: "极细 · Thin" },
  { value: 200, label: "纤细 · Extra Light" },
  { value: 300, label: "偏细 · Light" },
  { value: 400, label: "正常 · Regular" },
  { value: 500, label: "适中 · Medium" },
  { value: 600, label: "半粗 · Semi Bold" },
  { value: 700, label: "加粗 · Bold" },
  { value: 800, label: "特粗 · Extra Bold" },
  { value: 900, label: "极粗 · Black" },
] as const;
