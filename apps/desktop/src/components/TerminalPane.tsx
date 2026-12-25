import type { AuthChallenge } from "../types";
import { AuthChallengeForm } from "./AuthChallengeForm";
import { LocalCommandInput } from "./LocalCommandInput";
import { TerminalInputWriter } from "../terminal-input-writer";
import { backgroundTerminalOutput } from "../terminal-background-output";
import { sessionEndpoint } from "../session-display";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { Channel } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import { Activity, ArrowDownToLine, Bot, CaseSensitive, ChevronDown, ChevronUp, Copy, History, Keyboard, Minus, Plus, RefreshCw, RotateCcw, Search, Sparkles, WholeWord, X } from "lucide-react";
import { api } from "../api";
import { writeClipboardText } from "../clipboard";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import type { AppPreferences } from "../preferences";
import { isTerminalEvent, type SavedSession, type TerminalEvent } from "../types";
import { decodeTerminalKeyMapping, normalizeTerminalCommand } from "../terminal-command";
import { matchesTerminalShortcut, TerminalTriggerMatcher } from "../terminal-trigger";
import { IS_MACOS, tabShortcutIndex } from "../platform";
import { confirmDialog, hostKeyDialog } from "./DialogHost";
import { BoundedSessionLogBuffer } from "../session-log-buffer";
import { CumulativeTerminalOutputAcknowledger } from "../terminal-output-ack";
import { readRecentTerminalOutput } from "../terminal-context";
import { loadCommandHistory, recordCommandHistory } from "../command-history";
import { completionSuffix, safeCompletionCommand, sameTerminalPrompt, SHELL_INTEGRATION_COMMAND, TerminalPromptTracker, type TerminalPromptSnapshot } from "../terminal-completion";
import { TerminalCommandSuggestions, type TerminalCommandSuggestionsHandle } from "./TerminalCommandSuggestions";
import { TerminalExecutionLedger, executionAiContext, type TerminalExecution, type TerminalExecutionRequest } from "../terminal-execution";
import { TerminalExecutionList } from "./TerminalExecutionList";
import "@xterm/xterm/css/xterm.css";
import "./terminal-pane-layout.css";
import { resolveTerminalTheme } from "../themes";
import { resolveTerminalFontFamily } from "../terminal-fonts";
import { parseTerminalDirectory } from "../directory-workspace";

export interface TerminalCommandRequest {
  id: string;
  connectionId: string | null;
  text: string;
  batchRunId?: string;
  targetTabId?: string;
}

interface TerminalPaneProps {
  session: SavedSession;
  preferences: AppPreferences;
  visible: boolean;
  focused: boolean;
  connectionEnabled: boolean;
  command: TerminalCommandRequest | null;
  onStateChange: (state: string) => void;
  onConnectionChange?: (connectionId: string | null) => void;
  onFocus?: () => void;
  onCommandResult: (result: { id: string; ok: boolean; error?: string; batchRunId?: string; targetTabId?: string }) => void;
  onTrigger?: (event: { triggerId: string; label: string; matchedText: string }) => void;
  onEditSession?: (session: SavedSession) => void;
  onDiagnose?: (session: SavedSession) => void;
  onAiRequest?: (mode: "explain" | "diagnose" | "command", text: string, source?: "selection" | "recent-output" | "execution") => void;
  initialExecutions?: readonly TerminalExecution[];
  onExecutionsChange?: (records: readonly TerminalExecution[]) => void;
  onDirectoryChange?: (connectionId: string | null, directory: string | null) => void;
}

type OutputAcknowledge = (bytes: number) => void;

interface PendingTerminalOutput {
  text: string;
  bytes: number;
  acknowledge: OutputAcknowledge;
}

