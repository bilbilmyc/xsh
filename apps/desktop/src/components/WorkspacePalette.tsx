import { sessionEndpoint } from "../session-display";
import { useEffect, useId, useMemo, useState } from "react";
import { CornerDownLeft, Layers, Search, Server, X } from "lucide-react";
import type { SavedSession } from "../types";
import type { MenuBarMenu } from "./MenuBar";
import "./workspace-palette.css";

interface PaletteTab { id: string; name: string; session: SavedSession }
const pageSize = 80;

function endpoint(session: SavedSession) {
  const desktop = session.remoteDesktop;
  if (session.kind === "remoteDesktop" && desktop) {
    return `${desktop.kind.toUpperCase()} · ${desktop.targetHost}:${desktop.targetPort ?? (desktop.kind === "vnc" ? 5900 : 3389)}`;
  }
  return sessionEndpoint(session);
}

export function WorkspacePalette({ menus, tabs, sessions, onFocusTab, onOpen, onClose }: {
  menus: MenuBarMenu[];
  tabs: PaletteTab[];
  sessions: SavedSession[];
  onFocusTab: (id: string) => void;
  onOpen: (session: SavedSession) => void;
  onClose: () => void;
}) {
  const listId = useId();
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const entries = useMemo(() => {
    const openSessions = new Set(tabs.map(tab => tab.session.id));
    return [
      ...menus.flatMap(menu => menu.items.flatMap(item => item.palette && item.onClick && !item.disabled ? [{
        id: `action-${menu.id}-${item.label}`, title: item.label.replace(/…$/, ""), detail: menu.label.replace(/\(.+\)$/, ""),
        category: "操作", keywords: item.palette, run: item.onClick,
      }] : [])),
      ...tabs.map((tab, index) => ({ id: `tab-${tab.id}`, title: tab.name, detail: `#${index + 1} · ${endpoint(tab.session)}`,
        category: "切换标签", keywords: [tab.session.name, ...tab.session.tags].join(" "), run: () => onFocusTab(tab.id) })),
      ...sessions.filter(s => !openSessions.has(s.id)).map(s => ({ id: `session-${s.id}`, title: s.name,
        detail: endpoint(s), category: "打开会话", keywords: s.tags.join(" "), run: () => onOpen(s) })),
    ];
  }, [menus, tabs, sessions, onFocusTab, onOpen]);
  const results = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return entries.filter(entry => {
      const text = `${entry.title} ${entry.detail} ${entry.keywords} ${entry.category}`.toLowerCase();
      return terms.every(term => text.includes(term));
    });
  }, [entries, query]);
  const index = Math.min(cursor, results.length - 1);
  const offset = Math.floor(Math.max(index, 0) / pageSize) * pageSize;
  const visible = results.slice(offset, offset + pageSize);
  const activeId = index >= 0 ? `${listId}-${index}` : undefined;
  useEffect(() => { if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" }); }, [activeId, query]);
  const choose = (index: number) => {
    const item = results[index];
    if (item) { onClose(); item.run(); }
  };
  return <div className="modal-backdrop workspace-palette-backdrop" onMouseDown={onClose}>
    <section className="workspace-palette" role="dialog" aria-label="工作区操作面板" onMouseDown={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
      }}>
      <div className="workspace-palette-search"><Search size={18} aria-hidden="true" />
        <input autoFocus role="combobox" aria-label="搜索操作、标签或会话" placeholder="搜索操作、标签或会话…" spellCheck={false}
          aria-controls={listId} aria-expanded="true" aria-autocomplete="list" aria-activedescendant={activeId}
          value={query} onChange={e => { setQuery(e.target.value); setCursor(0); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault(); setCursor(Math.max(0, Math.min(results.length - 1, index + (e.key === "ArrowDown" ? 1 : -1))));
            } else if (e.key === "Enter") { e.preventDefault(); choose(index); }
          }} />
        <button className="icon-button" aria-label="关闭操作面板" onClick={onClose}><X size={15} /></button>
      </div>
      <div id={listId} role="listbox" aria-label="匹配结果" className="workspace-palette-results">
        {visible.map((entry, i) => <button type="button" role="option" tabIndex={-1} id={`${listId}-${offset + i}`}
          aria-posinset={offset + i + 1} aria-setsize={results.length} aria-selected={index === offset + i}
          key={entry.id} onMouseDown={e => e.preventDefault()} onClick={() => choose(offset + i)}>
          {entry.category === "操作" ? <CornerDownLeft size={14} /> : entry.category === "切换标签" ? <Layers size={14} /> : <Server size={14} />}
          <span><strong>{entry.title}</strong><small>{entry.detail}</small></span><small>{entry.category}</small>
        </button>)}
      </div>
      <footer><span role="status">{results.length === 0 ? "没有匹配项，试试会话名、地址或操作名称。" :
        results.length > pageSize ? `${offset + 1}–${offset + visible.length} / ${results.length} 项` : `${results.length} 项 · ↑↓ 选择 · Enter 打开`}</span>
        {results.length > pageSize && <>
          <button className="secondary-button" disabled={!offset} onClick={() => setCursor(offset - pageSize)}>上一页</button>
          <button className="secondary-button" disabled={offset + pageSize >= results.length} onClick={() => setCursor(offset + pageSize)}>下一页</button>
        </>}
      </footer>
    </section>
  </div>;
}
