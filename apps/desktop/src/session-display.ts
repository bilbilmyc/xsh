import type { SavedSession, SessionGroup } from "./types";

export function groupSubtreeIds(groupId: string, groups: SessionGroup[]): Set<string> {
  const children = new Map<string, string[]>();
  for (const group of groups) {
    if (!group.parentId) continue;
    const siblings = children.get(group.parentId) ?? [];
    siblings.push(group.id);
    children.set(group.parentId, siblings);
  }
  const ids = new Set([groupId]);
  for (const id of ids) {
    for (const child of children.get(id) ?? []) ids.add(child);
  }
  return ids;
}

export function groupPath(group: SessionGroup, groups: SessionGroup[]): SessionGroup[] {
  const path = [group];
  let parentId = group.parentId;
  const visited = new Set<string>([group.id]);
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = groups.find((candidate) => candidate.id === parentId);
    if (!parent) break;
    path.unshift(parent);
    parentId = parent.parentId;
  }
  return path;
}

export function groupPathLabel(group: SessionGroup, groups: SessionGroup[]): string {
  return groupPath(group, groups).map(item => item.name).join(" / ");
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
