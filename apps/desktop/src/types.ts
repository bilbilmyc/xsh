export type Uuid = string;

export interface SessionGroup {
  id: Uuid;
  parentId: Uuid | null;
  name: string;
  color: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export type AuthenticationMethod =
  | { type: "password"; credentialRef: string | null }
  | {
      type: "privateKey";
      privateKeyPath: string;
      certificatePath?: string | null;
      passphraseRef: string | null;
    }
  | { type: "keyboardInteractive"; credentialRef: string | null }
  | { type: "agent"; identityFingerprint: string | null };

export interface TerminalProfile {
  tmuxSession?: string | null;
  terminalType: string;
  encoding: string;
  scrollbackLines: number;
  fontFamily: string | null;
  fontSize: number;
  theme: string;
  triggers: TerminalTrigger[];
  keyMappings: TerminalKeyMapping[];
}

export type TerminalTriggerMatchMode = "keyword" | "regex";

export interface TerminalTrigger {
  id: Uuid;
  label: string;
  pattern: string;
  matchMode: TerminalTriggerMatchMode;
  caseSensitive: boolean;
  cooldownSeconds: number;
  enabled: boolean;
}

export interface TerminalKeyMapping {
  id: Uuid;
  shortcut: string;
  text: string;
  enabled: boolean;
}

export interface SshConfigPreview {
  sourcePath: string;
  exists: boolean;
  entries: SshConfigEntry[];
  warnings: string[];
}

export interface SshConfigEntry {
  alias: string;
  hostname: string;
  port: number;
  username: string;
  identityFile: string | null;
  identityFiles: string[];
  proxyJump: string | null;
  sourcePath: string;
  configuredJumpIdentityFile: string | null;
  proxyRoute: Array<{ host: string; port: number; username: string | null; identityFile: string | null }>;
  routeError: string | null;
}

export interface SshAgentKey {
  fingerprint: string;
  algorithm: string;
  comment: string;
  certificate: boolean;
  principals: string[];
  validBefore: string | null;
  selectionId: string;
}

export interface SshKeyDefaults {
  sshDirectory: string;
  defaultKeyPath: string | null;
}

export interface HostResources {
  load: [number, number, number];
  memoryTotalKib: number;
  memoryAvailableKib: number | null;
  rootDiskPercent: number | null;
}

export interface SavedSession {
  id: Uuid;
  kind: SessionKind;
  groupId: Uuid | null;
  name: string;
  host: string;
  port: number;
  username: string;
  proxyJump: string | null;
  proxyJumpUsername: string | null;
  proxyJumpAuthentication: AuthenticationMethod | null;
  authentication: AuthenticationMethod;
  terminal: TerminalProfile;
  initialDirectory: string | null;
  startupCommand: string | null;
  keepaliveSeconds: number;
  autoReconnect: boolean;
  environment: string | null;
  color: string | null;
  notes: string | null;
  tags: string[];
  favorite: boolean;
  forwardProfiles: ForwardProfile[];
  remoteDesktop: RemoteDesktopProfile | null;
  wsl?: WslProfile | null;
  ftp?: FtpProfile | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionDraft {
  kind: SessionKind;
  groupId: Uuid | null;
  name: string;
  host: string;
  port: number;
  username: string;
  proxyJump: string | null;
  proxyJumpUsername: string | null;
  proxyJumpAuthentication: AuthenticationMethod | null;
  authentication: AuthenticationMethod;
  terminal: TerminalProfile;
  initialDirectory: string | null;
  startupCommand: string | null;
  keepaliveSeconds: number;
  autoReconnect: boolean;
  environment: string | null;
  color: string | null;
  notes: string | null;
  tags: string[];
  favorite: boolean;
  forwardProfiles: ForwardProfile[];
  remoteDesktop: RemoteDesktopProfile | null;
  wsl?: WslProfile | null;
  ftp?: FtpProfile | null;
}

export interface SessionGroupDraft {
  parentId: Uuid | null;
  name: string;
  color: string | null;
  sortOrder: number;
}

export type ConnectionState =
  | "connecting"
  | "awaitingHostKey"
  | "authenticating"
  | "connected"
  | "disconnecting"
  | "disconnected"
  | "failed"
  | { reconnecting: { attempt: number } };

export type HostKeyRole = "target" | "proxyJump";

export interface HostKeyApproval {
  role: HostKeyRole;
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  publicKey: string;
}

export type SftpConnectResponse =
  | { status: "connected"; connectionId: Uuid }
  | { status: "hostKeyUnknown"; challenge: HostKeyApproval };

export interface SftpTransferPolicy {
  globalConcurrency: number;
  perHostConcurrency: number;
  uploadLimitBytesPerSecond: number;
  downloadLimitBytesPerSecond: number;
}

// Terminal output bytes no longer travel through this JSON event type: the
// backend sends them as raw binary over the IPC channel, so the webview
// receives an ArrayBuffer instead (see `TerminalEvent | ArrayBuffer`).
export interface AuthChallenge {
  challengeId: string;
  endpoint: string;
  name: string;
  instructions: string;
  prompts: Array<{ prompt: string; echo: boolean }>;
}

export type TerminalEvent =  | { type: "stateChanged"; payload: ConnectionState }
  | {
      type: "authChallenge";
      payload: AuthChallenge;
    }
  | {
      type: "hostKeyUnknown";
      payload: HostKeyApproval;
    }
  | {
      type: "hostKeyChanged";
      payload: {
        host: string;
        port: number;
        expectedFingerprint: string;
        presentedFingerprint: string;
      };
    }
  | { type: "exitStatus"; payload: number }
  | { type: "error"; payload: string };

/** Narrows the terminal IPC channel union without a blind cast; keeps the
 * `TerminalEvent | ArrayBuffer` contract honest if the union ever grows. */
export function isTerminalEvent(value: unknown): value is TerminalEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof (value as { type: unknown }).type === "string"
  );
}

