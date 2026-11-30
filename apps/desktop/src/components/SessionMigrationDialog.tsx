import { useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../api";
import type { AppPreferences } from "../preferences";
import { loadNamedWorkspaces } from "../workspace-state";
import { packExtras, type MigrationPreview, type MigrationCheck } from "../session-migration";
import { PasswordPromptModal } from "./PasswordPromptModal";
import "./session-migration.css";

interface Props {
  mode: "import" | "export";
  path: string;
  preferences: AppPreferences;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onClose: () => void;
  onComplete: (message: string) => void;
}

const statusLabels: Record<MigrationCheck["status"], string> = {
  readable: "本机文件可读取", missingFile: "需重选文件", available: "代理已载入身份", missingIdentity: "代理缺少指定指纹",
  agentUnavailable: "代理不可用或没有身份，请启动、解锁或载入密钥", saved: "包内含登录凭据", interactive: "未保存登录凭据",
  routeConfig: "连接时按本机 SSH 配置和跳板默认身份解析",
  wslInstalled: "本机已有该 WSL 发行版",
  wslMissing: "本机缺少该发行版，可在导入后编辑会话重新选择",
  wslUnavailable: "当前环境无法枚举 WSL，配置可保留到 Windows 上使用",
};

export function SessionMigrationDialog({ mode, path, preferences, busy, setBusy, onClose, onComplete }: Props) {
  const [password, setPassword] = useState("");
  const [preview, setPreview] = useState<MigrationPreview | null>(null);
  const [files, setFiles] = useState<Record<string, string>>({});
  const [identities, setIdentities] = useState<Record<string, string>>({});
  const [workspaces, setWorkspaces] = useState(false);
  const [display, setDisplay] = useState(false);
  const [error, setError] = useState("");
  const working = useRef(false);
  const [requestId] = useState(() => crypto.randomUUID());
  const run = async (action: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError("");
    try { await action(); } catch (e) { setError(String(e)); }
    finally { working.current = false; setBusy(false); }
  };
  const inspect = async (secret: string) => {
    const next = await api.inspectSessionPack(path, secret);
    if (preview && preview.digest !== next.digest) {
      setFiles({}); setIdentities({}); setWorkspaces(false); setDisplay(false);
    }
    setPreview(next);
    setPassword(secret);
  };
  if (!preview) return (
    <PasswordPromptModal mode={mode} title={mode === "export" ? "导出加密会话" : "导入加密会话"}
      description={mode === "export" ? "保存会话和关联凭据。私钥文件留在本机。" : "先查看此包在本机需要重新配置的身份。"}
      busy={busy} onClose={onClose} submitLabel={mode === "import" ? "解密并预检" : undefined}
      onSubmit={secret => void run(async () => {
        if (mode === "import") { await inspect(secret); return; }
        await api.exportSessions(path, secret, false, packExtras(preferences, workspaces, display));
        onComplete("已导出加密会话包。");
      })}>
      {mode === "export" && <>
        <label className="check-row"><input type="checkbox" checked={workspaces} onChange={e => setWorkspaces(e.target.checked)} />包含命名工作区</label>
        <label className="check-row"><input type="checkbox" checked={display} onChange={e => setDisplay(e.target.checked)} />包含界面和终端显示偏好</label>
      </>}
      {error && <div className="form-error" role="alert">{error}</div>}
    </PasswordPromptModal>
  );
  const refs = new Map<string, MigrationCheck>();
  for (const check of preview.checks) {
    if (check.kind !== "login" && check.kind !== "wsl") refs.set(JSON.stringify([check.kind, check.source]), check);
  }
  const room = 24 - loadNamedWorkspaces().length;
  const pick = (source: string) => void run(async () => {
    const selected = await open({ title: "选择本机密钥文件", multiple: false, directory: false });
    if (typeof selected === "string") setFiles(prev => ({ ...prev, [source]: selected }));
  });
  return <div className="modal-backdrop backup-dialog-backdrop" onMouseDown={() => !busy && onClose()}>
    <section className="backup-dialog migration-dialog" role="dialog" aria-modal="true" aria-label="迁移预检" onMouseDown={e => e.stopPropagation()}>
      <header className="modal-header"><h2>迁移预检</h2><button type="button" className="icon-button" disabled={busy} onClick={onClose} aria-label="关闭">×</button></header>
      <div className="backup-dialog-body">
        <p>{preview.groups} 个目录 · {preview.sessions} 个会话 · {preview.credentials} 条关联凭据</p>
        <ul className="migration-checks">{preview.checks.map((c, i) => <li key={i}>
          <strong>{c.session} · {c.jump ? "跳板" : "目标"} {c.host}</strong>
          <span>{c.kind === "certificate" ? "用户证书 · " : c.kind === "file" ? "私钥 · " : ""}{statusLabels[c.status]}{c.source && <> · <code>{c.source}</code></>}</span>
        </li>)}</ul>
        {refs.size > 0 && <fieldset><legend>批量映射</legend>
          <p>选择一次，会应用到所有引用相同路径或指纹的目标和跳板。留空可在导入后配置。</p>
          {Array.from(refs, ([id, c]) => <div className="migration-binding" key={id}>
            <code>{c.source || "代理自动选择身份"}</code>
            {c.kind !== "agent" ? <>
              <button className="secondary-button" type="button" disabled={busy} onClick={() => pick(c.source)}>选择本机文件</button>
              {Object.prototype.hasOwnProperty.call(files, c.source) && <span>{files[c.source]} <button type="button" className="secondary-button" onClick={() => setFiles(prev => {
                const next = { ...prev }; delete next[c.source]; return next;
              })}>撤销</button></span>}
            </> : <select aria-label={`重新绑定 ${c.source || "自动身份"}`} value={identities[c.source] ?? ""} onChange={e => {
              const next = { ...identities }; if (e.target.value) next[c.source] = e.target.value; else delete next[c.source]; setIdentities(next);
            }}>
              <option value="">保留原设置</option>
              {preview.agentKeys.map(k => <option key={k.selectionId} value={k.selectionId}>{k.comment} {k.fingerprint}{k.certificate ? "（证书）" : ""}</option>)}
            </select>}
          </div>)}
          <button className="secondary-button" type="button" disabled={busy} onClick={() => void run(() => inspect(password))}>刷新本机身份</button>
        </fieldset>}
        {preview.workspaces > 0 && <label className="check-row"><input type="checkbox" disabled={room < preview.workspaces} checked={workspaces}
          onChange={e => setWorkspaces(e.target.checked)} />恢复 {preview.workspaces} 个命名工作区{room < preview.workspaces && `（本机仅剩 ${room} 个位置）`}</label>}
        {preview.hasDisplay && <label className="check-row"><input type="checkbox" checked={display} onChange={e => setDisplay(e.target.checked)} />采用包内界面和终端显示偏好</label>}
        {preview.credentials > 0 && <small>与本机凭据引用相同的记录将使用包中的值。</small>}
        {error && <div className="form-error" role="alert">{error}</div>}
      </div>
      <footer className="modal-footer">
        <button className="secondary-button" disabled={busy} onClick={onClose}>取消</button>
        <button className="primary-button" disabled={busy} onClick={() => void run(async () => {
          const result = await api.importSessions(path, password, { requestId, digest: preview.digest, files, identities, restoreWorkspaces: workspaces, restoreDisplay: display });
          setPassword("");
          onComplete(`已导入 ${result.groupsCreated} 个目录、${result.sessionsCreated} 个会话和 ${result.credentialsImported} 条凭据。`);
        })}>{busy ? "处理中…" : "确认导入"}</button>
      </footer>
    </section>
  </div>;
}
