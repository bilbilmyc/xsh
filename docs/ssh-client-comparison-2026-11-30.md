# XSH 与主流 SSH 客户端对照（2026-11-30）

建议下一版先补 **多因素登录、OpenSSH 用户证书和配置导入的正确性**。对经常换电脑的个人用户，最有感知的新功能会是**迁移预检**。四项都能直接验证用户能否沿用已有环境连上主机。

本次按本地源码和竞品官方文档核对，工作区基线为 `6be92ee` 加本地字体改动。XSH 面向 Windows 和 macOS，已经有系统 Agent 认证、单跳跳板、命名工作区、双向文件传输断点续传和三类 TCP 转发。下文给出建议验收场景，本次未在企业认证服务器或竞品实机上执行。[现有功能](../README.md) · [产品范围](product-spec.md)

## 桌面客户端

| 客户端 | 认证与跳板 | 实际工作流 |
| --- | --- | --- |
| Termius | 可导入 SSH 证书，把多台跳板排成一条连接路径。将路径设在分组上，组内主机即可继承。[密钥与证书](https://docs.termius.com/keychain/ssh-keys-and-certificates) · [连接与跳板](https://docs.termius.com/organize-and-connect-to-hosts/connecting-to-a-server) | 团队可按项目建立加密库，给成员分配不同的访问权限。移动网络切换时可选 Mosh，要求远端运行 `mosh-server` 并允许相应 UDP 流量。[团队凭据库](https://docs.termius.com/team-collaboration/team-vaults) · [Termius 连接文档](https://docs.termius.com/organize-and-connect-to-hosts/connecting-to-a-server) · [Mosh 原理](https://mosh.org/) |
| SecureCRT | 可用 OpenSSH 用户证书登录，把目标会话关联到跳板会话，并对单个会话关闭 SSH agent 转发。私钥可以留在本机。[认证与依赖会话](https://www.vandyke.com/products/securecrt/features.html) · [代理转发](https://www.vandyke.com/support/howto/002.html) | 可以先在命令窗编辑多行命令，再发给多台主机，锁定的会话自动排除。已登录的 SSH2 会话可直接打开 SFTP 标签，无需再次认证。[命令广播](https://www.vandyke.com/support/tips/chatsendcom.html) · [SFTP 标签](https://www.vandyke.com/products/securecrt/features.html) |
| MobaXterm | 为目标配置 SSH 网关后，终端、SFTP 浏览器和 X11 均可沿同一条跳板路径工作。SSH 网关也适用于 RDP、VNC 等会话。[网关与协议](https://mobaxterm.mobatek.net/features.html) · [网关配置](https://mobaxterm.mobatek.net/documentation.html) | SSH 登录后侧栏可直接拖放文件，Multi-execution 能向多台服务器同时输入。普通会话结束后可选择重新连接，另有独立的 Mosh 模式用于网络中断和漫游。[文件与多主机操作](https://mobaxterm.mobatek.net/features.html) · [重连与 Mosh](https://mobaxterm.mobatek.net/documentation.html) |
| Xshell | 多个会话可以引用同一份认证配置，凭据变更时改一处即可。每个会话还可单独指定 OpenSSH 用户证书，Xagent 支持密钥代理转发。[认证配置与跳板](https://www.netsarang.com/docs/xshell8_datasheet.pdf) · [逐会话证书](https://www.netsarang.com/en/whats-new/) · [Xagent 手册](https://www.netsarang.com/docs/Xshell8_manual.pdf) | 对只提供 SCP 的路由器和嵌入式设备，文件管理器尝试 SFTP 后可自动切换到 SCP。会话支持自动重连。[文件传输回退](https://www.netsarang.com/en/whats-new/) · [自动重连](https://www.netsarang.com/docs/xshell8_datasheet.pdf) |

## 密钥代理

桌面客户端建立 SSH 会话，密钥代理应客户端请求完成签名。XSH 已能读取 Agent 身份，列出公钥指纹，为目标和跳板分别选钥。Unix 走环境套接字，Windows 会尝试环境指定的管道、OpenSSH 默认管道和 Pageant。[代理连接和身份枚举](../crates/xsh-ssh/src/lib.rs#L179) · [目标和跳板的设置](../apps/desktop/src/components/SessionEditor.tsx#L577)

| 对照对象 | 用户能做什么 | 对 XSH 的启发 |
| --- | --- | --- |
| OpenSSH ssh-agent / ssh-add | 复用签名身份，可以给身份设定有效期、要求使用时确认，或施加目的地主机限制。[OpenSSH 手册](https://man.openbsd.org/ssh-add.1) | 支持按会话指定 IdentityAgent，显示实际代理来源、所选指纹和失败环节；密钥使用策略交给持有密钥的代理。 |
| 1Password SSH Agent | 私钥保留在 1Password，用户可用 Touch ID 或 Windows Hello 批准签名，也能为不同主机选钥。[1Password Agent](https://developer.1password.com/docs/ssh/agent/) | 把 macOS 和 Windows 上的授权、拒绝、锁定、找不到身份列入兼容验证。XSH 有标准接口路径，具体组合仍需实测。 |
| PuTTY Pageant | Windows 托盘可查看和管理已加载身份，也支持与 Windows OpenSSH 集成。[Pageant 手册](https://the.earth.li/~sgtatham/putty/latest/htmldoc/Chapter9.html) | XSH 已有 Pageant 后备路径。两个代理同时存在时，显示当前使用哪个，并允许显式选择。 |

**代理转发**是把签名能力提供给远端程序，和通过跳板建立 SSH 连接是两项独立功能。若用户确实需要在受信任的远端构建机上用本地身份访问 Git，可增加逐会话显式开关并显示启用状态。第一版优先接好外部代理；如果以后希望 Git 等外部程序反过来使用 XSH 签名，再规划代理服务、授权提示、锁定和有效期。[OpenSSH 的 ForwardAgent 说明](https://man.openbsd.org/ssh_config#ForwardAgent) · [XSH 的跳板连接](../crates/xsh-ssh/src/lib.rs#L1143)

## 建议的开发顺序

| 顺序 | 源码里看到的差距 | 建议的验收场景 |
| --- | --- | --- |
| 1．多因素认证，终端与 SFTP 一起补 | 当前终端会用保存的密码响应单个不回显的挑战，SFTP 路径会用同一密码回答每个不回显的问题；公钥认证路径只判断最终成功。服务器把第二步设为一次性验证码时，这些行为会妨碍登录。[终端挑战](../crates/xsh-ssh/src/lib.rs#L925) · [Agent 认证结果](../crates/xsh-ssh/src/lib.rs#L1004) · [SFTP 挑战](../crates/xsh-sftp/src/lib.rs#L1498) · [OpenSSH 组合认证](https://man.openbsd.org/sshd_config#AuthenticationMethods) | 公钥通过后提示输入验证码；取消能退出，本次验证码不保存。已登录的终端打开 SFTP 时优先复用同一连接；独立 SFTP 登录也能完整走完挑战。当前 SFTP 会另行认证。[连接实现](../crates/xsh-sftp/src/lib.rs#L1731) |
| 2．真正使用 OpenSSH 用户证书 | 列表能标出证书，Agent 认证时却提取底层普通公钥；私钥文件路径也使用普通公钥认证。在只接受受信用户 CA 的环境里，仅有该底层公钥无法完成证书认证。[证书标记](../crates/xsh-ssh/src/lib.rs#L221) · [实际认证](../crates/xsh-ssh/src/lib.rs#L988) · [文件私钥路径](../crates/xsh-ssh/src/lib.rs#L1056) | 用同一套测试主机，分别通过 Agent 里的证书和本地证书文件登录；证书过期时给出可操作的原因。设置页展示 principal 和有效期，区分同一把公钥对应的不同证书。 |
| 3．修正配置导入，再扩展多跳 | 已支持 Include、Host 通配和单跳 ProxyJump。解析器仅按 Host 分块，忽略 Match 后，里面的 User 或 IdentityFile 有可能落进前一块。逗号分隔的多跳链会被明确拒绝。[配置解析](../crates/xsh-ssh/src/config.rs#L228) · [已识别的指令](../crates/xsh-ssh/src/config.rs#L279) · [多跳限制](../crates/xsh-ssh/src/config.rs#L128) | 优先隔离未支持的条件块，导入预览列出未采用的选项；用固定样例和 OpenSSH 的有效配置核对。随后支持两级跳板，每跳单独选身份，并能指出是哪一跳失败。[OpenSSH 配置语义](https://man.openbsd.org/ssh_config) |
| 4．跨电脑迁移预检 | 已有加密会话包和工作区导出。会话里的文件私钥保存的是路径，选定的 Agent 身份保存的是指纹，界面偏好另存本机。换台电脑后，导入成功也可能找不到对应身份。[导出载荷](../apps/desktop/src-tauri/src/lib.rs#L100) · [身份数据结构](../crates/xsh-domain/src/lib.rs#L35) · [偏好保存](../apps/desktop/src/preferences.ts#L132) | 在新电脑导入前按主机列出“可用、需重选私钥、需解锁代理”；支持批量映射路径、按指纹重新绑定，并让用户选择恢复工作区和显示偏好。用一套 Windows→macOS 样例验收。仓库路线图已将联合迁移列为后续项。[既有路线图](roadmap.md) |

## 后续两项日常体验

- **恢复原来的远程终端。** XSH 已能在网络恢复后重新连接，连接流程会重新申请 PTY 和 shell。可以把已有的登录后命令做成可选的 tmux 会话入口。验收时在服务器开始一个长任务，关闭 XSH，再打开后能回到同一进程和输出；服务端须有 tmux 且其会话仍在。Mosh 更适合网络切换中的漫游，需要服务端程序和 UDP，解决的是另一种场景。[XSH 终端建立](../crates/xsh-ssh/src/lib.rs#L1182) · [tmux 重挂接](https://github.com/tmux/tmux/wiki/Getting-Started#attaching-and-detaching) · [Mosh](https://mosh.org/)
- **多机巡检结果。** 现有批量面板能逐台显示命令是否发出，Shell 集成在单会话中已能记录输出和退出状态。可以先把用户选定的巡检命令与每台主机的执行记录关联，分别显示退出码、超时或结果未知，只重试用户勾选的主机。未启用 Shell 集成时应保留“结果未知”。[批量命令面板](../apps/desktop/src/components/BatchCommandModal.tsx#L110) · [会话执行记录](../apps/desktop/src/components/TerminalExecutionList.tsx#L13)

如果“Agent”指 AI 运维助手，XSH 已经能解释报错、提供诊断步骤并让用户确认执行。与当前本地优先定位衔接最自然的是让用户勾选主机指标或连接诊断、预览脱敏证据，再交给模型分析。云同步、团队共享凭据和硬件密钥直接接入可以单独评估用户群与维护成本。[分步诊断](../apps/desktop/src/components/AiDiagnosticPlan.tsx#L19) · [现有 AI 边界](../apps/desktop/src-tauri/src/ai_stream.rs#L94) · [产品范围](product-spec.md)
