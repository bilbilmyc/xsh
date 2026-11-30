// One platform probe for the whole app; duplicated regexes drifted between
// files (navigator.platform only, vs platform + userAgent).
export function isMacOS(): boolean {
  return /mac|iphone|ipad/i.test(`${navigator.platform} ${navigator.userAgent}`);
}

export const IS_MACOS = isMacOS();

export function isWindows(): boolean {
  return /^win/i.test(navigator.platform) || /Windows NT/i.test(navigator.userAgent);
}
