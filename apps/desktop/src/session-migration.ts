import type { AppPreferences } from "./preferences.ts";
import { loadNamedWorkspaces, saveNamedWorkspaces, type NamedWorkspace } from "./workspace-state.ts";
import type { SshAgentKey } from "./types.ts";

const displayFields = [
  "theme", "accent", "uiFontFamily", "uiFontSize", "terminalTheme", "terminalFontFamily",
  "terminalFontSize", "terminalLineHeight", "terminalFontWeight", "terminalFontWeightBold", "useSessionTerminalFont",
] as const;

export interface MigrationExtras {
  workspaces?: NamedWorkspace[];
  display?: Pick<AppPreferences, typeof displayFields[number]>;
}

export interface MigrationCheck {
  session: string;
  host: string;
  jump: boolean;
  kind: "file" | "certificate" | "agent" | "login" | "wsl";
  source: string;
  status: "readable" | "missingFile" | "agentUnavailable" | "available" | "missingIdentity" | "saved" | "interactive" | "routeConfig" | "wslInstalled" | "wslMissing" | "wslUnavailable";
}
export interface MigrationPreview {
  digest: string;
  groups: number;
  sessions: number;
  credentials: number;
  workspaces: number;
  hasDisplay: boolean;
  checks: MigrationCheck[];
  agentKeys: SshAgentKey[];
}

export interface MigrationPlan {
  requestId: string;
  digest: string;
  files: Record<string, string>;
  identities: Record<string, string>;
  restoreWorkspaces: boolean;
  restoreDisplay: boolean;
}

export function packExtras(preferences: AppPreferences, workspaces: boolean, display: boolean): MigrationExtras {
  const extras: MigrationExtras = {};
  if (workspaces) extras.workspaces = loadNamedWorkspaces();
  if (display) extras.display = Object.fromEntries(displayFields.map(field => [field, preferences[field]])) as MigrationExtras["display"];
  return extras;
}

export function mergeRestoredWorkspaces(imported: NamedWorkspace[]): void {
  const existing = loadNamedWorkspaces();
  const ids = new Set(existing.map(w => w.id));
  const names = new Set(existing.map(w => w.name.toLowerCase()));
  const additions = imported.filter(w => !ids.has(w.id));
  if (existing.length + additions.length > 24) throw new Error("命名工作区超过 24 个，请腾出位置后重试恢复。");
  for (const workspace of additions) {
    let name = workspace.name;
    for (let i = 2; names.has(name.toLowerCase()); i++) {
      const suffix = `（导入 ${i}）`;
      name = workspace.name.slice(0, 64 - suffix.length) + suffix;
    }
    names.add(name.toLowerCase());
    existing.push({ ...workspace, name });
  }
  if (additions.length) saveNamedWorkspaces(existing);
}
