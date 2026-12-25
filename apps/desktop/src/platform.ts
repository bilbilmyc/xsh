// One platform probe for the whole app; duplicated regexes drifted between
// files (navigator.platform only, vs platform + userAgent).
export function isMacOS(): boolean {
  return /mac|iphone|ipad/i.test(`${navigator.platform} ${navigator.userAgent}`);
}

export const IS_MACOS = isMacOS();

export function isWindows(): boolean {
  return /^win/i.test(navigator.platform) || /Windows NT/i.test(navigator.userAgent);
}

export function tabShortcutIndex(event: KeyboardEvent): number | null {
  if (!event.altKey || event.shiftKey || event.getModifierState("AltGraph")) return null;
  // Keep Option alone for typing on macOS; elsewhere accept both Alt and Ctrl+Alt.
  if (IS_MACOS ? !event.metaKey || event.ctrlKey : event.metaKey) return null;
  const digit = /^Digit([1-9])$/.exec(event.code)?.[1] ?? event.key;
  return /^[1-9]$/.test(digit) ? Number(digit) - 1 : null;
}
