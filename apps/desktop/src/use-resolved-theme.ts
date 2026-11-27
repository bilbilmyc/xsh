import { useSyncExternalStore } from "react";
import { resolveAppTheme, SYSTEM_LIGHT_QUERY, type ThemePreference } from "./themes";

function subscribeToSystemTheme(notify: () => void) {
  const query = window.matchMedia(SYSTEM_LIGHT_QUERY);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

const pinnedTheme = () => () => {};

export function useResolvedTheme(choice: ThemePreference) {
  return useSyncExternalStore(choice === "system" ? subscribeToSystemTheme : pinnedTheme, () => resolveAppTheme(choice));
}