export type RemoteFileType = "directory" | "file" | "symlink" | "other";

export interface RemoteEntry {
  name: string;
  path: string;
  fileType: RemoteFileType;
  size: number;
  modifiedAtUnix: number | null;
  permissions: number | null;
  owner: string | null;
  group: string | null;
}

export interface LocalSyncEntry {
  relativePath: string;
  absolutePath: string;
  isDirectory: boolean;
  size: number;
  modifiedAtUnix: number | null;
}


export type TransferStatus =
  | "queued"
  | "running"
  | "paused"
  | "cancelling"
  | "completed"
  | "cancelled"
  | "failed";

export type TransferWaitingReason =
  | "globalConcurrency"
  | "perHostConcurrency"
  | "queueOrder"
  | "userPaused";

export interface TransferEvent {
  transferId: Uuid;
  connectionId: Uuid;
  sessionId?: Uuid | null;
  batchId?: Uuid | null;
  endpoint: string;
  direction: "upload" | "download";
  localPath: string;
  remotePath: string;
  status: TransferStatus;
  transferredBytes: number;
  totalBytes: number | null;
  speedBytesPerSecond: number | null;
  error: string | null;
  submissionSequence: number;
  queuePosition: number | null;
  waitingReason: TransferWaitingReason | null;
  retryOf?: Uuid | null;
  retryCount?: number;
}

export interface TransferRuntimeSummary {
  occupiedSlots: number;
  globalLimit: number;
  running: number;
  queued: number;
  paused: number;
  cancelling: number;
  aggregateUploadBytesPerSecond: number;
  aggregateDownloadBytesPerSecond: number;
}

export interface TransferListSnapshot {
  transfers: TransferEvent[];
  summary: TransferRuntimeSummary;
}

export interface KnownHost {
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  publicKey: string;
  firstSeen: string;
  lastSeen: string;
}

export interface EndpointDiagnostic {
  host: string;
  port: number;
  addresses: string[];
  dnsError: string | null;
  tcpReachable: boolean | null;
  tcpError: string | null;
  issue: EndpointDiagnosticIssue | null;
  suggestion: string | null;
  elapsedMs: number;
}

