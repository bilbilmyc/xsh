import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow, type Window as TauriWindow } from "@tauri-apps/api/window";
import {
  Activity,
  ArrowDownUp,
  Ellipsis,
  FolderOpen,
  PanelLeftOpen,
  Settings2,
  Bot,
  BellRing,
  Columns2,
  Command,
  Copy,
  History,
  Lock,
  Rows2,
  Minus,
  Square,
  Plus,
  Search,
  X,
} from "lucide-react";
import { api } from "./api";
import { version } from "../package.json";
import { consumeUpdateResult } from "./update-result";
import { executeAiTerminalCommand, executionAiContext, mergeTerminalExecutions, type TerminalExecution } from "./terminal-execution";
import { directoryCommand } from "./directory-workspace";
import type { TransferFilter } from "./transfer-queue";
import { writeClipboardText } from "./clipboard";
import type { BatchCommandRun, BatchCommandTarget } from "./components/BatchCommandModal";
import { ContextMenu } from "./components/ContextMenu";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { MenuBar, type MenuBarMenu } from "./components/MenuBar";
import xshIcon from "./assets/xsh-icon.svg";
import { AppToolbar, type ToolbarGroup } from "./components/AppToolbar";
import { QuickConnect } from "./components/QuickConnect";
import { ConnectionRoute } from "./components/ConnectionRoute";
import { WelcomePanel } from "./components/WelcomePanel";
import { WorkspaceStatusBar } from "./components/WorkspaceStatusBar";
import { RightToolPanel, type SideTool } from "./components/RightToolPanel";
import { ModalFocusManager } from "./components/ModalFocusManager";
import type { AiContextRequest } from "./components/AiAssistantPanel";
import type { BeginnerGuideTopic } from "./components/BeginnerGuide";
import type { SettingsSection } from "./components/SettingsModal";
import { THEMES } from "./themes";
import { useResolvedTheme } from "./use-resolved-theme";
import type { QuickConnectAddress } from "./quick-connect";
import { recordRecentSession } from "./recent-sessions";
import { normalizeAiTerminalCommand, type AiMode } from "./ai-context";
import { AI_SETTINGS_CHANGED_EVENT } from "./ai-ui";
import { colorDialog, confirmDialog, isDialogOpen, promptDialog, DialogHost } from "./components/DialogHost";
import { GroupEditorModal } from "./components/GroupEditorModal";
import { QuickCommandBar } from "./components/QuickCommandBar";
import type { SessionBatchUpdates } from "./components/SessionBatchEditorModal";
import { mergeRestoredWorkspaces } from "./session-migration";
import { SessionSidebar, type SessionActivitySummary } from "./components/SessionSidebar";
import type { TerminalCommandRequest } from "./components/TerminalPane";
import { loadCommandLibrary, saveCommandLibrary, type CommandSnippet } from "./command-library";
import { loadCommandHistory, recordCommandHistory, saveCommandHistory, type CommandHistoryEntry } from "./command-history";
import { loadQuickCommandBar, saveQuickCommandBar, type QuickCommandItem } from "./quick-command-bar";
import { applyPreferences, loadPreferences, savePreferences, toSftpTransferPolicy, type AppPreferences } from "./preferences";
import { IS_MACOS, isWindows, tabShortcutIndex } from "./platform";
import { groupSubtreeIds, sessionEndpoint } from "./session-display";
import {
  type NamedWorkspace,
  type WorkspacePaneLayout,
  type WorkspaceSnapshot,
} from "./workspace-state";
import { planSshConfigImport, sshConfigDraft, type SshConfigImportRow } from "./ssh-config-import";
import { type ForwardProfile, type RemoteDesktopProfile, type SavedSession, type SessionDraft, type SessionGroup, type SessionGroupDraft, type SshDiagnosticReport } from "./types";
import "./App.css";
import "./workbench.css";

const SessionMigrationDialog = lazy(() => import("./components/SessionMigrationDialog").then(module => ({ default: module.SessionMigrationDialog })));
const WorkspacePalette = lazy(() => import("./components/WorkspacePalette").then(m => ({ default: m.WorkspacePalette })));
const HostResourcePanel = lazy(() => import("./components/HostResourcePanel").then(m => ({ default: m.HostResourcePanel })));
const TerminalPane = lazy(() =>
  import("./components/TerminalPane").then((module) => ({ default: module.TerminalPane })),
);
const RemoteDesktopPane = lazy(() =>
  import("./components/RemoteDesktopPane").then((module) => ({ default: module.RemoteDesktopPane })),
);
const SftpPanel = lazy(() =>
  import("./components/SftpPanel").then((module) => ({ default: module.SftpPanel })),
);
const AiAssistantPanel = lazy(() =>
  import("./components/AiAssistantPanel").then((module) => ({ default: module.AiAssistantPanel })),
);
// Infrequently used modals stay out of the initial bundle.
const SessionEditor = lazy(() =>
  import("./components/SessionEditor").then((module) => ({ default: module.SessionEditor })),
);
const RemoteDesktopModal = lazy(() =>
  import("./components/RemoteDesktopModal").then((module) => ({ default: module.RemoteDesktopModal })),
);
const CommandCenterModal = lazy(() =>
  import("./components/CommandCenterModal").then((module) => ({ default: module.CommandCenterModal })),
);
const PortForwardModal = lazy(() =>
  import("./components/PortForwardModal").then((module) => ({ default: module.PortForwardModal })),
);
const BatchCommandModal = lazy(() =>
  import("./components/BatchCommandModal").then((module) => ({ default: module.BatchCommandModal })),
);
const CommandHistoryModal = lazy(() =>
  import("./components/CommandHistoryModal").then((module) => ({ default: module.CommandHistoryModal })),
);
const AboutModal = lazy(() =>
  import("./components/AboutModal").then((module) => ({ default: module.AboutModal })),
);
const ConnectionManagerModal = lazy(() =>
  import("./components/ConnectionManagerModal").then((module) => ({ default: module.ConnectionManagerModal })),
);
const DiagnosticModal = lazy(() =>
  import("./components/DiagnosticModal").then((module) => ({ default: module.DiagnosticModal })),
);
const OnboardingModal = lazy(() =>
  import("./components/OnboardingModal").then((module) => ({ default: module.OnboardingModal })),
);
const BeginnerGuide = lazy(() =>
  import("./components/BeginnerGuide").then((module) => ({ default: module.BeginnerGuide })),
);
const SessionBatchEditorModal = lazy(() =>
  import("./components/SessionBatchEditorModal").then((module) => ({ default: module.SessionBatchEditorModal })),
);
const SettingsModal = lazy(() =>
  import("./components/SettingsModal").then((module) => ({ default: module.SettingsModal })),
);
const SshConfigModal = lazy(() =>
  import("./components/SshConfigModal").then((module) => ({ default: module.SshConfigModal })),
);
const TransferManagerModal = lazy(() =>
  import("./components/TransferManagerModal").then((module) => ({ default: module.TransferManagerModal })),
);
const WorkspaceManagerModal = lazy(() =>
  import("./components/WorkspaceManagerModal").then((module) => ({ default: module.WorkspaceManagerModal })),
);

interface TerminalPaneHostProps {
  tab: TerminalTab;
  preferences: AppPreferences;
  visible: boolean;
  focused: boolean;
  connectionEnabled: boolean;
  command: TerminalCommandRequest | null;
  onStateChange: (tabId: string, state: string) => void;
  onConnectionChange: (tabId: string, connectionId: string | null) => void;
  onFocus: (tabId: string) => void;
  onCommandResult: (result: { id: string; ok: boolean; error?: string; batchRunId?: string; targetTabId?: string }) => void;
  onTrigger: (tabId: string, event: { triggerId: string; label: string; matchedText: string }) => void;
  onEditSession: (session: SavedSession) => void;
  onDiagnose: (session: SavedSession) => void;
  onAiRequest: (tabId: string, mode: AiMode, text: string, source?: "selection" | "recent-output" | "execution") => void;
  initialExecutions?: readonly TerminalExecution[];
  onExecutionsChange: (tabId: string, records: readonly TerminalExecution[]) => void;
  onDirectoryChange: (tabId: string, connectionId: string | null, directory: string | null) => void;
}

const TerminalPaneHost = memo(function TerminalPaneHost({
  tab,
  preferences,
  visible,
  focused,
  connectionEnabled,
  command,
  onStateChange,
  onConnectionChange,
  onFocus,
  onCommandResult,
  onTrigger,
  onEditSession,
  onDiagnose,
  onAiRequest,
  initialExecutions,
  onExecutionsChange,
  onDirectoryChange,
}: TerminalPaneHostProps) {
  const handleStateChange = useCallback((state: string) => onStateChange(tab.id, state), [onStateChange, tab.id]);
  const handleConnectionChange = useCallback((connectionId: string | null) => onConnectionChange(tab.id, connectionId), [onConnectionChange, tab.id]);
  const handleFocus = useCallback(() => onFocus(tab.id), [onFocus, tab.id]);
  const handleAiRequest = useCallback((mode: AiMode, text: string, source?: "selection" | "recent-output" | "execution") => onAiRequest(tab.id, mode, text, source), [onAiRequest, tab.id]);
  const handleExecutionsChange = useCallback((records: readonly TerminalExecution[]) => onExecutionsChange(tab.id, records), [onExecutionsChange, tab.id]);
  const handleDirectoryChange = useCallback((connectionId: string | null, directory: string | null) => onDirectoryChange(tab.id, connectionId, directory), [onDirectoryChange, tab.id]);
  const handleTrigger = useCallback(
    (event: { triggerId: string; label: string; matchedText: string }) => onTrigger(tab.id, event),
    [onTrigger, tab.id],
  );

  return (
    <TerminalPane
      session={tab.session}
      preferences={preferences}
      visible={visible}
      focused={focused}
      connectionEnabled={connectionEnabled}
      command={command}
      onStateChange={handleStateChange}
      onConnectionChange={handleConnectionChange}
      onFocus={handleFocus}
      onCommandResult={onCommandResult}
      onTrigger={handleTrigger}
      onEditSession={onEditSession}
      onDiagnose={onDiagnose}
      onAiRequest={handleAiRequest}
      initialExecutions={initialExecutions}
      onExecutionsChange={handleExecutionsChange}
      onDirectoryChange={handleDirectoryChange}
    />
  );
});

const RemoteDesktopPaneHost = memo(function RemoteDesktopPaneHost({
  tab,
  visible,
  focused,
  connectionEnabled,
  onStateChange,
  onConnectionChange,
  onFocus,
  onEditSession,
}: Omit<TerminalPaneHostProps, "preferences" | "command" | "onCommandResult" | "onTrigger" | "onDiagnose" | "onAiRequest" | "onExecutionsChange" | "initialExecutions" | "onDirectoryChange">) {
  const handleStateChange = useCallback((state: string) => onStateChange(tab.id, state), [onStateChange, tab.id]);
  const handleConnectionChange = useCallback((connectionId: string | null) => onConnectionChange(tab.id, connectionId), [onConnectionChange, tab.id]);
  const handleFocus = useCallback(() => onFocus(tab.id), [onFocus, tab.id]);
  const handleEditSession = useCallback((session: SavedSession) => onEditSession(session), [onEditSession]);

  return (
    <RemoteDesktopPane
      session={tab.session}
      visible={visible}
      focused={focused}
      connectionEnabled={connectionEnabled}
      onStateChange={handleStateChange}
      onConnectionChange={handleConnectionChange}
      onFocus={handleFocus}
      onEditSession={handleEditSession}
    />
  );
});

// Integrated VSCode-style window controls for the undecorated window.
// macOS keeps its native traffic lights, so nothing renders there; in a plain
// browser preview getCurrentWindow() throws and the buttons stay inert.
function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  const winRef = useRef<TauriWindow | null>(null);

  useEffect(() => {
    if (IS_MACOS) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let win: TauriWindow;
    try {
      win = getCurrentWindow();
    } catch {
      return;
    }
    winRef.current = win;
    const sync = () => {
      void win.isMaximized()
        .then((value) => {
          if (!disposed) setMaximized(value);
        })
        .catch(() => undefined);
    };
    sync();
    void win.onResized(sync)
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  if (IS_MACOS) return null;
  const run = (op: (win: TauriWindow) => Promise<unknown>) => () => {
    const win = winRef.current;
    if (win) void op(win).catch(() => undefined);
  };

  return (
    <div className="window-controls" role="group" aria-label="窗口控制">
      <button type="button" className="window-control" onClick={run((win) => win.minimize())} data-tooltip="最小化" aria-label="最小化">
        <Minus size={15} strokeWidth={1.6} />
      </button>
      <button type="button" className="window-control" onClick={run((win) => win.toggleMaximize())} data-tooltip={maximized ? "向下还原" : "最大化"} aria-label={maximized ? "向下还原" : "最大化"}>
        {maximized ? <Copy size={12} strokeWidth={1.8} /> : <Square size={12} strokeWidth={1.8} />}
      </button>
      <button type="button" className="window-control close tooltip-edge-right" onClick={run((win) => win.close())} data-tooltip="关闭" aria-label="关闭">
        <X size={16} strokeWidth={1.6} />
      </button>
    </div>
  );
}

type SessionEditorState =
  | { session: SavedSession }
  | { mode: SavedSession["kind"]; initialGroupId?: string; initialAddress?: QuickConnectAddress };

type GroupEditorState =
  | { mode: "create"; parentId: string | null }
  | { mode: "rename"; group: SessionGroup };

type PaneLayout = WorkspacePaneLayout;

const PANE_LAYOUT_STORAGE_KEY = "xsh.pane-layout.v1";
const SPLIT_RATIO_STORAGE_KEY = "xsh.split-ratio.v1";
const SIDEBAR_VISIBLE_STORAGE_KEY = "xsh.sidebar-visible.v1";
const ONBOARDING_DISMISSED_STORAGE_KEY = "xsh.onboarding-dismissed.v1";
const MIN_SPLIT_RATIO = 15;
const MAX_SPLIT_RATIO = 85;
const MAX_CONCURRENT_CONNECTIONS = 6;

function loadSplitRatio(): number {
  const saved = window.localStorage.getItem(SPLIT_RATIO_STORAGE_KEY);
  const value = saved?.trim() ? Number(saved) : 50;
  return Number.isFinite(value) ? Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, value)) : 50;
}

function loadSidebarVisible(): boolean {
  return window.localStorage.getItem(SIDEBAR_VISIBLE_STORAGE_KEY) !== "false";
}

function loadOnboardingDismissed(): boolean {
  return window.localStorage.getItem(ONBOARDING_DISMISSED_STORAGE_KEY) === "true";
}

function loadPaneLayout(): PaneLayout {
  const value = window.localStorage.getItem(PANE_LAYOUT_STORAGE_KEY);
  return value === "vertical" || value === "horizontal" ? value : "single";
}

interface TerminalTab {
  id: string;
  session: SavedSession;
  state: string;
  connectionVersion: number;
  locked: boolean;
  color: string | null;
  alert?: { label: string; count: number; at: number };
}

const TAB_LABELS_STORAGE_KEY = "xsh.tab-labels.v1";

function loadTabLabels(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(TAB_LABELS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  } catch {
    return {};
  }
}

function saveTabLabels(labels: Record<string, string>) {
  window.localStorage.setItem(TAB_LABELS_STORAGE_KEY, JSON.stringify(labels));
}

