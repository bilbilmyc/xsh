import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Folder, SquareTerminal } from "lucide-react";
import { groupPathLabel, groupSubtreeIds } from "../session-display";
import type { SavedSession, SessionGroup } from "../types";

export type MoveSource =
  | { kind: "group"; group: SessionGroup }
  | { kind: "sessions"; sessions: SavedSession[] };

function sourceLabel(source: MoveSource) {
  if (source.kind === "group") return source.group.name;
  return source.sessions.length === 1 ? source.sessions[0].name : `${source.sessions.length} 个会话`;
}

function rootLabel(source: MoveSource) {
  return source.kind === "group" ? "根目录" : "未分类";
}

// A mixed selection can still be dropped into a directory containing some of it.
function blockedDestinations(source: MoveSource, groups: SessionGroup[]) {
  const blocked = new Set<string | null>();
  if (source.kind === "group") {
    blocked.add(source.group.parentId);
    for (const id of groupSubtreeIds(source.group.id, groups)) blocked.add(id);
  } else {
    const current = source.sessions[0].groupId;
    if (source.sessions.every(session => session.groupId === current)) blocked.add(current);
  }
  return blocked;
}

interface MoveDialogProps {
  source: MoveSource;
  groups: SessionGroup[];
  onMove: (source: MoveSource, destination: string | null) => void;
  onClose: () => void;
}

export function SessionMoveDialog({ source, groups, onMove, onClose }: MoveDialogProps) {
  const [destination, setDestination] = useState("");
  const blocked = blockedDestinations(source, groups);
  const available = groups.filter(group => !blocked.has(group.id));
  const empty = blocked.has(null) && !available.length;
  const title = source.kind === "group" ? "移动目录" : "移动会话";
  return createPortal(
    <div className="modal-backdrop dialog-backdrop" onMouseDown={event => {
      if (event.target === event.currentTarget) onClose();
    }} onKeyDown={event => {
      event.stopPropagation();
      if (event.key === "Escape") onClose();
    }}>
      <form className="dialog-card" role="dialog" aria-modal="true" aria-label={title} onSubmit={event => {
        event.preventDefault();
        if (!destination) return;
        onClose();
        onMove(source, destination === "__root__" ? null : destination);
      }}>
        <h3>{title}</h3>
        <div className="dialog-message">
          <span>{sourceLabel(source)}</span>
          <label className="field">
            <span>目标目录</span>
            <select autoFocus disabled={empty} value={destination} onChange={event => setDestination(event.target.value)}>
              <option value="" disabled>{empty ? "暂无其他目录" : "选择目标目录…"}</option>
              {!blocked.has(null) && <option value="__root__">{rootLabel(source)}</option>}
              {available.map(group =>
                <option key={group.id} value={group.id}>{groupPathLabel(group, groups)}</option>
              )}
            </select>
          </label>
        </div>
        <footer className="dialog-actions">
          <button type="button" className="secondary-button" onClick={onClose}>取消</button>
          <button type="submit" className="primary-button" disabled={!destination}>移动</button>
        </footer>
      </form>
    </div>,
    document.body,
  );
}

interface Gesture {
  pointerId: number;
  source: MoveSource;
  x: number;
  y: number;
  blocked?: Set<string | null>;
  hovered?: HTMLElement;
  target?: HTMLElement;
  scrollFrame?: number;
}

// Only the actual folder row or a labelled root target accepts a drop.
// In particular, never infer a parent from a session or a nested row's gutter.
function targetAt(x: number, y: number) {
  return document.elementFromPoint(x, y)?.closest<HTMLElement>(".group-row[data-xsh-drop-group], [data-xsh-drop-root]") ?? undefined;
}

