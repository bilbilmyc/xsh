import type { SavedSession, SessionGroup } from "./types";

export function groupPathLabel(group: SessionGroup, groups: SessionGroup[]): string {
  const names = [group.name];
  let parentId = group.parentId;
  const visited = new Set<string>([group.id]);
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = groups.find((candidate) => candidate.id === parentId);
    if (!parent) break;
    names.unshift(parent.name);
    parentId = parent.parentId;
  }
  return names.join(" / ");
}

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
