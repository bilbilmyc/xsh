// 仅由浏览器回归测试加载；使用实际组件，IPC 替换为确定性的本地夹具。
import { useState } from "react";
import { createRoot } from "react-dom/client";
import App from "../src/App";
import { Terminal } from "@xterm/xterm";
import { api } from "../src/api";
import { RemoteDesktopPane } from "../src/components/RemoteDesktopPane";
import { TerminalPane } from "../src/components/TerminalPane";
import { SettingsModal } from "../src/components/SettingsModal";
import { SftpPanel } from "../src/components/SftpPanel";
import { DialogHost } from "../src/components/DialogHost";
import { ModalFocusManager } from "../src/components/ModalFocusManager";
import { applyPreferences, defaultPreferences, loadPreferences, savePreferences } from "../src/preferences";
import { defaultTerminalProfile, type RemoteEntry, type SavedSession } from "../src/types";
import "../src/App.css";

const scenario = new URLSearchParams(location.search).get("case") ?? "appearance";
const qa = {
  connections: 0, disconnects: 0, desktops: 0, reads: 0, clipboardWrites: 0,
  states: [] as string[], acknowledgements: [] as Array<{ id: string; bytes: number }>,
  writes: [] as Array<{ id: string; text: string }>,
  outputWrites: [] as number[],
  holdFirstWrites: 0, heldOutputCallbacks: [] as Array<() => void>,
  exitShell: (_code: number) => {},
  drop: () => {}, output: () => {}, sendOutput: (_bytes: ArrayBuffer) => {}, finishConnect: () => {},
};
if (scenario.endsWith("terminal-flow")) {
  const write = Terminal.prototype.write;
  Terminal.prototype.write = function (data, callback) {
    // Ignore the empty WSL startup probe and local messages. Let xterm parse
    // normally, but allow a test to hold the callback that returns credit.
    if (!callback || !data.length) return write.call(this, data, callback);
    qa.outputWrites.push(data.length);
    const hold = qa.outputWrites.length <= qa.holdFirstWrites;
    write.call(this, data, hold ? () => qa.heldOutputCallbacks.push(callback) : callback);
  };
}
Object.assign(window, {
  __qa: qa,
  __TAURI_INTERNALS__: { transformCallback: () => 1, unregisterCallback() {}, invoke: async () => null },
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
});
const session: SavedSession = {
  id: "fixture", name: "回归测试桌面", kind: "remoteDesktop", groupId: null,
  host: "127.0.0.1", port: 22, username: "fixture", proxyJump: null,
  proxyJumpUsername: null, proxyJumpAuthentication: null, authentication: { type: "agent", identityFingerprint: null },
  terminal: defaultTerminalProfile(), initialDirectory: null, startupCommand: null,
  keepaliveSeconds: 30, autoReconnect: true, environment: null, color: null, notes: null,
  tags: [], favorite: false, forwardProfiles: [], createdAt: "", updatedAt: "",
  remoteDesktop: { kind: "rdp", transport: scenario.includes("direct") ? "direct" : "sshTunnel",
    targetHost: "127.0.0.1", targetPort: 3389, autoStart: true, launchViewer: true,
    viewerCommand: null, username: "fixture", credentialRef: "fixture-only", forwardProfileId: null },
};
api.connectTerminal = async (_sessionId, _columns, _rows, channel) => {
  const id = `${scenario === "wsl-terminal-flow" ? "wsl" : "ssh"}-${++qa.connections}`;
  qa.drop = () => channel.onmessage({ type: "stateChanged", payload: "disconnected" });
  qa.exitShell = (code) => { channel.onmessage({ type: "exitStatus", payload: code }); qa.drop(); };
  qa.output = () => channel.onmessage(new ArrayBuffer(1024));
  qa.sendOutput = (bytes) => channel.onmessage(bytes);
  api.disconnectTerminal = async () => { qa.disconnects++; qa.drop(); };
  if (scenario === "cancel-connecting") await new Promise<void>((resolve) => { qa.finishConnect = resolve; });
  setTimeout(() => channel.onmessage({ type: "stateChanged", payload: "connected" }), 0);
  return id;
};
if (scenario === "wsl-terminal-flow") {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
  api.terminalWrite = async (id, text) => { qa.writes.push({ id, text }); };
}
api.startRemoteDesktop = async () => ({ forward: { forwardId: "forward", bindHost: "127.0.0.1", bindPort: 3389 } } as Awaited<ReturnType<typeof api.startRemoteDesktop>>);
api.startRdpDesktop = async () => `rdp-${++qa.desktops}`;
api.closeRdpDesktop = async () => {};
api.rdpDesktopInput = async () => {};
api.terminalAcknowledgeOutput = async (id, bytes) => { qa.acknowledgements.push({ id, bytes }); };
api.clipboardWrite = async () => { qa.clipboardWrites++; };
api.listForwards = async () => [];
api.listKnownHosts = async () => {
  if (++qa.reads === 1) throw new Error("模拟暂时读取失败");
  return [];
};

