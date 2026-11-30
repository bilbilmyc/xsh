import { defaultTerminalProfile, type AuthenticationMethod, type SavedSession, type SessionDraft, type SshConfigEntry } from "./types.ts";

export interface SshConfigImportRow {
  entry: SshConfigEntry;
  existing?: SavedSession;
  problem?: string;
}

function hasSecret(method: AuthenticationMethod | null): boolean {
  if (method?.type === "privateKey") return Boolean(method.passphraseRef);
  if (method?.type === "password" || method?.type === "keyboardInteractive") return Boolean(method.credentialRef);
  return false;
}

export function planSshConfigImport(entries: SshConfigEntry[], sessions: SavedSession[]): SshConfigImportRow[] {
  const aliases = new Map<string, SavedSession[]>();
  for (const session of sessions) {
    if (session.kind !== "ssh") continue;
    const alias = session.name.toLowerCase();
    const matches = aliases.get(alias);
    if (matches) matches.push(session);
    else aliases.set(alias, [session]);
  }
  return entries.map(entry => {
    const matches = aliases.get(entry.alias.toLowerCase()) ?? [];
    const existing = matches[0];
    const row = { entry, existing };
    if (entry.routeError) return { ...row, problem: entry.routeError };
    if (!existing) return row;
    if (matches.length > 1) return { ...row, problem: "有多个同名 SSH 会话，请先调整会话名称" };
    if (!existing.tags.includes("ssh-config")) return { ...row, problem: "已有同名手工会话，请先调整会话名称" };
    const targetChanged = existing.host !== entry.hostname || existing.port !== entry.port || existing.username !== entry.username;
    const auth = existing.authentication;
    const jump = existing.proxyJumpAuthentication;
    if ((hasSecret(auth) && (targetChanged || importedAuthentication(entry.identityFile, auth) !== auth)) ||
        (hasSecret(jump) && (existing.proxyJump !== entry.proxyJump || importedAuthentication(entry.configuredJumpIdentityFile, jump) !== jump))) {
      return { ...row, problem: "目标或密钥已变更，请在会话编辑中确认已保存的凭据" };
    }
    return row;
  });
}

function importedAuthentication(key: string | null, saved: AuthenticationMethod | null): AuthenticationMethod | null {
  if (!key || (saved?.type === "privateKey" && saved.privateKeyPath === key)) return saved;
  return { type: "privateKey", privateKeyPath: key, passphraseRef: null };
}

export function sshConfigDraft({ entry, existing }: SshConfigImportRow): SessionDraft {
  const sameRoute = entry.proxyJump && existing?.proxyJump === entry.proxyJump ? existing : undefined;
  return {
    kind: "ssh", name: entry.alias, host: entry.hostname, port: entry.port, username: entry.username,
    authentication: importedAuthentication(entry.identityFile, existing?.authentication ?? null)
      ?? { type: "agent", identityFingerprint: null },
    proxyJump: entry.proxyJump,
    proxyJumpUsername: sameRoute?.proxyJumpUsername ?? null,
    proxyJumpAuthentication: importedAuthentication(entry.configuredJumpIdentityFile, sameRoute?.proxyJumpAuthentication ?? null),
    groupId: existing?.groupId ?? null,
    terminal: existing?.terminal ?? defaultTerminalProfile(),
    initialDirectory: existing?.initialDirectory ?? null,
    startupCommand: existing?.startupCommand ?? null,
    keepaliveSeconds: existing?.keepaliveSeconds ?? 30,
    autoReconnect: existing?.autoReconnect ?? true,
    environment: existing ? existing.environment : "development",
    color: existing?.color ?? null,
    notes: existing?.notes ?? null,
    tags: Array.from(new Set([...(existing?.tags ?? []), "ssh-config"])),
    remoteDesktop: existing?.remoteDesktop ?? null,
    favorite: existing?.favorite ?? false,
    forwardProfiles: existing?.forwardProfiles ?? [],
  };
}
