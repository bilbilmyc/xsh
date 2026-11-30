import type { SavedSession } from "./types";

export function sessionEndpoint(session: SavedSession): string {
  if (session.kind === "wsl") {
    const profile = session.wsl;
    if (!profile) return "本机 WSL";
    return `WSL · ${profile.username ? profile.username + "@" : ""}${profile.distribution}`;
  }
  const desktop = session.remoteDesktop;
  if (session.kind === "remoteDesktop" && desktop?.transport === "direct") {
    return `${desktop.kind.toUpperCase()} · ${desktop.targetHost}:${desktop.targetPort ?? (desktop.kind === "vnc" ? 5900 : 3389)}`;
  }
  return `${session.username}@${session.host}:${session.port}`;
}
