import { useMemo, useRef, useState, type CSSProperties } from "react";
import { BookOpen, Monitor, Plus, Search, SquareTerminal, X } from "lucide-react";
import { loadRecentSessions, loadRecentlyOpenedSessions, type RecentSession } from "../recent-sessions";
import type { SavedSession } from "../types";
import type { BeginnerGuideTopic } from "./BeginnerGuide";
import "./welcome-panel.css";

interface WelcomePanelProps {
  sessions: SavedSession[];
  onOpen: (session: SavedSession) => void;
  onCreate: () => void;
  recentSessions?: RecentSession[];
  recentVersion?: number;
  onOpenGuide?: (topic?: BeginnerGuideTopic) => void;
}

const PAGE_SIZE = 40;
type SessionView = "recent" | "favorites" | "all";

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
  const protocol = desktop ? desktop.kind.toUpperCase() : session.kind.toUpperCase();
  const user = desktop ? desktop.username : session.username;
  const search = [session.name, address, user, protocol, ...session.tags].join(" ").toLowerCase();
  return { session, address, protocol, user, search };
}

export function WelcomePanel({
  sessions, onOpen, onCreate, recentSessions, recentVersion = 0, onOpenGuide,
}: WelcomePanelProps) {
  const [query, setQuery] = useState("");
  const [view, setView] = useState<SessionView | null>(null);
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
  const favorites = catalog.filter(({ session }) => session.favorite);
  const selectedView = terms.length ? "all" : view ?? (recent.rows.length ? "recent" : favorites.length ? "favorites" : "all");
  const rows = terms.length ? catalog.filter(({ search }) => terms.every((term) => search.includes(term)))
    : selectedView === "favorites" ? favorites : selectedView === "recent" ? recent.rows : catalog;
  const views = [
    { key: "recent", label: recent.label, count: recent.rows.length },
    { key: "favorites", label: "收藏", count: favorites.length },
    { key: "all", label: "全部会话", count: catalog.length },
  ] as const;
  const selectView = (next: SessionView) => { setQuery(""); setView(next); setLimit(PAGE_SIZE); };
  const newSessionButton = <button type="button" className="welcome-action welcome-action-primary" onClick={onCreate}><Plus size={15} />新建会话</button>;

  return (
    <section className="xsh-welcome" aria-labelledby="welcome-title">
      <header className="welcome-heading">
        <h1 id="welcome-title">会话</h1>
        {catalog.length > 0 && <>
            <div className="welcome-views" role="group" aria-label="会话范围">
              {views.map(({ key, label, count }) => <button key={key} type="button"
                aria-pressed={selectedView === key} onClick={() => selectView(key)}>
                {label}<span>{count}</span>
              </button>)}
            </div>
            <div className="welcome-search">
              <Search aria-hidden="true" size={15} />
              <input ref={inputRef} aria-label="搜索全部已保存会话" placeholder="搜索全部会话" value={query}
                onChange={(event) => { setQuery(event.target.value); setLimit(PAGE_SIZE); }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); }
                  if (event.key === "Enter" && rows.length) { event.preventDefault(); onOpen(rows[0].session); }
                  if (event.key === "ArrowDown") { event.preventDefault(); listRef.current?.querySelector("button")?.focus(); }
                }} />
              {query && <button type="button" aria-label="清除会话搜索" onClick={() => { setQuery(""); inputRef.current?.focus(); }}><X size={13} /></button>}
            </div>
        </>}
        {onOpenGuide && <button type="button" className="welcome-guide" onClick={() => onOpenGuide()} title="使用指南" aria-label="使用指南">
          <BookOpen size={15} aria-hidden="true" />
        </button>}
      </header>
      {!catalog.length ? (
        <div className="welcome-empty">
          <SquareTerminal size={22} strokeWidth={1.5} aria-hidden="true" />
          <h2>还没有保存的会话</h2>
          <p>添加主机地址和登录方式，即可打开连接。</p>
          {newSessionButton}
        </div>
      ) : (
          <div className="welcome-scroll">
            {rows.length ? <>
              <div className="welcome-columns" aria-hidden="true">
                <span>会话名称</span><span>主机地址</span><span>协议</span><span>{selectedView === "recent" ? recent.label : "标签"}</span>
              </div>
              <ul ref={listRef} className="welcome-hosts" aria-label={views.find(({ key }) => key === selectedView)?.label}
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
                      <span className="welcome-host-name"><Icon size={15} aria-hidden="true" /><strong>{session.name}</strong></span>
                      <span className="welcome-address" title={user ? `${user}@${address}` : address}>{user ? `${user}@${address}` : address}</span>
                      <span className="welcome-protocol">{protocol}</span>
                      <span className="welcome-host-detail">
                        {selectedView === "recent" && lastUsed ? <time dateTime={lastUsed}>{formatRecentTime(lastUsed)}</time> : session.tags.slice(0, 2).map(tag => <span key={tag}>{tag}</span>)}
                      </span>
                    </button>
                  </li>;
                })}
              </ul>
              {rows.length > limit && <button type="button" className="welcome-more" onClick={() => setLimit(limit + PAGE_SIZE)}>显示更多会话</button>}
            </> : <div className="welcome-no-match">
              <p role="status">{terms.length ? "没有匹配的会话" : selectedView === "favorites" ? "还没有收藏的会话" : "还没有最近连接"}</p>
              {!terms.length && <button type="button" className="welcome-action" onClick={() => selectView("all")}>浏览全部会话</button>}
            </div>}
          </div>
      )}
    </section>
  );
}

function formatRecentTime(value: string): string {
  const date = new Date(value);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return `今天 ${date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}`;
  return date.toLocaleDateString("zh-CN", { month: "short", day: "numeric", ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" as const } : {}) });
}
