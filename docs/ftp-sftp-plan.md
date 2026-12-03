# XSH：FTP / SFTP 文件会话规划

规划日期：**2026-12-02（Asia/Shanghai）**。仓库：`C:\Users\Soren\codes\xsh`。

## 范围

新增两类文件会话：**SFTP** 与 **FTP**。目标机器可能是只有 SFTP 子系统（无 shell）或只有 FTP 服务的老设备；XSH 当前 `connect_sftp` 已能覆盖 SFTP-only 机器，但缺少把它们作为**一等会话类型**创建、组织和直连的能力。FTP 为明文协议，仅在用户明确添加此类会话时使用，UI 常驻明文警告。

明确不在本期范围：FTPS（FTP over TLS，含显式/隐式）、主动模式 FTP、Telnet、SSH1。FTP 实现以被动模式为默认并优先支持；主动模式仅在实现成本可控时补充。

## 现状盘点

- `xsh-sftp`：传输调度（全局/单主机并发、聚合限速、断点续传、冲突 journal/租约、事件流、公平队列）与 russh-sftp 客户端代码耦合在一个 `SftpManager` 里。调度层本身与协议无关，是本次复用的核心。
- `xsh-domain`：`SessionKind = "ssh" | "remoteDesktop" | "wsl"`；`SavedSession` / `SessionDraft` 已通过 `kind` 区分连接形态；remoteDesktop 扩展已示范「新增 kind → 存储迁移 → 编辑器分支 → 前端路由」的完整路径。
- `apps/desktop`：会话编辑器按 kind 切换表单；App.tsx 按 kind 路由面板；会话树/批量操作/凭据库均与 kind 弱耦合。

## 设计

### 会话模型

`SessionKind` 扩展为 `"ssh" | "remoteDesktop" | "wsl" | "sftp" | "ftp"`。

- `ssh`：现状不动，SFTP 面板作为附属面板。
- `sftp`：独立文件会话，连接后只打开文件面板；复用现有 `connect_sftp` 路径。
- `ftp`：独立文件会话，连接后只打开文件面板；走新的 `xsh-ftp` 后端。

FTP 会话新增字段（`SavedSession.ftpOptions` / `SessionDraft.ftpOptions`）：

```ts
interface FtpOptions {
  passive: boolean;      // 默认 true；false 表示主动模式（若实现）
  anonymous: boolean;    // 匿名登录，username 默认 "anonymous"，密码为邮箱或空
  encoding: "utf8" | "auto"; // 文件名编码；auto 时探测 OPTS UTF8 ON
}
```

不引入 FTPS 字段，避免半成品 TLS 配置；未来若加 FTPS，可在此结构内扩展 `tls` 子对象。

### 后端结构

1. **`crates/xsh-sftp` 抽 trait**：将远端文件系统操作抽为 `RemoteFileSystem`，`SftpManager` 持有 `Arc<dyn RemoteFileSystem>`；现有 russh-sftp 实现迁为 `SshFs`。传输调度、事件、限速、断点续传、journal 不动。
2. **`crates/xsh-ftp` 新 crate**：基于 `suppaftp`（tokio async 特性）。`FtpFs` 实现同一 `RemoteFileSystem`：
   - 被动模式数据连接，Binary 传输；
   - `REST` 命令实现断点续传（服务器不支持时降级，UI 显示"该服务器不支持续传"）；
   - 登录时尝试 `OPTS UTF8 ON`，失败则按系统区域编码处理文件名；
   - 目录列表解析 MLSD 优先，退化为 LIST + Unix 风格解析；
   - 删除目录用递归实现（FTP 原生不支持递归删除，需要逐层遍历，注意循环链接保护）。
3. **`connect_sftp` 命令分派**：按 `session.kind` 路由到 `SshFs` 或 `FtpFs` 连接路径；返回结构不变，前端 `connectSftpWithHostKeyApprovals` 流程不变（FTP 没有 host key 挑战，直接返回 connected，或认证失败时返回结构化错误）。
4. **凭据**：完全复用 `credential_ref` + `xsh-security`；FTP 只用密码（含匿名空密码），私钥 / Agent / keyboard-interactive 在 FTP 会话中隐藏。

### 安全边界

- FTP 明文：文件面板顶部常驻黄色警告条"此连接为明文 FTP，凭据与数据可能被窃听"；设置项可隐藏，但默认显示。
- 不引入 FTP 的"信任指纹"模型（没有 TLS 就没有证书可校验）；Known Hosts 体系只服务于 SSH/SFTP。
- 凭据仍走 XSH vault，不落明文；导出/导入沿用现有加密 bundle。

### 前端

- **SessionEditor**：新增 kind 选择（SSH / SFTP / FTP / 远程桌面 / WSL）；选 FTP 时显示 `FtpOptions` 字段、隐藏 terminal、forwarding、keepalive 等 SSH 专属配置；端口默认 21。
- **SftpPanel → FilePanel**：标题栏显示协议徽标（SFTP/FTP）；FTP 隐藏"在此目录打开终端"；复用现有目录浏览、双栏、拖拽、冲突决策、全局传输管理。
- **App.tsx 路由**：`kind === "sftp" | "ftp"` 时直接展开文件面板标签，不创建终端标签。
- **SessionSidebar**：为 sftp / ftp kind 增加图标和徽标；批量打开、收藏、标签自动适用。

## 实施步骤

| 阶段 | 内容 |
| --- | --- |
| 1 | `docs/ftp-sftp-plan.md`（本文件） |
| 2 | `xsh-sftp` 抽 `RemoteFileSystem`，现有 SFTP 适配，全部测试通过 |
| 3 | 新建 `xsh-ftp` crate，实现 `FtpFs`，含被动模式、UTF-8 探测、MLSD/LIST 解析、REST 续传探测、递归删除 |
| 4 | `xsh-domain` 扩展 `SessionKind` 与 `FtpOptions`；`xsh-storage` migration；`SessionEditor` 表单 |
| 5 | `connect_sftp` 按 kind 分派；`App.tsx` 路由；`SessionSidebar` 图标；FilePanel 协议徽标与明文警告 |
| 6 | `cargo build/test/clippy`，`pnpm build`，Windows 覆盖安装，端到端验收 |

## 验收场景

- 新建 FTP 会话（含匿名），连接后只出现文件面板，能浏览、上传、下载、删除、重命名。
- 新建 SFTP 会话（SFTP-only 服务器），连接后只出现文件面板，功能与 SSH 会话的附属 SFTP 面板一致。
- 会话树中 FTP/SFTP 会话有区分图标；批量打开、搜索、收藏正常。
- 关闭面板后全局传输管理仍能看到该连接的任务。
- 重启应用后会话保留，凭据仍从 vault 解析。
