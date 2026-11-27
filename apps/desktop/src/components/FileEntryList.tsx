import { useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { selectBrowserPaths } from "../sftp-browser";
import type { RemoteEntry } from "../types";

export function handleFileFilterKey(event: KeyboardEvent<HTMLInputElement>, clear: () => void, listContainer: HTMLElement | null) {
  if (event.nativeEvent.isComposing || event.altKey || event.shiftKey) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
    event.currentTarget.select();
  } else if (event.ctrlKey || event.metaKey || !["Escape", "Enter", "ArrowDown"].includes(event.key)) {
    return;
  } else {
    if (event.key === "Escape") clear();
    listContainer?.querySelector<HTMLElement>('[role="listbox"]')?.focus();
  }
  event.preventDefault();
  event.stopPropagation();
}

interface FileEntryListProps {
  label: string;
  entries: RemoteEntry[];
  rowClass: string;
  selected: Set<string>;
  onSelect: (paths: Set<string>) => void;
  onActivate: (entry: RemoteEntry) => void;
  onSearch: () => void;
  isSelectable?: (entry: RemoteEntry) => boolean;
  onHistory?: (direction: -1 | 1) => void;
  onAddress?: () => void;
  onRename?: (entry: RemoteEntry) => void;
  onMenu?: (entry: RemoteEntry, x: number, y: number) => void;
  children: (entry: RemoteEntry) => ReactNode;
}

export function FileEntryList({ label, entries, rowClass, selected, onSelect, onActivate, onSearch, isSelectable, onHistory, onAddress, onRename, onMenu, children }: FileEntryListProps) {
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const enabled = useMemo(() => isSelectable ? entries.filter(isSelectable) : entries, [entries, isSelectable]);
  const paths = useMemo(() => enabled.map((entry) => entry.path), [enabled]);
  const [cursor, setCursor] = useState<string | null>(null);
  const anchor = useRef<string | null>(null);
  const cursorIndex = cursor === null ? -1 : paths.indexOf(cursor);
  const active = enabled[Math.max(0, cursorIndex)];
  const rowId = (path: string) => id + "-" + encodeURIComponent(path);

  const select = (path: string, modifiers: Pick<MouseEvent, "shiftKey" | "ctrlKey" | "metaKey">) => {
    const rangeAnchor = selected.size && anchor.current !== null ? anchor.current : active?.path ?? null;
    const next = selectBrowserPaths(paths, selected, rangeAnchor, path, modifiers);
    anchor.current = next.anchor;
    setCursor(path);
    onSelect(next.paths);
  };

  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const command = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (event.altKey) {
      if (!onHistory || command || event.shiftKey || (key !== "arrowleft" && key !== "arrowright")) return;
      onHistory(key === "arrowleft" ? -1 : 1);
    } else if (command && !event.shiftKey && key === "f") {
      onSearch();
    } else if (command && !event.shiftKey && key === "l" && onAddress) {
      onAddress();
    } else if (command && !event.shiftKey && key === "a") {
      onSelect(new Set(paths));
      anchor.current = active?.path ?? null;
    } else if (!active) {
      return;
    } else if (key === "home" || key === "end" || key === "arrowup" || key === "arrowdown") {
      let index = cursorIndex;
      if (key === "home") index = 0;
      if (key === "end") index = paths.length - 1;
      if (key === "arrowup") index = Math.max(0, index - 1);
      if (key === "arrowdown") index = Math.min(paths.length - 1, index + 1);
      if (command && !event.shiftKey) setCursor(paths[index]);
      else select(paths[index], event);
      document.getElementById(rowId(paths[index]))?.scrollIntoView({ block: "nearest" });
    } else if (key === " " && !event.shiftKey) {
      select(active.path, { shiftKey: false, ctrlKey: true, metaKey: false });
    } else if (!command && !event.shiftKey && key === "enter") {
      if (!event.repeat) {
        select(active.path, event);
        onActivate(active);
      }
    } else if (!command && !event.shiftKey && key === "f2" && onRename) {
      if (!event.repeat) {
        select(active.path, event);
        onRename(active);
      }
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return <div className="sftp-entry-list" role="listbox" tabIndex={0} ref={list} aria-label={label}
    aria-multiselectable="true" aria-activedescendant={active && rowId(active.path)} onKeyDown={handleKey}>
    {entries.map((entry) => {
      const disabled = isSelectable && !isSelectable(entry);
      return <button type="button" role="option" id={rowId(entry.path)} tabIndex={-1} key={entry.path}
        disabled={disabled} aria-selected={selected.has(entry.path)} data-active={active?.path === entry.path}
        title={entry.path} className={rowClass + (selected.has(entry.path) ? " selected" : "")}
        onClick={(event) => {
          list.current?.focus({ preventScroll: true });
          select(entry.path, event);
        }}
        onDoubleClick={() => onActivate(entry)}
        onContextMenu={onMenu && ((event) => {
          event.preventDefault();
          list.current?.focus({ preventScroll: true });
          setCursor(entry.path);
          if (!selected.has(entry.path)) select(entry.path, event);
          onMenu(entry, event.clientX, event.clientY);
        })}>
        {children(entry)}
      </button>;
    })}
  </div>;
}
