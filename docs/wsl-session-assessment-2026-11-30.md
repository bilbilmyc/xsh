# 在 XSH 标签页中打开本机 WSL

建议把「本机 WSL」作为 Windows 版的新会话类型。用户选中已安装的 Ubuntu 或 Debian，就能在 XSH 标签页里进入该发行版的交互式 shell。首版以终端手感为发布条件，随后接入发行版文件浏览。整个入口可以沿用 Windows 已安装的 WSL，用户无需给发行版配置 SSH 服务。[微软 WSL 命令](https://learn.microsoft.com/en-us/windows/wsl/basic-commands#run-a-specific-linux-distribution-from-powershell-or-cmd)

## 可以从竞品借鉴什么

| 产品 | 与这个入口有关的行为 |
| --- | --- |
| MobaXterm | 会话列表可自动发现并导入 WSL 会话，可以选 WSL 1 或 2 的发行版和 Linux 用户，进入内置终端。20.4 的更新记录还明确写到 WSL 2 发行版文件浏览器。资料没有说明终端每次执行 `cd` 时文件面板都会跟随，也没有说明这个浏览器底层使用 SFTP。[MobaXterm 官方更新记录](https://mobaxterm.mobatek.net/download-home-edition.html) |
| Windows Terminal | 为已安装的发行版生成可打开的终端配置，新装发行版在下次启动 Terminal 后出现。适合 XSH 借鉴的操作是选发行版即打开，也为用户保留手动刷新的入口。[微软 Windows Terminal 文档](https://learn.microsoft.com/en-us/windows/terminal/tips-and-tricks#on-first-launch) |

## 终端如何接入

1. **列出本机发行版。** 选择「本机 WSL」时后台调用 `wsl.exe --list --quiet` 获取名称，手动刷新时重新查询；需要诊断运行状态与 WSL 1/2 时用 `--list --verbose`。发现阶段无需逐个启动发行版。没有安装 WSL、已经安装但没有发行版，以及发行版已被移除，应分别在入口给出状态。[微软 WSL 命令](https://learn.microsoft.com/en-us/windows/wsl/basic-commands#list-installed-linux-distributions)
2. **打开交互终端。** 后端创建 Windows 伪控制台 ConPTY，把 `wsl.exe --distribution <发行版> --cd ~` 作为子进程附着。需要指定 Linux 用户时追加 `--user <用户>`。各参数分别传入，`--cd ~` 明确从该用户家目录打开。ConPTY 的 UTF-8 与终端控制序列交给 xterm 渲染，键盘输入回写伪控制台，分屏尺寸变化调用 `ResizePseudoConsole`。[微软 WSL 启动参数](https://learn.microsoft.com/en-us/windows/wsl/basic-commands#start-wsl-in-user-home-directory) · [ConPTY 接口](https://learn.microsoft.com/en-us/windows/console/createpseudoconsole) · [创建和调整伪控制台](https://learn.microsoft.com/en-us/windows/console/creating-a-pseudoconsole-session)
3. **按标签管理生命周期。** 每个标签持有独立的伪控制台和子进程，输入输出分别处理，避免大输出阻塞键盘。关闭标签时清理该标签的资源，其他标签继续运行。与 SSH 断线区分显示 shell 退出码，重开入口创建一个新 shell。`wsl --terminate` 会停止整套发行版，`wsl --shutdown` 会影响所有运行中的发行版，均不适合作为关标签操作。[ConPTY 生命周期](https://learn.microsoft.com/en-us/windows/console/creating-a-pseudoconsole-session#ending-the-pseudoconsole-session) · [微软 WSL 终止命令](https://learn.microsoft.com/en-us/windows/wsl/basic-commands#terminate)

## 文件面板的权限和目录

首个文件入口可直接用资源管理器打开 `\\wsl.localhost\<发行版>\`，随后在 XSH 文件面板内浏览同一路径。Windows 也支持 `\\wsl$\<发行版>\`。跨文件系统访问有额外开销，建议目录按需列出，大目录与大量小文件另行测量。[微软 WSL 文件互操作文档](https://learn.microsoft.com/en-us/windows/dev-environment/wsl-interop#file-system-interop)

通过这些路径访问 Linux 文件时，文件权限取决于发行版默认 Linux 用户。即使另选用户启动 shell，或在 shell 中执行了 `sudo`，文件面板仍应标明自己的权限上下文。目录跟随可在后续版本利用 shell 主动报告的工作目录；没有收到报告时保留用户选定的目录。[微软 WSL 文件权限](https://learn.microsoft.com/en-us/windows/wsl/file-permissions#accessing-linux-files-from-windows-using-wsl)

## 本机验证（2026-11-30）

- Windows 上的 WSL 2.6.3.0 能枚举默认发行版 Ubuntu-22.04 和 Docker Desktop 的内部发行版。两者均为 WSL 2，检查前后均处于停止状态。建议选择器优先展示用户的发行版，让用户点击打开时才启动它。文件入口也应按需打开，因为 Windows 11 访问 `\\wsl.localhost` 时可能唤醒发行版。[微软 WSL 文件互操作](https://learn.microsoft.com/en-us/windows/dev-environment/wsl-interop#access-linux-files-from-windows)
- 本机重定向枚举命令时，默认输出为无 BOM 的 UTF-16LE。只给枚举子进程设置 `WSL_UTF8=1` 后可按 UTF-8 读取。建议保留旧版本解码回退，直接用名称列表，不依赖英文的状态列。微软自己的诊断脚本也使用这个环境变量。[微软 WSL 诊断脚本](https://github.com/microsoft/WSL/blob/master/diagnostics/collect-wsl-logs.ps1)
- 接入 XSH 前，一个临时 Windows 控制台子进程通过了 ConPTY 中文往返、80×24 调整为 101×36、Ctrl+C 中断和退出验证。开发版使用真实 Ubuntu 的验收结果见文末。

## XSH 的改动范围

- **终端。** v0.3.0 只有 SSH 和远程桌面两类会话。现有连接入口先取凭据、解析跳板和指纹，终端的写入、调窗和关闭也发给 SSH 管理器。新增 WSL 类型后，应按连接类型路由这些操作，复用 xterm、内置字体、输入顺序、搜索、分屏和日志。SSH 的断网重连只适用于网络会话，本机 WSL 应能持续接受输入。[会话类型](../crates/xsh-domain/src/lib.rs#L194) · [连接入口](../apps/desktop/src-tauri/src/lib.rs#L370) · [断网处理](../apps/desktop/src/components/TerminalPane.tsx#L1112)
- **工作区和文件。** 保存发行版名、可选用户和起始目录。恢复工作区时在同一发行版开新 shell，换电脑导入时为缺失的发行版提供重选入口。现有文件面板会建立 SFTP 连接，WSL 内嵌浏览需要另接本机文件访问。第一版先提供「在资源管理器中打开」。[工作区快照](../apps/desktop/src/workspace-state.ts#L3) · [导入预检](../apps/desktop/src-tauri/src/session_migration.rs#L322) · [SFTP 面板](../apps/desktop/src/components/SftpPanel.tsx#L227)

## 首版怎样验收手感

1. 将发行版冷启动至提示符的耗时、已运行发行版打开新标签的耗时、进入 shell 后按键到回显的 P50/P95/P99 分开测。用同机同发行版的 Windows Terminal 操作作参照。XSH 现有夹具可复用键盘事件和 xterm 渲染计时，采样字符必须由 Linux PTY 实际回传。[现有性能夹具](../tests/terminal-performance.py) · [v0.3.0 原有 SSH 基线](ssh-validation-2026-11-30.md)
2. 在 Windows x64、ARM64 原生包上分别跑中文输入法和粘贴、方向键、Ctrl+C、`vim` 或 `top`、连续缩放和分屏。重点测三个后台标签同时刷屏时，前台在 600 次逐键输入中有多少慢键。可沿用 SSH 已验证的 2 MiB 输出窗口和 64 KiB 分块作为起始参数，再用实测调整。[当前终端输出控制](../crates/xsh-domain/src/output_flow.rs#L6)
3. 同时打开两个 WSL 标签和一个 SSH 标签，关闭其中一个 WSL shell，确认另一个仍能执行命令。断开网络后本机标签继续响应，反复打开和关闭后检查子进程与控制台句柄是否回收。

## Windows x64 开发版验收

在 Windows 11 x64（26300.9974）、WSL 2.6.3.0、Ubuntu-22.04 上，从本地 MSI 提取桌面程序并启动。通过「新建会话 → 本机 WSL」保存发行版和 `/tmp` 起始目录，Linux shell 的 `pwd` 返回 `/tmp`。点击 XSH 的文件入口后，资源管理器新窗口位于 `\\wsl.localhost\Ubuntu-22.04\`。文件访问沿用发行版默认用户权限。

- **键盘与终端。** 通过 WebView2 的 IME 接口模拟拼音组合及中文提交，Ubuntu 对收到的「中文」计算出预期 SHA-256。另对 1,400 字节混合文本粘贴和连续输入的 512 个 ASCII 字符逐次核对摘要。分屏后，Linux 的 `stty size` 从 28 行 118 列变为 28 行 57 列。在分屏运行 `top`，按 `q` 回到 shell，执行 `exit 7` 后另一终端仍能执行命令。
- **关闭标签。** 在同一个 XSH 窗口打开两个 Ubuntu shell 和一个公钥认证的回环 SSH。关闭第一个 Ubuntu 标签后，第二个 shell 仍保留先前设置的变量，SSH 在原连接上返回新命令的正确摘要。原生测试还确认，关闭标签后对应 Linux shell 的 PID 消失；让输出占满流控窗口并排队 36 次写入后关闭，所有写入均能结束。浏览器工作流覆盖离线键入、冷启动提示、退出和重新打开。
- **同机对照。** Windows Terminal 1.25.3131.0 的同一 Ubuntu 发行版通过了交互式 TTY、中英文字符宽度、80×24 至 104×30 的尺寸变更、Ctrl+C 中断和 `top` 退出检查。延迟统计取自 XSH 的 WebView2 键盘事件到 xterm 确认绘制 Linux 回传字符的时刻。
- **其他架构。** `xsh-wsl` 及其测试目标在 Windows ARM64、macOS ARM64、macOS x64 上通过交叉编译检查和 Clippy。实际设备上的交互和安装包验收限于 Windows x64。

### 全速刷屏的定位

最初三标签各全速输出 16 MiB 时，有 20 次前台输入与后台输出重叠，中位回显耗时为 113.2 ms，P95 为 249.5 ms。另一次复现中，后台 48 MiB 加前台 16 MiB 经过约 1.7 万条原生到 WebView 的消息，其中 16,214 条只有 2–4 KiB。把 ConPTY 输出管道扩大至 64 KiB、合并连续的小块后，同等输出降至约 2,100 条消息。空闲后的首个回显会直接转发。单独的 Ubuntu 原生测试也验证了字节顺序、尾部数据和消费确认。

仍有慢键时，隐藏的 WSL 标签每轮会向 xterm 提交最多 512 KiB。改成每 24 ms 最多提交一块 64 KiB 后，后台生产者在缓冲区满时等待，前台输入有更多机会被及时处理。三个标签各全速输出 64 MiB 的同机对照中，180 次重叠按键的 P95 由 29.0 ms 降至 11.5 ms。

### 安装包实测

在前台 Linux 终端关闭本地回显，由 `cat` 逐字回传。每次等待 xterm 渲染出对应字符再采下一键。后台场景只统计至少一个后台标签尚未显示结束标记时的按键。

| 后台输出 | 有效按键 | 中位数 | P95 | P99 | 最慢 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 空闲 | 120 | 6.8 ms | 12.1 ms | 13.2 ms | 13.5 ms |
| 三个标签各输出 8 MiB，分布在约 48 秒内 | 600 | 6.6 ms | 12.1 ms | 13.4 ms | 20.8 ms |
| 三个标签各全速输出 16 MiB | 150 | 7.1 ms | 12.6 ms | 13.6 ms | 20.2 ms |
| 三个标签各全速输出 64 MiB，单独复测 | 240 | 6.9 ms | 12.5 ms | 15.4 ms | 33.5 ms |

最后一轮后台共 192 MiB，从开始向后台标签发送命令到三个结束标记均显示为 41.8 秒（100 ms 轮询）。随后在前台独立输出 64 MiB，6.445 秒显示结束标记，约 9.93 MiB/s。各轮连续输入和粘贴的摘要均通过校验。

使用 `wsl.exe --list --running --quiet` 在打开标签前记录发行版状态。从点击到验证 Linux 命令输出，最终包两次冷启动分别为 3.88 秒和 5.05 秒，已运行时为 0.94–0.96 秒。开发过程中也曾观察到一次约 12 秒的首开；等待期间 XSH 会显示发行版名称，键盘输入仍可用。

复测可将独立测试窗口的 WebView2 调试端口传给 [终端压力测试脚本](../tests/terminal-performance.py)。本次极限场景的参数为 `--cdp 19381 --wsl Ubuntu-22.04 --samples 240 --mib 64 --background 3`。脚本创建临时会话，结束后关闭测试标签并移除该记录。
