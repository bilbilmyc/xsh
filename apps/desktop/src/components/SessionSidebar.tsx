import { groupPath, groupPathLabel, groupSubtreeIds, sessionEndpoint } from "../session-display";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  FileInput,
  FolderOpen,
  ListChecks,
  Keyboard,
  Monitor,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Plus,
  Search,
  SquareTerminal,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { SessionMoveDialog, useSessionTreeDrag, type MoveSource } from "./SessionTreeMove";
import type { SavedSession, SessionGroup } from "../types";
import { IS_MACOS } from "../platform";
import { formatActivitySummary, primaryActivityState, SESSION_ACTIVITY_LABELS, type SessionActivitySummary } from "../session-activity";
import "./SessionSidebar.css";

export type { SessionActivitySummary } from "../session-activity";

interface SessionSidebarProps {
  groups: SessionGroup[];
  sessions: SavedSession[];
  activeSessionId?: string;
  activityBySessionId: Record<string, SessionActivitySummary>;
  onOpen: (session: SavedSession, options?: { forceNew?: boolean }) => void;
  onOpenGroup: (group: SessionGroup) => void;
  onDiagnose: (session: SavedSession) => void;
  onEdit: (session: SavedSession) => void;
  onCreateSession: (kind: SavedSession["kind"], groupId?: string) => void;
  onImportSshConfig: () => void;
  onCollapse?: () => void;
  onCreateGroup: (parentId: string | null) => void;
  onDuplicate: (session: SavedSession) => void;
  onToggleFavorite: (session: SavedSession) => void;
  onDeleteSession: (session: SavedSession) => void;
  onMoveSessions: (sessions: SavedSession[], groupId: string | null) => Promise<Set<string>>;
  onMoveGroup: (group: SessionGroup, parentId: string | null) => Promise<boolean>;
  onSetFavorite: (sessions: SavedSession[], favorite: boolean) => void | Promise<void>;
  onDeleteSessions: (sessions: SavedSession[]) => void | Promise<void>;
  onBatchEdit: (sessions: SavedSession[]) => void;
  onRenameGroup: (group: SessionGroup) => void;
  onDeleteGroup: (group: SessionGroup) => void;
}

type ContextTarget =
  | { type: "sidebar"; x: number; y: number }
  | { type: "session"; session: SavedSession; x: number; y: number }
  | { type: "group"; group: SessionGroup; x: number; y: number };

const SIDEBAR_WIDTH_STORAGE_KEY = "xsh.session-sidebar.width";
const MIN_SIDEBAR_WIDTH = 190;
const MAX_SIDEBAR_WIDTH = 360;
const RECENT_SESSIONS_STORAGE_KEY = "xsh.session-sidebar.recent.v1";
const FAVORITES_EXPANDED_STORAGE_KEY = "xsh.session-sidebar.favorites-expanded";
const COLLAPSED_GROUPS_STORAGE_KEY = "xsh.session-sidebar.collapsed-groups.v1";