function connectionStateLabel(state: string): string {
  switch (state) {
    case "connected": return "已连接";
    case "queued": return "等待连接资源";
    case "connecting": return "连接中";
    case "reconnecting": return "重连中";
    case "waiting-network": return "等待网络";
    case "authenticating": return "认证中";
    case "awaitingHostKey": return "等待密钥确认";
    case "disconnecting": return "断开中";
    case "disconnected": return "已断开";
    case "failed": return "连接失败";
    default: return state || "未知状态";
  }
}

function isConnectionInFlight(state: string): boolean {
  return state === "connecting" || state === "reconnecting" || state === "authenticating" || state === "awaitingHostKey";
}

function normalizeTabColor(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return /^#[0-9a-f]{6}$/i.test(trimmed) ? trimmed.toLowerCase() : null;
}

function showLocalTriggerNotification(title: string, body: string) {
  if (!("Notification" in window)) return;
  const deliver = () => {
    if (Notification.permission === "granted") new Notification(title, { body, silent: false });
  };
  if (Notification.permission === "default") {
    void Notification.requestPermission().then(() => deliver()).catch(() => undefined);
  } else {
    deliver();
  }
}

type TerminalShellCommand =
  | "copy"
  | "copyAll"
  | "paste"
  | "find"
  | "clear"
  | "saveLog"
  | "reconnect"
  | "resetFont"
  | "aiExplain"
  | "aiDiagnose"
  | "aiRecentExplain"
  | "aiRecentDiagnose"
  | "aiComplete"
  | "aiSelection"
  | "aiRecentOutput";

/** Sends a chrome command (menu bar / toolbar) to the focused terminal pane. */
function runTerminalAction(kind: TerminalShellCommand, mode?: AiMode) {
  window.dispatchEvent(new CustomEvent("xsh:terminal-action", { detail: { kind, mode } }));
}