export function TerminalPane({
  session,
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
}: TerminalPaneProps) {
  const isWsl = session.kind === "wsl";
  const [wslShellEnded, setWslShellEnded] = useState(false);
  const [wslStarting, setWslStarting] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const webglTerminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const connectionIdRef = useRef<string | null>(null);
  const [connectionIdForUi, setConnectionIdForUi] = useState<string | null>(null);
  const [localInputOwner, setLocalInputOwner] = useState<string | null>(null);
  const sendLocalLine = useRef<((owner: string, line: string) => Promise<void>) | null>(null);
  const connectionEnabledRef = useRef(connectionEnabled);
  connectionEnabledRef.current = connectionEnabled;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const rescheduleOutputRef = useRef<(() => void) | null>(null);
  const reconnectAllowedRef = useRef(true);
  const reconnectRef = useRef<(() => void) | null>(null);
  const lastCommandIdRef = useRef<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [connectionNotice, setConnectionNotice] = useState<string | null>(null);
  const [searchVisible, setSearchVisible] = useState(false);
  const [searchValue, setSearchValue] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchFlags, setSearchFlags] = useState({ caseSensitive: false, wholeWord: false });
  const [searchResults, setSearchResults] = useState<{ index: number; count: number } | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number; y: number; tools?: boolean; trigger?: HTMLElement; selected?: number;
  } | null>(null);
  const [authChallenge, setAuthChallenge] = useState<AuthChallenge | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const [sessionLog] = useState(() => new BoundedSessionLogBuffer());
  const preferencesRef = useRef(preferences);
  const onAiRequestRef = useRef(onAiRequest);
  onAiRequestRef.current = onAiRequest;
  const onDirectoryChangeRef = useRef(onDirectoryChange);
  onDirectoryChangeRef.current = onDirectoryChange;
  preferencesRef.current = preferences;
  const sessionFontEnabled = preferences.useSessionTerminalFont;
  const fontFamily = resolveTerminalFontFamily(sessionFontEnabled
    ? session.terminal.fontFamily?.trim() || preferences.terminalFontFamily
    : preferences.terminalFontFamily);
  const baseFontSize = sessionFontEnabled ? session.terminal.fontSize || preferences.terminalFontSize : preferences.terminalFontSize;
  const currentFontSizeRef = useRef(baseFontSize);
  const [promptTracker] = useState(() => new TerminalPromptTracker());
  const [executionLedger] = useState(() => new TerminalExecutionLedger(initialExecutions));
  const [executions, setExecutions] = useState(() => executionLedger.getSnapshot());
  const [executionsVisible, setExecutionsVisible] = useState(false);
  const onExecutionsChangeRef = useRef(onExecutionsChange);
  onExecutionsChangeRef.current = onExecutionsChange;
  const publishExecutions = () => {
    const records = executionLedger.getSnapshot();
    setExecutions(records);
    onExecutionsChangeRef.current?.(records);
  };
  const [promptSnapshot, setPromptSnapshot] = useState<TerminalPromptSnapshot>({
    connectionId: null, promptId: 0, revision: 0, integrated: false, phase: "unknown", command: null, ready: false,
  });
  const [suggestionStyle, setSuggestionStyle] = useState<CSSProperties>({ left: 10, bottom: 12 });
  const suggestionsRef = useRef<TerminalCommandSuggestionsHandle>(null);
  const publishPromptRef = useRef<(() => void) | null>(null);
  const sendCommandRef = useRef<((text: string, source: "ai" | "command", executionId?: string) => Promise<void>) | null>(null);
  const setupShellRef = useRef<((owner: TerminalPromptSnapshot) => Promise<void>) | null>(null);

  const readPromptSnapshot = (): TerminalPromptSnapshot => {
    const terminal = terminalRef.current;
    return terminal
      ? promptTracker.snapshot(connectionIdRef.current, terminal.buffer.active)
      : { ...promptSnapshot, connectionId: null, ready: false };
  };

  const openCommandSuggestions = () => {
    terminalRef.current?.scrollToBottom();
    publishPromptRef.current?.();
    suggestionsRef.current?.open();
  };

  const acceptCommandSuggestion = (text: string, owner: TerminalPromptSnapshot): boolean => {
    if (!visible || !focused || authChallenge) return false;
    const suffix = completionSuffix(text, owner, readPromptSnapshot());
    const terminal = terminalRef.current;
    if (!suffix || !terminal) return false;
    terminal.scrollToBottom();
    terminal.paste(suffix);
    terminal.focus();
    return true;
  };

  const applyTerminalFontSize = (value: number) => {
    const next = Math.min(32, Math.max(10, Math.round(value)));
    currentFontSizeRef.current = next;
    const terminal = terminalRef.current;
    if (terminal) terminal.options.fontSize = next;
    window.requestAnimationFrame(() => {
      fitAddonRef.current?.fit();
      terminalRef.current?.focus();
    });
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let resizeTimer: number | undefined;
    let fitFrame: number | undefined;
    let fitTimer: number | undefined;
    let inputTimer: number | undefined;
    let reconnectTimer: number | undefined;
    let noticeTimer: number | undefined;
    let wakeCheckTimer: number | undefined;
    let selectionCopyTimer: number | undefined;
    let outputFlushFrame: number | undefined;
    let outputFlushTimer: number | undefined;
    let promptFrame: number | undefined;
    let pendingOutput: PendingTerminalOutput[] = [];
    let pendingOutputHead = 0;
    let pendingOutputBytes = 0;
    let lastOutputAt = -Infinity;
    const outputFrameBudgetBytes = 512 * 1024;
    // xterm can yield only between writes. Keep foreground writes short.
    const outputWriteBudgetBytes = 64 * 1024;
    const outputStatsEnabled = import.meta.env.DEV;
    let outputBytesSinceSample = 0;
    let outputChunksSinceSample = 0;
    let flushCountSinceSample = 0;
    let flushBytesSinceSample = 0;
    let flushDurationSinceSample = 0;
    let lastOutputSampleAt = performance.now();
    let pendingInput = "";
    let lastInputSentAt = -Infinity;
    let pendingExecutionIds: string[] = [];
    let writer: TerminalInputWriter | null = null;
    let connectGeneration = 0;
    let stopWslStartup: (() => void) | undefined;
    let reconnectAttempt = 0;
    let wasConnected = false;
    reconnectAllowedRef.current = true;
    let networkOnline = isWsl || navigator.onLine !== false;
    let connectPendingForNetwork = false;
    let currentState = "connecting";
    promptTracker.reset();
    let lastWakeCheckAt = Date.now();
    const triggerMatcher = new TerminalTriggerMatcher();
    setConnectionError(null);
    setConnectionNotice(null);
    sessionLog.reset([
      "XSH 会话日志 (XSH Session Log)",
      `会话 (Session): ${session.name}`,
      `${isWsl ? "发行版 (WSL)" : "主机 (Host)"}: ${sessionEndpoint(session)}`,
      `开始时间 (Started): ${new Date().toISOString()}`,
      "",
    ].join("\n"));

    const terminal = new Terminal({
      cursorBlink: true,
      cursorStyle: "block",
      // Keep the connection usable while local font files are decoded. Applying
      // the selected family after loading makes xterm measure its actual cells.
      fontFamily: "monospace",
      fontSize: currentFontSizeRef.current,
      lineHeight: preferences.terminalLineHeight,
      letterSpacing: 0,
      fontWeight: preferences.terminalFontWeight,
      fontWeightBold: preferences.terminalFontWeightBold,
      scrollback: preferencesRef.current.useSessionTerminalScrollback
        ? session.terminal.scrollbackLines
        : preferencesRef.current.terminalScrollbackLines,
      // The search addon's match highlights call registerDecoration.
      allowProposedApi: true,
      theme: resolveTerminalTheme(session.terminal.theme, preferences.theme, preferences.terminalTheme),
    });
    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    const webLinksAddon = new WebLinksAddon();
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    searchAddonRef.current = searchAddon;
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(searchAddon);
    terminal.loadAddon(webLinksAddon);
    terminal.open(host);
    const publishPrompt = () => {
      if (disposed || !visibleRef.current || document.hidden || promptFrame !== undefined) return;
      promptFrame = window.requestAnimationFrame(() => {
        promptFrame = undefined;
        if (disposed || !visibleRef.current || document.hidden) return;
        const next = promptTracker.snapshot(connectionIdRef.current, terminal.buffer.active);
        setPromptSnapshot((previous) => Object.keys(next).every((key) => next[key as keyof TerminalPromptSnapshot] === previous[key as keyof TerminalPromptSnapshot]) ? previous : next);
        const screen = next.phase === "prompt" ? host.querySelector(".xterm-screen")?.getBoundingClientRect() : null;
        const pane = screen ? host.parentElement?.getBoundingClientRect() : null;
        let position: CSSProperties = { left: 10, bottom: 12 };
        if (screen && pane && screen.height > 0) {
          const buffer = terminal.buffer.active;
          const cursorRow = buffer.baseY + buffer.cursorY - buffer.viewportY;
          const cellHeight = screen.height / terminal.rows;
          const cursorTop = screen.top - pane.top + cursorRow * cellHeight;
          if (cursorRow >= 0 && cursorRow < terminal.rows) {
            const spaceBelow = Math.max(0, pane.height - cursorTop - cellHeight - 14);
            const spaceAbove = Math.max(0, cursorTop - 38);
            const showBelow = spaceBelow >= 300 || spaceBelow >= spaceAbove;
            position = {
              left: Math.max(10, Math.min(pane.width - Math.min(570, pane.width - 20) - 10, screen.left - pane.left + buffer.cursorX * screen.width / terminal.cols)),
              ...(showBelow
                ? { top: cursorTop + cellHeight + 4, maxHeight: spaceBelow }
                : { bottom: Math.max(10, pane.height - cursorTop + 4), maxHeight: spaceAbove }),
            };
          }
        }
        setSuggestionStyle((previous) => JSON.stringify(previous) === JSON.stringify(position) ? previous : position);
      });
    };
    publishPromptRef.current = publishPrompt;
    const executionCursor = () => ({ buffer: terminal.buffer.active, marker: () => terminal.registerMarker(0) });
    const promptDisposable = terminal.parser.registerOscHandler(133, (data) => {
      const previous = executionLedger.getSnapshot();
      executionLedger.osc(data, executionCursor());
      if (previous !== executionLedger.getSnapshot()) publishExecutions();
      promptTracker.osc(data, terminal.buffer.active.cursorX, () => terminal.registerMarker(0));
      publishPrompt();
      return true;
    });
    const directoryDisposable = terminal.parser.registerOscHandler(7, (data) => {
      const directory = parseTerminalDirectory(data);
      if (directory && connectionIdRef.current) onDirectoryChangeRef.current?.(connectionIdRef.current, directory);
      return true;
    });
    const promptOutputDisposable = terminal.onWriteParsed(publishPrompt);
    const promptBufferDisposable = terminal.buffer.onBufferChange(() => {
      // A full-screen app can restore a buffer containing an old prompt. Its
      // input state must not be reused after the app exits.
      promptTracker.input("\x1b");
      publishPrompt();
    });
    const promptScrollDisposable = terminal.onScroll(publishPrompt);
    const searchResultsDisposable = searchAddon.onDidChangeResults((result) => {
      setSearchResults(result.resultCount > 0
        ? { index: result.resultIndex, count: result.resultCount }
        : null);
    });
    // The quick-command bar is a sibling grid row. Wait for that row and the
    // native window scale to settle before measuring cells; fitting immediately
    // after open can leave one fractional, visibly black strip at the bottom.
    const fitTerminal = () => {
      if (disposed || !visibleRef.current) return;
      fitAddon.fit();
      if (fitFrame !== undefined) window.cancelAnimationFrame(fitFrame);
      fitFrame = window.requestAnimationFrame(() => {
        fitFrame = undefined;
        if (!disposed && visibleRef.current) fitAddon.fit();
      });
    };
    fitTerminal();
    fitTimer = window.setTimeout(() => {
      fitTimer = undefined;
      fitTerminal();
    }, 80);

    const reportOutputStats = (force = false) => {
      if (!outputStatsEnabled) return;
      const now = performance.now();
      const elapsed = now - lastOutputSampleAt;
      if (!force && elapsed < 1_000) return;
      if (outputBytesSinceSample > 0 || flushCountSinceSample > 0) {
        const outputRate = elapsed > 0 ? Math.round((outputBytesSinceSample * 1_000) / elapsed) : 0;
        const averageFlushDuration = flushCountSinceSample > 0
          ? (flushDurationSinceSample / flushCountSinceSample).toFixed(1)
          : "0.0";
        console.debug(
          `[XSH] terminal output: ${outputRate} B/s, ${outputChunksSinceSample} chunks, ` +
          `${flushCountSinceSample} frame flushes, ${flushBytesSinceSample} B flushed, ` +
          `${averageFlushDuration} ms/flush`,
        );
      }
      outputBytesSinceSample = 0;
      outputChunksSinceSample = 0;
      flushCountSinceSample = 0;
      flushBytesSinceSample = 0;
      flushDurationSinceSample = 0;
      lastOutputSampleAt = now;
    };
    const compactPendingOutput = () => {
      if (pendingOutputHead === 0) return;
      if (pendingOutputHead >= pendingOutput.length) {
        pendingOutput = [];
        pendingOutputHead = 0;
        return;
      }
      if (pendingOutputHead < 64 && pendingOutputHead * 2 < pendingOutput.length) return;
      pendingOutput = pendingOutput.slice(pendingOutputHead);
      pendingOutputHead = 0;
    };
    const flushOutput = (drainAll = false, backgroundParsed?: () => void) => {
      outputFlushFrame = undefined;
      outputFlushTimer = undefined;
      if (disposed) { backgroundParsed?.(); return; }
      const startedAt = performance.now();
      const budget = drainAll ? Number.MAX_SAFE_INTEGER : outputFrameBudgetBytes;
      // Background SSH gets one parser slot. Coalesce at most two backend
      // chunks in it so sustained output doesn't stall waiting for callbacks.
      const writeBudget = backgroundParsed && !isWsl && !backgroundTerminalOutput.foregroundInputPending
        ? 2 * outputWriteBudgetBytes : outputWriteBudgetBytes;
      if (pendingOutputBytes <= 0) {
        backgroundParsed?.();
        reportOutputStats();
        return;
      }

      let flushedBytes = 0;
      while (pendingOutputHead < pendingOutput.length && flushedBytes < budget) {
        const first = pendingOutput[pendingOutputHead++];
        let bytes = first.bytes;
        let text = first.text;
        while (pendingOutputHead < pendingOutput.length) {
          const next = pendingOutput[pendingOutputHead];
          if (next.acknowledge !== first.acknowledge || bytes + next.bytes > writeBudget) break;
          text += next.text;
          bytes += next.bytes;
          pendingOutputHead++;
        }
        terminal.write(text, () => {
          try {
            first.acknowledge(bytes);
          } finally {
            backgroundParsed?.();
          }
        });
        flushedBytes += bytes;
        // Several hidden ConPTY streams share the same parser thread as the active tab.
        if (backgroundParsed || (!drainAll && isWsl && !visibleRef.current)) break;
      }
      pendingOutputBytes -= flushedBytes;

      compactPendingOutput();
      flushCountSinceSample += 1;
      flushBytesSinceSample += flushedBytes;
      flushDurationSinceSample += performance.now() - startedAt;
      reportOutputStats();
      if (!drainAll) scheduleOutputFlush();
    };
    const flushBackground = (parsed: () => void) => {
      if (visibleRef.current || document.hidden) {
        parsed();
        scheduleOutputFlush();
      } else {
        flushOutput(false, parsed);
      }
    };
    const cancelOutputFlush = () => {
      backgroundTerminalOutput.cancel(flushBackground);
      if (outputFlushFrame !== undefined) {
        window.cancelAnimationFrame(outputFlushFrame);
        outputFlushFrame = undefined;
      }
      if (outputFlushTimer !== undefined) {
        window.clearTimeout(outputFlushTimer);
        outputFlushTimer = undefined;
      }
    };
    const flushPendingOutput = () => {
      cancelOutputFlush();
      while (!disposed && pendingOutputBytes > 0) flushOutput(true);
      reportOutputStats(true);
    };
    const scheduleOutputFlush = () => {
      if (disposed || pendingOutputBytes === 0 || outputFlushFrame !== undefined || outputFlushTimer !== undefined) return;
      if (visibleRef.current && !document.hidden) {
        outputFlushFrame = window.requestAnimationFrame(() => flushOutput(false));
      } else if (!document.hidden) {
        backgroundTerminalOutput.schedule(flushBackground);
      } else {
        // rAF may stop in a background window. Hidden WSL tabs drain one
        // write per tick, so use a shorter interval to keep their flow window moving.
        const delay = isWsl && !visibleRef.current ? 24 : 100;
        outputFlushTimer = window.setTimeout(() => flushOutput(false), delay);
      }
    };
    const rescheduleOutput = () => {
      cancelOutputFlush();
      scheduleOutputFlush();
    };
    rescheduleOutputRef.current = rescheduleOutput;
    const queueOutput = (text: string, bytes: number, acknowledge: OutputAcknowledge) => {
      if (bytes === 0) return;
      const now = performance.now();
      // Isolated keystroke echoes can reach xterm before its next paint.
      // Leave sustained output and background tabs on the bounded batch path.
      const interactive = bytes <= 256 && pendingOutputBytes === 0 &&
        visibleRef.current && !document.hidden && now - lastOutputAt >= 16;
      lastOutputAt = now;
      pendingOutput.push({ text, bytes, acknowledge });
      pendingOutputBytes += bytes;
      outputBytesSinceSample += bytes;
      outputChunksSinceSample += 1;
      reportOutputStats();
      if (interactive) flushOutput();
      else scheduleOutputFlush();
    };

    // Input rides JSON as a plain string (≈1x size); the legacy number[]
    // form cost ~4x per byte on every keystroke and paste. Coalescing keeps
    // the per-keystroke invoke rate bounded.
    const resetInput = () => {
      if (inputTimer !== undefined) window.clearTimeout(inputTimer);
      inputTimer = undefined;
      pendingInput = "";
      pendingExecutionIds = [];
      lastInputSentAt = -Infinity;
      setConnectionIdForUi(null);
      writer?.close();
      writer = null;
    };
    const flushInput = () => {
      if (inputTimer !== undefined) window.clearTimeout(inputTimer);
      inputTimer = undefined;
      const connectionId = connectionIdRef.current;
      if (!writer || writer.connectionId !== connectionId || pendingInput.length === 0) {
        pendingInput = "";
        pendingExecutionIds = [];
        return;
      }
      const data = pendingInput;
      const recordIds = pendingExecutionIds;
      pendingInput = "";
      pendingExecutionIds = [];
      lastInputSentAt = performance.now();
      void writer.write(data).catch((error) => {
        if (disposed || connectionIdRef.current !== connectionId) return;
        recordIds.forEach((id) => executionLedger.failed(id));
        if (recordIds.length) publishExecutions();
        terminal.writeln(`\r\n\x1b[31m输入发送失败：${String(error)}\x1b[0m`);
      });
    };
    const queueText = (text: string) => {
      if (!writer || writer.connectionId !== connectionIdRef.current) return;
      if (visibleRef.current && !document.hidden) backgroundTerminalOutput.noteForegroundInput();
      const before = promptTracker.snapshot(connectionIdRef.current, terminal.buffer.active);
      const submitted = promptTracker.input(text);
      if (submitted && !/^\s/.test(submitted) && safeCompletionCommand(submitted)) {
        if (connectionIdRef.current) {
          pendingExecutionIds.push(executionLedger.sent(submitted, connectionIdRef.current, "terminal", executionCursor(), before.integrated && before.command === submitted, before.ready));
          publishExecutions();
        }
        try {
          recordCommandHistory(loadCommandHistory(), { sessionId: session.id, sessionName: session.name, command: submitted, source: "terminal" });
        } catch {
          // Storage failure must never interrupt terminal input.
        }
      }
      publishPrompt();
      pendingInput += text;
      const wait = 8 - (performance.now() - lastInputSentAt);
      if (wait <= 0 || pendingInput.length >= 4096) flushInput();
      else if (inputTimer === undefined) inputTimer = window.setTimeout(flushInput, wait);
    };
    sendLocalLine.current = async (owner, line) => {
      if (disposed || currentState !== "connected" || writer?.connectionId !== owner || connectionIdRef.current !== owner) {
        throw new Error("原连接已结束，请在新连接中重新输入。");
      }
      const prompt = promptTracker.snapshot(owner, terminal.buffer.active);
      if (pendingInput || writer.busy || terminal.buffer.active.type !== "normal" ||
          (prompt.integrated && (!prompt.ready || prompt.command !== ""))) {
        throw new Error("请等待终端回到空白的 Shell 提示符后再发送。");
      }
      // The draft goes directly to this PTY. Bypass command history, execution
      // records, broadcast and AI completion, and preserve literal backslashes.
      try {
        await writer.write(line + "\r");
      } catch {
        throw new Error("发送未确认，请检查远端终端后再决定是否重发。");
      }
    };
    setupShellRef.current = async (owner) => {
      const connectionId = connectionIdRef.current;
      const current = promptTracker.snapshot(connectionId, terminal.buffer.active);
      if (disposed || !connectionId || writer?.connectionId !== connectionId || !sameTerminalPrompt(owner, current)
        || pendingInput || writer.busy || terminal.buffer.active.type !== "normal"
        || (current.integrated && (!current.ready || current.command !== ""))) {
        throw new Error("终端连接或输入已变化，请回到空白的 Shell 提示符后重试。");
      }
      // This path sends only our fixed per-shell initializer, after explicit
      // confirmation. It never executes the generated AI suggestion.
      const text = `${SHELL_INTEGRATION_COMMAND}\r`;
      promptTracker.input(text);
      publishPrompt();
      await writer.write(text);
    };
    sendCommandRef.current = async (text, source, executionId) => {
      const connectionId = connectionIdRef.current;
      if (!connectionId || writer?.connectionId !== connectionId || disposed) throw new Error("目标终端尚未连接。");
      const before = promptTracker.snapshot(connectionId, terminal.buffer.active);
      if (source === "ai" && (pendingInput || writer.busy || (before.integrated && (!before.ready || before.command !== "")))) {
        throw new Error("请先回到空白的 Shell 提示符，再发送 AI 命令；当前命令尚未结束或输入行有内容。");
      }
      const id = executionLedger.sent(text, connectionId, source, executionCursor(), before.ready && before.command === "", false, executionId);
      publishExecutions();
      promptTracker.input(text);
      publishPrompt();
      flushInput();
      try {
        await writer.write(text);
      } catch (error) {
        if (!disposed && connectionIdRef.current === connectionId) {
          executionLedger.failed(id);
          publishExecutions();
        }
        throw error;
      }
    };
    const executeAiCommand = (event: Event) => {
      const request = (event as CustomEvent<TerminalExecutionRequest>).detail;
      if (request.connectionId === connectionIdRef.current) request.accept(sendCommandRef.current!(request.text, "ai", request.executionId));
    };
    window.addEventListener("xsh:execute-ai-command", executeAiCommand);
    const suggestAfterExecution = (event: Event) => {
      const request = (event as CustomEvent<{ connectionId: string; context: string }>).detail;
      if (request.connectionId !== connectionIdRef.current || !visibleRef.current) return;
      setExecutionsVisible(false);
      terminal.scrollToBottom();
      publishPrompt();
      suggestionsRef.current?.open({ goal: "根据这次命令的实际结果，给出下一步检查命令", output: request.context });
    };
    window.addEventListener("xsh:execution-next-command", suggestAfterExecution);
    const queueBinary = (bytes: Uint8Array) => {
      flushInput();
      const connectionId = connectionIdRef.current;
      if (!connectionId || writer?.connectionId !== connectionId) return;
      void writer.write(Array.from(bytes)).catch((error) => {
        if (disposed || connectionIdRef.current !== connectionId) return;
        terminal.writeln(`\r\n\x1b[31m输入发送失败：${String(error)}\x1b[0m`);
      });
    };

    let lastCopyAt = 0;
    let lastPasteAt = 0;
    let pasteInFlight = false;
    let suppressNativeCopyUntil = 0;
    let suppressNativePasteUntil = 0;

    const copySelection = async () => {
      const selection = terminal.getSelection();
      if (!selection) return false;
      await writeClipboardText(selection);
      lastCopyAt = performance.now();
      return true;
    };

    const pasteText = async (text: string) => {
      if (!text) return;
      const lineCount = text.split(/\r?\n/).length;
      if (preferencesRef.current.confirmMultiLinePaste && lineCount > 3
        && !(await confirmDialog({
          title: "多行粘贴确认",
          message: `即将粘贴 ${lineCount} 行内容到 ${session.name}，是否继续？`,
          confirmLabel: "粘贴",
        }))) return;
      lastPasteAt = performance.now();
      terminal.paste(text);
      terminal.focus();
    };

    const safePaste = async () => {
      // A single app paste shortcut can produce both a keydown and a native
      // paste event in WebKit. The first path wins so the command is never
      // sent to the remote shell twice.
      if (pasteInFlight || performance.now() - lastPasteAt < 250) return;
      pasteInFlight = true;
      try {
        const text = await readClipboardText();
        // A native paste event may have supplied the text while the async
        // clipboard read was pending. Re-check after awaiting to avoid a
        // duplicate paste in WebKit/Tauri.
        if (performance.now() - lastPasteAt < 250) return;
        if (text) void pasteText(text);
      } finally {
        pasteInFlight = false;
      }
    };

    const pasteFromRightClick = async () => {
      // xterm emits selectionchange asynchronously. If the user selects text
      // and immediately right-clicks, the delayed copy-on-select callback may
      // not have run yet, leaving the system clipboard with stale contents.
      // Flush that selection synchronously before reading the clipboard.
      if (selectionCopyTimer !== undefined) {
        window.clearTimeout(selectionCopyTimer);
        selectionCopyTimer = undefined;
      }
      if (terminal.hasSelection()) {
        await copySelection();
      }
      await safePaste();
    };

    const isMac = IS_MACOS;
    const isCopyShortcut = (event: KeyboardEvent) => isMac
      ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "c"
      : event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "c";
    const isPasteShortcut = (event: KeyboardEvent) => isMac
      ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "v"
      : event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "v";
    const isSearchShortcut = (event: KeyboardEvent) => isMac
      ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f"
      : event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "f";
    const getZoomAction = (event: KeyboardEvent): "increase" | "decrease" | "reset" | null => {
      const modifier = isMac
        ? event.metaKey && !event.ctrlKey && !event.altKey
        : event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey;
      if (!modifier) return null;
      if (event.code === "Digit0" || event.code === "Numpad0") return "reset";
      if (event.code === "Minus" || event.code === "NumpadSubtract") return "decrease";
      if (event.code === "Equal" || event.code === "NumpadAdd") return "increase";
      return null;
    };

    terminal.attachCustomKeyEventHandler((event) => {
      if (event.isComposing) return true;
      const mapping = (session.terminal.keyMappings ?? []).find((candidate) =>
        candidate.enabled && candidate.text && matchesTerminalShortcut(event, candidate.shortcut),
      );
      if (mapping && event.type === "keydown") {
        event.preventDefault();
        event.stopImmediatePropagation();
        queueText(decodeTerminalKeyMapping(mapping.text));
        return false;
      }
      const appShortcuts = isMac || preferencesRef.current.terminalShortcutMode !== "remote-first";
      const completionShortcut = event.code === "Space" && event.shiftKey && !event.altKey
        && (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
      if (appShortcuts && completionShortcut) {
        if (event.type === "keydown") {
          event.preventDefault();
          event.stopImmediatePropagation();
          terminal.scrollToBottom();
          publishPrompt();
          suggestionsRef.current?.open();
        }
        return false;
      }
      if (appShortcuts && event.type === "keydown" && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === "Enter" && suggestionsRef.current?.accept()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return false;
      }
      if (appShortcuts && event.type === "keydown" && event.key === "Escape" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && suggestionsRef.current?.dismiss()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return false;
      }
      const copy = isCopyShortcut(event);
      const paste = isPasteShortcut(event);
      const search = isSearchShortcut(event);
      const workspaceShortcut = event.shiftKey && !event.altKey && ["i", "k"].includes(event.key.toLowerCase())
        && (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
      // Let the window handler switch tabs before xterm turns Alt+digit into ESC + digit.
      if (appShortcuts && (workspaceShortcut || tabShortcutIndex(event) !== null)) return false;
      if (event.key === "F1" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && preferencesRef.current.terminalShortcutMode !== "remote-first") return false;
      const zoomAction = getZoomAction(event);
      if (zoomAction) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (zoomAction === "reset") applyTerminalFontSize(
          preferencesRef.current.useSessionTerminalFont
            ? session.terminal.fontSize || preferencesRef.current.terminalFontSize
            : preferencesRef.current.terminalFontSize,
        );
        else applyTerminalFontSize(currentFontSizeRef.current + (zoomAction === "decrease" ? -1 : 1));
        return false;
      }
      if (copy) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!terminal.hasSelection()) return false;
        void copySelection().catch((error) => {
          terminal.writeln(`\r\n\x1b[31m复制失败：${String(error)}\x1b[0m`);
        });
        return false;
      }
      if (paste) {
        event.preventDefault();
        event.stopImmediatePropagation();
        void safePaste().catch((error) => {
          terminal.writeln(`\r\n\x1b[31m粘贴失败：${String(error)}\x1b[0m`);
        });
        return false;
      }
      if (search) {
        event.preventDefault();
        event.stopImmediatePropagation();
        openTerminalSearch();
        return false;
      }
      return true;
    });

    // WebKit can dispatch native clipboard events without passing through
    // xterm's custom handler. Capture the app shortcuts, but explicitly suppress
    // native clipboard events produced by Ctrl+C/Ctrl+V so those control bytes
    // still reach the remote shell unchanged.
    const nativeContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      terminal.focus();
      if (preferencesRef.current.rightClickAction === "paste" && !event.shiftKey) {
        setContextMenu(null);
        void pasteFromRightClick().catch((error) => {
          terminal.writeln(`\r\n\x1b[31m粘贴失败：${String(error)}\x1b[0m`);
        });
      } else {
        setContextMenu({ x: event.clientX, y: event.clientY });
      }
    };
    host.addEventListener("contextmenu", nativeContextMenu, true);

    const nativeKeydown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const key = event.key.toLowerCase();
      const copy = isCopyShortcut(event);
      const paste = isPasteShortcut(event);

      if (!copy && event.ctrlKey && !event.metaKey && key === "c") {
        suppressNativeCopyUntil = performance.now() + 500;
      }
      if (!paste && event.ctrlKey && !event.metaKey && key === "v") {
        suppressNativePasteUntil = performance.now() + 500;
      }

      if (copy) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!terminal.hasSelection() || performance.now() - lastCopyAt < 250) return;
        void copySelection().catch((error) => {
          terminal.writeln(`\r\n\x1b[31m复制失败：${String(error)}\x1b[0m`);
        });
      } else if (paste) {
        event.preventDefault();
        event.stopImmediatePropagation();
        void safePaste().catch((error) => {
          terminal.writeln(`\r\n\x1b[31m粘贴失败：${String(error)}\x1b[0m`);
        });
      }
    };
    const nativeCopy = (event: ClipboardEvent) => {
      if (performance.now() < suppressNativeCopyUntil) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      const selection = terminal.getSelection();
      if (!selection) return;
      event.preventDefault();
      if (performance.now() - lastCopyAt < 250) return;
      event.clipboardData?.setData("text/plain", selection);
      lastCopyAt = performance.now();
      void writeClipboardText(selection).catch(() => undefined);
    };
    const nativePaste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (performance.now() < suppressNativePasteUntil || performance.now() - lastPasteAt < 250) return;
      const text = event.clipboardData?.getData("text/plain");
      if (text) {
        void pasteText(text);
      } else {
        void safePaste().catch((error) => {
          terminal.writeln(`\r\n\x1b[31m粘贴失败：${String(error)}\x1b[0m`);
        });
      }
    };
    host.addEventListener("keydown", nativeKeydown, true);
    host.addEventListener("copy", nativeCopy, true);
    host.addEventListener("paste", nativePaste, true);

    const selectionDisposable = terminal.onSelectionChange(() => {
      if (selectionCopyTimer !== undefined) window.clearTimeout(selectionCopyTimer);
      // Search selects its active match, including during background output.
      // Only a selection in the user's terminal should replace the clipboard.
      if (!visibleRef.current || searchInputRef.current || !preferencesRef.current.copyOnSelect || !terminal.hasSelection()) return;
      selectionCopyTimer = window.setTimeout(() => {
        selectionCopyTimer = undefined;
        if (!visibleRef.current || searchInputRef.current) return;
        const selection = terminal.getSelection();
        if (selection) void writeClipboardText(selection).catch(() => undefined);
      }, 120);
    });
    const dataDisposable = terminal.onData((data) => {
      queueText(data);
    });
    const binaryDisposable = terminal.onBinary((data) => {
      queueBinary(Uint8Array.from(data, (character) => character.charCodeAt(0)));
    });
    const resizeDisposable = terminal.onResize(({ cols, rows }) => {
      publishPrompt();
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        const connectionId = connectionIdRef.current;
        if (connectionId) void api.terminalResize(connectionId, cols, rows);
      }, 50);
    });

    const resizeObserver = new ResizeObserver(() => {
      if (disposed || !visibleRef.current) return;
      if (fitFrame !== undefined) window.cancelAnimationFrame(fitFrame);
      fitFrame = window.requestAnimationFrame(() => {
        fitFrame = undefined;
        if (!disposed && visibleRef.current) fitAddon.fit();
      });
    });
    resizeObserver.observe(host);

    // Ctrl/Cmd + wheel adjusts the font size, matching what every native
    // terminal offers; without preventDefault the browser would zoom the page.
    const onWheel = (event: WheelEvent) => {
      if (disposed) return;
      const zoomModifier = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (!zoomModifier) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      applyTerminalFontSize(currentFontSizeRef.current + (event.deltaY < 0 ? 1 : -1));
    };
    host.addEventListener("wheel", onWheel, { passive: false, capture: true });

    const reportState = (state: string) => {
      currentState = state;
      if (state !== "connected") setLocalInputOwner(null);
      onStateChange(state);
    };

    const showTransientNotice = (message: string, duration = 3_000) => {
      setConnectionNotice(message);
      if (noticeTimer !== undefined) window.clearTimeout(noticeTimer);
      noticeTimer = window.setTimeout(() => {
        noticeTimer = undefined;
        setConnectionNotice(null);
      }, duration);
    };

    const waitForNetwork = () => {
      connectPendingForNetwork = true;
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      setConnectionError(null);
      setConnectionNotice("网络不可用，恢复后将自动继续连接");
      reportState("waiting-network");
    };

    const scheduleReconnect = (): boolean => {
      if (isWsl) return false;
      if (!connectionEnabledRef.current) {
        setConnectionNotice("等待连接资源…");
        reportState("queued");
        return true;
      }
      if (
        disposed ||
        !session.autoReconnect ||
        !reconnectAllowedRef.current ||
        !wasConnected
      ) return false;
      if (!networkOnline) {
        waitForNetwork();
        return true;
      }
      if (reconnectTimer !== undefined) return true;
      const delay = Math.min(1_000 * 2 ** reconnectAttempt, 15_000);
      reconnectAttempt += 1;
      reportState("reconnecting");
      terminal.writeln(`\r\n\x1b[90m连接中断，${Math.ceil(delay / 1_000)} 秒后重连…\x1b[0m`);
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = undefined;
        void connect();
      }, delay);
      return true;
    };

    const connect = async () => {
      if (!connectionEnabledRef.current) {
        setConnectionNotice("等待连接资源…");
        reportState("queued");
        return;
      }
      if (!networkOnline) {
        waitForNetwork();
        return;
      }
      connectPendingForNetwork = false;
      if (isWsl) setWslShellEnded(false);
      const generation = ++connectGeneration;
      reconnectAllowedRef.current = true;
      setAuthChallenge(null);
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      const previousConnectionId = connectionIdRef.current;
      setLocalInputOwner(null);
      executionLedger.disconnected(terminal.buffer.active);
      publishExecutions();
      connectionIdRef.current = null;
      resetInput();
      promptTracker.reset();
      publishPrompt();
      onConnectionChange?.(null);
      onDirectoryChangeRef.current?.(null, null);
      if (previousConnectionId) {
        void api.disconnectTerminal(previousConnectionId).catch(() => undefined);
      }

      const channel = new Channel<TerminalEvent | ArrayBuffer>();
      stopWslStartup?.();
      let checkWslOutput: (() => void) | undefined;
      if (isWsl) {
        // Take the baseline after any queued output from the previous shell.
        // A title change or cursor escape alone doesn't make a cold shell usable.
        flushPendingOutput();
        const rowText = (row: number) => terminal.buffer.active.getLine(terminal.buffer.active.baseY + row)?.translateToString(true).trim() ?? "";
        const timer = window.setTimeout(() => {
          if (!disposed && generation === connectGeneration) setWslStarting(true);
        }, 650);
        stopWslStartup = () => {
          window.clearTimeout(timer);
          setWslStarting(false);
          checkWslOutput = undefined;
          stopWslStartup = undefined;
        };
        terminal.write("", () => {
          if (disposed || generation !== connectGeneration || !stopWslStartup) return;
          const baseline = Array.from({ length: terminal.rows }, (_, row) => rowText(row));
          checkWslOutput = () => {
            for (let row = 0; row < terminal.rows; row++) {
              const current = rowText(row);
              if (current && current !== baseline[row]) { stopWslStartup?.(); break; }
            }
          };
        });
      }
      // Windows ConPTY always emits UTF-8, including when the session was imported.
      const outputDecoder = createTextDecoder(isWsl ? "utf-8" : session.terminal.encoding);
      const outputAcknowledger = new CumulativeTerminalOutputAcknowledger();
      let connectionEnded = false;
      const acknowledgeOutput: OutputAcknowledge = (bytes) => {
        if (disposed || generation !== connectGeneration) {
          outputAcknowledger.stop();
          return;
        }
        outputAcknowledger.consume(bytes);
        checkWslOutput?.();
      };
      channel.onmessage = (message) => {
        if (disposed || generation !== connectGeneration) return;
        // Raw output chunks arrive as ArrayBuffer from the binary IPC path;
        // control events stay JSON objects.
        if (message instanceof ArrayBuffer || message instanceof Uint8Array) {
          const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
          const output = outputDecoder.decode(bytes, { stream: true });
          sessionLog.append(output);
          const triggers = session.terminal.triggers ?? [];
          if (triggers.length > 0) {
            for (const match of triggerMatcher.match(output, triggers)) {
              const timestamp = new Date().toISOString();
              sessionLog.append(`\n[XSH Trigger ${timestamp}] ${match.trigger.label}: ${match.matchedText}\n`);
              onTrigger?.({
                triggerId: match.trigger.id,
                label: match.trigger.label,
                matchedText: match.matchedText,
              });
            }
          }
          queueOutput(output, bytes.length, acknowledgeOutput);
          return;
        }
        if (!isTerminalEvent(message)) return;
        const event = message;
        switch (event.type) {
          case "authChallenge":
            if (isWsl) break;
            setAuthChallenge(event.payload);
            reportState("authenticating");
            break;
          case "stateChanged": {
            const state = typeof event.payload === "string" ? event.payload : "reconnecting";
            if (state === "connected") {
              wasConnected = true;
              reconnectAttempt = 0;
              connectPendingForNetwork = false;
              setConnectionNotice(null);
            } else if (state === "disconnected") {
              stopWslStartup?.();
              setAuthChallenge(null);
              connectionEnded = true;
              outputAcknowledger.stop();
              executionLedger.disconnected(terminal.buffer.active);
              publishExecutions();
              connectionIdRef.current = null;
              resetInput();
              promptTracker.reset();
              publishPrompt();
              onConnectionChange?.(null);
              onDirectoryChangeRef.current?.(null, null);
              if (isWsl) setWslShellEnded(true);
              if (scheduleReconnect()) break;
            }
            reportState(state);
            break;
          }
          case "hostKeyUnknown": {
            if (isWsl) break;
            const key = event.payload;
            reconnectAllowedRef.current = false;
            void hostKeyDialog(key, "SSH").then((accepted) => {
              if (!accepted) return;
              void api.trustSessionHostKey(session.id, key)
                .then(() => {
                  if (!disposed && generation === connectGeneration) void connect();
                })
                .catch((error) => {
                  if (disposed || generation !== connectGeneration) return;
                  setConnectionError(`Host Key 保存失败：${String(error)}`);
                  reportState("failed");
                });
            });
            break;
          }
          case "hostKeyChanged":
            if (isWsl) break;
            reconnectAllowedRef.current = false;
            setConnectionError(
              `安全警告：${event.payload.host}:${event.payload.port} 的服务器密钥已变化，连接已阻止`,
            );
            reportState("failed");
            break;
          case "exitStatus":
            stopWslStartup?.();
            flushPendingOutput();
            terminal.writeln(`\r\n\x1b[90m${isWsl ? "WSL shell 退出码" : "远程进程退出"}：${event.payload}\x1b[0m`);
            break;
          case "error":
            stopWslStartup?.();
            setAuthChallenge(null);
            setConnectionError(event.payload);
            reportState("failed");
            scheduleReconnect();
            break;
        }
      };
      try {
        setConnectionError(null);
        setConnectionNotice(null);
        reportState(reconnectAttempt > 0 ? "reconnecting" : "connecting");
        const columns = Math.max(terminal.cols, 1);
        const rows = Math.max(terminal.rows, 1);
        const id = await api.connectTerminal(session.id, columns, rows, channel);
        if (disposed || generation !== connectGeneration || connectionEnded) {
          outputAcknowledger.stop();
          await api.disconnectTerminal(id).catch(() => undefined);
          return;
        }
        outputAcknowledger.setSender(async (consumedBytes) => {
          if (disposed || generation !== connectGeneration) {
            outputAcknowledger.stop();
            return;
          }
          await api.terminalAcknowledgeOutput(id, consumedBytes);
        });
        writer = new TerminalInputWriter(id, data => typeof data === "string"
          ? api.terminalWrite(id, data)
          : api.terminalWriteBinary(id, data));
        connectionIdRef.current = id;
        setConnectionIdForUi(id);
        // A font load or layout change may have resized xterm while the
        // connection had no ID to receive its resize event.
        if (terminal.cols !== columns || terminal.rows !== rows) {
          if (resizeTimer) window.clearTimeout(resizeTimer);
          void api.terminalResize(id, terminal.cols, terminal.rows).catch(() => undefined);
        }
        publishPrompt();
        onConnectionChange?.(id);
        setConnectionError(null);
      } catch (error) {
        if (disposed || generation !== connectGeneration) return;
        stopWslStartup?.();
        setConnectionError(`${isWsl ? "WSL 启动失败" : "连接失败"}：${String(error)}`);
        reportState("failed");
        scheduleReconnect();
      }
    };

    const handleOffline = () => {
      networkOnline = false;
      const shouldResume = currentState === "connecting" ||
        currentState === "authenticating" ||
        currentState === "reconnecting" ||
        currentState === "waiting-network" ||
        (currentState === "connected" && session.autoReconnect);
      if (shouldResume) waitForNetwork();
      else setConnectionNotice("网络已断开，当前 SSH 连接可能不可用");
    };

    const handleOnline = () => {
      networkOnline = true;
      fitTerminal();
      if (connectPendingForNetwork && reconnectAllowedRef.current) {
        terminal.writeln("\r\n\x1b[90m网络已恢复，正在重新连接…\x1b[0m");
        void connect();
      } else {
        showTransientNotice("网络已恢复");
      }
    };

    const checkConnectionAfterWake = () => {
      fitTerminal();
      if (!networkOnline) {
        if (connectPendingForNetwork || (wasConnected && session.autoReconnect)) waitForNetwork();
        return;
      }
      showTransientNotice("设备已唤醒，正在检查 SSH 连接…", 2_500);
      const connectionId = connectionIdRef.current;
      if (!connectionId && reconnectAllowedRef.current && (connectPendingForNetwork || (wasConnected && session.autoReconnect))) {
        void connect();
        return;
      }
      if (connectionId) {
        void api.terminalResize(connectionId, Math.max(terminal.cols, 1), Math.max(terminal.rows, 1))
          .catch(() => {
            if (!disposed && session.autoReconnect && reconnectAllowedRef.current) void connect();
          });
      }
    };

    const handleVisibilityChange = () => {
      rescheduleOutput();
      if (document.visibilityState !== "visible") return;
      publishPrompt();
      fitTerminal();
      if (isWsl) return;
      if (navigator.onLine === false && networkOnline) {
        handleOffline();
        return;
      }
      if (navigator.onLine !== false && !networkOnline) handleOnline();
      else if (networkOnline && !connectionIdRef.current && reconnectAllowedRef.current && (connectPendingForNetwork || (wasConnected && session.autoReconnect))) {
        void connect();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    if (!isWsl) {
      window.addEventListener("offline", handleOffline);
      window.addEventListener("online", handleOnline);
      wakeCheckTimer = window.setInterval(() => {
        const now = Date.now();
        const elapsed = now - lastWakeCheckAt;
        lastWakeCheckAt = now;
        if (elapsed > 20_000) checkConnectionAfterWake();
      }, 5_000);
    }

    reconnectRef.current = () => {
      setConnectionError(null);
      connectPendingForNetwork = true;
      void connect();
    };
    if (!connectionEnabledRef.current) {
      setConnectionNotice("等待连接资源…");
      reportState("queued");
    }

    return () => {
      disposed = true;
      stopWslStartup?.();
      rescheduleOutputRef.current = null;
      connectGeneration += 1;
      if (resizeTimer) window.clearTimeout(resizeTimer);
      if (fitTimer) window.clearTimeout(fitTimer);
      if (fitFrame !== undefined) window.cancelAnimationFrame(fitFrame);
      resetInput();
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (noticeTimer) window.clearTimeout(noticeTimer);
      if (wakeCheckTimer) window.clearInterval(wakeCheckTimer);
      if (selectionCopyTimer) window.clearTimeout(selectionCopyTimer);
      cancelOutputFlush();
      backgroundTerminalOutput.disposePane(flushBackground);
      if (promptFrame !== undefined) window.cancelAnimationFrame(promptFrame);
      publishPromptRef.current = null;
      sendCommandRef.current = null;
      sendLocalLine.current = null;
      setLocalInputOwner(null);
      setupShellRef.current = null;
      window.removeEventListener("xsh:execute-ai-command", executeAiCommand);
      window.removeEventListener("xsh:execution-next-command", suggestAfterExecution);
      executionLedger.disconnected(terminal.buffer.active);
      publishExecutions();
      promptTracker.reset();
      pendingOutput = [];
      pendingOutputHead = 0;
      pendingOutputBytes = 0;
      const connectionId = connectionIdRef.current;
      connectionIdRef.current = null;
      if (connectionId) void api.disconnectTerminal(connectionId).catch(() => undefined);
      onConnectionChange?.(null);
      selectionDisposable.dispose();
      dataDisposable.dispose();
      binaryDisposable.dispose();
      resizeDisposable.dispose();
      searchResultsDisposable.dispose();
      promptDisposable.dispose();
      directoryDisposable.dispose();
      promptOutputDisposable.dispose();
      promptBufferDisposable.dispose();
      promptScrollDisposable.dispose();
      resizeObserver.disconnect();
      setContextMenu(null);
      host.removeEventListener("contextmenu", nativeContextMenu, true);
      host.removeEventListener("keydown", nativeKeydown, true);
      host.removeEventListener("copy", nativeCopy, true);
      host.removeEventListener("paste", nativePaste, true);
      host.removeEventListener("wheel", onWheel, true);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      reconnectRef.current = null;
      terminal.dispose();
      webglTerminalRef.current = null;
      terminalRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
    };
  }, [session.id, session.updatedAt]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!visible || !terminal || webglTerminalRef.current === terminal) return;
    let cancelled = false;
    // Start the connection and show xterm before loading the GPU renderer.
    // Background tabs allocate a context only when first shown.
    void import("@xterm/addon-webgl").then(({ WebglAddon }) => {
      if (cancelled || terminalRef.current !== terminal) return;
      webglTerminalRef.current = terminal;
      const addon = new WebglAddon();
      addon.onContextLoss(() => addon.dispose());
      try {
        terminal.loadAddon(addon);
      } catch {
        addon.dispose();
      }
    }).catch(() => { /* Keep the DOM renderer when WebGL is unavailable. */ });
    return () => { cancelled = true; };
  }, [visible, session.id, session.updatedAt]);

  useEffect(() => {
    if (!connectionEnabled || connectionIdRef.current) return;
    reconnectRef.current?.();
  }, [connectionEnabled, session.id, session.updatedAt]);

  useEffect(() => {
    if (!command || command.id === lastCommandIdRef.current) return;
    const connectionId = connectionIdRef.current;
    lastCommandIdRef.current = command.id;
    if (!connectionId || connectionId !== command.connectionId) {
      onCommandResult({ id: command.id, ok: false, error: "原终端连接已结束，命令未发送。", batchRunId: command.batchRunId, targetTabId: command.targetTabId });
      return;
    }
    const terminal = terminalRef.current;
    const text = normalizeTerminalCommand(command.text);
    void (sendCommandRef.current?.(text, "command", command.id) ?? Promise.reject(new Error("终端尚未就绪")))
      .then(() => {
        if (connectionIdRef.current === connectionId && visibleRef.current) terminal?.focus();
        onCommandResult({ id: command.id, ok: true, batchRunId: command.batchRunId, targetTabId: command.targetTabId });
      })
      .catch((error) => {
        if (connectionIdRef.current === connectionId) terminal?.writeln(`\r\n\x1b[31m命令发送失败：${String(error)}\x1b[0m`);
        onCommandResult({ id: command.id, ok: false, error: String(error), batchRunId: command.batchRunId, targetTabId: command.targetTabId });
      });
  }, [command, onCommandResult]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    let cancelled = false;
    const { terminalFontWeight, terminalFontWeightBold } = preferences;
    const loadFaces = async () => {
      // xterm paints regular, bold, italic and bold italic text into its glyph
      // atlas. Request both Latin and Chinese before the first measurement.
      const loads = [];
      for (const weight of new Set([terminalFontWeight, terminalFontWeightBold])) {
        for (const style of ["normal", "italic"]) {
          loads.push(document.fonts.load(`${style} ${weight} 16px ${fontFamily}`, "W中"));
        }
      }
      await Promise.allSettled(loads);
      if (cancelled || terminalRef.current !== terminal) return;
      terminal.options.fontWeight = terminalFontWeight;
      terminal.options.fontWeightBold = terminalFontWeightBold;
      terminal.options.fontFamily = fontFamily;
      terminal.clearTextureAtlas();
      if (visibleRef.current) fitAddonRef.current?.fit();
    };
    void loadFaces();
    return () => { cancelled = true; };
  }, [fontFamily, preferences.terminalFontWeight, preferences.terminalFontWeightBold, session.id, session.updatedAt]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    const nextFontSize = preferences.useSessionTerminalFont
      ? session.terminal.fontSize || preferences.terminalFontSize
      : preferences.terminalFontSize;
    currentFontSizeRef.current = nextFontSize;
    terminal.options.fontSize = nextFontSize;
    terminal.options.lineHeight = preferences.terminalLineHeight;
    terminal.options.scrollback = preferences.useSessionTerminalScrollback
      ? session.terminal.scrollbackLines
      : preferences.terminalScrollbackLines;
    terminal.options.theme = resolveTerminalTheme(session.terminal.theme, preferences.theme, preferences.terminalTheme);
    window.requestAnimationFrame(() => { if (visibleRef.current) fitAddonRef.current?.fit(); });
  }, [preferences.terminalFontSize, preferences.terminalLineHeight, preferences.terminalScrollbackLines, preferences.theme, preferences.terminalTheme, preferences.useSessionTerminalFont, preferences.useSessionTerminalScrollback, session.terminal.fontSize, session.terminal.scrollbackLines, session.terminal.theme]);

  useEffect(() => {
    rescheduleOutputRef.current?.();
    if (!visible) {
      setContextMenu(null);
      return;
    }
    publishPromptRef.current?.();
    const timer = window.setTimeout(() => {
      fitAddonRef.current?.fit();
      if (focused && !hostRef.current?.parentElement?.contains(document.activeElement)) terminalRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [visible, focused]);

  const clearTerminal = () => {
    terminalRef.current?.clear();
    terminalRef.current?.scrollToBottom();
    terminalRef.current?.focus();
  };

  const requestAiContext = (mode: "explain" | "diagnose" | "command") => {
    const selection = terminalRef.current?.getSelection() ?? "";
    if (!selection.trim()) { setConnectionNotice("请先在终端选择文本，再使用 AI 解释或分析报错。"); return; }
    onAiRequestRef.current?.(mode, selection, "selection");
  };

  const requestRecentAiContext = (mode: "explain" | "diagnose" | "command") => {
    const terminal = terminalRef.current;
    const text = terminal ? readRecentTerminalOutput(terminal.buffer.active) : "";
    if (!text) { setConnectionNotice("终端还没有可用输出。请在产生输出后再附加，或在 AI 面板手动粘贴。"); return; }
    onAiRequestRef.current?.(mode, text, "recent-output");
  };

  const saveLog = async () => {
    const targetPath = await save({
      title: "保存终端日志",
      defaultPath: `${session.name.replace(/[^a-zA-Z0-9._-]+/g, "_")}-${new Date().toISOString().slice(0, 10)}.log`,
      filters: [{ name: "Log file", extensions: ["log", "txt"] }],
    });
    if (!targetPath) return;
    try {
      await api.writeTextFile(targetPath, sessionLog.toString());
    } catch (error) {
      setConnectionError(`日志保存失败：${String(error)}`);
    }
  };

  const copyAllTerminal = async () => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.selectAll();
    const selection = terminal.getSelection();
    terminal.clearSelection();
    if (selection) await writeClipboardText(selection);
    terminal.focus();
  };

  const openTerminalSearch = () => {
    setSearchVisible(true);
    searchInputRef.current?.focus();
  };

  const closeTerminalSearch = () => {
    setSearchVisible(false);
    setSearchValue("");
    setSearchResults(null);
    searchAddonRef.current?.clearDecorations();
    terminalRef.current?.focus();
  };
  const runTerminalSearch = (direction: "next" | "previous", term: string, incremental = false, flags = searchFlags) => {
    const palette = terminalRef.current?.options.theme;
    const options = {
      ...flags, incremental,
      decorations: {
        matchBackground: palette?.selectionBackground, matchOverviewRuler: palette?.blue ?? "#6b7280",
        activeMatchBorder: palette?.yellow, activeMatchColorOverviewRuler: palette?.yellow ?? "#eab308",
      },
    };
    if (direction === "next") searchAddonRef.current?.findNext(term, options);
    else searchAddonRef.current?.findPrevious(term, options);
  };
  const toggleSearchFlag = (flag: keyof typeof searchFlags) => {
    const flags = { ...searchFlags, [flag]: !searchFlags[flag] };
    setSearchFlags(flags);
    searchAddonRef.current?.clearDecorations();
    runTerminalSearch("next", searchValue, true, flags);
    searchInputRef.current?.focus();
  };

  // The menu bar and toolbar live in the shell and have no refs into these
  // lazily mounted panes, so commands travel on a window event bus and only
  // the focused pane reacts.
  useEffect(() => {
    if (!focused) return;
    const onShellCommand = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: string; mode?: string; x?: number; y?: number; opener?: HTMLElement }>).detail;
      const kind = detail?.kind;
      if (kind === "tools") {
        const pane = hostRef.current?.getBoundingClientRect();
        setContextMenu({
          tools: true, x: detail.x ?? pane?.right ?? 8, y: detail.y ?? pane?.top ?? 8,
          trigger: detail.opener, selected: terminalRef.current?.getSelection().length ?? 0,
        });
      } else if (kind === "aiSelection" || kind === "aiRecentOutput") {
        const mode = detail.mode;
        if (mode === "command" || mode === "explain" || mode === "diagnose") {
          if (kind === "aiSelection") requestAiContext(mode);
          else requestRecentAiContext(mode);
        }
      } else if (kind === "aiComplete") {
        openCommandSuggestions();
      } else if (kind === "aiExplain" || kind === "aiDiagnose") {
        requestAiContext(kind === "aiExplain" ? "explain" : "diagnose");
      } else if (kind === "aiRecentExplain" || kind === "aiRecentDiagnose") {
        requestRecentAiContext(kind === "aiRecentExplain" ? "explain" : "diagnose");
      } else if (kind === "copy") {
        const selection = terminalRef.current?.getSelection();
        if (selection) void writeClipboardText(selection).catch(() => undefined);
      } else if (kind === "copyAll") {
        void copyAllTerminal();
      } else if (kind === "paste") {
        void pasteIntoTerminal(terminalRef.current, preferences.confirmMultiLinePaste, session.name);
      } else if (kind === "find") {
        openTerminalSearch();
      } else if (kind === "clear") {
        clearTerminal();
      } else if (kind === "saveLog") {
        void saveLog();
      } else if (kind === "reconnect") {
        reconnectRef.current?.();
      } else if (kind === "resetFont") {
        applyTerminalFontSize(preferences.useSessionTerminalFont ? session.terminal.fontSize || preferences.terminalFontSize : preferences.terminalFontSize);
      }
    };
    window.addEventListener("xsh:terminal-action", onShellCommand);
    return () => window.removeEventListener("xsh:terminal-action", onShellCommand);
    // The handlers above read live state through refs and stable setters only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focused, preferences.confirmMultiLinePaste, preferences.terminalFontSize, preferences.useSessionTerminalFont, session.name, session.terminal.fontSize]);

  const answerAuth = async (answers: string[] | null) => {
    const id = connectionIdRef.current;
    if (!authChallenge || !id) throw new Error("SSH 连接尚未就绪");
    if (answers === null) {
      reconnectAllowedRef.current = false;
      await api.disconnectTerminal(id);
    } else {
      await api.terminalRespondAuth(id, authChallenge.challengeId, answers);
    }
    setAuthChallenge(current => current?.challengeId === authChallenge.challengeId ? null : current);
  };

  const terminalTools = (): ContextMenuItem[] => {
    const zoomPrefix = IS_MACOS ? "⌘" : "Ctrl+Shift+";
    const selected = contextMenu?.selected ?? 0;
    return [
      ...(selected ? [
        { label: `复制选区（${selected.toLocaleString()} 字符）`, icon: <Copy />, onClick: () => void copyFromTerminal(terminalRef.current).catch(() => setConnectionNotice("复制失败，请重试。")) },
        { label: "AI 解释选区", icon: <Bot />, onClick: () => requestAiContext("explain") },
        { label: "AI 分析选中的报错", icon: <Activity />, onClick: () => requestAiContext("diagnose") },
      ] : []),
      { label: "查找终端内容", icon: <Search />, shortcut: IS_MACOS ? "⌘F" : "Ctrl+Shift+F", separatorBefore: selected > 0, onClick: openTerminalSearch },
      ...(!isWsl ? [{ label: "本地命令输入", icon: <Keyboard />, onClick: () => {
        const owner = connectionIdRef.current;
        if (!owner || authChallenge) { setConnectionNotice("请先连接 SSH 终端。"); return; }
        setLocalInputOwner(owner);
        hostRef.current?.parentElement?.querySelector<HTMLInputElement>(".local-command-input input")?.focus();
      } }] : []),
      { label: "命令建议", icon: <Sparkles />, shortcut: IS_MACOS ? "⌘⇧Space" : preferences.terminalShortcutMode !== "remote-first" ? "Ctrl+Shift+Space" : undefined, onClick: openCommandSuggestions },
      { label: "命令执行记录", icon: <History />, onClick: () => setExecutionsVisible(true) },
      { label: "放大字号", icon: <Plus />, shortcut: IS_MACOS ? "⌘+" : "Ctrl+Shift+=", separatorBefore: true, onClick: () => applyTerminalFontSize(currentFontSizeRef.current + 1) },
      { label: "缩小字号", icon: <Minus />, shortcut: `${zoomPrefix}−`, onClick: () => applyTerminalFontSize(currentFontSizeRef.current - 1) },
      { label: `还原字号（当前 ${currentFontSizeRef.current}）`, icon: <RotateCcw />, shortcut: `${zoomPrefix}0`, onClick: () => applyTerminalFontSize(baseFontSize) },
      { label: "滚动到底部", icon: <ArrowDownToLine />, separatorBefore: true, onClick: () => { terminalRef.current?.scrollToBottom(); terminalRef.current?.focus(); } },
      { label: isWsl ? "重新打开 WSL" : "重新连接", icon: <RefreshCw />, onClick: () => reconnectRef.current?.() },
    ];
  };

  return (
    <div
      className={`terminal-pane ${visible ? "visible" : "hidden"} ${focused ? "focused" : ""}${localInputOwner ? " has-local-input" : ""}`}
      style={{ "--xsh-terminal-background": resolveTerminalTheme(session.terminal.theme, preferences.theme, preferences.terminalTheme).background } as CSSProperties}
      onPointerDownCapture={() => onFocus?.()}
    >
      {executionsVisible && <section className="terminal-execution-popover" aria-label="本标签执行记录">
        <header><strong>本标签执行记录</strong><button type="button" className="icon-button" aria-label="关闭执行记录" onClick={() => setExecutionsVisible(false)}><X size={14} /></button></header>
        <TerminalExecutionList records={executions} connectionId={connectionIdRef.current}
          onAnalyze={(record) => { const context = executionAiContext(record); if (context !== null) { onAiRequestRef.current?.("diagnose", context, "execution"); setExecutionsVisible(false); } }}
          onSuggestNext={(record) => { const context = executionAiContext(record); if (context !== null) { setExecutionsVisible(false); terminalRef.current?.scrollToBottom(); suggestionsRef.current?.open({ goal: "根据这次命令的实际结果，给出下一步检查命令", output: context }); } }} />
      </section>}
      {connectionError && (
        <div className="terminal-connection-error" role="alert">
          <div className="connection-error-copy">
            <strong title={connectionError}>{connectionError}</strong>
          </div>
          <div className="connection-error-actions">
            <button type="button" className="connection-error-retry" onClick={() => reconnectRef.current?.()} title={isWsl ? "重试启动 WSL" : "重试连接"}><RefreshCw size={13} />重试</button>
            {!isWsl && onDiagnose && <button type="button" onClick={() => onDiagnose(session)}>打开诊断</button>}
            {onEditSession && <button type="button" onClick={() => onEditSession(session)}>编辑会话</button>}
            <button type="button" onClick={() => setConnectionError(null)} aria-label="关闭连接错误"><X size={13} /></button>
          </div>
        </div>
      )}
      {!connectionError && (connectionNotice || wslShellEnded || wslStarting) && (
        <div className="terminal-connection-notice" role="status">
          <Activity size={13} />
          {wslShellEnded ? <><span>WSL shell 已退出</span><button type="button" className="wsl-reopen" onClick={() => reconnectRef.current?.()}>重新打开 WSL</button></>
            : <span title={connectionNotice ?? undefined}>{connectionNotice || `正在启动 ${session.wsl?.distribution ?? "WSL"}，等待终端输出…`}</span>}
        </div>
      )}
      {authChallenge && (
        <div className="auth-challenge" role="dialog" aria-modal="true" aria-label="SSH 认证">
          <AuthChallengeForm key={authChallenge.challengeId} challenge={authChallenge}
            disabled={!connectionIdForUi} onAnswer={answerAuth} />
        </div>
      )}
      {searchVisible && (
        <div className="terminal-search">
          <Search size={14} />
          <input
            ref={searchInputRef}
            aria-label="查找终端内容"
            value={searchValue}
            onChange={(event) => {
              setSearchValue(event.target.value);
              runTerminalSearch("next", event.target.value, true);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                runTerminalSearch(event.shiftKey ? "previous" : "next", searchValue);
              }
              if (event.key === "Escape") closeTerminalSearch();
            }}
            placeholder="查找终端内容"
            autoFocus
          />
          <span className="terminal-search-count">{searchResults ? `${searchResults.index + 1}/${searchResults.count}` : "0/0"}</span>
          <button type="button" title="区分大小写" aria-label="区分大小写" aria-pressed={searchFlags.caseSensitive} onClick={() => toggleSearchFlag("caseSensitive")}><CaseSensitive size={15} /></button>
          <button type="button" title="全词匹配" aria-label="全词匹配" aria-pressed={searchFlags.wholeWord} onClick={() => toggleSearchFlag("wholeWord")}><WholeWord size={15} /></button>
          <button onClick={() => runTerminalSearch("previous", searchValue)} title="上一个匹配（Shift+Enter）" aria-label="上一个匹配"><ChevronUp size={14} /></button>
          <button onClick={() => runTerminalSearch("next", searchValue)} title="下一个匹配（Enter）" aria-label="下一个匹配"><ChevronDown size={14} /></button>
          <button onClick={closeTerminalSearch} title="关闭搜索（Esc）" aria-label="关闭搜索"><X size={14} /></button>
        </div>
      )}
      <div className="xterm-host" ref={hostRef} />
      {localInputOwner && localInputOwner === connectionIdForUi && !authChallenge && (
        <LocalCommandInput key={localInputOwner} host={`${session.username}@${session.host}`}
          onClose={() => { setLocalInputOwner(null); terminalRef.current?.focus(); }}
          onSend={line => {
            if (!visible || !focused || !sendLocalLine.current) return Promise.reject(new Error("请先切回此终端。"));
            return sendLocalLine.current(localInputOwner, line);
          }} />
      )}
      {visible && focused && !authChallenge && (
        <TerminalCommandSuggestions
          ref={suggestionsRef}
          sessionId={session.id}
          sessionName={session.name}
          shortcutsEnabled={IS_MACOS || preferences.terminalShortcutMode !== "remote-first"}
          snapshot={promptSnapshot}
          style={suggestionStyle}
          getSnapshot={readPromptSnapshot}
          getContext={() => terminalRef.current ? readRecentTerminalOutput(terminalRef.current.buffer.active) : ""}
          onAccept={acceptCommandSuggestion}
          onSetup={async (owner, isCurrent) => {
            const terminal = terminalRef.current;
            const prompt = readPromptSnapshot();
            if (!isCurrent() || !terminal || terminal.buffer.active.type !== "normal"
              || !sameTerminalPrompt(owner, prompt)
              || (prompt.integrated && (!prompt.ready || prompt.command !== ""))) {
              throw new Error("请先回到空白的 Bash / Zsh 提示符，再启用 Shell 集成。");
            }
            const confirmed = await confirmDialog({
              title: "启用 Shell 集成",
              message: <div className="shell-setup-confirm">
                <p>将在「{session.name}」的当前终端启用命令填入、执行结果识别和目录报告。仅本次 Shell 生效。</p>
                <p>请确认终端正停在空白的 Bash / Zsh 提示符，当前没有程序正在运行或等待密码。</p>
                <details><summary>查看将执行的集成命令</summary><code>{SHELL_INTEGRATION_COMMAND}</code></details>
              </div>,
              confirmLabel: "确认启用",
            });
            if (!confirmed || !isCurrent()) return false;
            if (terminal !== terminalRef.current || !visibleRef.current || !setupShellRef.current) {
              throw new Error("原终端已关闭或切换，请回到目标终端后重试。");
            }
            terminal.scrollToBottom();
            await setupShellRef.current(owner);
            terminal.focus();
            return true;
          }}
          onFocusTerminal={() => terminalRef.current?.focus()}
        />
      )}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          align={contextMenu.tools ? "end" : "start"}
          label={contextMenu.tools ? "终端操作" : undefined}
          className={contextMenu.tools ? "terminal-tools-menu" : undefined}
          items={contextMenu.tools ? terminalTools() : [
            {
              label: "复制",
              onClick: () =>
                void copyFromTerminal(terminalRef.current).catch((error) => {
                  terminalRef.current?.writeln(`\r\n\x1b[31m复制失败：${String(error)}\x1b[0m`);
                }),
            },
            {
              label: "粘贴",
              onClick: () =>
                void pasteIntoTerminal(terminalRef.current, preferencesRef.current.confirmMultiLinePaste, session.name, preferencesRef.current.copyOnSelect).catch((error) => {
                  terminalRef.current?.writeln(`\r\n\x1b[31m粘贴失败：${String(error)}\x1b[0m`);
                }),
            },
            {
              label: "复制全部",
              onClick: () => void copyAllTerminal().catch((error) => {
                terminalRef.current?.writeln(`\r\n\x1b[31m复制失败：${String(error)}\x1b[0m`);
              }),
            },
            { label: "查找", onClick: openTerminalSearch },
            { label: "AI 解释选区…", onClick: () => requestAiContext("explain"), separatorBefore: true },
            { label: "AI 分析选中的报错…", onClick: () => requestAiContext("diagnose") },
            { label: "清空屏幕", onClick: clearTerminal },
            { label: "滚到底部", onClick: () => terminalRef.current?.scrollToBottom() },
          ]}
          onClose={() => { setContextMenu(null); contextMenu.trigger?.focus({ preventScroll: true }); }}
        />
      )}
    </div>
  );
}

