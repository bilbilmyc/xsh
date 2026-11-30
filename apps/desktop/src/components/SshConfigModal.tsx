import { useEffect, useMemo, useState } from "react";
import { FileKey, RefreshCw, Server, X } from "lucide-react";
import { api } from "../api";
import { isWindows } from "../platform";
import { planSshConfigImport, type SshConfigImportRow } from "../ssh-config-import";
import type { SavedSession, SshConfigPreview } from "../types";

interface SshConfigModalProps {
  sessions: SavedSession[];
  onClose: () => void;
  onImport: (rows: SshConfigImportRow[]) => Promise<void>;
}

export function SshConfigModal({ sessions, onClose, onImport }: SshConfigModalProps) {
  const [preview, setPreview] = useState<SshConfigPreview | null>(null);
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [choices, setChoices] = useState<Map<string, boolean>>(() => new Map());
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const path = preview?.sourcePath ?? (isWindows() ? "%USERPROFILE%\\.ssh\\config" : "~/.ssh/config");

  useEffect(() => {
    let current = true;
    api.listSshConfigEntries().then(result => {
      if (current) setPreview(result);
    }).catch(caught => {
      if (current) setLoadError(String(caught));
    });
    return () => { current = false; };
  }, [revision]);

  const rows = useMemo(() => planSshConfigImport(preview?.entries ?? [], sessions), [preview, sessions]);
  const isSelected = (row: SshConfigImportRow) => !row.problem && (choices.get(row.entry.alias) ?? !row.existing);
  const selected = rows.filter(isSelected);
  const loading = !preview && !loadError;
  const readAgain = () => {
    setPreview(null);
    setLoadError("");
    setError("");
    setChoices(new Map());
    setRevision(value => value + 1);
  };
  const importSelected = async () => {
    if (!selected.length || importing) return;
    setImporting(true);
    setError("");
    try {
      await onImport(selected);
      onClose();
    } catch (caught) {
      setError(String(caught));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={importing ? undefined : onClose}
      onKeyDown={event => { if (importing && event.key === "Escape") event.stopPropagation(); }}>
      <section className="ssh-config-modal" role="dialog" aria-modal="true" aria-labelledby="ssh-config-title" onMouseDown={event => event.stopPropagation()}>
        <header className="modal-header">
          <div className="modal-title-wrap">
            <span className="modal-icon"><FileKey size={18} /></span>
            <div><h2 id="ssh-config-title">从 SSH 配置导入</h2><p className="ssh-config-path" title={path}>{path}</p></div>
          </div>
          <div className="modal-header-actions">
            <button className="icon-button" onClick={readAgain} disabled={loading || importing} aria-label="重新读取 SSH 配置" title="重新读取"><RefreshCw size={15} /></button>
            <button className="icon-button" onClick={onClose} disabled={importing} aria-label="关闭"><X size={18} /></button>
          </div>
        </header>

        <div className="ssh-config-body" aria-busy={loading}>
          {loadError && <div className="form-error" role="alert">读取 SSH 配置失败。{loadError}</div>}
          {loading && <div className="panel-message">正在读取主机配置…</div>}
          {preview && <>
            {preview.warnings.length > 0 && <details><summary>配置提示（{preview.warnings.length}）</summary><ul>{preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></details>}
            {rows.length === 0 ? (
              <div className="panel-message">{preview.exists ? "配置中没有可列出的 Host 别名。" : "未找到配置文件。创建上面的文件，添加 Host 后点击重新读取。"}</div>
            ) : (
              <div className="ssh-config-list">
                {rows.map(row => {
                  const { entry, existing, problem } = row;
                  const selectedKey = entry.identityFile || (existing?.authentication.type === "privateKey" && existing.authentication.privateKeyPath);
                  const auth = selectedKey ? "密钥" : existing?.authentication.type === "password" ? "密码" : existing?.authentication.type === "keyboardInteractive" ? "交互认证" : "SSH Agent";
                  return <label className="ssh-config-row" key={entry.alias}>
                    <input type="checkbox" aria-label={entry.alias} checked={isSelected(row)} disabled={!!problem || importing}
                      onChange={event => setChoices(new Map(choices).set(entry.alias, event.target.checked))} />
                    <span className="ssh-config-row-icon"><Server size={14} /></span>
                    <span className="ssh-config-row-main">
                      <strong>{entry.alias}</strong>
                      <small>{entry.username}@{entry.hostname}:{entry.port}</small>
                      {entry.sourcePath !== preview.sourcePath && <small title={entry.sourcePath}>来源 · {entry.sourcePath}</small>}
                      {entry.identityFiles.map((file, index) => <small key={file} title={file}>{index === 0 ? "默认密钥" : "候选密钥"} · {file}</small>)}
                      {entry.proxyRoute.map((hop, index) => <small key={index}>跳板 {index + 1} · {hop.username ?? entry.username}@{hop.host}:{hop.port}{hop.identityFile && ` · ${hop.identityFile}`}</small>)}
                      {problem && <small className="ssh-config-problem">{problem}</small>}
                    </span>
                    <span className="ssh-config-row-meta">{auth}{existing && !problem && <em>勾选更新</em>}</span>
                  </label>;
                })}
              </div>
            )}
            {rows.length > 0 && <p className="ssh-config-note">新主机使用第一个 IdentityFile 登录。未设置密钥时使用 SSH Agent，可在会话编辑中改用密码。</p>}
          </>}
          {error && <div className="form-error" role="alert">{error}</div>}
        </div>
        <footer className="modal-footer">
          <span className="ssh-config-selection">已选择 {selected.length} 个</span>
          <button className="secondary-button ssh-config-select-button" onClick={() => setChoices(new Map())} disabled={loading || importing || !choices.size}>选择新增</button>
          <button className="secondary-button ssh-config-select-button" onClick={() => setChoices(new Map(rows.map(row => [row.entry.alias, false])))} disabled={importing || !selected.length}>取消全选</button>
          <button className="secondary-button" onClick={onClose} disabled={importing}>取消</button>
          <button className="primary-button" onClick={() => void importSelected()} disabled={importing || !selected.length}>{importing ? "导入中…" : "导入选中配置"}</button>
        </footer>
      </section>
    </div>
  );
}