export function useSessionTreeDrag(groups: SessionGroup[], onMove: MoveDialogProps["onMove"]) {
  const [dragging, setDragging] = useState<MoveSource | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const suppressClick = useRef(false);
  const preview = useRef<HTMLDivElement>(null);
  const hint = useRef<HTMLSpanElement>(null);

  const cancel = useCallback(() => {
    const drag = gesture.current;
    if (!drag) return;
    gesture.current = null;
    if (drag.scrollFrame !== undefined) cancelAnimationFrame(drag.scrollFrame);
    drag.target?.classList.remove("drag-over");
    if (hint.current) hint.current.textContent = "";
    if (drag.blocked) setDragging(null);
  }, []);

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !gesture.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      suppressClick.current = true;
      cancel();
    };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
      cancel();
    };
  }, [cancel]);

  const begin = (event: React.PointerEvent<HTMLButtonElement>, source: MoveSource) => {
    if (event.button !== 0 || !event.isPrimary || gesture.current) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, source };
  };

  // Pointer motion only updates the floating preview and the two affected
  // rows. A large tree shouldn't need to re-render at mouse polling speed.
  const updateTarget = (drag: Gesture) => {
    const row = targetAt(drag.x, drag.y);
    if (drag.hovered === row) return;
    drag.hovered = row;
    const id = row?.dataset.xshDropGroup ?? null;
    const sessionsOnly = row?.dataset.xshDropRoot === "sessions";
    const target = drag.blocked?.has(id) || (sessionsOnly && drag.source.kind === "group") ? undefined : row;
    drag.target?.classList.remove("drag-over");
    drag.target = target;
    target?.classList.add("drag-over");
    if (hint.current) {
      if (target) {
        const group = groups.find(group => group.id === id);
        hint.current.textContent = `移到 ${group ? groupPathLabel(group, groups) : rootLabel(drag.source)}`;
      } else if (!row || (sessionsOnly && drag.source.kind === "group")) {
        hint.current.textContent = "";
      } else {
        hint.current.textContent = drag.source.kind === "group" && id !== drag.source.group.parentId
          ? "不能移入自身或子目录" : "已在此目录";
      }
    }
  };

  const scrollAtEdge = (tree: HTMLElement, drag: Gesture) => {
    drag.scrollFrame = undefined;
    if (tree.scrollHeight <= tree.clientHeight) return;
    const { top, bottom, left, right } = tree.getBoundingClientRect();
    if (drag.x < left || drag.x > right || drag.y < top || drag.y > bottom) return;
    const edge = 16;
    const distance = drag.y - top < edge ? drag.y - top - edge : Math.max(0, drag.y - bottom + edge);
    if (!distance) return;
    const before = tree.scrollTop;
    tree.scrollTop += Math.sign(distance) * Math.ceil(Math.abs(distance) / 2);
    if (tree.scrollTop !== before) drag.scrollFrame = requestAnimationFrame(() => scrollAtEdge(tree, drag));
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = gesture.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const { clientX: x, clientY: y } = event;
    if (!drag.blocked) {
      if (Math.hypot(x - drag.x, y - drag.y) < 6) return;
      suppressClick.current = true;
      drag.blocked = blockedDestinations(drag.source, groups);
      setDragging(drag.source);
    }
    drag.x = x;
    drag.y = y;
    updateTarget(drag);
    if (preview.current) {
      const top = y + 76 < window.innerHeight ? y + 14 : y - 70;
      const left = x + 356 < window.innerWidth ? x + 16 : x - 16;
      preview.current.style.transform = `translate3d(${left}px, ${top}px, 0)${left < x ? " translateX(-100%)" : ""}`;
    }
    const tree = event.currentTarget;
    if (drag.scrollFrame === undefined && tree.scrollHeight > tree.clientHeight) {
      drag.scrollFrame = requestAnimationFrame(() => scrollAtEdge(tree, drag));
    }
  };

  const onPointerUp = (event: React.PointerEvent) => {
    const drag = gesture.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const { target, source } = drag;
    cancel();
    // Never commit to a new row that moved under the cursor at release.
    if (target && target === targetAt(event.clientX, event.clientY)) {
      onMove(source, target.dataset.xshDropGroup ?? null);
    }
  };

  const cancelPointer = (event: React.PointerEvent) => {
    if (event.pointerId === gesture.current?.pointerId) cancel();
  };
  const guardClick = (event: React.MouseEvent) => {
    if (suppressClick.current && event.detail > 0) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  return {
    dragging, begin,
    rootTarget: dragging && (dragging.kind === "group" ? dragging.group.parentId : dragging.sessions.some(session => session.groupId))
      ? rootLabel(dragging) : null,
    treeEvents: {
      onPointerMove, onPointerUp, onPointerCancel: cancelPointer, onLostPointerCapture: cancelPointer,
      onPointerDownCapture: () => { suppressClick.current = false; },
      onClickCapture: guardClick, onDoubleClickCapture: guardClick,
      onScroll: () => { if (gesture.current?.blocked) updateTarget(gesture.current); },
    },
    preview: createPortal(
      <div className="session-drag-preview" ref={preview} hidden={!dragging} aria-hidden="true">
        {dragging && <strong>
          {dragging.kind === "group" ? <Folder size={14} /> : <SquareTerminal size={14} />}
          <span>{sourceLabel(dragging)}</span>
        </strong>}
        <span ref={hint} />
      </div>,
      document.body,
    ),
  };
}
