import { useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowUpRight, BookOpen, ChevronRight, History, Monitor, Plus, Search, SquareTerminal, X } from "lucide-react";
import { loadRecentSessions, loadRecentlyOpenedSessions, type RecentSession } from "../recent-sessions";
import type { SavedSession } from "../types";
import type { BeginnerGuideTopic } from "./BeginnerGuide";
import "./welcome-panel.css";

interface WelcomePanelProps {
  sessions: SavedSession[];
  onOpen: (session: SavedSession) => void;
  onCreate: () => void;
  onRestoreWorkspace: () => void;
  recentSessions?: RecentSession[];
  recentVersion?: number;
  onOpenGuide?: (topic?: BeginnerGuideTopic) => void;
}

const PAGE_SIZE = 40;

function sessionDetails(session: SavedSession) {
  if (session.kind === "wsl") {
    const address = session.wsl?.distribution ?? "本机";
    const user = session.wsl?.username ?? "";
    const protocol = "WSL";
    const search = [session.name, address, user, protocol, ...session.tags].join(" ").toLowerCase();
    return { session, address, protocol, user, search };
  }
  const desktop = session.kind === "remoteDesktop" ? session.remoteDesktop : null;
  const host = desktop?.targetHost || session.host;
  const port = desktop ? desktop.targetPort ?? (desktop.kind === "vnc" ? 5900 : 3389) : session.port;
  const address = host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
  const protocol = desktop ? desktop.kind.toUpperCase() : "SSH";
  const user = desktop ? desktop.username : session.username;
  const search = [session.name, address, user, protocol, ...session.tags].join(" ").toLowerCase();
  return { session, address, protocol, user, search };
}

export function WelcomePanel({
  sessions, onOpen, onCreate, onRestoreWorkspace, recentSessions, recentVersion = 0, onOpenGuide,
}: WelcomePanelProps) {
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"recent" | "all">("recent");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const catalog = useMemo(() => sessions.map(sessionDetails), [sessions]);
  const recent = useMemo(() => {
    const saved = new Map(catalog.map((row) => [row.session.id, row]));
    const connected = (recentSessions ?? loadRecentSessions()).filter((item) => saved.has(item.sessionId));
    const history = connected.length ? connected : loadRecentlyOpenedSessions();
    const dates = new Map(history.map((item) => [item.sessionId, item.lastConnectedAt]));
    const rows = history.flatMap(({ sessionId }) => saved.get(sessionId) ?? []);
    return { label: connected.length ? "最近连接" : "最近打开", rows, dates };
  }, [catalog, recentSessions, recentVersion]);

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const showRecent = view === "recent" && recent.rows.length > 0 && !terms.length;
  const rows = terms.length ? catalog.filter(({ search }) => terms.every((term) => search.includes(term))) : showRecent ? recent.rows : catalog;
  const newSessionButton = <button type="button" className="welcome-action welcome-action-primary" onClick={onCreate}><Plus size={15} />新建会话</button>;

  return (
    <section className="xsh-welcome" aria-labelledby="welcome-title">
      <header className="welcome-heading">
        <h1 id="welcome-title">打开会话</h1>
        <div className="welcome-actions">
          <button type="button" className="welcome-action" onClick={onRestoreWorkspace}><History size={15} />恢复工作区</button>
          {catalog.length > 0 && newSessionButton}
        </div>
      </header>

      {!catalog.length ? (
        <div className="welcome-empty">
          <div className="welcome-empty-mark" aria-hidden="true"><SquareTerminal size={29} strokeWidth={1.5} /></div>
          <h2>还没有保存的会话</h2>
          <p>添加主机地址和登录方式，即可在这里打开连接。</p>
          {newSessionButton}
        </div>
      ) : (
        <div className="welcome-library">
          <div className="welcome-controls">
            {recent.rows.length > 0 ? <div className="welcome-views" role="group" aria-label="会话范围">
              <button type="button" aria-pressed={!showRecent} onClick={() => { setView("all"); setLimit(PAGE_SIZE); }}>全部会话<span>{catalog.length}</span></button>
              <button type="button" aria-pressed={showRecent} onClick={() => { setView("recent"); setQuery(""); setLimit(PAGE_SIZE); }}>
                {recent.label}<span>{recent.rows.length}</span>
              </button>
            </div> : <span className="welcome-count">{catalog.length} 个已保存会话</span>}
            <div className="welcome-search">
              <Search aria-hidden="true" size={15} />
              <input ref={inputRef} aria-label="搜索已保存会话" placeholder="搜索名称、地址或标签" value={query}
                onChange={(event) => { setQuery(event.target.value); setLimit(PAGE_SIZE); }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); }
                  if (event.key === "Enter" && rows.length) { event.preventDefault(); onOpen(rows[0].session); }
                  if (event.key === "ArrowDown") { event.preventDefault(); listRef.current?.querySelector("button")?.focus(); }
                }} />
              {query && <button type="button" aria-label="清除会话搜索" onClick={() => { setQuery(""); inputRef.current?.focus(); }}><X size={13} /></button>}
            </div>
          </div>
          <div className="welcome-scroll">
            {rows.length ? <>
              <ul ref={listRef} className="welcome-hosts" aria-label={showRecent ? recent.label : "已保存的会话"}
                onKeyDown={(event) => {
                  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                  const current = (event.target as HTMLElement).closest("li");
                  if (!current) return;
                  event.preventDefault();
                  const next = event.key === "Home" ? current.parentElement?.firstElementChild
                    : event.key === "End" ? current.parentElement?.lastElementChild
                    : event.key === "ArrowUp" ? current.previousElementSibling : current.nextElementSibling;
                  next?.querySelector("button")?.focus();
                }}>
                {rows.slice(0, limit).map(({ session, address, protocol, user }) => {
                  const lastUsed = recent.dates.get(session.id);
                  const Icon = session.kind === "remoteDesktop" ? Monitor : SquareTerminal;
                  return <li key={session.id}>
                    <button type="button" className="welcome-host" onClick={() => onOpen(session)}
                      style={session.color ? { "--host-color": session.color } as CSSProperties : undefined}
                      title={`打开 ${session.name} · ${address}`}>
                      <span className="welcome-protocol-icon"><Icon size={17} aria-hidden="true" /></span>
                      <span className="welcome-host-name"><strong>{session.name}</strong><small>{protocol}{user && ` · ${user}`}</small></span>
                      <span className="welcome-address">{address}</span>
                      <span className="welcome-host-detail">
                        {showRecent && lastUsed ? <time dateTime={lastUsed}>{formatRecentTime(lastUsed)}</time> : session.tags.slice(0, 2).map(tag => <span key={tag}>{tag}</span>)}
                      </span>
                      <ChevronRight className="welcome-open" size={15} aria-hidden="true" />
                    </button>
                  </li>;
                })}
              </ul>
              {rows.length > limit && <button type="button" className="welcome-more" onClick={() => setLimit(limit + PAGE_SIZE)}>显示更多会话</button>}
            </> : <p className="welcome-no-match" role="status">没有匹配的会话</p>}
          </div>
        </div>
      )}
      {onOpenGuide && <footer className="welcome-footer"><button type="button" onClick={() => onOpenGuide()}>
        <BookOpen size={14} />使用指南<ArrowUpRight size={12} />
      </button></footer>}
    </section>
  );
}

function formatRecentTime(value: string): string {
  const date = new Date(value);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return `今天 ${date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}`;
  return date.toLocaleDateString("zh-CN", { month: "short", day: "numeric", ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" as const } : {}) });
}