function App() {
  const [groups, setGroups] = useState<SessionGroup[]>([]);
  const [sessions, setSessions] = useState<SavedSession[]>([]);
  const [tabs, setTabs] = useState<TerminalTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [sessionEditor, setSessionEditor] = useState<SessionEditorState | null>(null);
  const openNewSessionEditor = (mode: SavedSession["kind"], initialGroupId?: string) => {
    setSessionEditor({ mode, initialGroupId });
  };
  const openSshSessionEditor = () => openNewSessionEditor("ssh");
  const openRemoteDesktopEditor = () => openNewSessionEditor("remoteDesktop");
  const [groupEditor, setGroupEditor] = useState<GroupEditorState | null>(null);
  const [preferences, setPreferences] = useState<AppPreferences>(() => loadPreferences());
  const effectiveTheme = useResolvedTheme(preferences.theme);
  const terminalPreferences = useMemo(() => preferences.theme === effectiveTheme
    ? preferences : { ...preferences, theme: effectiveTheme }, [preferences, effectiveTheme]);
  useEffect(() => {
    if (preferences.theme === "system") applyPreferences(preferences, effectiveTheme);
  }, [preferences, effectiveTheme]);
  const [sideTool, setSideTool] = useState<SideTool | null>(null);
  const [fileWorkspaceExpanded, setFileWorkspaceExpanded] = useState(false);
  const [remoteLocationRequest, setRemoteLocationRequest] = useState<{ id: string; sessionId: string; path: string } | null>(null);
  const sftpVisible = sideTool === "files";
  const aiVisible = sideTool === "ai";
  const setSftpVisible = (value: boolean | ((previous: boolean) => boolean)) => setSideTool((current) => {
    const next = typeof value === "function" ? value(current === "files") : value;
    return next ? "files" : current === "files" ? null : current;
  });
  const [aiContextRequest, setAiContextRequest] = useState<AiContextRequest | null>(null);
  const [terminalDirectories, setTerminalDirectories] = useState<Record<string, { connectionId: string; path: string }>>({});
  const terminalDirectoriesRef = useRef(terminalDirectories);
  terminalDirectoriesRef.current = terminalDirectories;
  useEffect(() => {
    const clearPendingContext = () => setAiContextRequest(null);
    window.addEventListener(AI_SETTINGS_CHANGED_EVENT, clearPendingContext);
    return () => window.removeEventListener(AI_SETTINGS_CHANGED_EVENT, clearPendingContext);
  }, []);
  useEffect(() => {
    setAiContextRequest((current) => current && !tabs.some((tab) => tab.id === current.tabId) ? null : current);
  }, [tabs]);
  const [aiPanelMounted, setAiPanelMounted] = useState(false);
  const aiRequestCounter = useRef(0);
  useEffect(() => { if (aiVisible) setAiPanelMounted(true); }, [aiVisible]);
  const [transferManagerVisible, setTransferManagerVisible] = useState(false);
  const [transferManagerFilter, setTransferManagerFilter] = useState<TransferFilter>("all");
  const openTransferManager = (filter: TransferFilter = "all") => {
    setTransferManagerFilter(filter);
    setTransferManagerVisible(true);
  };
  const [portForwardVisible, setPortForwardVisible] = useState(false);
  const [remoteDesktopVisible, setRemoteDesktopVisible] = useState(false);
  const [connectionIds, setConnectionIds] = useState<Record<string, string | null>>({});
  const [terminalExecutions, setTerminalExecutions] = useState<Record<string, readonly TerminalExecution[]>>({});
  useEffect(() => {
    setTerminalExecutions((previous) => {
      const retained = Object.entries(previous).filter(([tabId]) => tabs.some((tab) => tab.id === tabId));
      return retained.length === Object.keys(previous).length ? previous : Object.fromEntries(retained);
    });
  }, [tabs]);
  const connectionIdsRef = useRef(connectionIds);
  connectionIdsRef.current = connectionIds;
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] = useState<SettingsSection>("appearance");
  const [guideVisible, setGuideVisible] = useState(false);
  const [guideTopic, setGuideTopic] = useState<BeginnerGuideTopic>("connect");
  const [quickCommandsManageRequested, setQuickCommandsManageRequested] = useState(0);
  const openSettings = (section: SettingsSection = "appearance") => { setSettingsInitialSection(section); setSettingsVisible(true); };
  const openUpdateSettings = () => {
    openSettings("updates");
    void import("./app-updates").then(({ checkForUpdates }) => checkForUpdates());
  };
  const openGuide = (topic: BeginnerGuideTopic = "connect") => { setGuideTopic(topic); setGuideVisible(true); };
  const [sshConfigVisible, setSshConfigVisible] = useState(false);
  const [paletteVisible, setPaletteVisible] = useState(false);
  const [commandCenterVisible, setCommandCenterVisible] = useState(false);
  const [batchCommandVisible, setBatchCommandVisible] = useState(false);
  const [batchCommandRun, setBatchCommandRun] = useState<BatchCommandRun | null>(null);
  const [commands, setCommands] = useState<CommandSnippet[]>(() => loadCommandLibrary());
  const [commandHistory, setCommandHistory] = useState<CommandHistoryEntry[]>(() => loadCommandHistory());
  useEffect(() => {
    const refresh = () => setCommandHistory(loadCommandHistory());
    window.addEventListener("xsh:command-history-changed", refresh);
    return () => window.removeEventListener("xsh:command-history-changed", refresh);
  }, []);
  const [historyVisible, setHistoryVisible] = useState(false);
  const [quickCommands, setQuickCommands] = useState<Array<QuickCommandItem | null>>(() => loadQuickCommandBar());
  const [pendingTerminalCommands, setPendingTerminalCommands] = useState<Record<string, TerminalCommandRequest>>({});
  const [paneLayout, setPaneLayout] = useState<PaneLayout>(() => loadPaneLayout());
  const [splitRatio, setSplitRatio] = useState(() => loadSplitRatio());
  const [secondaryTabId, setSecondaryTabId] = useState<string | null>(null);
  const [sidebarVisible, setSidebarVisible] = useState(() => loadSidebarVisible());
  const [onboardingVisible, setOnboardingVisible] = useState(false);
  const [aboutVisible, setAboutVisible] = useState(false);
  const [broadcastEnabled, setBroadcastEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    const result = consumeUpdateResult(localStorage, version);
    if (result) setToast(result);
  }, []);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), toast.length > 40 ? 12000 : 6000);
    return () => window.clearTimeout(timer);
  }, [toast]);
  const [diagnosticSession, setDiagnosticSession] = useState<SavedSession | null>(null);
  const [diagnosticReport, setDiagnosticReport] = useState<SshDiagnosticReport | null>(null);
  const [diagnosticLoading, setDiagnosticLoading] = useState(false);
  const [diagnosticError, setDiagnosticError] = useState<string | null>(null);
  const [tabContextMenu, setTabContextMenu] = useState<{ x: number; y: number; tabId: string } | null>(null);
  const [draggedTabId, setDraggedTabId] = useState<string | null>(null);
  const [tabLabels, setTabLabels] = useState<Record<string, string>>(() => loadTabLabels());
  const [workspaceManagerVisible, setWorkspaceManagerVisible] = useState(false);
  const [sessionFileDialog, setSessionFileDialog] = useState<{ mode: "export" | "import"; path: string } | null>(null);
  const [sessionFileBusy, setSessionFileBusy] = useState(false);
  const [connectionManagerVisible, setConnectionManagerVisible] = useState(false);
  const [batchEditorSessions, setBatchEditorSessions] = useState<SavedSession[]>([]);
  const [workspaceOpening, setWorkspaceOpening] = useState<{
    name: string;
    sessionIds: string[];
    reused: number;
    omitted: number;
  } | null>(null);

  useEffect(() => {
    let disposed = false;
    void api.configureSftpTransfers(toSftpTransferPolicy(preferences)).catch((caught) => {
      if (!disposed) setToast(`应用 SFTP 传输设置失败：${String(caught)}`);
    });
    return () => {
      disposed = true;
    };
  }, []);
  const terminalStageRef = useRef<HTMLDivElement>(null);
  const activeTabButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeTabButton.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeTabId]);
  const splitDividerRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<TerminalTab[]>([]);
  const pendingSessionOpenRef = useRef(new Map<string, TerminalTab>());
  const activeTabIdRef = useRef<string | null>(null);
  const secondaryTabIdRef = useRef<string | null>(null);
  const paneLayoutRef = useRef<PaneLayout>(paneLayout);
  tabsRef.current = tabs;
  activeTabIdRef.current = activeTabId;
  secondaryTabIdRef.current = secondaryTabId;
  paneLayoutRef.current = paneLayout;


  const initialConnectionState = (currentTabs: TerminalTab[]) =>
    currentTabs.filter((tab) => isConnectionInFlight(tab.state)).length < MAX_CONCURRENT_CONNECTIONS
      ? "connecting"
      : "queued";

  const refresh = useCallback(async () => {
    const [nextGroups, nextSessions] = await Promise.all([
      api.listGroups(),
      api.listSessions(),
    ]);
    setGroups(nextGroups);
    setSessions(nextSessions);
    if (nextSessions.length === 0 && !loadOnboardingDismissed()) setOnboardingVisible(true);
  }, []);

  useEffect(() => {
    refresh()
      .catch((error) => setToast(`加载本地数据失败：${String(error)}`))
      .finally(() => setLoading(false));
  }, [refresh]);

  useEffect(() => {
    const openSessionIds = new Set(tabs.map((tab) => tab.session.id));
    for (const sessionId of pendingSessionOpenRef.current.keys()) {
      if (openSessionIds.has(sessionId)) pendingSessionOpenRef.current.delete(sessionId);
    }
  }, [tabs]);

  useEffect(() => {
    const inFlight = tabs.filter((tab) => isConnectionInFlight(tab.state)).length;
    const slots = MAX_CONCURRENT_CONNECTIONS - inFlight;
    if (slots <= 0 || !tabs.some((tab) => tab.state === "queued")) return;
    setTabs((current) => {
      let available = MAX_CONCURRENT_CONNECTIONS - current.filter((tab) => isConnectionInFlight(tab.state)).length;
      if (available <= 0) return current;
      let changed = false;
      const next = current.map((tab) => {
        if (available <= 0 || tab.state !== "queued") return tab;
        available -= 1;
        changed = true;
        return { ...tab, state: "connecting" };
      });
      return changed ? next : current;
    });
  }, [tabs]);

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === activeTabId) ?? null,
    [activeTabId, tabs],
  );
  const autoDesktopConnections = useRef(new Set<string>());
  useEffect(() => {
    const live = new Set(Object.values(connectionIds).filter(Boolean));
    for (const id of autoDesktopConnections.current) {
      if (!live.has(id)) autoDesktopConnections.current.delete(id);
    }
    const id = activeTab ? connectionIds[activeTab.id] : null;
    const profile = activeTab?.session.remoteDesktop;
    if (id && activeTab?.state === "connected" && activeTab.session.kind === "ssh" &&
        profile?.autoStart && profile.launchViewer && !autoDesktopConnections.current.has(id)) {
      autoDesktopConnections.current.add(id);
      setRemoteDesktopVisible(true);
    }
  }, [activeTab, connectionIds]);

  useEffect(() => {
    if ((sideTool === "files" || sideTool === "resources") && activeTab?.session.kind !== "ssh") setSideTool(null);
  }, [activeTab?.id, activeTab?.session.kind, sideTool]);

  const openSessionFiles = () => {
    if (activeTab?.session.kind === "wsl") {
      void api.openWslDirectory(activeTab.session.id).catch(error => setToast(`无法打开 WSL 文件：${String(error)}`));
    } else if (activeTab?.session.kind === "ssh") {
      // Only SSH sessions toggle the right-side file panel. Standalone
      // SFTP/FTP sessions render the file panel as their main content.
      setSftpVisible(current => !current);
    }
  };

  const activityBySessionId = useMemo<Record<string, SessionActivitySummary>>(() => {
    const result: Record<string, SessionActivitySummary> = {};
    tabs.forEach((tab) => {
      const activity = result[tab.session.id] ?? {
        openTabs: 0,
        connected: 0,
        connecting: 0,
        reconnecting: 0,
        waitingNetwork: 0,
        failed: 0,
        disconnected: 0,
      };
      activity.openTabs += 1;
      if (tab.state === "connected") activity.connected += 1;
      else if (tab.state === "reconnecting") activity.reconnecting += 1;
      else if (tab.state === "waiting-network") activity.waitingNetwork += 1;
      else if (tab.state === "failed") activity.failed += 1;
      else if (tab.state === "disconnected") activity.disconnected += 1;
      else activity.connecting += 1;
      result[tab.session.id] = activity;
    });
    return result;
  }, [tabs]);

  const currentWorkspaceSnapshot = useMemo<Omit<WorkspaceSnapshot, "version">>(() => ({
    tabs: tabs.map((tab) => ({ id: tab.id, sessionId: tab.session.id, locked: tab.locked, color: tab.color })),
    activeTabId,
    secondaryTabId,
    paneLayout,
  }), [activeTabId, paneLayout, secondaryTabId, tabs]);

  useEffect(() => {
    if (paneLayout === "single") return;
    if (tabs.length < 2) {
      setPaneLayout("single");
      setSecondaryTabId(null);
      window.localStorage.setItem(PANE_LAYOUT_STORAGE_KEY, "single");
      return;
    }
    if (secondaryTabId && tabs.some((tab) => tab.id === secondaryTabId && tab.id !== activeTabId)) return;
    setSecondaryTabId(tabs.find((tab) => tab.id !== activeTabId)?.id ?? null);
  }, [activeTabId, paneLayout, secondaryTabId, tabs]);

  const persistPaneLayout = (next: PaneLayout) => {
    setPaneLayout(next);
    window.localStorage.setItem(PANE_LAYOUT_STORAGE_KEY, next);
  };
  const splitCreatesConnection = tabs.length === 1 && activeTab?.state === "connected" && activeTab.session.kind !== "remoteDesktop";
  const canSplit = tabs.length >= 2 || splitCreatesConnection;
  const splitLabel = (label: string) => splitCreatesConnection ? `${label}（${activeTab?.session.kind === "wsl" ? "新开同发行版终端" : "新建同主机连接"}）` : label;
  const updatePaneLayout = (next: PaneLayout) => {
    if (next !== "single" && !canSplit) {
      setToast("请先打开终端，或打开两个标签后分屏。");
      return;
    }
    if (next !== "single" && splitCreatesConnection && activeTab) {
      duplicateTab(activeTab.id);
      setSecondaryTabId(activeTab.id);
    } else if (next !== "single" && !secondaryTabId) {
      setSecondaryTabId(tabs.find((tab) => tab.id !== activeTabId)?.id ?? null);
    }
    persistPaneLayout(next);
  };

  const updateSplitRatio = (next: number) => {
    const normalized = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, Math.round(next * 10) / 10));
    setSplitRatio(normalized);
    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, String(normalized));
  };

  const beginSplitResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (paneLayout === "single" || !terminalStageRef.current || !splitDividerRef.current) return;
    event.preventDefault();
    const stage = terminalStageRef.current;
    const divider = splitDividerRef.current;
    const pointerId = event.pointerId;
    event.currentTarget.setPointerCapture(pointerId);
    document.body.classList.add("resizing-terminal-split");

    const applyRatio = (ratio: number) => {
      // Direct style writes keep the drag off React state; committing per
      // pointermove re-rendered the entire app at pointer frequency. React
      // skips identical inline styles on later renders, so the committed
      // state (set once on pointerup) stays authoritative.
      if (paneLayout === "vertical") {
        stage.style.gridTemplateColumns = `minmax(0, ${ratio}fr) minmax(0, ${100 - ratio}fr)`;
        divider.style.left = `${ratio}%`;
      } else {
        stage.style.gridTemplateRows = `minmax(0, ${ratio}fr) minmax(0, ${100 - ratio}fr)`;
        divider.style.top = `${ratio}%`;
      }
    };
    const move = (moveEvent: PointerEvent) => {
      const rect = stage.getBoundingClientRect();
      const next = paneLayout === "vertical"
        ? ((moveEvent.clientX - rect.left) / Math.max(rect.width, 1)) * 100
        : ((moveEvent.clientY - rect.top) / Math.max(rect.height, 1)) * 100;
      applyRatio(Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, next)));
    };
    const finish = () => {
      document.body.classList.remove("resizing-terminal-split");
      const raw = parseFloat(paneLayout === "vertical" ? divider.style.left : divider.style.top);
      if (Number.isFinite(raw)) {
        const normalized = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, Math.round(raw * 10) / 10));
        applyRatio(normalized);
        window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, String(normalized));
        setSplitRatio(normalized);
      }
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const toggleSidebar = () => {
    setSidebarVisible((current) => {
      const next = !current;
      window.localStorage.setItem(SIDEBAR_VISIBLE_STORAGE_KEY, String(next));
      return next;
    });
  };

  const focusTab = useCallback((tabId: string) => {
    const currentActiveTabId = activeTabIdRef.current;
    if (paneLayoutRef.current !== "single" && tabId === secondaryTabIdRef.current && currentActiveTabId) {
      setSecondaryTabId(currentActiveTabId);
    }
    setActiveTabId(tabId);
    // Returning the same array when no tab has an alert keeps an ordinary tab
    // switch from re-rendering every pane and the whole sidebar.
    setTabs((current) => current.some((tab) => tab.id === tabId && tab.alert)
      ? current.map((tab) => tab.id === tabId && tab.alert ? { ...tab, alert: undefined } : tab)
      : current);
  }, []);

  const focusOtherSplitPane = () => {
    if (paneLayout === "single" || !activeTabId || !secondaryTabId) return;
    setActiveTabId(secondaryTabId);
    setSecondaryTabId(activeTabId);
  };

  const getTabLabel = (tab: TerminalTab) => tabLabels[tab.session.id]?.trim() || tab.session.name;

  const renameTab = async (tab: TerminalTab) => {
    const currentLabel = getTabLabel(tab);
    const nextLabel = await promptDialog({
      title: "设置标签显示名称",
      initialValue: currentLabel,
      confirmLabel: "保存",
    });
    if (nextLabel === null) return;
    const trimmed = nextLabel.trim().slice(0, 80);
    const next = { ...tabLabels };
    if (!trimmed || trimmed === tab.session.name) delete next[tab.session.id];
    else next[tab.session.id] = trimmed;
    setTabLabels(next);
    saveTabLabels(next);
  };

  const reorderTabs = (sourceId: string, targetId: string) => {
    if (sourceId === targetId) return;
    setTabs((current) => {
      const sourceIndex = current.findIndex((tab) => tab.id === sourceId);
      const targetIndex = current.findIndex((tab) => tab.id === targetId);
      if (sourceIndex < 0 || targetIndex < 0) return current;
      const next = [...current];
      const [moved] = next.splice(sourceIndex, 1);
      next.splice(targetIndex, 0, moved);
      return next;
    });
  };

  const connectedTabs = tabs.filter((tab) => tab.state === "connected");
  const connectedTerminalTabs = connectedTabs.filter((tab) => tab.session.kind !== "remoteDesktop");
  const batchCommandTargets: BatchCommandTarget[] = tabs.filter((tab) => tab.session.kind !== "remoteDesktop").map((tab) => ({
    tabId: tab.id,
    name: getTabLabel(tab),
    address: sessionEndpoint(tab.session),
    connected: tab.state === "connected",
  }));
  const canExecuteCommand = broadcastEnabled ? connectedTerminalTabs.length > 0 : activeTab?.state === "connected" && activeTab.session.kind !== "remoteDesktop";
  const commandExecutionUnavailableReason = !activeTab
    ? "请先打开一个终端会话。"
    : broadcastEnabled
      ? connectedTerminalTabs.length > 0 ? "" : "没有已连接、可广播的终端。"
      : activeTab.session.kind === "remoteDesktop"
        ? "请切换到终端会话后发送命令。"
        : activeTab.state === "connected"
        ? ""
        : `“${activeTab.session.name}”尚未连接完成。`;

  const saveCommands = (next: CommandSnippet[]) => {
    setCommands(next);
    saveCommandLibrary(next);
  };

  const saveQuickCommands = (next: Array<QuickCommandItem | null>) => {
    setQuickCommands(next);
    saveQuickCommandBar(next);
  };

  const queueTextForActiveTerminal = (
    label: string,
    text: string,
    source: "命令中心" | "快捷命令" | "命令历史",
  ) => {
    const targets = broadcastEnabled
      ? connectedTerminalTabs
      : activeTab && activeTab.state === "connected" && activeTab.session.kind !== "remoteDesktop" ? [activeTab] : [];
    if (targets.length === 0) {
      setToast(commandExecutionUnavailableReason);
      return;
    }
    const requests = targets.map((tab) => [tab.id, { id: crypto.randomUUID(), connectionId: connectionIdsRef.current[tab.id] ?? null, text, targetTabId: tab.id }] as const);
    setPendingTerminalCommands((current) => Object.fromEntries([
      ...Object.entries(current),
      ...requests,
    ]));
    if (source !== "命令历史") {
      const historyTab = targets.find((tab) => tab.id === activeTab?.id) ?? targets[0];
      const historySource = source === "命令中心" ? "command-center" : "quick-command";
      const nextHistory = recordCommandHistory(loadCommandHistory(), {
        sessionId: historyTab.session.id,
        sessionName: historyTab.session.name,
        command: text,
        source: historySource,
      });
      setCommandHistory(nextHistory);
    }
    setToast(`已通过${source}向 ${targets.length > 1 ? `${targets.length} 个会话` : `“${targets[0].session.name}”`}发送：${label}`);
  };

  const handleTerminalStateChange = useCallback((tabId: string, state: string) => {
    const previousTab = tabsRef.current.find((tab) => tab.id === tabId);
    if (state === "connected" && previousTab && previousTab.state !== "connected") recordRecentSession(previousTab.session.id);
    setTabs((current) => {
      const stateUnchanged = current.every((tab) => tab.id !== tabId || tab.state === state);
      const canPromoteQueued = !isConnectionInFlight(state) && current.some((tab) => tab.state === "queued");
      // Same reducer result: skip the array copy and the app-wide re-render.
      if (stateUnchanged && !canPromoteQueued) return current;
      const next = current.map((tab) => tab.id === tabId ? { ...tab, state } : tab);
      if (isConnectionInFlight(state)) return next;
      let available = MAX_CONCURRENT_CONNECTIONS - next.filter((tab) => isConnectionInFlight(tab.state)).length;
      if (available <= 0) return next;
      return next.map((tab) => {
        if (available <= 0 || tab.state !== "queued") return tab;
        available -= 1;
        return { ...tab, state: "connecting" };
      });
    });
  }, []);

  const handleTerminalConnectionChange = useCallback((tabId: string, connectionId: string | null) => {
    connectionIdsRef.current = { ...connectionIdsRef.current, [tabId]: connectionId };
    setConnectionIds((current) => ({ ...current, [tabId]: connectionId }));
  }, []);

  const handleExecutionsChange = useCallback((tabId: string, records: readonly TerminalExecution[]) => {
    if (!tabsRef.current.some((tab) => tab.id === tabId)) return;
    setTerminalExecutions((previous) => ({ ...previous, [tabId]: mergeTerminalExecutions(previous[tabId] ?? [], records) }));
    setBatchCommandRun(current => {
      const result = current?.results[tabId];
      if (!current || !result) return current;
      const execution = records.find(record => record.id === `${current.id}:${tabId}`);
      if (!execution || result.execution === execution) return current;
      return { ...current, results: { ...current.results, [tabId]: { ...result, execution } } };
    });
  }, []);
  const handleDirectoryChange = useCallback((tabId: string, connectionId: string | null, directory: string | null) => {
    if (!tabsRef.current.some((tab) => tab.id === tabId) || (connectionId && connectionIdsRef.current[tabId] !== connectionId)) return;
    setTerminalDirectories((previous) => {
      if (!connectionId || !directory) {
        if (!previous[tabId]) return previous;
        const next = { ...previous }; delete next[tabId]; return next;
      }
      return previous[tabId]?.connectionId === connectionId && previous[tabId]?.path === directory ? previous : { ...previous, [tabId]: { connectionId, path: directory } };
    });
  }, []);

  const handleAiRequest = useCallback((tabId: string, mode: AiMode, text: string, source: "selection" | "recent-output" | "execution" = "selection") => {
    const tab = tabsRef.current.find((candidate) => candidate.id === tabId);
    if (!tab || tab.session.kind === "remoteDesktop") return;
    const directory = terminalDirectoriesRef.current[tabId];
    const connectionId = connectionIdsRef.current[tabId] ?? null;
    setAiContextRequest({ id: ++aiRequestCounter.current, tabId, sessionName: tab.session.name, connectionVersion: tab.connectionVersion, connectionId, mode, text, source, host: sessionEndpoint(tab.session), directory: directory?.connectionId === connectionId ? directory.path : null });
    setSideTool("ai");
  }, []);

  const sendAiDraft = async (text: string, tabId: string, generationVersion: number, generationConnectionId: string | null, executionId?: string) => {
    const command = text.trim();
    const terminalData = normalizeAiTerminalCommand(command);
    const target = tabsRef.current.find((tab) => tab.id === tabId);
    const connectionId = connectionIdsRef.current[tabId];
    if (!target || target.session.kind === "remoteDesktop" || target.state !== "connected" || !connectionId) throw new Error("生成草稿时关联的终端已断开，请重新连接后生成草稿。");
    if (target.connectionVersion !== generationVersion || connectionId !== generationConnectionId) throw new Error("生成草稿后目标已重新连接，请重新生成并确认命令。");
    const confirmed = await confirmDialog({
      title: "确认发送 AI 命令",
      message: `本次执行目标：${target.session.name}\n${sessionEndpoint(target.session)}\n仅发送到此一个会话。\n\n${command}`,
      confirmLabel: "发送到此会话",
    });
    if (!confirmed) return false;
    const current = tabsRef.current.find((tab) => tab.id === tabId);
    if (!current || current.state !== "connected" || current.connectionVersion !== target.connectionVersion || connectionIdsRef.current[tabId] !== connectionId) throw new Error("确认期间目标连接已变化，请重新检查目标后生成草稿。");
    await executeAiTerminalCommand(connectionId, terminalData, executionId);
    setToast(`AI 命令已发送到“${target.session.name}”。`);
    return true;
  };

  const handleTerminalFocus = useCallback((tabId: string) => {
    focusTab(tabId);
  }, [focusTab]);

  const handleTerminalTrigger = useCallback((tabId: string, event: { triggerId: string; label: string; matchedText: string }) => {
    const tab = tabsRef.current.find((candidate) => candidate.id === tabId);
    const label = event.label.trim() || "终端触发器";
    setTabs((current) => current.map((candidate) => candidate.id === tabId
      ? {
          ...candidate,
          alert: {
            label,
            count: (candidate.alert?.count ?? 0) + 1,
            at: Date.now(),
          },
        }
      : candidate));
    setToast(`“${tab ? getTabLabel(tab) : "终端"}”命中触发器：${label}`);
    showLocalTriggerNotification(`XSH · ${tab ? getTabLabel(tab) : "终端"}`, `${label}${event.matchedText ? `：${event.matchedText.slice(0, 160)}` : ""}`);
  }, []);

  const queueCommandForActiveTerminal = (command: CommandSnippet) => {
    if (!canExecuteCommand) {
      setToast(commandExecutionUnavailableReason);
      return;
    }
    setCommandCenterVisible(false);
    queueTextForActiveTerminal(command.name, command.command, "命令中心");
  };

  const sendQuickCommand = (item: QuickCommandItem, text: string) => {
    queueTextForActiveTerminal(item.label, text, "快捷命令");
  };

  const runBatchCommand = useCallback((command: string, targetTabIds: string[]) => {
    const targetSet = new Set(targetTabIds);
    const targets = tabsRef.current.filter((tab) => targetSet.has(tab.id) && tab.state === "connected" && tab.session.kind !== "remoteDesktop");
    if (targets.length === 0) {
      setToast("所选会话已全部断开，请重新选择。");
      return;
    }
    const runId = crypto.randomUUID();
    setBatchCommandRun({
      id: runId,
      command,
      startedAt: Date.now(),
      results: Object.fromEntries(targets.map(tab => [tab.id, {
        status: "pending" as const,
        target: { tabId: tab.id, name: getTabLabel(tab), address: tab.session.kind === "wsl" ? sessionEndpoint(tab.session) : `${tab.session.host}:${tab.session.port}`, connected: true },
      }])),
    });
    const requests = targets.map((tab) => [tab.id, {
        id: `${runId}:${tab.id}`,
        connectionId: connectionIdsRef.current[tab.id] ?? null,
        text: command,
        batchRunId: runId,
        targetTabId: tab.id,
    }] as const);
    setPendingTerminalCommands((current) => Object.fromEntries([...Object.entries(current), ...requests]));
    setToast(`正在向 ${targets.length} 个会话发送批量命令。`);
  }, []);

  const handleCommandResult = useCallback((result: { id: string; ok: boolean; error?: string; batchRunId?: string; targetTabId?: string }) => {
    setPendingTerminalCommands((current) => Object.fromEntries(
      Object.entries(current).filter(([, request]) => request.id !== result.id),
    ));
    const { batchRunId, targetTabId } = result;
    if (batchRunId && targetTabId) {
      setBatchCommandRun((current) => {
        if (!current || current.id !== batchRunId) return current;
        return {
          ...current,
          results: {
            ...current.results,
            [targetTabId]: { ...current.results[targetTabId], status: result.ok ? "sent" : "failed", error: result.error },
          },
        };
      });
    }
    if (!result.ok) setToast(`命令发送失败：${result.error ?? "未知错误"}`);
  }, []);

  const runDiagnostic = useCallback(async (session: SavedSession) => {
    setDiagnosticSession(session);
    setDiagnosticReport(null);
    setDiagnosticError(null);
    setDiagnosticLoading(true);
    try {
      setDiagnosticReport(await api.diagnoseSession(session.id));
    } catch (error) {
      setDiagnosticError(String(error));
    } finally {
      setDiagnosticLoading(false);
    }
  }, []);

  const handleEditSession = useCallback((session: SavedSession) => {
    setSessionEditor({ session });
  }, []);

  const openSession = (session: SavedSession, options?: { forceNew?: boolean }) => {
    if (session.kind === "wsl" && !isWindows()) { setToast("本机 WSL 会话需要在 Windows 上打开。"); return; }
    const forceNew = options?.forceNew === true;
    // A double-click emits two click events before React necessarily commits the
    // first state update. Track the pending tab so both events target one tab.
    const currentTabs = tabsRef.current;
    const existing = currentTabs.find((tab) => tab.session.id === session.id);
    if (!forceNew && existing) {
      // A normal click on an already-open session focuses its existing terminal.
      focusTab(existing.id);
      return;
    }
    const pending = pendingSessionOpenRef.current.get(session.id);
    if (!forceNew && pending) {
      focusTab(pending.id);
      return;
    }
    const tab: TerminalTab = {
      id: crypto.randomUUID(),
      session,
      state: initialConnectionState(currentTabs),
      connectionVersion: 0,
      locked: false,
      color: normalizeTabColor(session.color),
    };
    if (!forceNew) pendingSessionOpenRef.current.set(session.id, tab);
    setTabs((current) => !forceNew && current.some((candidate) => candidate.session.id === session.id)
      ? current
      : [...current, tab]);
    setActiveTabId(tab.id);
    // Standalone file sessions open the file panel immediately; no terminal
    // tab is created for them (they have no shell to show).
    if (session.kind === "sftp" || session.kind === "ftp") {
      setSftpVisible(true);
    }
  };

  const openGroupSessions = async (group: SessionGroup) => {
    const includedGroupIds = groupSubtreeIds(group.id, groups);
    const members = sessions.filter((session) => session.groupId && includedGroupIds.has(session.groupId));
    const groupSessions = members.filter(session => session.kind !== "wsl" || isWindows());
    const unavailable = members.length - groupSessions.length;
    if (groupSessions.length === 0) {
      setToast(unavailable ? "此目录中的 WSL 会话需要 Windows。" : `目录“${group.name}”中没有会话。`);
      return;
    }

    const existingBySessionId = new Map(tabs.map((tab) => [tab.session.id, tab]));
    const unopened = groupSessions.filter((session) => !existingBySessionId.has(session.id));
    const openLimit = 24;
    if (unopened.length > 12 && !(await confirmDialog({
      title: "批量连接确认",
      message: `目录“${group.name}”中有 ${unopened.length} 个尚未打开的会话。是否批量打开？${unopened.length > openLimit ? `\n\n本次最多打开前 ${openLimit} 个。` : ""}`,
    }))) return;

    const sessionsToOpen = unopened.slice(0, openLimit);
    let reservedConnections = tabs.filter((tab) => isConnectionInFlight(tab.state)).length;
    const additions: TerminalTab[] = sessionsToOpen.map((session) => {
      const state = reservedConnections < MAX_CONCURRENT_CONNECTIONS ? "connecting" : "queued";
      reservedConnections += state === "connecting" ? 1 : 0;
      return {
        id: crypto.randomUUID(),
        session,
        state,
        connectionVersion: 0,
        locked: false,
        color: normalizeTabColor(session.color),
      };
    });
    const reused = groupSessions.length - unopened.length;
    const omitted = Math.max(0, unopened.length - sessionsToOpen.length);
    if (additions.length > 0) setTabs((current) => [...current, ...additions]);
    setWorkspaceOpening(additions.length > 0 ? {
      name: group.name,
      sessionIds: additions.map((tab) => tab.session.id),
      reused,
      omitted,
    } : null);

    const firstSession = groupSessions[0];
    const targetTabId = existingBySessionId.get(firstSession.id)?.id ??
      additions.find((tab) => tab.session.id === firstSession.id)?.id ??
      additions[0]?.id;
    if (targetTabId) setActiveTabId(targetTabId);

    const details = [
      additions.length > 0 ? `新建 ${additions.length} 个连接` : "没有新建连接",
      reused > 0 ? `复用 ${reused} 个已打开标签` : "",
      unavailable > 0 ? `${unavailable} 个 WSL 会话需要 Windows` : "",
      omitted > 0 ? `另有 ${omitted} 个会话未打开` : "",
    ].filter(Boolean).join("，");
    setToast(`正在打开目录“${group.name}”：${details}。`);
  };

  useEffect(() => {
    if (!workspaceOpening) return;
    const openingTabs = tabs.filter((tab) => workspaceOpening.sessionIds.includes(tab.session.id));
    if (openingTabs.length < workspaceOpening.sessionIds.length) return;
    const finished = openingTabs.filter((tab) => !["queued", "connecting", "reconnecting", "waiting-network", "authenticating", "awaitingHostKey"].includes(tab.state));
    if (finished.length < openingTabs.length) return;
    const timer = window.setTimeout(() => setWorkspaceOpening(null), 1800);
    return () => window.clearTimeout(timer);
  }, [tabs, workspaceOpening]);

  const closeTab = (tabId: string, force = false) => {
    setTabs((current) => {
      const index = current.findIndex((tab) => tab.id === tabId);
      if (index < 0) return current;
      if (current[index].locked && !force) {
        setToast("标签已锁定，请先解锁后再关闭。");
        return current;
      }
      const next = current.filter((tab) => tab.id !== tabId);
      setActiveTabId((currentActive) => currentActive === tabId
        ? next[Math.max(0, index - 1)]?.id ?? next[0]?.id ?? null
        : currentActive);
      return next;
    });
    setSecondaryTabId((current) => current === tabId ? null : current);
  };

  // Closing a standalone file-session tab: SftpPanel unmount tears down its
  // connection, so we only need to close the tab itself.
  const closeFileSessionTab = (tabId: string) => closeTab(tabId);

  const toggleTabLocked = (tabId: string) => {
    setTabs((current) => current.map((tab) => tab.id === tabId ? { ...tab, locked: !tab.locked } : tab));
  };

  const setTabColor = async (tab: TerminalTab) => {
    const value = await colorDialog({
      title: "选择标签颜色",
      message: "留空恢复默认。",
      initialColor: tab.color ?? "",
    });
    if (value === null) return;
    const color = normalizeTabColor(value);
    setTabs((current) => current.map((candidate) => candidate.id === tab.id ? { ...candidate, color } : candidate));
  };

  const duplicateTab = (tabId: string) => {
    const source = tabs.find((tab) => tab.id === tabId);
    if (!source) return;
    const duplicated: TerminalTab = {
      id: crypto.randomUUID(),
      session: source.session,
      state: initialConnectionState(tabs),
      connectionVersion: 0,
      locked: false,
      color: source.color,
    };
    setTabs((current) => {
      const index = current.findIndex((tab) => tab.id === tabId);
      if (index < 0) return [...current, duplicated];
      const next = [...current];
      next.splice(index + 1, 0, duplicated);
      return next;
    });
    setActiveTabId(duplicated.id);
    setToast(`已复制连接：${getTabLabel(source)}`);
  };

  const reconnectTab = (tabId: string) => {
    setTabs((current) =>
      current.map((tab) =>
        tab.id === tabId
          ? { ...tab, state: "connecting", connectionVersion: tab.connectionVersion + 1 }
          : tab,
      ),
    );
    setActiveTabId(tabId);
    setToast(tabs.find(tab => tab.id === tabId)?.session.kind === "wsl" ? "正在重新打开 WSL 终端…" : "正在重新连接会话…");
  };

  const reconnectDisconnectedTabs = () => {
    const reconnectable = tabs.filter((tab) => tab.state === "disconnected" || tab.state === "failed");
    if (reconnectable.length === 0) {
      setToast("当前没有需要重连的标签。");
      return;
    }
    const ids = new Set(reconnectable.map((tab) => tab.id));
    setTabs((current) => current.map((tab) => ids.has(tab.id)
      ? { ...tab, state: "connecting", connectionVersion: tab.connectionVersion + 1 }
      : tab));
    setToast(`正在重新打开 ${reconnectable.length} 个标签…`);
  };

  const closeOtherTabs = (tabId: string) => {
    const protectedCount = tabs.filter((tab) => tab.id !== tabId && tab.locked).length;
    const keptIds = new Set(tabs.filter((tab) => tab.id === tabId || tab.locked).map((tab) => tab.id));
    setTabs((current) => current.filter((tab) => tab.id === tabId || tab.locked));
    setSecondaryTabId((current) => current && current !== tabId && keptIds.has(current) ? current : null);
    setActiveTabId(tabId);
    if (protectedCount > 0) setToast(`已保留 ${protectedCount} 个锁定标签。`);
  };

  const closeTabsToRight = (tabId: string) => {
    const targetIndex = tabs.findIndex((tab) => tab.id === tabId);
    if (targetIndex < 0) return;
    const closableIds = new Set(tabs.slice(targetIndex + 1).filter((tab) => !tab.locked).map((tab) => tab.id));
    const protectedCount = tabs.slice(targetIndex + 1).filter((tab) => tab.locked).length;
    setTabs((current) => {
      const index = current.findIndex((tab) => tab.id === tabId);
      if (index < 0) return current;
      return current.filter((tab, candidateIndex) => candidateIndex <= index || tab.locked);
    });
    setSecondaryTabId((current) => current && closableIds.has(current) ? null : current);
    setActiveTabId(tabId);
    if (protectedCount > 0) setToast(`已保留 ${protectedCount} 个锁定标签。`);
  };

  const closeTabsToLeft = (tabId: string) => {
    const targetIndex = tabs.findIndex((tab) => tab.id === tabId);
    if (targetIndex < 0) return;
    const closableIds = new Set(tabs.slice(0, targetIndex).filter((tab) => !tab.locked).map((tab) => tab.id));
    const protectedCount = tabs.slice(0, targetIndex).filter((tab) => tab.locked).length;
    setTabs((current) => {
      const index = current.findIndex((tab) => tab.id === tabId);
      if (index < 0) return current;
      return current.filter((tab, candidateIndex) => candidateIndex >= index || tab.locked);
    });
    setSecondaryTabId((current) => current && closableIds.has(current) ? null : current);
    setActiveTabId(tabId);
    if (protectedCount > 0) setToast(`已保留 ${protectedCount} 个锁定标签。`);
  };

  const closeDisconnectedTabs = () => {
    const disconnected = tabs.filter((tab) => tab.state === "disconnected" || tab.state === "failed");
    const closable = new Set(disconnected.filter((tab) => !tab.locked).map((tab) => tab.id));
    const protectedCount = disconnected.length - closable.size;
    if (closable.size === 0) {
      setToast(protectedCount > 0 ? "断开的标签均已锁定，请先解锁。" : "当前没有已断开或连接失败的标签。");
      return;
    }
    setTabs((current) => current.filter((tab) => !closable.has(tab.id)));
    setSecondaryTabId((current) => current && closable.has(current) ? null : current);
    setActiveTabId((current) => current && closable.has(current) ? tabs.find((tab) => !closable.has(tab.id))?.id ?? null : current);
    setToast(protectedCount > 0
      ? `已关闭 ${closable.size} 个断开标签，并保留 ${protectedCount} 个锁定标签。`
      : `已关闭 ${closable.size} 个断开标签。`);
  };

  const closeAllTabs = () => {
    const lockedTabs = tabs.filter((tab) => tab.locked);
    setTabs(lockedTabs);
    setActiveTabId((current) => current && lockedTabs.some((tab) => tab.id === current)
      ? current
      : lockedTabs[0]?.id ?? null);
    setSecondaryTabId((current) => current && lockedTabs.some((tab) => tab.id === current)
      ? current
      : null);
    if (lockedTabs.length > 0) setToast(`已保留 ${lockedTabs.length} 个锁定标签。`);
  };

  const openNamedWorkspace = async (workspace: NamedWorkspace) => {
    if (tabs.length > 0 && !(await confirmDialog({
      title: "打开工作区",
      message: `打开工作区“${workspace.name}”将关闭当前标签（包含锁定标签），并重新打开工作区中的会话。是否继续？`,
    }))) {
      return;
    }

    const sessionsById = new Map(sessions.map((session) => [session.id, session]));
    const idMap = new Map<string, string>();
    const restoredTabs = workspace.snapshot.tabs.flatMap((tab) => {
      const session = sessionsById.get(tab.sessionId);
      if (!session || (session.kind === "wsl" && !isWindows())) return [];
      const id = crypto.randomUUID();
      idMap.set(tab.id, id);
      return [{
        id,
        session,
        state: "queued",
        connectionVersion: 0,
        locked: tab.locked,
        color: tab.color,
      } satisfies TerminalTab];
    });
    restoredTabs.slice(0, MAX_CONCURRENT_CONNECTIONS).forEach((tab) => { tab.state = "connecting"; });
    const restoredActiveId = workspace.snapshot.activeTabId
      ? idMap.get(workspace.snapshot.activeTabId) ?? restoredTabs[0]?.id ?? null
      : restoredTabs[0]?.id ?? null;
    const restoredSecondaryId = workspace.snapshot.secondaryTabId
      ? idMap.get(workspace.snapshot.secondaryTabId) ?? null
      : null;
    const restoredLayout = workspace.snapshot.paneLayout !== "single" && restoredTabs.length < 2
      ? "single"
      : workspace.snapshot.paneLayout;
    const missingCount = workspace.snapshot.tabs.length - restoredTabs.length;
    if (missingCount && !restoredTabs.length) {
      setToast("这个工作区里的会话已删除，或在当前平台上不可用。");
      return;
    }

    setTabs(restoredTabs);
    setActiveTabId(restoredActiveId);
    setSecondaryTabId(restoredSecondaryId && restoredSecondaryId !== restoredActiveId ? restoredSecondaryId : null);
    persistPaneLayout(restoredLayout);
    setConnectionIds({});
    setPendingTerminalCommands({});
    setBroadcastEnabled(false);
    setSftpVisible(false);
    setPortForwardVisible(false);
    setWorkspaceManagerVisible(false);
    setToast(missingCount > 0
      ? `已打开工作区“${workspace.name}”，已跳过 ${missingCount} 个不可用会话。`
      : `已打开工作区：${workspace.name}`);
  };

  const createGroup = (parentId: string | null) => {
    setGroupEditor({ mode: "create", parentId });
  };

  const renameGroup = (group: SessionGroup) => {
    setGroupEditor({ mode: "rename", group });
  };

  const saveGroup = async (draft: SessionGroupDraft) => {
    if (!groupEditor) return;
    if (groupEditor.mode === "create") {
      await api.createGroup(draft);
      await refresh();
      setGroupEditor(null);
      setToast(`目录“${draft.name}”已创建。`);
      return;
    }
    await api.updateGroup(groupEditor.group.id, draft);
    await refresh();
    setGroupEditor(null);
    setToast(`目录已重命名为：${draft.name}`);
  };

  const moveGroup = async (group: SessionGroup, parentId: string | null) => {
    try {
      const { id, name, color, sortOrder } = group;
      const updated = await api.updateGroup(id, { parentId, name, color, sortOrder });
      setGroups(current => current.map(item => item.id === id ? updated : item));
      return true;
    } catch (error) {
      setToast(`移动目录失败：${String(error)}`);
      return false;
    }
  };

  const deleteGroup = async (group: SessionGroup) => {
    if (!(await confirmDialog({
      title: "删除目录",
      message: `确定删除目录“${group.name}”？子目录及其中的会话也会一并删除，此操作不会删除服务器上的任何内容。`,
      danger: true,
      confirmLabel: "删除",
    }))) return;
    try {
      const deletedSessionIds = await api.deleteGroup(group.id);
      const deletedIdSet = new Set(deletedSessionIds);
      tabs.filter((tab) => deletedIdSet.has(tab.session.id)).forEach((tab) => closeTab(tab.id, true));
      await refresh();
      setToast(`目录“${group.name}”及其中 ${deletedSessionIds.length} 个会话已删除。`);
    } catch (error) {
      setToast(`删除目录失败：${String(error)}`);
    }
  };

  const sessionDraft = (session: SavedSession, overrides: Partial<SessionDraft> = {}): SessionDraft => ({
    kind: session.kind ?? "ssh",
    wsl: session.wsl ?? null,
    ftp: session.ftp ?? null,
    groupId: session.groupId,
    name: session.name,
    host: session.host,
    port: session.port,
    username: session.username,
    proxyJump: session.proxyJump,
    proxyJumpUsername: session.proxyJumpUsername,
    proxyJumpAuthentication: session.proxyJumpAuthentication,
    authentication: session.authentication,
    terminal: session.terminal,
    initialDirectory: session.initialDirectory,
    startupCommand: session.startupCommand,
    keepaliveSeconds: session.keepaliveSeconds,
    autoReconnect: session.autoReconnect,
    environment: session.environment,
    color: session.color,
    notes: session.notes,
    tags: session.tags,
    favorite: session.favorite,
    forwardProfiles: session.forwardProfiles ?? [],
    remoteDesktop: session.remoteDesktop ?? null,
    ...overrides,
  });

  const updateForwardProfiles = async (session: SavedSession, forwardProfiles: ForwardProfile[]) => {
    const saved = await api.updateSession(session.id, sessionDraft(session, { forwardProfiles }));
    setSessions((current) => current.map((candidate) => candidate.id === saved.id ? saved : candidate));
    setTabs((current) => current.map((tab) => tab.session.id === saved.id ? { ...tab, session: saved } : tab));
    setToast(`会话“${saved.name}”的隧道配置已保存。`);
  };

  const updateRemoteDesktop = async (session: SavedSession, remoteDesktop: RemoteDesktopProfile | null) => {
    const saved = await api.updateSession(session.id, sessionDraft(session, { remoteDesktop }));
    setSessions((current) => current.map((candidate) => candidate.id === saved.id ? saved : candidate));
    setTabs((current) => current.map((tab) => tab.session.id === saved.id ? { ...tab, session: saved } : tab));
  };

  const moveSessionsToGroup = async (selectedSessions: SavedSession[], groupId: string | null) => {
    const changed = selectedSessions.filter((session) => session.groupId !== groupId);
    const atDestination = new Set(selectedSessions.filter(session => session.groupId === groupId).map(session => session.id));
    if (changed.length === 0) {
      setToast("选中的会话已经位于该目录。");
      return atDestination;
    }
    const moved = new Map<string, SavedSession>();
    try {
      for (const session of changed) {
        const saved = await api.updateSession(session.id, sessionDraft(session, { groupId }));
        moved.set(session.id, saved);
        atDestination.add(session.id);
      }
    } catch (error) {
      setToast(selectedSessions.length === 1 ? `移动会话失败：${String(error)}` : `批量移动未完全完成：${String(error)}`);
    }
    // Apply only confirmed writes, including the successful part of a batch.
    // Open tabs also need the new parent when they later save profile changes.
    if (moved.size) {
      setSessions(current => current.map(session => moved.get(session.id) ?? session));
      setTabs(current => current.map(tab => {
        const session = moved.get(tab.session.id);
        return session ? { ...tab, session } : tab;
      }));
    }
    return atDestination;
  };

  const duplicateSession = async (session: SavedSession) => {
    try {
      const duplicated = await api.createSession(sessionDraft(session, {
        name: `${session.name} 副本`,
        favorite: false,
      }));
      await refresh();
      handleEditSession(duplicated);
      setToast(`已复制会话：${duplicated.name}`);
    } catch (error) {
      setToast(`复制会话失败：${String(error)}`);
    }
  };

  const toggleFavorite = async (session: SavedSession) => {
    try {
      await api.updateSession(session.id, sessionDraft(session, { favorite: !session.favorite }));
      await refresh();
      setToast(session.favorite ? "已取消收藏" : "已加入收藏");
    } catch (error) {
      setToast(`更新收藏失败：${String(error)}`);
    }
  };

  const setSessionsFavorite = async (selectedSessions: SavedSession[], favorite: boolean) => {
    const changed = selectedSessions.filter((session) => session.favorite !== favorite);
    if (changed.length === 0) {
      setToast(favorite ? "选中的会话均已收藏。" : "选中的会话均未收藏。");
      return;
    }
    try {
      for (const session of changed) {
        await api.updateSession(session.id, sessionDraft(session, { favorite }));
      }
      await refresh();
      setToast(favorite ? `已收藏 ${changed.length} 个会话。` : `已取消收藏 ${changed.length} 个会话。`);
    } catch (error) {
      await refresh();
      setToast(`批量更新收藏未完全完成：${String(error)}`);
    }
  };

  const applyBatchSessionUpdates = async (selectedSessions: SavedSession[], updates: SessionBatchUpdates) => {
    const removalSet = new Set(updates.removeTags.map((tag) => tag.toLowerCase()));
    const updatedSessions: SavedSession[] = [];
    try {
      for (const session of selectedSessions) {
        const tags = session.tags.filter((tag) => !removalSet.has(tag.toLowerCase()));
        const existingTags = new Set(tags.map((tag) => tag.toLowerCase()));
        for (const tag of updates.addTags) {
          if (!existingTags.has(tag.toLowerCase())) {
            tags.push(tag);
            existingTags.add(tag.toLowerCase());
          }
        }
        const saved = await api.updateSession(session.id, sessionDraft(session, {
          environment: updates.environment === undefined ? session.environment : updates.environment,
          autoReconnect: updates.autoReconnect === undefined ? session.autoReconnect : updates.autoReconnect,
          tags,
        }));
        updatedSessions.push(saved);
      }
      const byId = new Map(updatedSessions.map((session) => [session.id, session]));
      setTabs((current) => current.map((tab) => {
        const updated = byId.get(tab.session.id);
        return updated ? { ...tab, session: updated } : tab;
      }));
      await refresh();
      setToast(`已批量更新 ${updatedSessions.length} 个会话。`);
    } catch (caught) {
      await refresh();
      throw new Error(`已更新 ${updatedSessions.length} 个会话，随后失败：${String(caught)}`);
    }
  };

  const deleteSession = async (session: SavedSession) => {
    if (!(await confirmDialog({
      title: "删除会话",
      message: `确定删除会话“${session.name}”？此操作不会删除服务器上的任何内容。`,
      danger: true,
      confirmLabel: "删除",
    }))) return;
    try {
      await api.deleteSession(session.id);
      const relatedTabs = tabs.filter((tab) => tab.session.id === session.id);
      relatedTabs.forEach((tab) => closeTab(tab.id, true));
      await refresh();
      setToast(`会话“${session.name}”已删除。`);
    } catch (error) {
      setToast(`删除会话失败：${String(error)}`);
    }
  };

  const deleteSessions = async (selectedSessions: SavedSession[]) => {
    if (selectedSessions.length === 0) return;
    const preview = selectedSessions.slice(0, 6).map((session) => session.name).join("、");
    const suffix = selectedSessions.length > 6 ? "…" : "";
    if (!(await confirmDialog({
      title: `删除 ${selectedSessions.length} 个会话`,
      message: `确定删除选中的 ${selectedSessions.length} 个会话？\n\n${preview}${suffix}\n\n此操作不会删除服务器上的任何内容。`,
      danger: true,
      confirmLabel: "全部删除",
    }))) return;
    const deletedIds = new Set<string>();
    let failed = 0;
    for (const session of selectedSessions) {
      try {
        await api.deleteSession(session.id);
        deletedIds.add(session.id);
      } catch {
        failed += 1;
      }
    }
    tabs.filter((tab) => deletedIds.has(tab.session.id)).forEach((tab) => closeTab(tab.id, true));
    await refresh();
    setToast(failed > 0
      ? `已删除 ${deletedIds.size} 个会话，${failed} 个删除失败。`
      : `已删除 ${deletedIds.size} 个会话及其 XSH 本地凭据。`);
  };

  const dismissOnboarding = () => {
    window.localStorage.setItem(ONBOARDING_DISMISSED_STORAGE_KEY, "true");
    setOnboardingVisible(false);
  };

  const openOnboardingSessionEditor = () => {
    dismissOnboarding();
    openSshSessionEditor();
  };

  const openOnboardingSshConfig = () => {
    dismissOnboarding();
    setSshConfigVisible(true);
  };

  const importSshConfigEntries = async (selected: SshConfigImportRow[]) => {
    const current = planSshConfigImport(selected.map(row => row.entry), await api.listSessions());
    let imported = 0;
    try {
      for (const [index, row] of current.entries()) {
        const expected = selected[index].existing;
        if (row.problem || row.existing?.id !== expected?.id || row.existing?.updatedAt !== expected?.updatedAt) {
          throw new Error(`${row.entry.alias} 的会话已变化，请重新选择。`);
        }
        const draft = sshConfigDraft(row);
        if (row.existing) await api.updateSession(row.existing.id, draft);
        else await api.createSession(draft);
        imported++;
      }
    } catch (error) {
      throw new Error(`已导入 ${imported} 个主机。${String(error)}`);
    } finally {
      await refresh();
    }
    setToast(`已导入 ${imported} 个 SSH 主机。`);
  };

  const updatePreferences = (next: AppPreferences) => {
    const normalized = savePreferences(next);
    setPreferences(normalized);
    void api.configureSftpTransfers(toSftpTransferPolicy(normalized)).catch((caught) => {
      setToast(`应用 SFTP 传输设置失败：${String(caught)}`);
    });
  };

  const exportSessions = async () => {
    const targetPath = await save({
      title: "导出加密 XSH 会话",
      defaultPath: "xsh-sessions.xshpack",
      filters: [{ name: "XSH 加密 Session Pack", extensions: ["xshpack"] }],
    });
    if (typeof targetPath !== "string") return;
    setSessionFileDialog({ mode: "export", path: targetPath });
  };

  const importSessions = async () => {
    const sourcePath = await open({
      title: "导入加密 XSH 会话",
      multiple: false,
      directory: false,
      filters: [{ name: "XSH 加密 Session Pack", extensions: ["xshpack"] }],
    });
    if (typeof sourcePath !== "string") return;
    setSessionFileDialog({ mode: "import", path: sourcePath });
  };

  const restoreImportedSettings = useCallback(async () => {
    const pending = await api.pendingSessionRestores();
    for (const [id, extras] of pending ?? []) {
      if (extras.workspaces) mergeRestoredWorkspaces(extras.workspaces);
      if (extras.display) setPreferences(savePreferences({ ...loadPreferences(), ...extras.display }));
      await api.finishSessionRestore(id);
    }
  }, []);

  useEffect(() => {
    if ("__TAURI_INTERNALS__" in window) {
      void restoreImportedSettings().catch(error => setToast(`待恢复的本地设置：${String(error)}`));
    }
  }, [restoreImportedSettings]);

  const finishSessionFile = async (message: string) => {
    const imported = sessionFileDialog?.mode === "import";
    setSessionFileDialog(null);
    if (imported) {
      try {
        await refresh();
        await restoreImportedSettings();
      } catch (error) {
        setToast(`${message}刷新或恢复本地设置失败，重启后将重试：${String(error)}`);
        return;
      }
    }
    setToast(message);
  };

  // Rebuilt every render so it always sees the current tabs and overlays; the
  // window listener dispatches through a ref and attaches once instead of
  // being removed and re-added on every tab state change and modal toggle.
  const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || paletteVisible) return;
      if (event.key === "F1" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !isDialogOpen() && !sessionEditor && !settingsVisible && !guideVisible) {
        event.preventDefault();
        openGuide();
        return;
      }
      // On macOS, application shortcuts use Command only so Ctrl reaches the
      // remote shell unchanged. On Windows, high-conflict actions require
      // Ctrl+Shift to preserve Ctrl+T/W/B for readline, tmux, vim, and shells.
      const appModifier = IS_MACOS ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const tabIndex = tabShortcutIndex(event);
      if (!appModifier && tabIndex === null) return;
      const terminalHasFocus = event.target instanceof Element && event.target.closest(".terminal-pane") !== null;
      if (!IS_MACOS && preferences.terminalShortcutMode === "remote-first" && terminalHasFocus) return;
      const key = event.key.toLowerCase();
      const chromeShift = IS_MACOS ? !event.shiftKey : event.shiftKey;
      const hasOverlay = isDialogOpen() || sessionEditor !== null || settingsVisible || sshConfigVisible ||
        commandCenterVisible || historyVisible || diagnosticSession !== null || groupEditor !== null ||
        workspaceManagerVisible || sessionFileDialog !== null || connectionManagerVisible || batchEditorSessions.length > 0 || portForwardVisible || remoteDesktopVisible ||
        batchCommandVisible || transferManagerVisible || onboardingVisible || guideVisible || tabContextMenu !== null;
      if (hasOverlay) return;

      if (tabIndex !== null) {
        const target = event.target;
        if (target instanceof HTMLElement && (target.isContentEditable || target.matches("input, select, textarea:not(.xterm-helper-textarea)"))) return;
        const tab = tabs[tabIndex];
        if (!tab || document.querySelector(".modal-backdrop")) return;
        event.preventDefault();
        focusTab(tab.id);
        return;
      }
      if (key === "k" && event.shiftKey && !event.altKey && !document.querySelector(".modal-backdrop")) {
        event.preventDefault();
        setPaletteVisible(true);
        return;
      }
      if (key === "i" && event.shiftKey && !event.altKey) {
        event.preventDefault();
        setSideTool("ai");
        return;
      }

      if (key === "p" && event.shiftKey && !event.altKey) {
        event.preventDefault();
        setCommandCenterVisible(true);
        return;
      }
      if (key === "t" && chromeShift && !event.altKey) {
        event.preventDefault();
        openSshSessionEditor();
        return;
      }
      if (key === "w" && chromeShift && !event.altKey && activeTabId) {
        event.preventDefault();
        closeTab(activeTabId);
        return;
      }
      if (key === "d" && event.shiftKey && !event.altKey && activeTabId) {
        event.preventDefault();
        duplicateTab(activeTabId);
        return;
      }
      if (key === "r" && event.shiftKey && !event.altKey && activeTabId) {
        event.preventDefault();
        reconnectTab(activeTabId);
        return;
      }
      if (key === "b" && chromeShift && !event.altKey) {
        event.preventDefault();
        toggleSidebar();
        return;
      }
      if (event.altKey && !event.shiftKey) {
        if (key === "v") {
          event.preventDefault();
          updatePaneLayout("vertical");
          return;
        }
        if (key === "j") {
          event.preventDefault();
          updatePaneLayout("horizontal");
          return;
        }
        if (key === "s") {
          event.preventDefault();
          updatePaneLayout("single");
          return;
        }
        if (key === "arrowleft" || key === "arrowright") {
          // Split layouts keep Alt+arrows for pane focus; single layout cycles
          // session tabs the way XShell's 下一步/前一页 does.
          if (paneLayout !== "single") {
            event.preventDefault();
            focusOtherSplitPane();
            return;
          }
          if (tabs.length > 1) {
            event.preventDefault();
            cycleTab(key === "arrowright" ? 1 : -1);
            return;
          }
        }
        if (key === "f" && activeTabId) {
          event.preventDefault();
          openSessionFiles();
          return;
        }
      }
      const macTabCycle = IS_MACOS && event.shiftKey && !event.altKey && (key === "[" || key === "]");
      const windowsTabCycle = !IS_MACOS && key === "tab" && !event.altKey;
      if ((!macTabCycle && !windowsTabCycle) || tabs.length < 2) return;
      event.preventDefault();
      const index = tabs.findIndex((tab) => tab.id === activeTabId);
      if (index < 0) return;
      const offset = IS_MACOS ? (key === "[" ? -1 : 1) : (event.shiftKey ? -1 : 1);
      const nextIndex = (index + offset + tabs.length) % tabs.length;
      focusTab(tabs[nextIndex].id);
    };
  const onKeyDownRef = useRef(onKeyDown);
  useEffect(() => {
    onKeyDownRef.current = onKeyDown;
  });
  useEffect(() => {
    const dispatch = (event: KeyboardEvent) => onKeyDownRef.current(event);
    window.addEventListener("keydown", dispatch);
    return () => window.removeEventListener("keydown", dispatch);
  }, []);

  // Global Escape for overlays that do not manage it themselves. The session
  // editor, settings, port-forward and command-center modals intercept Escape
  // internally (with unsaved-change guards where it matters).
  const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (isDialogOpen()) return;
      if (tabContextMenu) setTabContextMenu(null);
      else if (sessionFileDialog && !sessionFileBusy) setSessionFileDialog(null);
      else if (diagnosticSession) setDiagnosticSession(null);
      else if (groupEditor) setGroupEditor(null);
      else if (batchEditorSessions.length > 0) setBatchEditorSessions([]);
      else if (batchCommandVisible) setBatchCommandVisible(false);
      else if (historyVisible) setHistoryVisible(false);
      else if (workspaceManagerVisible) setWorkspaceManagerVisible(false);
      else if (connectionManagerVisible) setConnectionManagerVisible(false);
      else if (sshConfigVisible) setSshConfigVisible(false);
      else if (onboardingVisible) setOnboardingVisible(false);
      else if (transferManagerVisible) setTransferManagerVisible(false);
    };
  const onEscapeRef = useRef(onEscape);
  useEffect(() => {
    onEscapeRef.current = onEscape;
  });
  useEffect(() => {
    const dispatch = (event: KeyboardEvent) => onEscapeRef.current(event);
    window.addEventListener("keydown", dispatch);
    return () => window.removeEventListener("keydown", dispatch);
  }, []);

  const closeAppWindow = () => {
    try {
      getCurrentWindow().close();
    } catch {
      window.close();
    }
  };

  const activeTabConnected = activeTab && connectionIds[activeTab.id] ? activeTab : null;

  // XShell sends keyboard input to every session; our broadcast toggle is the
  // same concept, surfaced as a checkable menu entry.
  const cycleTab = (offset: 1 | -1) => {
    if (tabs.length < 2) return;
    const index = tabs.findIndex((tab) => tab.id === activeTabId);
    if (index < 0) return;
    focusTab(tabs[(index + offset + tabs.length) % tabs.length].id);
  };

  const copyConnectionInfo = () => {
    if (!activeTab) return;
    const text = sessionEndpoint(activeTab.session);
    void writeClipboardText(text)
      .then(() => setToast(`已复制连接信息：${text}`))
      .catch(() => setToast("复制连接信息失败。"));
  };

  const copySshCommandLine = () => {
    if (!activeTab) return;
    const session = activeTab.session;
    let command = `ssh -p ${session.port} ${session.username}@${session.host}`;
    if (session.proxyJump) {
      command += ` -J ${session.proxyJumpUsername ? `${session.proxyJumpUsername}@` : ""}${session.proxyJump}`;
    }
    void writeClipboardText(command)
      .then(() => setToast(`已复制 SSH 命令行：${command}`))
      .catch(() => setToast("复制 SSH 命令行失败。"));
  };

  const closeAllTabsWithConfirm = () => {
    if (tabs.length <= 1) {
      closeAllTabs();
      return;
    }
    void confirmDialog({
      title: "关闭全部标签",
      message: `确定关闭全部 ${tabs.length} 个标签？`,
      danger: true,
      confirmLabel: "全部关闭",
    }).then((confirmed) => {
      if (confirmed) closeAllTabs();
    });
  };

  // XShell-style menu bar: 文件/编辑/查看/工具/选项/窗口/帮助.
  const terminalAvailable = Boolean(activeTab && activeTab.session.kind !== "remoteDesktop" && activeTab.session.kind !== "sftp" && activeTab.session.kind !== "ftp");
  const wslFiles = activeTab?.session.kind === "wsl";
  const menuBarMenus: MenuBarMenu[] = [
    {
      id: "file",
      label: "文件(F)",
      items: [
        { label: "新建会话…", palette: "new ssh host 连接", onClick: openSshSessionEditor },
        ...(isWindows() ? [{ label: "新建本机 WSL 会话…", palette: "wsl linux ubuntu 本机终端", onClick: () => openNewSessionEditor("wsl") }] : []),
        { label: "新建远程桌面连接…", palette: "rdp vnc remote desktop", onClick: openRemoteDesktopEditor },
        { label: "新建会话目录…", onClick: () => createGroup(null) },
        { label: "导入会话…", separatorBefore: true, onClick: importSessions },
        { label: "导出会话…", onClick: exportSessions },
        { label: "从 SSH 配置导入…", palette: "openssh ~/.ssh/config 主机 导入", onClick: () => setSshConfigVisible(true) },
        { label: "复制 SSH 命令行", separatorBefore: true, disabled: !activeTab || activeTab.session.kind === "wsl", onClick: copySshCommandLine },
        { label: "退出", separatorBefore: true, onClick: closeAppWindow },
      ],
    },
    {
      id: "edit",
      label: "编辑(E)",
      items: [
        { label: "复制", shortcut: "Ctrl+Shift+C", disabled: !activeTab, onClick: () => runTerminalAction("copy") },
        { label: "粘贴", shortcut: "Ctrl+Shift+V", disabled: !activeTab, onClick: () => runTerminalAction("paste") },
        { label: "复制全部输出", disabled: !activeTab, onClick: () => runTerminalAction("copyAll") },
        { label: "复制连接信息", separatorBefore: true, disabled: !activeTab, onClick: copyConnectionInfo },
        { label: "查找…", separatorBefore: true, shortcut: "Ctrl+Shift+F", disabled: !activeTab, onClick: () => runTerminalAction("find") },
        { label: "清空屏幕", disabled: !activeTab, onClick: () => runTerminalAction("clear") },
        { label: "重命名当前标签…", separatorBefore: true, disabled: !activeTab, onClick: () => activeTab && renameTab(activeTab) },
        { label: "编辑当前会话…", disabled: !activeTab, onClick: () => activeTab && handleEditSession(activeTab.session) },
      ],
    },
    {
      id: "view",
      label: "查看(V)",
      items: [
        { label: "会话管理器", palette: "sidebar 主机", shortcut: "Ctrl+Shift+B", checked: sidebarVisible, onClick: toggleSidebar },
        { label: wslFiles ? "在资源管理器中打开 WSL" : "SFTP 文件面板", palette: "sftp files 传输", checked: sftpVisible, disabled: !terminalAvailable, onClick: openSessionFiles },
        { label: "Linux 主机资源", palette: "linux monitor load memory disk 监控 内存 磁盘 负载", checked: sideTool === "resources", disabled: activeTab?.session.kind !== "ssh", onClick: () => setSideTool(current => current === "resources" ? null : "resources") },
        { label: "AI 助手", palette: "assistant 聊天", checked: aiVisible, onClick: () => setSideTool((current) => current === "ai" ? null : "ai") },
        { label: "终端内命令建议", shortcut: IS_MACOS ? "⌘⇧Space" : "Ctrl+Shift+Space", disabled: !activeTab || activeTab.session.kind === "remoteDesktop", onClick: () => runTerminalAction("aiComplete") },
        { label: "端口转发", palette: "port forward tunnel 隧道", checked: portForwardVisible, disabled: activeTabConnected?.session.kind !== "ssh", onClick: () => setPortForwardVisible((value) => !value) },
        { label: "远程桌面面板", checked: remoteDesktopVisible, disabled: !activeTabConnected || activeTabConnected.session.kind === "wsl", onClick: () => setRemoteDesktopVisible((value) => !value) },
        { label: "单终端", palette: "single pane", separatorBefore: true, checked: paneLayout === "single", onClick: () => updatePaneLayout("single") },
        { label: splitLabel("左右分屏"), palette: "split vertical", disabled: !canSplit, checked: paneLayout === "vertical", onClick: () => updatePaneLayout("vertical") },
        { label: splitLabel("上下分屏"), palette: "split horizontal", disabled: !canSplit, checked: paneLayout === "horizontal", onClick: () => updatePaneLayout("horizontal") },
        { label: "命令广播", separatorBefore: true, checked: broadcastEnabled, onClick: () => setBroadcastEnabled((value) => !value) },
        { label: "重置终端字号", disabled: !activeTab, onClick: () => runTerminalAction("resetFont") },
      ],
    },
    {
      id: "tools",
      label: "工具(T)",
      items: [
        { label: "工作区操作面板…", shortcut: IS_MACOS ? "⌘⇧K" : "Ctrl+Shift+K", onClick: () => setPaletteVisible(true) },
        { label: "保存终端日志…", palette: "log export", disabled: !activeTab || activeTab.session.kind === "remoteDesktop", onClick: () => runTerminalAction("saveLog") },
        { label: "管理快捷命令…", palette: "quick commands", onClick: () => setQuickCommandsManageRequested(n => n + 1) },
        { label: "命令中心…", palette: "snippets commands 片段", shortcut: "Ctrl+Shift+P", onClick: () => setCommandCenterVisible(true) },
        { label: "批量命令…", onClick: () => setBatchCommandVisible(true) },
        { label: "命令历史…", palette: "command history", onClick: () => setHistoryVisible(true) },
        { label: "AI 解释选区", disabled: !activeTab || activeTab.session.kind === "remoteDesktop", onClick: () => runTerminalAction("aiExplain"), separatorBefore: true },
        { label: "AI 分析选中的报错", disabled: !activeTab || activeTab.session.kind === "remoteDesktop", onClick: () => runTerminalAction("aiDiagnose") },
        { label: "发送键盘输入到所有会话", separatorBefore: true, checked: broadcastEnabled, disabled: tabs.length === 0, onClick: () => setBroadcastEnabled((value) => !value) },
        { label: wslFiles ? "打开 WSL 文件目录" : "SFTP 文件传输", checked: sftpVisible, disabled: !terminalAvailable, onClick: openSessionFiles },
        { label: "会话自动化…", separatorBefore: true, disabled: !activeTab, onClick: () => activeTab && handleEditSession(activeTab.session) },
        { label: "连接管理器…", palette: "connections", onClick: () => setConnectionManagerVisible(true) },
        { label: "传输管理器…", palette: "transfer queue 上传 下载", onClick: () => openTransferManager() },
        { label: "连接诊断…", disabled: !activeTab || wslFiles, onClick: () => activeTab && void runDiagnostic(activeTab.session) },
        { label: "工作区管理…", palette: "workspace", separatorBefore: true, onClick: () => setWorkspaceManagerVisible(true) },
      ],
    },
    {
      id: "options",
      label: "选项(O)",
      items: [
        { label: "设置…", palette: "settings preferences 外观", onClick: () => openSettings() },
        { label: "AI 服务设置…", onClick: () => openSettings("ai") },
        { label: "主题：跟随系统", separatorBefore: true, checked: preferences.theme === "system", onClick: () => updatePreferences({ ...preferences, theme: "system" }) },
        ...THEMES.map((theme) => ({ label: `主题：${theme.label}`, checked: preferences.theme === theme.value, onClick: () => updatePreferences({ ...preferences, theme: theme.value }) })),
        { label: "界面字号：增大", separatorBefore: true, disabled: preferences.uiFontSize >= 18, onClick: () => updatePreferences({ ...preferences, uiFontSize: preferences.uiFontSize + 1 }) },
        { label: "界面字号：减小", disabled: preferences.uiFontSize <= 12, onClick: () => updatePreferences({ ...preferences, uiFontSize: preferences.uiFontSize - 1 }) },
        { label: "界面字号：重置", onClick: () => updatePreferences({ ...preferences, uiFontSize: 14 }) },
      ],
    },
    {
      id: "window",
      label: "窗口(W)",
      items: [
        { label: "新建标签…", shortcut: "Ctrl+Shift+T", onClick: openSshSessionEditor },
        ...(activeTab ? [
          { label: wslFiles ? "重新打开 WSL 终端" : "重新连接", shortcut: "Ctrl+Shift+R", onClick: () => reconnectTab(activeTab.id) },
          { label: activeTab.locked ? "解锁当前标签" : "锁定当前标签", onClick: () => toggleTabLocked(activeTab.id) },
        ] : []),
        { label: "下一个标签", separatorBefore: true, shortcut: "Alt+→", disabled: tabs.length < 2, onClick: () => cycleTab(1) },
        { label: "上一个标签", shortcut: "Alt+←", disabled: tabs.length < 2, onClick: () => cycleTab(-1) },
        { label: "关闭当前标签", separatorBefore: true, shortcut: "Ctrl+Shift+W", disabled: !activeTab, onClick: () => activeTab && closeTab(activeTab.id) },
        { label: "关闭其他标签", disabled: tabs.length < 2, onClick: () => activeTab && closeOtherTabs(activeTab.id) },
        {
          label: "关闭已断开标签",
          disabled: !tabs.some((tab) => tab.state === "disconnected" || tab.state === "failed"),
          onClick: closeDisconnectedTabs,
        },
        { label: "关闭全部标签", disabled: tabs.length === 0, onClick: closeAllTabsWithConfirm },
        ...tabs.slice(0, 10).map((tab, index) => ({
          label: `${index + 1}  ${getTabLabel(tab)}`,
          shortcut: index < 9 ? `${IS_MACOS ? "⌘⌥" : "Alt+"}${index + 1}` : undefined,
          separatorBefore: index === 0,
          checked: tab.id === activeTabId,
          onClick: () => focusTab(tab.id),
        })),
      ],
    },
    {
      id: "help",
      label: "帮助(H)",
      items: [
        { label: "使用指南…", palette: "help 帮助", shortcut: "F1", onClick: () => openGuide() },
        { label: "终端里使用 AI…", onClick: () => openGuide("ai") },
        { label: "首次启动介绍…", onClick: () => setOnboardingVisible(true) },
        { label: "检查更新…", separatorBefore: true, onClick: openUpdateSettings },
        { label: "打开日志目录…", palette: "log 日志 诊断", onClick: () => { void api.openLogDirectory().catch((error) => setToast(String(error))); } },
        { label: "关于 xsh", onClick: () => setAboutVisible(true) },
      ],
    },
  ];

  const toolbarGroups: ToolbarGroup[] = [
    { label: "会话工具", actions: [
      { label: "文件", tooltip: wslFiles ? "在资源管理器中打开 WSL" : "SFTP 文件", icon: <FolderOpen />, disabled: !terminalAvailable, active: sftpVisible, onClick: openSessionFiles },
      { label: "资源", tooltip: "Linux 主机资源", icon: <Activity />, disabled: activeTab?.session.kind !== "ssh", active: sideTool === "resources", onClick: () => setSideTool(v => v === "resources" ? null : "resources") },
      { label: "助手", tooltip: "AI 助手", icon: <Bot />, active: aiVisible, onClick: () => setSideTool(v => v === "ai" ? null : "ai") },
    ] },
    { label: "工作区工具", actions: [
      { label: "命令", tooltip: "命令中心", icon: <Command />, onClick: () => setCommandCenterVisible(true) },
      { label: "传输", tooltip: "传输管理器", icon: <ArrowDownUp />, onClick: () => openTransferManager() },
    ] },
    { label: "应用", actions: [
      { label: "设置", tooltip: "设置", icon: <Settings2 />, onClick: () => openSettings() },
    ] },
  ];

  return (
    <main className="app-shell workbench">
      <header className="workbench-titlebar" data-tauri-drag-region>
        <span className="workbench-brand" data-tauri-drag-region>
          <img src={xshIcon} width="20" height="20" alt="" /><strong>XSH</strong>
        </span>
        {!sidebarVisible && <button className="workbench-icon-button" onClick={toggleSidebar}
          aria-label="显示会话管理器" title="显示会话管理器"><PanelLeftOpen size={17} /></button>}
        <MenuBar menus={menuBarMenus} />
        <QuickConnect sessions={sessions} onOpen={openSession} onCreate={initialAddress => setSessionEditor({ mode: "ssh", initialAddress })} />
        <button className="workbench-icon-button" aria-label="工作区操作面板" title={IS_MACOS ? "工作区操作面板 (⌘⇧K)" : "工作区操作面板 (Ctrl+Shift+K)"} onClick={() => setPaletteVisible(true)}><Search size={16} /></button>
        <WindowControls />
      </header>
      <div className={`workspace ${sidebarVisible ? "" : "sidebar-hidden"}`}>
        {tabs.length > 0 ? <div className="workbench-commandbar tab-bar workbench-tabs" data-tauri-drag-region>
          <div className="tabs-scroll" data-tauri-drag-region>
            {tabs.map((tab) => (
              <button
                key={tab.id}
                ref={tab.id === activeTabId ? activeTabButton : undefined}
                aria-pressed={tab.id === activeTabId}
                className={`terminal-tab ${activeTabId === tab.id ? "active" : ""} ${draggedTabId === tab.id ? "dragging" : ""} ${tab.locked ? "locked" : ""} ${tab.color ? "has-custom-color" : ""} ${tab.alert ? "triggered" : ""}`}
                style={tab.color ? { "--tab-accent": tab.color } as CSSProperties : undefined}
                draggable
                title={`${getTabLabel(tab)} · ${connectionStateLabel(tab.state)}${tab.locked ? " · 已锁定" : ""}${tab.alert ? ` · 触发：${tab.alert.label}（${tab.alert.count}）` : ""}\n${sessionEndpoint(tab.session)}\n拖拽标签可调整顺序，双击可重命名`}
                onClick={() => focusTab(tab.id)}
                onDoubleClick={(event) => {
                  event.preventDefault();
                  renameTab(tab);
                }}
                onDragStart={(event) => {
                  setDraggedTabId(tab.id);
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", tab.id);
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  const sourceId = event.dataTransfer.getData("text/plain") || draggedTabId;
                  if (sourceId) reorderTabs(sourceId, tab.id);
                  setDraggedTabId(null);
                }}
                onDragEnd={() => setDraggedTabId(null)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setTabContextMenu({ x: event.clientX, y: event.clientY, tabId: tab.id });
                }}
                onAuxClick={(event) => {
                  if (event.button === 1 && !tab.locked) {
                    event.preventDefault();
                    closeTab(tab.id);
                  }
                }}
              >
                <span className={`connection-dot ${tab.state}`} />
                <span>{getTabLabel(tab)}</span>
                {tab.alert && <span className="tab-trigger" title={`${tab.alert.label} · 已命中 ${tab.alert.count} 次`}><BellRing size={11} /></span>}
                {tab.locked ? (
                  <span className="tab-lock" title="标签已锁定"><Lock size={11} /></span>
                ) : (
                  <span
                    className="tab-close"
                    onClick={(event) => { event.stopPropagation(); closeTab(tab.id); }}
                    onDoubleClick={(event) => event.stopPropagation()}
                  ><X size={12} /></span>
                )}
              </button>
            ))}
            <button className="tab-new-button" onClick={openSshSessionEditor} title="新建会话标签" aria-label="新建会话标签"><Plus size={15} /></button>
          </div>
          <div className="pane-controls" aria-label="终端布局">
            {paneLayout !== "single" && <>
              <select value={secondaryTabId ?? ""} onChange={e => setSecondaryTabId(e.target.value || null)} aria-label="选择分屏会话">
                {tabs.filter(tab => tab.id !== activeTabId).map(tab => <option key={tab.id} value={tab.id}>{getTabLabel(tab)}</option>)}
              </select>
              <button onClick={() => updatePaneLayout("single")} title="返回单终端" aria-label="单终端"><Square size={15} /></button>
            </>}
            <button disabled={!canSplit} aria-pressed={paneLayout === "vertical"} onClick={() => updatePaneLayout("vertical")} title={splitLabel("左右分屏")} aria-label={splitLabel("左右分屏")}><Columns2 size={15} /></button>
            <button disabled={!canSplit} aria-pressed={paneLayout === "horizontal"} onClick={() => updatePaneLayout("horizontal")} title={splitLabel("上下分屏")} aria-label={splitLabel("上下分屏")}><Rows2 size={15} /></button>
            {terminalAvailable && <button title="终端操作" aria-label="终端操作" aria-haspopup="menu" onClick={event => {
              const { right, bottom } = event.currentTarget.getBoundingClientRect();
              window.dispatchEvent(new CustomEvent("xsh:terminal-action", { detail: { kind: "tools", x: right, y: bottom + 4, opener: event.currentTarget } }));
            }}><Ellipsis size={17} /></button>}
          </div>
        </div> : <div className="workbench-commandbar workbench-start-actions" data-tauri-drag-region>
          <button type="button" className="workbench-icon-button" onClick={openSshSessionEditor}><Plus size={15} aria-hidden="true" />新建会话</button>
          <button type="button" className="workbench-icon-button" onClick={() => setWorkspaceManagerVisible(true)}><History size={15} aria-hidden="true" />恢复工作区</button>
        </div>}
        {sidebarVisible && <SessionSidebar
          onCollapse={toggleSidebar}
          groups={groups}
          sessions={sessions}
          activeSessionId={activeTab?.session.id}
          activityBySessionId={activityBySessionId}
          onOpen={openSession}
          onOpenGroup={openGroupSessions}
          onDiagnose={(session) => void runDiagnostic(session)}
          onEdit={handleEditSession}
          onCreateSession={openNewSessionEditor}
          onImportSshConfig={() => setSshConfigVisible(true)}
          onCreateGroup={createGroup}
          onDuplicate={duplicateSession}
          onToggleFavorite={toggleFavorite}
          onDeleteSession={deleteSession}
          onMoveSessions={moveSessionsToGroup}
          onMoveGroup={moveGroup}
          onSetFavorite={setSessionsFavorite}
          onDeleteSessions={deleteSessions}
          onBatchEdit={(selected) => setBatchEditorSessions(selected)}
          onRenameGroup={renameGroup}
          onDeleteGroup={deleteGroup}
        />}

        <ErrorBoundary area="workspace">
        <div className="terminal-column">
        <section className={`terminal-workspace${activeTab ? " has-connection-route" : ""}`} inert={sftpVisible && fileWorkspaceExpanded}>
          {activeTab && <ConnectionRoute session={activeTab.session} state={activeTab.state} label={connectionStateLabel(activeTab.state)} />}
          <div
            ref={terminalStageRef}
            className={`terminal-stage ${paneLayout !== "single" ? `split-${paneLayout}` : ""}`}
            style={paneLayout === "vertical"
              ? { gridTemplateColumns: `minmax(0, ${splitRatio}fr) minmax(0, ${100 - splitRatio}fr)` }
              : paneLayout === "horizontal"
                ? { gridTemplateRows: `minmax(0, ${splitRatio}fr) minmax(0, ${100 - splitRatio}fr)` }
                : undefined}
          >
            <Suspense fallback={<div className="terminal-loading">正在加载终端引擎…</div>}>
              {tabs.map((tab) => {
                const paneVisible = paneLayout === "single"
                  ? tab.id === activeTabId
                  : tab.id === activeTabId || tab.id === secondaryTabId;
                if (tab.session.kind === "remoteDesktop") {
                  return (
                    <RemoteDesktopPaneHost
                      key={`${tab.id}:${tab.connectionVersion}`}
                      tab={tab}
                      visible={paneVisible}
                      focused={tab.id === activeTabId}
                      connectionEnabled={tab.state !== "queued"}
                      onStateChange={handleTerminalStateChange}
                      onConnectionChange={handleTerminalConnectionChange}
                      onFocus={handleTerminalFocus}
                      onEditSession={handleEditSession}
                    />
                  );
                }
                if (tab.session.kind === "sftp" || tab.session.kind === "ftp") {
                  // Standalone file sessions render the file panel as the MAIN
                  // content (they have no terminal / shell to show). This must
                  // not depend on the right-side tool panel, which stays hidden
                  // for these sessions — otherwise the tab body is an empty
                  // black pane and the panel never mounts (so it never
                  // connects or reports an error).
                  return (
                    <div
                      key={`${tab.id}:${tab.connectionVersion}`}
                      className="terminal-stage-pane file-session-pane"
                      hidden={!paneVisible}
                    >
                      <Suspense fallback={<div className="panel-message">正在加载文件面板…</div>}>
                        <SftpPanel session={tab.session}
                          terminalConnectionId={null}
                          locationRequest={remoteLocationRequest?.sessionId === tab.session.id ? remoteLocationRequest : null}
                          terminalDirectory={null}
                          onOpenTerminalDirectory={() => undefined}
                          globalTransferConcurrency={preferences.globalSftpTransferConcurrency}
                          expanded
                          onExpandedChange={() => undefined}
                          onClose={() => closeFileSessionTab(tab.id)}
                          onToast={setToast}
                          onConnectionStateChange={(state) => handleTerminalStateChange(tab.id, state)} />
                      </Suspense>
                    </div>
                  );
                }
                return (
                <TerminalPaneHost
                  key={`${tab.id}:${tab.connectionVersion}`}
                  tab={tab}
                  preferences={terminalPreferences}
                  visible={paneVisible}
                  focused={tab.id === activeTabId}
                  connectionEnabled={tab.state !== "queued"}
                  command={pendingTerminalCommands[tab.id] ?? null}
                  onStateChange={handleTerminalStateChange}
                  onConnectionChange={handleTerminalConnectionChange}
                  onFocus={handleTerminalFocus}
                  onCommandResult={handleCommandResult}
                  onTrigger={handleTerminalTrigger}
                  onEditSession={handleEditSession}
                  onDiagnose={runDiagnostic}
                  onAiRequest={handleAiRequest}
                  initialExecutions={terminalExecutions[tab.id]}
                  onExecutionsChange={handleExecutionsChange}
                  onDirectoryChange={handleDirectoryChange}
                />
                );
              })}
            </Suspense>
            {paneLayout !== "single" && secondaryTabId && (
              <div
                ref={splitDividerRef}
                className={`split-divider ${paneLayout}`}
                style={paneLayout === "vertical" ? { left: `${splitRatio}%` } : { top: `${splitRatio}%` }}
                role="separator"
                aria-orientation={paneLayout === "vertical" ? "vertical" : "horizontal"}
                aria-label="调整终端分屏比例"
                tabIndex={0}
                aria-valuemin={MIN_SPLIT_RATIO} aria-valuemax={MAX_SPLIT_RATIO} aria-valuenow={splitRatio}
                aria-valuetext={`${splitRatio}%`}
                title="拖拽或按方向键调整分屏比例，双击恢复 50%"
                onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                  const [less, more] = paneLayout === "vertical" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
                  if (event.key !== less && event.key !== more) return;
                  event.preventDefault();
                  updateSplitRatio(splitRatio + (event.key === more ? 5 : -5));
                }}
                onPointerDown={beginSplitResize}
                onDoubleClick={() => updateSplitRatio(50)}
              />
            )}
            {!activeTab && (
              <WelcomePanel sessions={sessions} onOpen={openSession} onCreate={openSshSessionEditor}
                onOpenGuide={openGuide} />
            )}
          </div>
          <QuickCommandBar
            manageRequested={quickCommandsManageRequested}
            items={quickCommands}
            canSend={canExecuteCommand}
            unavailableReason={commandExecutionUnavailableReason}
            targetName={activeTab?.session.name ?? null}
            terminalShortcutMode={preferences.terminalShortcutMode}
            broadcastEnabled={broadcastEnabled}
            broadcastTargetCount={connectedTerminalTabs.length}
            onChange={saveQuickCommands}
            onSend={sendQuickCommand}
            onToast={setToast}
          />
        </section>

        {(sideTool !== null || aiPanelMounted) && (
          <RightToolPanel tool={sideTool ?? "ai"} visible={sideTool !== null}
            expanded={sftpVisible && fileWorkspaceExpanded}
            onCollapseFiles={() => setFileWorkspaceExpanded(false)}
            onOpenAiSettings={() => openSettings("ai")}
            onClose={() => setSideTool(null)}>
            {sftpVisible && activeTab?.session.kind === "ssh" && (
              <Suspense fallback={<div className="panel-message">正在加载文件面板…</div>}>
                <SftpPanel key={`${activeTab.session.id}:${sessionEndpoint(activeTab.session)}`} session={activeTab.session}
                  terminalConnectionId={activeTab.state === "connected" ? connectionIds[activeTab.id] : null}
                  locationRequest={remoteLocationRequest?.sessionId === activeTab.session.id ? remoteLocationRequest : null}
                  terminalDirectory={terminalDirectories[activeTab.id]?.connectionId === connectionIds[activeTab.id] ? terminalDirectories[activeTab.id]?.path : null}
                  onOpenTerminalDirectory={(path) => {
                    const command = directoryCommand(path);
                    if (command) void sendAiDraft(command, activeTab.id, activeTab.connectionVersion, connectionIds[activeTab.id] ?? null).catch((caught) => setToast(String(caught)));
                  }}
                  globalTransferConcurrency={preferences.globalSftpTransferConcurrency}
                  expanded={fileWorkspaceExpanded}
                  onExpandedChange={setFileWorkspaceExpanded}
                  onClose={() => setSftpVisible(false)} onToast={setToast} />
              </Suspense>
            )}
            {sideTool === "resources" && activeTab?.session.kind === "ssh" && <Suspense fallback={<div className="panel-message">正在加载主机资源…</div>}>
              <HostResourcePanel key={`${activeTab.id}:${connectionIds[activeTab.id] ?? ""}:${activeTab.state}`}
                name={getTabLabel(activeTab)} connectionId={activeTab.state === "connected" ? connectionIds[activeTab.id] ?? null : null} />
            </Suspense>}
            {(aiVisible || aiPanelMounted) && <div className="right-tool-page" hidden={!aiVisible}>
              <Suspense fallback={<div className="panel-message">正在加载 AI 助手…</div>}>
                <AiAssistantPanel
                  openTabIds={tabs.filter((tab) => tab.session.kind !== "remoteDesktop").map((tab) => tab.id)}
                  target={activeTab && activeTab.session.kind !== "remoteDesktop" ? { tabId: activeTab.id, name: activeTab.session.name, connectionVersion: activeTab.connectionVersion, connectionId: connectionIds[activeTab.id] ?? null, connected: activeTab.state === "connected" && Boolean(connectionIds[activeTab.id]), host: sessionEndpoint(activeTab.session), directory: terminalDirectories[activeTab.id]?.connectionId === connectionIds[activeTab.id] ? terminalDirectories[activeTab.id]?.path : null } : null}
                  executions={activeTab ? terminalExecutions[activeTab.id] ?? [] : []}
                  onAnalyzeExecution={(record) => { const context = executionAiContext(record); if (activeTab && record.connectionId === connectionIds[activeTab.id] && context !== null) handleAiRequest(activeTab.id, "diagnose", context, "execution"); }}
                  onSuggestNextExecution={(record) => { const context = executionAiContext(record); if (activeTab && record.connectionId === connectionIds[activeTab.id] && context !== null) window.dispatchEvent(new CustomEvent("xsh:execution-next-command", { detail: { connectionId: record.connectionId, context } })); }}
                  contextRequest={aiContextRequest} onOpenSettings={() => openSettings("ai")}
                  onContextConsumed={(requestId) => setAiContextRequest((current) => current?.id === requestId ? null : current)}
                  onRequestSelection={(mode) => runTerminalAction("aiSelection", mode)}
                  onRequestRecentOutput={(mode) => runTerminalAction("aiRecentOutput", mode)}
                  onClose={() => setSideTool(null)} onSendDraft={sendAiDraft} />
              </Suspense>
            </div>}
          </RightToolPanel>
        )}
        </div>
        </ErrorBoundary>
        <AppToolbar groups={toolbarGroups} />
      </div>

      {tabContextMenu && (() => {
        const contextTab = tabs.find((tab) => tab.id === tabContextMenu.tabId);
        const contextIndex = tabs.findIndex((tab) => tab.id === tabContextMenu.tabId);
        if (!contextTab) return null;
        return (
          <ContextMenu
            x={tabContextMenu.x}
            y={tabContextMenu.y}
            onClose={() => setTabContextMenu(null)}
            items={[
              { label: contextTab.session.kind === "wsl" ? "重新打开 WSL 终端" : "重新连接", onClick: () => reconnectTab(contextTab.id) },
              { label: "复制当前连接", onClick: () => duplicateTab(contextTab.id) },
              { label: "重命名标签", onClick: () => renameTab(contextTab) },
              { label: "设置标签颜色", onClick: () => setTabColor(contextTab) },
              { label: "编辑会话", onClick: () => handleEditSession(contextTab.session) },
              {
                label: contextTab.locked ? "解锁标签" : "锁定标签",
                onClick: () => toggleTabLocked(contextTab.id),
                separatorBefore: true,
              },
              { label: contextTab.locked ? "关闭当前标签（请先解锁）" : "关闭当前标签", onClick: () => closeTab(contextTab.id) },
              { label: "关闭左侧标签", onClick: () => closeTabsToLeft(contextTab.id), danger: contextIndex > 0 },
              { label: "关闭右侧标签", onClick: () => closeTabsToRight(contextTab.id), danger: contextIndex < tabs.length - 1 },
              { label: "关闭其他标签", onClick: () => closeOtherTabs(contextTab.id), danger: tabs.length > 1 },
              { label: "关闭已断开标签", onClick: closeDisconnectedTabs, danger: tabs.some((tab) => tab.state === "disconnected" || tab.state === "failed"), separatorBefore: true },
              {
                label: "关闭全部标签",
                onClick: () => {
                  if (tabs.length <= 1) {
                    closeAllTabs();
                    return;
                  }
                  void confirmDialog({
                    title: "关闭全部标签",
                    message: `确定关闭全部 ${tabs.length} 个标签？`,
                    danger: true,
                    confirmLabel: "全部关闭",
                  }).then((confirmed) => {
                    if (confirmed) closeAllTabs();
                  });
                },
                danger: true,
                separatorBefore: true,
              },
            ]}
          />
        );
      })()}

      <WorkspaceStatusBar
        onOpenTransfers={openTransferManager}
        onCheckUpdates={openUpdateSettings}
        loading={loading}
        connection={activeTab ? {
          name: getTabLabel(activeTab),
          endpoint: activeTab.session.kind === "remoteDesktop"
            ? activeTab.session.remoteDesktop?.targetHost ?? activeTab.session.host
            : sessionEndpoint(activeTab.session),
          state: activeTab.state,
          label: connectionStateLabel(activeTab.state),
          protocol: wslFiles ? "WSL" : activeTab.session.kind === "remoteDesktop" ? (activeTab.session.remoteDesktop?.kind ?? "远程桌面").toUpperCase() : activeTab.session.kind === "ftp" ? "FTP" : activeTab.session.kind === "sftp" ? "SFTP" : "SSH2",
        } : null}
        openCount={tabs.length}
        connectedCount={connectedTabs.length}
        broadcastCount={broadcastEnabled ? connectedTerminalTabs.length : null}
        workspace={workspaceOpening ? {
          name: workspaceOpening.name,
          finished: tabs.filter((tab) => workspaceOpening.sessionIds.includes(tab.session.id) && !["queued", "connecting", "reconnecting", "waiting-network", "authenticating", "awaitingHostKey"].includes(tab.state)).length,
          total: workspaceOpening.sessionIds.length,
          omitted: workspaceOpening.omitted,
        } : null}
      />

      <Suspense fallback={null}>
      {connectionManagerVisible && (
        <ConnectionManagerModal
          items={tabs.map((tab) => ({
            id: tab.id,
            name: getTabLabel(tab),
            state: tab.state,
            locked: tab.locked,
            focused: tab.id === activeTabId,
          }))}
          onFocus={focusTab}
          onReconnect={reconnectTab}
          onCloseTab={closeTab}
          onReconnectDisconnected={reconnectDisconnectedTabs}
          onCloseDisconnected={closeDisconnectedTabs}
          onClose={() => setConnectionManagerVisible(false)}
        />
      )}

      {portForwardVisible && activeTab?.session.kind === "ssh" && connectionIds[activeTab.id] && (
        <PortForwardModal
          connectionId={connectionIds[activeTab.id]!}
          session={activeTab.session}
          onClose={() => setPortForwardVisible(false)}
          onToast={setToast}
          onUpdateSession={updateForwardProfiles}
        />
      )}

      {remoteDesktopVisible && activeTab && activeTab.session.kind !== "wsl" && connectionIds[activeTab.id] && (
        <RemoteDesktopModal
          key={connectionIds[activeTab.id]}
          connectionId={connectionIds[activeTab.id]!}
          session={activeTab.session}
          onClose={() => setRemoteDesktopVisible(false)}
          onToast={setToast}
          onUpdateSession={updateRemoteDesktop}
        />
      )}

      {paletteVisible && <WorkspacePalette menus={menuBarMenus} sessions={sessions}
        tabs={tabs.map(tab => ({ id: tab.id, name: getTabLabel(tab), session: tab.session }))}
        onOpen={openSession} onFocusTab={focusTab} onClose={() => setPaletteVisible(false)} />}
      {commandCenterVisible && (
        <CommandCenterModal
          commands={commands}
          activeSessionName={activeTab?.session.name ?? null}
          activeSessionAddress={activeTab ? sessionEndpoint(activeTab.session) : null}
          broadcastEnabled={broadcastEnabled}
          broadcastTargetCount={connectedTerminalTabs.length}
          canExecute={canExecuteCommand}
          executionUnavailableReason={commandExecutionUnavailableReason}
          onChange={saveCommands}
          onExecute={queueCommandForActiveTerminal}
          onClose={() => setCommandCenterVisible(false)}
          onToast={setToast}
        />
      )}

      {batchCommandVisible && <BatchCommandModal
        targets={batchCommandTargets}
        run={batchCommandRun}
        onExecute={runBatchCommand}
        onClose={() => setBatchCommandVisible(false)}
        onToast={setToast}
      />}

      {historyVisible && (
        <CommandHistoryModal
          entries={commandHistory}
          activeSessionId={activeTab?.session.id ?? null}
          canExecute={canExecuteCommand}
          executionUnavailableReason={commandExecutionUnavailableReason}
          onExecute={(entry) => {
            setHistoryVisible(false);
            queueTextForActiveTerminal("历史命令", entry.command, "命令历史");
          }}
          onClear={() => {
            saveCommandHistory([]);
            setCommandHistory([]);
            setToast("命令历史已清空。");
          }}
          onClose={() => setHistoryVisible(false)}
          onToast={setToast}
        />
      )}

      {sshConfigVisible && (
        <SshConfigModal
          sessions={sessions}
          onClose={() => setSshConfigVisible(false)}
          onImport={importSshConfigEntries}
        />
      )}

      {diagnosticSession && (
        <DiagnosticModal
          session={diagnosticSession}
          report={diagnosticReport}
          loading={diagnosticLoading}
          error={diagnosticError}
          onRetry={() => void runDiagnostic(diagnosticSession)}
          onClose={() => {
            setDiagnosticSession(null);
            setDiagnosticReport(null);
            setDiagnosticError(null);
          }}
        />
      )}

      {onboardingVisible && (
        <OnboardingModal
          onCreateSession={openOnboardingSessionEditor}
          onOpenSshConfig={openOnboardingSshConfig}
          onDismiss={dismissOnboarding}
        />
      )}

      {aboutVisible && (
        <Suspense fallback={null}>
          <AboutModal version={version} onClose={() => setAboutVisible(false)} />
        </Suspense>
      )}

      {guideVisible && <BeginnerGuide open initialTopic={guideTopic}
        connectedSessionName={activeTab?.state === "connected" && activeTab.session.kind !== "remoteDesktop" ? activeTab.session.name : null}
        onClose={() => setGuideVisible(false)} onCreateSession={openSshSessionEditor}
        onOpenFiles={() => wslFiles ? openSessionFiles() : setSftpVisible(true)} onOpenAi={() => setSideTool("ai")}
        onOpenSettings={openSettings} onManageQuickCommands={() => setQuickCommandsManageRequested((current) => current + 1)}
        onImportSessions={() => void importSessions()} />}

      {sessionFileDialog && <Suspense fallback={null}>
        <SessionMigrationDialog mode={sessionFileDialog.mode} path={sessionFileDialog.path}
          preferences={preferences} busy={sessionFileBusy} setBusy={setSessionFileBusy}
          onComplete={message => void finishSessionFile(message)}
          onClose={() => !sessionFileBusy && setSessionFileDialog(null)} />
      </Suspense>}

      {transferManagerVisible && (
        <TransferManagerModal initialFilter={transferManagerFilter} onClose={() => setTransferManagerVisible(false)} onToast={setToast} onLocateRemote={(transfer) => {
          const session = sessions.find((candidate) => candidate.id === transfer.sessionId && `${candidate.host.toLowerCase()}:${candidate.port}` === transfer.endpoint);
          if (!session || session.kind !== "ssh") { setToast("原会话已移除或地址已变化，请手动打开对应主机查看目录。"); return; }
          const directory = transfer.remotePath.slice(0, transfer.remotePath.lastIndexOf("/")) || "/";
          setRemoteLocationRequest({ id: crypto.randomUUID(), sessionId: session.id, path: directory });
          openSession(session); setSideTool("files"); setTransferManagerVisible(false);
        }} />
      )}

      {settingsVisible && (
        <SettingsModal
          preferences={preferences}
          onSave={updatePreferences}
          onClose={() => setSettingsVisible(false)}
          onToast={setToast}
          initialSection={settingsInitialSection}
        />
      )}

      {batchEditorSessions.length > 0 && (
        <SessionBatchEditorModal
          sessions={batchEditorSessions}
          onApply={(updates) => applyBatchSessionUpdates(batchEditorSessions, updates)}
          onClose={() => setBatchEditorSessions([])}
        />
      )}

      {workspaceManagerVisible && (
        <WorkspaceManagerModal
          currentSnapshot={currentWorkspaceSnapshot}
          onOpen={openNamedWorkspace}
          onClose={() => setWorkspaceManagerVisible(false)}
          onToast={setToast}
        />
      )}

      {groupEditor && (
        <GroupEditorModal
          groups={groups}
          mode={groupEditor.mode}
          group={groupEditor.mode === "rename" ? groupEditor.group : undefined}
          parentId={groupEditor.mode === "create" ? groupEditor.parentId : undefined}
          onClose={() => setGroupEditor(null)}
          onSubmit={saveGroup}
        />
      )}

      {sessionEditor && (
        <SessionEditor
          groups={groups}
          sessions={sessions}
          {...sessionEditor}
          onClose={() => setSessionEditor(null)}
          onSaved={async (saved) => {
            // SessionEditor returns the fully persisted session, including the
            // new credentialRef. Replace the in-memory tab snapshot before
            // refreshing the sidebar; otherwise an already-open tab keeps the
            // old authentication object and reconnects without a password.
            setTabs((current) =>
              current.map((tab) =>
                tab.session.id === saved.id
                  ? {
                      ...tab,
                      session: saved,
                      state: "connecting",
                      connectionVersion: tab.connectionVersion + 1,
                    }
                  : tab,
              ),
            );
            setSessionEditor(null);

            await refresh();
            setToast(`已保存会话：${saved.name}。`);
          }}
          onSavedAndConnect={async (saved) => {
            setSessionEditor(null);

            await refresh();
            openSession(saved);
            setToast(`已保存并连接：${saved.name}`);
          }}
          onDeleted={async (sessionId) => {
            const deletedTab = tabs.find((tab) => tab.session.id === sessionId);
            if (deletedTab) closeTab(deletedTab.id, true);
            setSessionEditor(null);
            await refresh();
            setToast("会话已删除，关联的 XSH 本地凭据已清理。");
          }}
        />
      )}
      </Suspense>
      {toast && <button className="toast" role="status" aria-live="polite" onClick={() => setToast(null)}>{toast}<X size={13} /></button>}
      <DialogHost />
      <ModalFocusManager />
    </main>
  );
}

export default App;