function Fixture() {
  const [enabled, setEnabled] = useState(!scenario.startsWith("queued"));
  const [visible, setVisible] = useState(true);
  const [preferences, setPreferences] = useState(loadPreferences);
  const [settings, setSettings] = useState(true);
  const [notice, setNotice] = useState("");
  applyPreferences(preferences);
  if (scenario === "workspace-tools" || scenario === "ssh-config" || scenario === "session-moves" || scenario === "sftp-docked") return <App />;
  if (scenario === "sftp-browser") return <SftpPanel session={session} expanded globalTransferConcurrency={2} onClose={() => {}} />;
  if (scenario.endsWith("terminal-flow")) return <>
    <button onClick={() => setVisible(!visible)}>切换终端可见性</button>
    <button onClick={() => setEnabled(true)}>分配连接名额</button>
    <div className="terminal-stage" style={{ height: 320 }}>
      <TerminalPane session={scenario === "wsl-terminal-flow"
        ? { ...session, kind: "wsl", wsl: { distribution: "Ubuntu", username: null },
          terminal: { ...session.terminal, encoding: "gbk" }, remoteDesktop: null }
        : { ...session, kind: "ssh" }} visible={visible} focused={visible}
        preferences={preferences} connectionEnabled={enabled} command={null}
        onStateChange={(value) => { qa.states.push(value); }} onCommandResult={() => {}} />
    </div>
  </>;
  if (scenario === "security" || scenario === "appearance") return <>
    <button onClick={() => setSettings(true)}>重新打开设置</button><p role="status">{notice}</p>
    {settings && <SettingsModal preferences={preferences} initialSection={scenario} onToast={setNotice} onClose={() => setSettings(false)} onSave={(value) => { savePreferences(value); setPreferences(loadPreferences()); }} />}
    <ModalFocusManager /><DialogHost />
  </>;
  return <><button style={{ position: "fixed", bottom: 8, right: 8, zIndex: 9999 }} onClick={() => setEnabled(true)}>分配连接名额</button>
    <RemoteDesktopPane session={session} visible focused connectionEnabled={enabled}
      onStateChange={(value) => { qa.states.push(value); }} onConnectionChange={() => {}} onFocus={() => {}} onEditSession={() => {}} />
    <DialogHost />
  </>;
}
if (scenario === "sftp-browser" || scenario === "sftp-docked") {
  Object.assign(Reflect.get(window, "__TAURI_INTERNALS__"), { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } });
  const item = (path: string, fileType: RemoteEntry["fileType"]): RemoteEntry => ({
    path, name: path.split("/").pop()!, fileType, size: 128, modifiedAtUnix: 1700000000, permissions: null, owner: null, group: null,
  });
  api.connectSftp = async () => ({ status: "connected", connectionId: "files" });
  api.localDownloadDirectory = async () => "/local";
  api.listLocalDirectory = async () => [item("/local/a", "file"), item("/local/link", "symlink")];
  api.sftpCanonicalize = async (_, path) => path === "." ? "/srv" : path;
  api.sftpListDirectory = async (_, path) => {
    if (scenario === "sftp-docked" && path === "/srv") {
      return ["assets", "config", "logs", "releases", "CHANGELOG.md", "deploy.log", "health.json", "manifest.json",
        "README.md", "release-v0.8.4.tar.gz", "release.yml", "rollout.sh", "SHA256SUMS", "version.txt"]
        .map((name, i) => item(`/srv/${name}`, i < 4 ? "directory" : "file"));
    }
    if (path === "/srv") return [item("/srv/logs", "directory"), item("/srv/a.txt", "file"), item("/srv/b.txt", "file")];
    if (path === "/srv/logs") return [];
    throw new Error("目录不存在");
  };
  api.listTransfers = async () => ({ transfers: [], summary: { occupiedSlots: 0, globalLimit: 2, running: 0, queued: 0, paused: 0, cancelling: 0, aggregateDownloadBytesPerSecond: 0, aggregateUploadBytesPerSecond: 0 } });
  if (scenario === "sftp-docked") {
    api.listGroups = async () => [];
    api.listSessions = async () => ["web-staging", "api-staging"].map((name, i) => ({
      ...session, id: i === 0 ? "fixture" : "api-fixture", name, kind: "ssh", remoteDesktop: null,
    }));
  }
}
if (scenario === "workspace-tools") {
  Object.assign(Reflect.get(window, "__TAURI_INTERNALS__"), { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } });
  api.listGroups = async () => [];
  const host: SavedSession = { ...session, name: "验收主机", tags: ["staging"], kind: "ssh", remoteDesktop: null };
  api.listSessions = async () => [host, ...Array.from({ length: 85 }, (_, i) => ({
    ...host, id: `archive-${i}`, name: `归档主机 ${i + 1}`, tags: ["archive"],
  }))];
  api.hostResources = async () => {
    if (++qa.reads === 1) throw new Error("模拟采样超时");
    return { load: [0.1, 0.2, 0.3], memoryTotalKib: 2097152, memoryAvailableKib: 1048576, rootDiskPercent: 42 };
  };
}
if (scenario === "session-moves") {
  Object.assign(Reflect.get(window, "__TAURI_INTERNALS__"), { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } });
  let groups = [
    { id: "first", name: "生产", parentId: null },
    { id: "second", name: "测试", parentId: null },
    { id: "region", name: "华东", parentId: "first" },
    { id: "nested", name: "应用", parentId: "region" },
    { id: "other", name: "应用", parentId: "second" },
  ].map((group, sortOrder) => ({
    ...group, color: group.id === "first" ? "#39b8d6" : null, sortOrder, createdAt: "", updatedAt: "",
  }));
  api.listGroups = async () => groups;
  api.updateGroup = async (id, draft) => {
    const updated = { ...draft, id, createdAt: "", updatedAt: "" };
    groups = groups.map(item => item.id === id ? updated : item);
    return updated;
  };
  let saved = ["a", "b", "c", "d"].map((id): SavedSession => ({
    ...session, kind: "ssh", remoteDesktop: null, id, name: id,
    ...(id === "d" ? {
      kind: "ftp", port: 21, ftp: { passive: true, anonymous: true },
      authentication: { type: "password", credentialRef: null },
    } : {}),
  }));
  api.listSessions = async () => saved;
  api.listSshAgentKeys = async () => [];
  api.createCredential = async () => "xsh-local/fixture-only";
  api.createSession = async draft => {
    if (draft.kind === "sftp" && draft.authentication.type !== "password") throw new Error("SFTP requires a password");
    const created = { ...draft, id: crypto.randomUUID(), createdAt: "", updatedAt: "" };
    saved = [...saved, created];
    return created;
  };
  api.updateSession = async (id, draft) => {
    const updated = { ...draft, id, createdAt: "", updatedAt: "" };
    saved = saved.map(item => item.id === id ? updated : item);
    return updated;
  };
}
if (scenario === "ssh-config") {
  Object.assign(Reflect.get(window, "__TAURI_INTERNALS__"), { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } } });
  api.listGroups = async () => [];
  const manual: SavedSession = { ...session, kind: "ssh", name: "manual", remoteDesktop: null };
  const saved = new Map([manual, { ...session, name: "desktop", id: "rdp" }].map(item => [item.id, item]));
  const sourcePath = "C:/Users/fixture/.ssh/config";
  const identityFile = "C:/Users/fixture/.ssh/id_ops";
  const state = { reads: 0, writes: [] as string[], mode: "error", hostname: "server.test" };
  Object.assign(window, { __config: state });
  api.listSessions = async () => [...saved.values()];
  api.listSshConfigEntries = async () => {
    state.reads++;
    if (state.mode === "error") throw new Error("读取权限不足");
    const exists = state.mode !== "missing";
    const base = { hostname: state.hostname, port: 2202, username: "ops", identityFile: null, identityFiles: [],
      proxyJump: null, proxyRoute: [], configuredJumpIdentityFile: null, routeError: null, sourcePath };
    return { exists, sourcePath, warnings: [], entries: exists ? [
      { ...base, alias: "manual" }, { ...base, alias: "desktop" },
      { ...base, alias: "builder", identityFile, identityFiles: [identityFile], sourcePath: "C:/Users/fixture/.ssh/conf.d/build" },
      { ...base, alias: "blocked", routeError: "不支持 ProxyCommand" },
    ] : [] };
  };
  api.createSession = async draft => api.updateSession(crypto.randomUUID(), draft);
  api.updateSession = async (id, draft) => {
    const result: SavedSession = { ...draft, id, createdAt: "", updatedAt: new Date().toISOString() };
    saved.set(id, result);
    state.writes.push(draft.name);
    return result;
  };
}
applyPreferences(defaultPreferences);
createRoot(document.getElementById("root")!).render(<Fixture />);
