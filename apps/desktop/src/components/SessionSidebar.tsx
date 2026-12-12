import { groupPathLabel, sessionEndpoint } from "../session-display";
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

const SESSION_DRAG_TYPE = "application/x-xsh-session";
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
  const [draggedSessionId, setDraggedSessionId] = useState<string | null>(null);
  const [draggedSessionIds, setDraggedSessionIds] = useState<Set<string>>(new Set());
  const [dragOverGroupId, setDragOverGroupId] = useState<string | null>(null);
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(new Set());
  const selectionAnchor = useRef<HTMLButtonElement | null>(null);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const shortcutsId = useId();
  const [batchGroupId, setBatchGroupId] = useState("");
  const [sidebarWidth, setSidebarWidth] = useState(loadSidebarWidth);
  const [isResizing, setIsResizing] = useState(false);
  const [dragFeedback, setDragFeedback] = useState<string | null>(null);
  // Default to collapsed on first launch so a large library stays fast;
  // afterwards the user's explicit expand/collapse choices persist across
  // restarts.
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsedGroups);
  const searchRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null);
  const pointerDraggedSessionIdsRef = useRef<string[]>([]);
  const pointerDragActiveRef = useRef(false);
  const suppressNextClickRef = useRef(false);
  const suppressNextGroupClickRef = useRef(false);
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

  useEffect(() => {
    const cancelPointerDrag = () => {
      if (!pointerStartRef.current && !pointerDragActiveRef.current) return;
      pointerStartRef.current = null;
      pointerDraggedSessionIdsRef.current = [];
      pointerDragActiveRef.current = false;
      suppressNextClickRef.current = false;
      suppressNextGroupClickRef.current = false;
      setDraggedSessionId(null);
      setDraggedSessionIds(new Set());
      setDragOverGroupId(null);
    };
    window.addEventListener("pointercancel", cancelPointerDrag);
    return () => {
      window.removeEventListener("pointercancel", cancelPointerDrag);
    };
  }, []);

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

  const showSessionMenu = (event: React.MouseEvent, session: SavedSession) => {
    event.preventDefault();
    event.stopPropagation();
    setContextTarget({ type: "session", session, x: event.clientX, y: event.clientY });
  };

  const showGroupMenu = (event: React.MouseEvent, group: SessionGroup) => {
    event.preventDefault();
    event.stopPropagation();
    setContextTarget({ type: "group", group, x: event.clientX, y: event.clientY });
  };

  const readDraggedSessionIds = (event: React.DragEvent) => {
    const customRaw = event.dataTransfer.getData(SESSION_DRAG_TYPE);
    const plainRaw = event.dataTransfer.getData("text/plain");
    const raw = customRaw || (plainRaw.startsWith("xsh-session:") ? plainRaw.slice("xsh-session:".length) : "");
    if (!raw) return [];
    try {
      const ids = JSON.parse(raw);
      return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : [];
    } catch {
      return raw ? [raw] : [];
    }
  };

  const isSessionDrag = (event: React.DragEvent) =>
    event.dataTransfer.types.includes(SESSION_DRAG_TYPE)
    || event.dataTransfer.types.includes("text/plain")
    && event.dataTransfer.getData("text/plain").startsWith("xsh-session:");

  const resetDragState = () => {
    setDraggedSessionId(null);
    setDraggedSessionIds(new Set());
    setDragOverGroupId(null);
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

  const dropGroupIdAtPoint = (x: number, y: number): string | undefined => {
    const element = document.elementFromPoint(x, y);
    const target = element?.closest<HTMLElement>("[data-xsh-drop-group]");
    if (!target) return undefined;
    return target.dataset.xshDropGroup;
  };

  const moveSessions = async (moving: SavedSession[], groupId: string | null) => {
    const atDestination = await onMoveSessions(moving, groupId);
    setSelectedSessionIds(current => new Set([...current].filter(id => !atDestination.has(id))));
    const anchorId = selectionAnchor.current?.dataset.sessionId;
    if (anchorId && atDestination.has(anchorId)) selectionAnchor.current = null;
    return atDestination;
  };

  const moveSessionIds = async (draggedIds: string[], groupId: string | null) => {
    const movingIds = draggedIds.length > 0 ? draggedIds : [...draggedSessionIds];
    const moving = sessions.filter((candidate) => movingIds.includes(candidate.id));
    const changed = moving.filter((session) => session.groupId !== groupId);
    resetDragState();
    if (changed.length === 0) return;
    const atDestination = await moveSessions(moving, groupId);
    if (atDestination.size === moving.length) {
      const destination = groupId
        ? groups.find((group) => group.id === groupId)?.name ?? "目录"
        : "未分类";
      setDropFeedback(`${changed.length} 个会话已移动到「${destination}」`);
    }
  };

  // The handlers are rebuilt each render so they always see the latest
  // groups/sessions and App-provided callbacks; the window listeners attach
  // once and dispatch through refs instead of churning on every parent
  // render.
  const handleWindowPointerMove = (event: PointerEvent) => {
    const start = pointerStartRef.current;
    if (!start) return;
    if (!pointerDragActiveRef.current) {
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 6) return;
      pointerDragActiveRef.current = true;
      suppressNextClickRef.current = true;
      const movingIds = pointerDraggedSessionIdsRef.current;
      setDraggedSessionId(movingIds[0] ?? null);
      setDraggedSessionIds(new Set(movingIds));
    }
    const targetGroupId = dropGroupIdAtPoint(event.clientX, event.clientY);
    if (targetGroupId !== undefined) setDragOverGroupId(targetGroupId);
    else setDragOverGroupId(null);
  };

  const handleWindowPointerUp = (event: PointerEvent) => {
    if (!pointerDragActiveRef.current) {
      finishPointerDrag();
      return;
    }
    const targetGroupKey = dropGroupIdAtPoint(event.clientX, event.clientY);
    if (targetGroupKey !== undefined) {
      suppressNextGroupClickRef.current = Boolean(
        (event.target as HTMLElement | null)?.closest?.(".group-toggle"),
      );
      suppressNextClickRef.current = false;
      void moveSessionIds(
        pointerDraggedSessionIdsRef.current,
        targetGroupKey === "__ungrouped__" ? null : targetGroupKey,
      );
    } else {
      resetDragState();
    }
    finishPointerDrag();
  };

  const windowPointerHandlersRef = useRef({
    move: handleWindowPointerMove,
    up: handleWindowPointerUp,
  });
  useEffect(() => {
    windowPointerHandlersRef.current = {
      move: handleWindowPointerMove,
      up: handleWindowPointerUp,
    };
  });
  useEffect(() => {
    const dispatchMove = (event: PointerEvent) => windowPointerHandlersRef.current.move(event);
    const dispatchUp = (event: PointerEvent) => windowPointerHandlersRef.current.up(event);
    window.addEventListener("pointermove", dispatchMove);
    window.addEventListener("pointerup", dispatchUp);
    return () => {
      window.removeEventListener("pointermove", dispatchMove);
      window.removeEventListener("pointerup", dispatchUp);
    };
  }, []);

  const moveDraggedSession = (event: React.DragEvent, groupId: string | null) => {
    if (!isSessionDrag(event) && draggedSessionId === null) return;
    event.preventDefault();
    event.stopPropagation();
    void moveSessionIds(readDraggedSessionIds(event), groupId);
  };

  const handleGroupDragOver = (event: React.DragEvent, groupId: string) => {
    if (!isSessionDrag(event) && draggedSessionId === null) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    setDragOverGroupId(groupId);
  };

  const handleGroupDragEnter = (event: React.DragEvent, groupId: string) => {
    if (!isSessionDrag(event) && draggedSessionId === null) return;
    event.preventDefault();
    event.stopPropagation();
    setDragOverGroupId(groupId);
  };

  const beginPointerDrag = (event: React.PointerEvent, session: SavedSession) => {
    if (event.button !== 0) return;
    const movingIds = selectedSessionIds.has(session.id) && selectedSessionIds.size > 0
      ? [...selectedSessionIds]
      : [session.id];
    pointerStartRef.current = { x: event.clientX, y: event.clientY };
    pointerDraggedSessionIdsRef.current = movingIds;
    pointerDragActiveRef.current = false;
    suppressNextClickRef.current = false;
    event.preventDefault();
  };

  const finishPointerDrag = () => {
    pointerStartRef.current = null;
    pointerDraggedSessionIdsRef.current = [];
    pointerDragActiveRef.current = false;
  };

  const handlePointerDragEnter = (event: React.PointerEvent, groupId: string) => {
    if (!pointerDragActiveRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    setDragOverGroupId(groupId);
  };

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

  const handleGroupClick = (event: React.MouseEvent, groupId: string) => {
    if (suppressNextGroupClickRef.current) {
      event.preventDefault();
      event.stopPropagation();
      suppressNextGroupClickRef.current = false;
      return;
    }
    toggleGroup(groupId);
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
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      event.preventDefault();
      return;
    }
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
      onPointerDown={(event) => beginPointerDrag(event, session)}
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
          className={`group-row xsh-group-drop-target ${dragOverGroupId === group.id ? "drag-over" : ""}`}
          data-xsh-drop-group={group.id}
          onDragOver={(event) => handleGroupDragOver(event, group.id)}
          onDragEnter={(event) => handleGroupDragEnter(event, group.id)}
          onPointerEnter={(event) => handlePointerDragEnter(event, group.id)}
          onDragLeave={() => setDragOverGroupId((current) => current === group.id ? null : current)}
          onDrop={(event) => moveDraggedSession(event, group.id)}
        >
          <button
            className="group-toggle"
            onClick={(event) => handleGroupClick(event, group.id)}
            aria-expanded={isExpanded}
            aria-label={`${isExpanded ? "折叠" : "展开"}目录 ${group.name}`}
            onDragOver={(event) => handleGroupDragOver(event, group.id)}
            onDragEnter={(event) => handleGroupDragEnter(event, group.id)}
            onPointerEnter={(event) => handlePointerDragEnter(event, group.id)}
            onDrop={(event) => moveDraggedSession(event, group.id)}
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
            className={`group-children xsh-group-drop-target ${dragOverGroupId === group.id ? "drag-over" : ""}`}
            data-xsh-drop-group={group.id}
            style={depth > 2 ? { marginLeft: 0 } : undefined}
            onDragOver={(event) => handleGroupDragOver(event, group.id)}
            onDragEnter={(event) => handleGroupDragEnter(event, group.id)}
            onPointerEnter={(event) => handlePointerDragEnter(event, group.id)}
            onDragLeave={() => setDragOverGroupId((current) => current === group.id ? null : current)}
            onDrop={(event) => moveDraggedSession(event, group.id)}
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
    contextItems = contextSelection.length > 1
      ? [
          { label: `批量编辑选中的 ${contextSelection.length} 个会话`, onClick: () => { setContextTarget(null); onBatchEdit(contextSelection); } },
          { label: `收藏选中的 ${contextSelection.length} 个会话`, onClick: () => { setContextTarget(null); void onSetFavorite(contextSelection, true); } },
          { label: `取消收藏选中的 ${contextSelection.length} 个会话`, onClick: () => { setContextTarget(null); void onSetFavorite(contextSelection, false); } },
          { label: `删除选中的 ${contextSelection.length} 个会话`, onClick: () => { setContextTarget(null); void onDeleteSessions(contextSelection); }, danger: true, separatorBefore: true },
        ]
      : [
          { label: "连接", onClick: () => { setContextTarget(null); onOpen(session); } },
          ...(session.kind === "wsl" ? [] : [{ label: "连接诊断", onClick: () => { setContextTarget(null); onDiagnose(session); } }]),
          { label: "编辑", onClick: () => { setContextTarget(null); onEdit(session); } },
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
      { label: "删除目录", onClick: () => onDeleteGroup(group), danger: true, separatorBefore: true },
    ];
  }

  return (
    <aside
      ref={asideRef}
      className={`session-sidebar host-library ${isResizing ? "resizing" : ""}`}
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
        {(multiSelectMode || selectedSessions.length > 0) && (
          <div className="session-batch-toolbar" aria-label="会话批量操作">
            <strong role="status">{selectedSessions.length} 已选</strong>
            <button onClick={selectAllVisible} title="全选当前列表" aria-label="全选当前列表"><ListChecks size={13} /></button>
            <select
              disabled={!selectedSessions.length} value={batchGroupId}
              title="批量移动到目录"
              aria-label="批量移动到目录"
              onChange={(event) => {
                const value = event.target.value;
                setBatchGroupId("");
                if (!value) return;
                void moveSessions(selectedSessions, value === "__ungrouped__" ? null : value);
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
            <button onClick={() => (multiSelectMode ? exitMultiSelectMode() : clearSelection())} title={multiSelectMode ? "退出多选（Esc）" : "清除选择"} aria-label={multiSelectMode ? "退出多选" : "清除选择"}><X size={13} /></button>
          </div>
        )}
      </div>
      <div className="session-tree" ref={treeRef} tabIndex={0} aria-label="会话列表" onContextMenu={showSidebarMenu}>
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
          {!normalizedQuery && (ungrouped.length > 0 || draggedSessionId !== null) && (
            <div
              className={`ungrouped-block xsh-group-drop-target ${dragOverGroupId === "__ungrouped__" ? "drag-over" : ""}`}
              data-xsh-drop-group="__ungrouped__"
              onDragOver={(event) => {
                if (!isSessionDrag(event) && draggedSessionId === null) return;
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = "move";
                setDragOverGroupId("__ungrouped__");
              }}
              onDragEnter={(event) => {
                if (!isSessionDrag(event) && draggedSessionId === null) return;
                event.preventDefault();
                setDragOverGroupId("__ungrouped__");
              }}
              onPointerEnter={(event) => handlePointerDragEnter(event, "__ungrouped__")}
              onDragLeave={() => setDragOverGroupId((current) => current === "__ungrouped__" ? null : current)}
              onDrop={(event) => moveDraggedSession(event, null)}
            >
              {(groups.length > 0 || draggedSessionId !== null) && <div
                className="ungrouped-title"
                onDragOver={(event) => handleGroupDragOver(event, "__ungrouped__")}
                onDragEnter={(event) => handleGroupDragEnter(event, "__ungrouped__")}
                onPointerEnter={(event) => handlePointerDragEnter(event, "__ungrouped__")}
                onDrop={(event) => moveDraggedSession(event, null)}
              >
                未分类
              </div>}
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
      <footer className={`sidebar-footer ${dragFeedback ? "has-feedback" : ""}`} aria-label="会话列表状态">
        <div className="sidebar-summary" role="status">
          {dragFeedback
            ? <span className="sidebar-feedback" title={dragFeedback}>{dragFeedback}</span>
            : <><strong>{visibleSessions.length}</strong>{visibleSessions.length !== sessions.length && <span className="sidebar-total">/ {sessions.length}</span>}<span>个会话</span>{selectedSessions.length > 0 && <span className="sidebar-selected-count">已选 {selectedSessions.length}</span>}</>}
        </div>
        {multiSelectMode
          ? <button key="selection-done" type="button" className="sidebar-selection-done" onClick={exitMultiSelectMode}>完成</button>
          : <button key="shortcuts" type="button" className="sidebar-shortcuts-toggle" popoverTarget={shortcutsId} aria-label="会话列表操作提示"><Keyboard size={15} /></button>}
        <div id={shortcutsId} popover="auto" className="sidebar-shortcuts-popover">
          <h3>会话列表操作</h3>
          <dl>
            <div><dt><kbd>{IS_MACOS ? "⌘" : "Ctrl"}</kbd> + 点击</dt><dd>选择多个会话</dd></div>
            <div><dt><kbd>Shift</kbd> + 点击</dt><dd>连续选择</dd></div>
            <div><dt>右键</dt><dd>连接与批量操作</dd></div>
            <div><dt>拖动会话</dt><dd>移动到目录</dd></div>
          </dl>
          <p>↑ ↓ 浏览，← → 折叠或展开目录，Enter 打开会话，/ 搜索。</p>
        </div>
      </footer>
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
  const included = new Set([groupId]);
  let changed = true;
  while (changed) {
    changed = false;
    groups.forEach((group) => {
      if (group.parentId && included.has(group.parentId) && !included.has(group.id)) {
        included.add(group.id);
        changed = true;
      }
    });
  }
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