export function SessionSidebar({
  groups,
  sessions,
  activeSessionId,
  activityBySessionId,
  onOpen,
  onOpenGroup,
  onDiagnose,
  onEdit,
  onCreateSession,
  onImportSshConfig,
  onCollapse,
  onCreateGroup,
  onDuplicate,
  onToggleFavorite,
  onDeleteSession,
  onMoveSessions,
  onMoveGroup,
  onSetFavorite,
  onDeleteSessions,
  onBatchEdit,
  onRenameGroup,
  onDeleteGroup,
}: SessionSidebarProps) {
  const [query, setQuery] = useState("");
  const [favoritesExpanded, setFavoritesExpanded] = useState(() => window.localStorage.getItem(FAVORITES_EXPANDED_STORAGE_KEY) !== "false");
  // Recency only feeds the default sort; markSessionOpened keeps the ref in
  // sync and persists, so the setter-free state below never needs updating.
  const [recentSessions] = useState<Record<string, number>>(loadRecentSessions);
  const [contextTarget, setContextTarget] = useState<ContextTarget | null>(null);
  const [moveSource, setMoveSource] = useState<MoveSource | null>(null);
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(new Set());
  const selectionAnchor = useRef<HTMLButtonElement | null>(null);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const shortcutsId = useId();
  const [sidebarWidth, setSidebarWidth] = useState(loadSidebarWidth);
  const [isResizing, setIsResizing] = useState(false);
  const [dragFeedback, setDragFeedback] = useState<string | null>(null);
  // Default to collapsed on first launch so a large library stays fast;
  // afterwards the user's explicit expand/collapse choices persist across
  // restarts.
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsedGroups);
  const searchRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const resizeStartRef = useRef<{ x: number; width: number } | null>(null);
  const resizeWidthRef = useRef<number | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  const dragFeedbackTimerRef = useRef<number | null>(null);
  const recentSessionsRef = useRef(recentSessions);
  const doubleClickStateRef = useRef<{ sessionId: string; wasOpen: boolean; timer: number } | null>(null);

  useEffect(() => {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth));
  }, [sidebarWidth]);

  useEffect(() => {
    window.localStorage.setItem(FAVORITES_EXPANDED_STORAGE_KEY, String(favoritesExpanded));
  }, [favoritesExpanded]);

  useEffect(() => {
    window.localStorage.setItem(COLLAPSED_GROUPS_STORAGE_KEY, JSON.stringify([...collapsed]));
  }, [collapsed]);

  // Drop persisted collapse entries for groups that no longer exist so the
  // stored value stays bounded as groups are created and deleted. Skip when
  // groups is still empty (initial async load not finished) so we don't
  // wipe the restored collapse state before the data arrives.
  useEffect(() => {
    if (groups.length === 0) return;
    setCollapsed((current) => {
      const validIds = new Set(groups.map((group) => group.id));
      const pruned = new Set([...current].filter((id) => validIds.has(id)));
      return pruned.size === current.size ? current : pruned;
    });
  }, [groups]);

  useEffect(() => {
    recentSessionsRef.current = recentSessions;
  }, [recentSessions]);

  useEffect(() => () => {
    if (doubleClickStateRef.current) window.clearTimeout(doubleClickStateRef.current.timer);
    doubleClickStateRef.current = null;
  }, []);

  useEffect(() => {
    const validIds = new Set(sessions.map((session) => session.id));
    setSelectedSessionIds((current) => new Set([...current].filter((id) => validIds.has(id))));
  }, [sessions]);

  useEffect(() => () => {
    if (dragFeedbackTimerRef.current !== null) {
      window.clearTimeout(dragFeedbackTimerRef.current);
    }
  }, []);

  const normalizedQuery = query.trim().toLowerCase();
  const visibleSessions = useMemo(() => {
    const terms = normalizedQuery.split(/\s+/).filter(Boolean);
    const filtered = sessions.filter((session) => {
      if (!terms.length) return true;
      const text = [session.name, sessionEndpoint(session), session.remoteDesktop?.targetHost, ...session.tags].join(" ").toLowerCase();
      return terms.every(term => text.includes(term));
    });
    return filtered.sort((left, right) => {
      return (recentSessions[right.id] ?? 0) - (recentSessions[left.id] ?? 0)
        || Number(right.favorite) - Number(left.favorite)
        || left.name.localeCompare(right.name, "zh-CN");
    });
  }, [normalizedQuery, recentSessions, sessions]);

  const markSessionOpened = (session: SavedSession, options?: { forceNew?: boolean }) => {
    // Persist recency for the next launch, but keep the current sidebar order
    // stable. Re-sorting while the connection/activity state is updating makes
    // a double-click target jump vertically under the pointer.
    const next = { ...recentSessionsRef.current, [session.id]: Date.now() };
    recentSessionsRef.current = next;
    window.localStorage.setItem(RECENT_SESSIONS_STORAGE_KEY, JSON.stringify(next));
    onOpen(session, options);
  };

  const toggleGroup = (groupId: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const createInGroup = (groupId: string, kind: SavedSession["kind"] = "ssh") => {
    if (collapsed.has(groupId)) toggleGroup(groupId);
    onCreateSession(kind, groupId);
  };

  const showSidebarMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setContextTarget({ type: "sidebar", x: event.clientX, y: event.clientY });
  };

  const showSessionMenu = (event: React.MouseEvent<HTMLButtonElement>, session: SavedSession) => {
    event.preventDefault();
    event.stopPropagation();
    // Some WebViews also dispatch contextmenu for a modified primary click.
    if (event.button === 0 && (event.ctrlKey || event.metaKey)) return;
    if (IS_MACOS && event.ctrlKey && event.button === 2) {
      handleSessionClick(event, session);
      return;
    }
    setContextTarget({ type: "session", session, x: event.clientX, y: event.clientY });
  };

  const showGroupMenu = (event: React.MouseEvent, group: SessionGroup) => {
    event.preventDefault();
    event.stopPropagation();
    setContextTarget({ type: "group", group, x: event.clientX, y: event.clientY });
  };

  const setDropFeedback = (message: string) => {
    if (dragFeedbackTimerRef.current !== null) {
      window.clearTimeout(dragFeedbackTimerRef.current);
    }
    setDragFeedback(message);
    dragFeedbackTimerRef.current = window.setTimeout(() => {
      setDragFeedback(null);
      dragFeedbackTimerRef.current = null;
    }, 1800);
  };

  const moveTo = async (source: MoveSource, groupId: string | null) => {
    const destination = groups.find(group => group.id === groupId);
    if (groupId && !destination) return;
    const path = destination ? groupPathLabel(destination, groups) : null;
    if (source.kind === "group") {
      if (!await onMoveGroup(source.group, groupId)) return;
      setDropFeedback(`目录已移到「${path ?? "根目录"}」`);
    } else {
      const moving = source.sessions;
      const atDestination = await onMoveSessions(moving, groupId);
      setSelectedSessionIds(current => new Set([...current].filter(id => !atDestination.has(id))));
      const anchorId = selectionAnchor.current?.dataset.sessionId;
      if (anchorId && atDestination.has(anchorId)) selectionAnchor.current = null;
      if (!atDestination.size) return;
      const changed = moving.filter(session => session.groupId !== groupId);
      if (changed.length && atDestination.size === moving.length) {
        setDropFeedback(`${changed.length} 个会话已移到「${path ?? "未分类"}」`);
      }
    }
    if (destination) {
      setCollapsed(current => {
        const next = new Set(current);
        for (const group of groupPath(destination, groups)) next.delete(group.id);
        return next.size === current.size ? current : next;
      });
    }
  };

  const { dragging, begin, treeEvents, preview, rootTarget } = useSessionTreeDrag(groups, moveTo);
  const draggedSessionIds = useMemo(() => new Set(dragging?.kind === "sessions"
    ? dragging.sessions.map(session => session.id) : []), [dragging]);
  const selectedSessions = sessions.filter((session) => selectedSessionIds.has(session.id));

  const clearSelection = () => {
    setSelectedSessionIds(new Set());
    selectionAnchor.current = null;
  };

  const exitMultiSelectMode = () => {
    setMultiSelectMode(false);
    clearSelection();
  };

  const sessionRows = () => Array.from(treeRef.current?.querySelectorAll<HTMLButtonElement>("button[data-session-id]") ?? []);
  const selectAllVisible = () => {
    const rows = sessionRows();
    setSelectedSessionIds(new Set(rows.map(row => row.dataset.sessionId!)));
    selectionAnchor.current = rows[0] ?? null;
  };

  const selectRange = (row: HTMLButtonElement, additive: boolean) => {
    const rows = sessionRows();
    const end = rows.indexOf(row);
    if (end < 0) return;
    let start = selectionAnchor.current ? rows.indexOf(selectionAnchor.current) : -1;
    if (start < 0) { start = end; selectionAnchor.current = row; }
    const range = rows.slice(Math.min(start, end), Math.max(start, end) + 1).map(item => item.dataset.sessionId!);
    setSelectedSessionIds(current => new Set(additive ? [...current, ...range] : range));
  };

  const handleSidebarResizePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    resizeStartRef.current = { x: event.clientX, width: sidebarWidth };
    setIsResizing(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleSidebarResizePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = resizeStartRef.current;
    if (!start) return;
    event.preventDefault();
    const next = clampSidebarWidth(start.width + event.clientX - start.x);
    resizeWidthRef.current = next;
    // Direct style writes keep the resize off React state; committing per
    // pointermove re-rendered every session row at pointer frequency.
    if (asideRef.current) asideRef.current.style.width = `${next}px`;
  };

  const finishSidebarResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeStartRef.current) return;
    resizeStartRef.current = null;
    setIsResizing(false);
    if (resizeWidthRef.current !== null) {
      setSidebarWidth(resizeWidthRef.current);
      resizeWidthRef.current = null;
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleSidebarResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 32 : 12;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setSidebarWidth((current) => clampSidebarWidth(current - step));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setSidebarWidth((current) => clampSidebarWidth(current + step));
    } else if (event.key === "Home") {
      event.preventDefault();
      setSidebarWidth(MIN_SIDEBAR_WIDTH);
    } else if (event.key === "End") {
      event.preventDefault();
      setSidebarWidth(MAX_SIDEBAR_WIDTH);
    }
  };

  const handleSidebarKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const target = event.target as HTMLElement;
    if (target === searchRef.current && event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
      clearSelection();
      return;
    }
    if (event.key === "Escape" && (selectedSessionIds.size > 0 || multiSelectMode)) {
      event.preventDefault();
      if (multiSelectMode) exitMultiSelectMode();
      else clearSelection();
      return;
    }
    const isTextInput = target instanceof HTMLInputElement
      || target instanceof HTMLTextAreaElement
      || target instanceof HTMLSelectElement
      || target.isContentEditable;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a" && !isTextInput) {
      event.preventDefault();
      selectAllVisible();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const inTree = treeRef.current?.contains(target);
    if (!inTree && target !== searchRef.current) return;
    if (inTree && event.key === "/") {
      event.preventDefault(); searchRef.current?.focus(); searchRef.current?.select(); return;
    }
    if (isTextInput && event.key !== "ArrowDown") return;
    const nodes = Array.from(treeRef.current?.querySelectorAll<HTMLButtonElement>(".group-toggle, .session-row, .sidebar-favorites-toggle") ?? []);
    const index = nodes.indexOf(target as HTMLButtonElement);
    let next: HTMLButtonElement | undefined;
    if (event.key === "ArrowDown") next = nodes[Math.min(index + 1, nodes.length - 1)];
    else if (event.key === "ArrowUp") next = nodes[Math.max(0, index - 1)];
    else if (event.key === "Home") next = nodes[0];
    else if (event.key === "End") next = nodes[nodes.length - 1];
    else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const expanded = target.getAttribute("aria-expanded");
      if (expanded !== null && ((event.key === "ArrowLeft") === (expanded === "true"))) {
        event.preventDefault(); target.click(); return;
      }
      if (event.key === "ArrowLeft") next = target.closest(".group-children")?.parentElement?.querySelector<HTMLButtonElement>(".group-toggle") ?? undefined;
      else if (expanded === "true") next = nodes[index + 1];
    }
    if (!next) return;
    event.preventDefault();
    if (event.shiftKey && next.dataset.sessionId) {
      if (!selectionAnchor.current && target instanceof HTMLButtonElement && target.dataset.sessionId) selectionAnchor.current = target;
      selectRange(next, false);
    }
    next.focus();
  };

  const handleSessionClick = (event: React.MouseEvent<HTMLButtonElement>, session: SavedSession) => {
    event.currentTarget.focus({ preventScroll: true });
    const additive = event.metaKey || event.ctrlKey;
    if (event.shiftKey) {
      selectRange(event.currentTarget, additive);
      return;
    }
    selectionAnchor.current = event.currentTarget;
    if (additive || multiSelectMode) {
      setSelectedSessionIds((current) => {
        const next = new Set(current);
        if (next.has(session.id)) next.delete(session.id);
        else next.add(session.id);
        return next;
      });
      return;
    }
    if (selectedSessionIds.size > 0) {
      setSelectedSessionIds(new Set([session.id]));
      return;
    }
    // The first click opens/focuses immediately. The native double-click
    // handler below decides whether this gesture should create another tab.
    // Ignore the second click itself so it cannot create a duplicate tab.
    if (event.detail > 1) return;
    if (doubleClickStateRef.current) {
      window.clearTimeout(doubleClickStateRef.current.timer);
      doubleClickStateRef.current = null;
    }
    const timer = window.setTimeout(() => {
      if (doubleClickStateRef.current?.sessionId === session.id) {
        doubleClickStateRef.current = null;
      }
    }, 500);
    doubleClickStateRef.current = {
      sessionId: session.id,
      wasOpen: (activityBySessionId[session.id]?.openTabs ?? 0) > 0,
      timer,
    };
    markSessionOpened(session);
  };

  const handleSessionDoubleClick = (event: React.MouseEvent, session: SavedSession) => {
    if (multiSelectMode || event.metaKey || event.ctrlKey || event.shiftKey || selectedSessionIds.size > 0) return;
    event.preventDefault();
    const pending = doubleClickStateRef.current;
    const wasOpen = pending?.sessionId === session.id
      ? pending.wasOpen
      : (activityBySessionId[session.id]?.openTabs ?? 0) > 0;
    if (pending) window.clearTimeout(pending.timer);
    doubleClickStateRef.current = null;
    // A double-click on an already-open saved session creates a fresh SSH tab;
    // the first double-click on a closed session keeps the tab it just opened.
    if (wasOpen) markSessionOpened(session, { forceNew: true });
  };

  const sessionRow = (session: SavedSession) => {
    const activity = activityBySessionId[session.id];
    const activityState = primaryActivityState(activity);
    const activityDescription = formatActivitySummary(activity);
    const address = sessionEndpoint(session);
    const isSelected = selectedSessionIds.has(session.id);
    return (
    <button
      key={session.id}
      data-session-id={session.id}
      className={`session-row ${multiSelectMode ? "selecting" : ""} ${activeSessionId === session.id ? "active" : ""} ${isSelected ? "selected" : ""} ${draggedSessionIds.has(session.id) ? "dragging" : ""}`}
      onPointerDown={event => begin(event, { kind: "sessions", sessions: isSelected ? selectedSessions : [session] })}
      onClick={(event) => handleSessionClick(event, session)}
      onDoubleClick={(event) => handleSessionDoubleClick(event, session)}
      onContextMenu={(event) => showSessionMenu(event, session)}
      aria-pressed={isSelected}
      aria-label={`${session.name}，${address}，${activityDescription}`}
      title={`${session.name}\n${address}\n${activityDescription}${session.environment ? `\n环境：${({ production: "生产", staging: "预发布", development: "开发" } as Record<string, string>)[session.environment] ?? session.environment}` : ""}`}
    >
      {multiSelectMode && (
        <span className={`row-checkbox ${isSelected ? "checked" : ""}`} aria-hidden="true">
          {isSelected && <Check size={12} />}
        </span>
      )}
      <span className="host-symbol" data-protocol={session.kind} style={{ color: session.color || undefined }} aria-hidden="true">
        {session.kind === "remoteDesktop"
          ? <Monitor size={16} />
          : session.kind === "sftp" || session.kind === "ftp"
            ? <FolderOpen size={16} />
            : <SquareTerminal size={16} />}
        {activityState !== "idle" && <span className={`session-status-dot ${activityState}`} title={SESSION_ACTIVITY_LABELS[activityState]} />}
      </span>
      <span className="session-row-copy">
        <strong>{session.name}</strong>
        <small>{address}</small>
      </span>
      <span className="session-row-indicators" aria-hidden="true">
        {activity?.openTabs > 1 && <span className="session-tab-count">{activity.openTabs}</span>}
        {session.favorite && <Star size={12} className="favorite-icon" fill="currentColor" />}
      </span>
    </button>
    );
  };

  const renderGroup = (group: SessionGroup, depth = 0): React.ReactNode => {
    const children = groups.filter((candidate) => candidate.parentId === group.id);
    const groupSessions = visibleSessions.filter((session) => session.groupId === group.id);
    const isExpanded = !collapsed.has(group.id);
    return (
      <div key={group.id} className="group-block" onContextMenu={(event) => showGroupMenu(event, group)}>
        <div
          className={`group-row ${dragging?.kind === "group" && dragging.group.id === group.id ? "dragging" : ""}`}
          data-xsh-drop-group={group.id}
        >
          <button
            className="group-toggle"
            onPointerDown={event => begin(event, { kind: "group", group })}
            onClick={() => toggleGroup(group.id)}
            aria-expanded={isExpanded}
            aria-label={`${isExpanded ? "折叠" : "展开"}目录 ${group.name}`}
          >
            {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Folder size={14} style={{ color: group.color ?? undefined }} />
            <span>{group.name}</span>
          </button>
          <button
            type="button"
            className="group-add"
            title="在此目录新建会话"
            aria-label={`在「${group.name}」中新建会话`}
            onClick={() => createInGroup(group.id)}
          >
            <Plus size={14} />
          </button>
          <button className="group-more" onClick={(event) => showGroupMenu(event, group)} title="目录操作">
            <MoreHorizontal size={13} />
          </button>
        </div>
        {isExpanded && (
          <div
            className="group-children"
            data-xsh-drop-group={group.id}
            style={depth > 2 ? { marginLeft: 0 } : undefined}
          >
            {children.map((child) => renderGroup(child, depth + 1))}
            {groupSessions.map((session) => sessionRow(session))}
          </div>
        )}
      </div>
    );
  };

  const favorites = visibleSessions.filter((session) => session.favorite);
  const roots = groups.filter((group) => !group.parentId);
  const ungrouped = visibleSessions.filter((session) => !session.groupId);

  let contextItems: ContextMenuItem[] = [];
  if (contextTarget?.type === "sidebar") {
    contextItems = [
      { label: "新建会话主机", onClick: () => onCreateSession("ssh") },
      { label: "从 SSH 配置导入…", onClick: onImportSshConfig },
      { label: "新建远程桌面（VNC/RDP）", onClick: () => onCreateSession("remoteDesktop") },
      { label: "新建目录", onClick: () => onCreateGroup(null) },
    ];
  } else if (contextTarget?.type === "session") {
    const session = contextTarget.session;
    const contextSelection = selectedSessionIds.has(session.id) ? selectedSessions : [session];
    const moveItem = {
      label: "移动到目录…",
      onClick: () => setMoveSource({ kind: "sessions", sessions: contextSelection }),
    };
    contextItems = contextSelection.length > 1
      ? [
          { label: `批量编辑选中的 ${contextSelection.length} 个会话`, onClick: () => { setContextTarget(null); onBatchEdit(contextSelection); } },
          moveItem,
          { label: `收藏选中的 ${contextSelection.length} 个会话`, onClick: () => { setContextTarget(null); void onSetFavorite(contextSelection, true); } },
          { label: `取消收藏选中的 ${contextSelection.length} 个会话`, onClick: () => { setContextTarget(null); void onSetFavorite(contextSelection, false); } },
          { label: `删除选中的 ${contextSelection.length} 个会话`, onClick: () => { setContextTarget(null); void onDeleteSessions(contextSelection); }, danger: true, separatorBefore: true },
        ]
      : [
          { label: "连接", onClick: () => { setContextTarget(null); onOpen(session); } },
          ...(session.kind === "wsl" ? [] : [{ label: "连接诊断", onClick: () => { setContextTarget(null); onDiagnose(session); } }]),
          { label: "编辑", onClick: () => { setContextTarget(null); onEdit(session); } },
          moveItem,
          { label: "复制会话", onClick: () => { setContextTarget(null); onDuplicate(session); } },
          { label: session.favorite ? "取消收藏" : "加入收藏", onClick: () => { setContextTarget(null); onToggleFavorite(session); } },
          { label: "删除会话", onClick: () => { setContextTarget(null); onDeleteSession(session); }, danger: true, separatorBefore: true },
        ];
  } else if (contextTarget?.type === "group") {
    const group = contextTarget.group;
    const sessionCount = countGroupSessions(group.id, groups, sessions);
    contextItems = [
      { label: "新建会话", onClick: () => createInGroup(group.id) },
      { label: "新建远程桌面（VNC/RDP）", onClick: () => createInGroup(group.id, "remoteDesktop") },
      ...(sessionCount > 0
        ? [{ label: `打开目录内全部会话（${sessionCount}）`, onClick: () => onOpenGroup(group), separatorBefore: true }]
        : []),
      { label: "新建子目录", onClick: () => onCreateGroup(group.id), separatorBefore: true },
      { label: "重命名目录", onClick: () => onRenameGroup(group) },
      { label: "移动目录…", onClick: () => setMoveSource({ kind: "group", group }) },
      { label: "删除目录", onClick: () => onDeleteGroup(group), danger: true, separatorBefore: true },
    ];
  }

  return (
    <aside
      ref={asideRef}
      className={`session-sidebar host-library ${isResizing ? "resizing" : ""} ${dragging ? "moving" : ""}`}
      style={{ width: `${sidebarWidth}px` }}
      onKeyDown={handleSidebarKeyDown}
    >
      <header className="host-library-header">
        <h2>会话目录</h2>
        <button type="button" className="host-create" aria-label="新建会话" onClick={() => onCreateSession("ssh")}><Plus size={14} />新建</button>
        <button type="button" className="host-collapse" aria-label="从 SSH 配置导入" title="从 SSH 配置导入" onClick={onImportSshConfig}><FileInput size={16} /></button>
        {onCollapse && <button type="button" className="host-collapse" aria-label="收起会话侧栏" title="收起会话侧栏" onClick={onCollapse}><PanelLeftClose size={16} /></button>}
      </header>
      <div className="sidebar-controls">
        <div className="host-search">
          <Search size={15} />
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => { setQuery(e.target.value); clearSelection(); }}
            placeholder="搜索会话…"
            aria-label="筛选已保存会话"
            title="仅筛选本地已保存会话，支持名称、主机、用户和标签"
          />
          {query ? <button type="button" aria-label="清空会话搜索" onClick={() => { setQuery(""); clearSelection(); searchRef.current?.focus(); }}><X size={13} /></button> : <kbd aria-hidden="true">/</kbd>}
        </div>
        {multiSelectMode && (
          <div className="session-batch-toolbar" aria-label="会话批量操作">
            <strong role="status">{selectedSessions.length} 已选</strong>
            <button onClick={selectAllVisible} title="全选当前列表" aria-label="全选当前列表"><ListChecks size={13} /></button>
            <select
              disabled={!selectedSessions.length} value=""
              title="批量移动到目录"
              aria-label="批量移动到目录"
              onChange={(event) => {
                const value = event.target.value;
                if (!value) return;
                void moveTo({ kind: "sessions", sessions: selectedSessions }, value === "__ungrouped__" ? null : value);
              }}
            >
              <option value="">移动到…</option>
              <option value="__ungrouped__">未分类</option>
              {groups.map((group) => <option key={group.id} value={group.id}>{groupPathLabel(group, groups)}</option>)}
            </select>
            <button disabled={!selectedSessions.length} onClick={() => onBatchEdit(selectedSessions)} title="批量编辑" aria-label="批量编辑"><Pencil size={13} /></button>
            <button disabled={!selectedSessions.length} onClick={() => void onSetFavorite(selectedSessions, true)} title="批量收藏" aria-label="批量收藏"><Star size={13} /></button>
            <button disabled={!selectedSessions.length} onClick={() => void onSetFavorite(selectedSessions, false)} title="批量取消收藏" aria-label="批量取消收藏"><Star size={13} fill="currentColor" /></button>
            <button className="danger" disabled={!selectedSessions.length} onClick={() => void onDeleteSessions(selectedSessions)} title="批量删除" aria-label="批量删除"><Trash2 size={13} /></button>
            <button onClick={exitMultiSelectMode} title="退出多选（Esc）" aria-label="退出多选"><X size={13} /></button>
          </div>
        )}
      </div>
      <div className="session-tree" ref={treeRef} tabIndex={0} aria-label="会话列表" onContextMenu={showSidebarMenu} {...treeEvents}>
        {!normalizedQuery && favorites.length > 0 && (
          <section className="sidebar-section">
            <div className="sidebar-section-title">
              <button
                type="button"
                className="sidebar-favorites-toggle"
                aria-expanded={favoritesExpanded}
                aria-controls="sidebar-favorite-sessions"
                onClick={() => setFavoritesExpanded((value) => !value)}
                title={favoritesExpanded ? "收起收藏" : "展开收藏"}
              >
                {favoritesExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <Star size={13} />
                <span>收藏</span>
                <span className="sidebar-favorites-count">{favorites.length}</span>
              </button>
            </div>
            {favoritesExpanded && <div id="sidebar-favorite-sessions">{favorites.map((session) => sessionRow(session))}</div>}
          </section>
        )}
        <section className="sidebar-section">
          <div className="sidebar-section-title">
            <span>{normalizedQuery ? "搜索结果" : "已保存"}</span>
            <button type="button" aria-label="多选会话" title={multiSelectMode ? "退出多选（Esc）" : "多选会话"} aria-pressed={multiSelectMode} onClick={() => multiSelectMode ? exitMultiSelectMode() : setMultiSelectMode(true)}><ListChecks size={15} /></button>
            {!normalizedQuery && <button type="button" onClick={() => onCreateGroup(null)} title="新建目录" aria-label="新建目录"><FolderPlus size={14} /></button>}
          </div>
          {normalizedQuery ? visibleSessions.map(sessionRow) : roots.map((group) => renderGroup(group))}
          {!normalizedQuery && ungrouped.length > 0 && (
            <div className="ungrouped-block">
              {groups.length > 0 && <div className="ungrouped-title" data-xsh-drop-root="sessions">未分类</div>}
              {ungrouped.map((session) => sessionRow(session))}
            </div>
          )}
          {visibleSessions.length === 0 && <div className="host-library-empty">
            <span>{normalizedQuery ? "没有匹配的会话" : "尚未保存会话"}</span>
            <button type="button" onClick={normalizedQuery ? () => { setQuery(""); searchRef.current?.focus(); } : () => onCreateSession("ssh")}>{normalizedQuery ? "清空搜索" : "添加会话"}</button>
            {!normalizedQuery && <button type="button" onClick={onImportSshConfig}>从 SSH 配置导入</button>}
          </div>}
        </section>
      </div>
      <footer className="sidebar-footer" aria-label="会话列表状态" data-xsh-drop-root="all">
        {dragging ? (
          rootTarget
            ? <span className="sidebar-root-target"><Folder size={14} />移到{rootTarget}</span>
            : <span>拖到目录行，Esc 取消</span>
        ) : (
          <>
            <div className="sidebar-summary" role="status">
              {dragFeedback && !selectedSessions.length
                ? <span className="sidebar-feedback" title={dragFeedback}>{dragFeedback}</span>
                : <>
                    <strong>{visibleSessions.length}</strong>
                    {visibleSessions.length !== sessions.length && <span className="sidebar-total">/ {sessions.length}</span>}
                    <span>个会话</span>
                    {selectedSessions.length > 0 && <span className="sidebar-selected-count">已选 {selectedSessions.length}</span>}
                  </>}
            </div>
            {multiSelectMode || selectedSessions.length > 0
              ? <button type="button" className="sidebar-selection-done" onClick={exitMultiSelectMode} title="清除选择（Esc）">
                  {multiSelectMode ? "完成" : "清除选择"}
                </button>
              : <button type="button" className="sidebar-shortcuts-toggle" popoverTarget={shortcutsId} aria-label="会话列表操作提示"><Keyboard size={15} /></button>}
          </>
        )}
        <div id={shortcutsId} popover="auto" className="sidebar-shortcuts-popover">
          <h3>会话列表操作</h3>
          <dl>
            <div><dt><kbd>{IS_MACOS ? "⌘" : "Ctrl"}</kbd> + 点击</dt><dd>选择多个会话</dd></div>
            <div><dt><kbd>Shift</kbd> + 点击</dt><dd>连续选择</dd></div>
            <div><dt>右键</dt><dd>连接与批量操作</dd></div>
            <div><dt>拖动会话或目录</dt><dd>移入高亮的目录</dd></div>
            <div><dt><kbd>Esc</kbd></dt><dd>取消拖动或选择</dd></div>
          </dl>
          <p>↑ ↓ 浏览，← → 折叠或展开目录，Enter 打开会话，/ 搜索。</p>
        </div>
      </footer>
      {preview}
      {moveSource && <SessionMoveDialog source={moveSource} groups={groups} onMove={moveTo} onClose={() => setMoveSource(null)} />}
      {contextTarget && (
        <ContextMenu
          x={contextTarget.x}
          y={contextTarget.y}
          items={contextItems}
          onClose={() => setContextTarget(null)}
        />
      )}
      <div
        className="sidebar-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整会话侧栏宽度"
        aria-valuemin={MIN_SIDEBAR_WIDTH}
        aria-valuemax={MAX_SIDEBAR_WIDTH}
        aria-valuenow={sidebarWidth}
        tabIndex={0}
        onPointerDown={handleSidebarResizePointerDown}
        onPointerMove={handleSidebarResizePointerMove}
        onPointerUp={finishSidebarResize}
        onPointerCancel={finishSidebarResize}
        onKeyDown={handleSidebarResizeKeyDown}
      />
    </aside>
  );
}

function clampSidebarWidth(width: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

function loadSidebarWidth(): number {
  const storedValue = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
  if (!storedValue) return 244;
  const stored = Number(storedValue);
  return Number.isFinite(stored) ? clampSidebarWidth(stored) : 244;
}

function countGroupSessions(groupId: string, groups: SessionGroup[], sessions: SavedSession[]): number {
  const included = groupSubtreeIds(groupId, groups);
  return sessions.filter((session) => session.groupId && included.has(session.groupId)).length;
}

function loadRecentSessions(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(RECENT_SESSIONS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, number] => typeof entry[1] === "number"));
  } catch {
    return {};
  }
}

function loadCollapsedGroups(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_GROUPS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((id): id is string => typeof id === "string"));
  } catch {
    return new Set();
  }
}
