import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, ArrowUpFromLine, File, Folder, RefreshCw, Search } from "lucide-react";
import { api } from "../api";
import { localParentDirectory } from "../transfer-queue";
import { browseRemoteEntries } from "../sftp-browser";
import { FileEntryList, handleFileFilterKey } from "./FileEntryList";
import { formatTransferBytes } from "./TransferCard";
import type { RemoteEntry } from "../types";

const canUpload = (entry: RemoteEntry) => entry.fileType === "file" || entry.fileType === "directory";

export function LocalDirectoryPane({ path, disabled, onNavigate, onUpload }: {
  path: string;
  disabled: boolean;
  onNavigate: (path: string) => void;
  onUpload: (paths: string[]) => void;
}) {
  const [entries, setEntries] = useState<RemoteEntry[]>([]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const searchInput = useRef<HTMLInputElement>(null);
  const listContainer = useRef<HTMLDivElement>(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setSelected(new Set()); setQuery(""); setEntries([]); setError("");
    if (!path) { setLoading(false); return; }
    setLoading(true);
    void api.listLocalDirectory(path).then((items) => { if (live) setEntries(items); }).catch((caught) => { if (live) setError(String(caught)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [path, refresh]);
  const visible = useMemo(() => browseRemoteEntries(entries, query, true, { field: "name", descending: false }), [entries, query]);
  return <section className="sftp-local-pane" aria-label="本地文件">
    <header><strong>本地文件</strong><button className="icon-button" aria-label="本地上级目录" disabled={!path || loading || localParentDirectory(path) === path} onClick={() => onNavigate(localParentDirectory(path))}><ArrowUp size={13} /></button><button className="icon-button" aria-label="刷新本地目录" disabled={!path || loading} onClick={() => setRefresh((value) => value + 1)}><RefreshCw size={13} /></button></header>
    <p className="sftp-local-path" title={path}>{path || "请先选择本地目录"}</p>
    <label className="sftp-search"><Search size={13} /><input ref={searchInput} aria-label="搜索本地目录" value={query} placeholder="搜索本地目录…" onChange={(event) => { setQuery(event.target.value); setSelected(new Set()); }}
      onKeyDown={(event) => handleFileFilterKey(event, () => { setQuery(""); setSelected(new Set()); }, listContainer.current)} /></label>
    <div className="sftp-local-list" ref={listContainer}>
      {loading && <p className="panel-message">正在读取本地文件…</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {!loading && !error && !visible.length && <p className="panel-message">此目录没有匹配项</p>}
      <FileEntryList label="本地文件列表" entries={visible} selected={selected} rowClass="sftp-local-entry" onSelect={setSelected} isSelectable={canUpload}
        onSearch={() => { searchInput.current?.focus(); searchInput.current?.select(); }}
        onActivate={(entry) => { if (entry.fileType === "directory") onNavigate(entry.path); }}>{(entry) => <>
        {entry.fileType === "directory" ? <Folder size={14} /> : <File size={14} />}<span>{entry.name}</span><small>{entry.fileType === "directory" ? "目录" : entry.fileType === "file" ? formatTransferBytes(entry.size) : "链接 / 其他"}</small>
      </>}</FileEntryList>
    </div>
    <button type="button" className="secondary-button" disabled={disabled || loading || !selected.size} onClick={() => onUpload([...selected])}><ArrowUpFromLine size={13} />上传所选 {selected.size || ""}</button>
  </section>;
}