async function copyFromTerminal(terminal: Terminal | null) {
  const selection = terminal?.getSelection();
  if (!selection) return;
  await writeClipboardText(selection);
}

async function pasteIntoTerminal(terminal: Terminal | null, confirmMultiLine: boolean, sessionName: string, copySelectionFirst = false) {
  if (!terminal) return;
  if (copySelectionFirst && terminal.hasSelection()) {
    const selection = terminal.getSelection();
    if (selection) await writeClipboardText(selection);
  }
  const text = await readClipboardText();
  if (!text) return;
  const lineCount = text.split(/\r?\n/).length;
  if (confirmMultiLine && lineCount > 3
    && !(await confirmDialog({
      title: "多行粘贴确认",
      message: `即将粘贴 ${lineCount} 行内容到 ${sessionName}，是否继续？`,
      confirmLabel: "粘贴",
    }))) return;
  terminal.paste(text);
  terminal.focus();
}

async function readClipboardText() {
  try {
    return await api.clipboardRead();
  } catch {
    // Keep a browser fallback for development mode and non-desktop hosts.
  }
  if (navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      // Some WebKit builds only allow paste through the native DOM command.
    }
  }

  const textarea = document.createElement("textarea");
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  textarea.focus();
  const pasted = document.execCommand("paste");
  const text = textarea.value;
  textarea.remove();
  if (!pasted && !text) throw new Error("系统剪贴板不可读");
  return text;
}

function createTextDecoder(encoding: string) {
  try {
    return new TextDecoder(encoding || "utf-8");
  } catch {
    return new TextDecoder("utf-8");
  }
}