export type EndpointDiagnosticIssue =
  | "dnsResolutionFailed"
  | "dnsNoAddresses"
  | "connectionTimedOut"
  | "connectionRefused"
  | "networkUnreachable"
  | "connectionReset"
  | "tcpConnectionFailed";

export interface ForwardInfo {
  forwardId: Uuid;
  kind: ForwardKind;
  bindHost: string;
  bindPort: number;
  targetHost: string | null;
  targetPort: number | null;
  profileId: Uuid | null;
}

export interface LocalPortDiagnostic {
  status: "available" | "occupied" | "unavailable";
  detail: string;
}

export interface ForwardHealth {
  forwardId: Uuid;
  status: "running" | "unknown" | "stopped";
  detail: string;
}

export type ForwardKind = "local" | "remote" | "dynamic";

export interface ForwardProfile {
  id: Uuid;
  name: string;
  group: string | null;
  kind: ForwardKind;
  bindHost: string;
  bindPort: number;
  targetHost: string | null;
  targetPort: number | null;
  autoStart: boolean;
}

export type RemoteDesktopKind = "vnc" | "rdp";

/** How the viewer reaches the desktop: straight to the address, or through
 * an encrypted SSH tunnel. */
export type RemoteDesktopTransport = "direct" | "sshTunnel";

/** What a session primarily connects to; remote-desktop sessions use the SSH
 * server only as the encrypted transport for a VNC/RDP tunnel. */
export type SessionKind = "ssh" | "remoteDesktop" | "wsl" | "sftp" | "ftp";

export interface WslProfile {
  distribution: string;
  username?: string | null;
}

export interface FtpProfile {
  passive: boolean;
  anonymous: boolean;
}

export const remoteDesktopDefaultPort = (kind: RemoteDesktopKind): number =>
  kind === "vnc" ? 5900 : 3389;

export interface RemoteDesktopProfile {
  kind: RemoteDesktopKind;
  transport: RemoteDesktopTransport;
  targetHost: string;
  targetPort: number | null;
  autoStart: boolean;
  launchViewer: boolean;
  viewerCommand: string | null;
  username: string | null;
  credentialRef: string | null;
  forwardProfileId: Uuid | null;
}

export interface RemoteDesktopWsBridge {
  port: number;
  token: string;
}

export interface RemoteDesktopViewerLaunch {
  command: string;
}

export interface RemoteDesktopLaunch {
  forward: ForwardInfo;
}

export type RdpInput =
  | { type: "ctrlAltDel" }
  | { type: "key"; scan: number; down: boolean; extended: boolean }
  | { type: "text"; text: string }
  | { type: "mouse"; flags: number; x: number; y: number }
  | { type: "resize"; width: number; height: number }
  | { type: "clipboard"; text: string };

export interface RdpCertificateChallenge {
  challengeId: string;
  host: string;
  port: number;
  subject: string;
  issuer: string;
  fingerprint: string;
  previousFingerprint: string;
  flags: number;
}

export type RdpEvent =
  | { type: "stateChanged"; payload: { state: string; message: string | null } }
  | { type: "certificate"; payload: RdpCertificateChallenge }
  | { type: "clipboard"; payload: { text: string } }
  | { type: "capabilities"; payload: { clipboard: boolean; resize: boolean; maxPixels: number } }
  | { type: "warning"; payload: { message: string } };

export interface SshDiagnosticReport {
  target: EndpointDiagnostic;
  proxyJump: EndpointDiagnostic | null;
  usesProxyJump: boolean;
  ready: boolean;
}

export interface BackupImportSummary {
  imported: number;
  overwritten: number;
}

export interface ImportSummary {
  groupsCreated: number;
  sessionsCreated: number;
  credentialsImported: number;
  credentialsOverwritten: number;
}

export const defaultTerminalProfile = (): TerminalProfile => ({
  terminalType: "xterm-256color",
  encoding: "utf-8",
  scrollbackLines: 10_000,
  fontFamily: null,
  fontSize: 14,
  theme: "xsh-dark",
  triggers: [],
  keyMappings: [],
});
