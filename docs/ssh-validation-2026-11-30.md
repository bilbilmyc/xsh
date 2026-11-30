# Windows SSH 交互与压力测试

本轮在 Windows 11 x64 上构建 NSIS 和 MSI，使用从 MSI 解出的 XSH 桌面程序、WebView2、xterm 和真实 SSH 连接测量。对照组使用本机保留的优化前 Release 程序。两版走同一套键盘驱动、远端回显程序与计时方式。

## 如何读按键延迟

- **按键到终端回显**从 WebView 收到键盘事件算起，直到 xterm 触发渲染事件且光标行末出现对应字符。它包括客户端输入、SSH 往返、远端处理和终端渲染。逐键等待远端回显，避免把后来一次渲染错配给前一键。
- **提交 xterm 到渲染**只测收到的字符交给 xterm 后的客户端时间。**本地命令输入**测原生文本框的输入事件和下一次动画帧回调。两者都不是显示器实际亮起的时间。
- **独立 SSH 对照**连接同一主机、校验相同主机密钥，在远端 PTY 里用非规范模式和 `cat` 逐字返回。它测客户端发送到收到字符的往返，不经过 XSH 与 xterm。网络和虚拟机的状态可能随时间变化。

## 终端与文件传输

本机回环夹具使用真实 SSH 身份验证和 PTY。无负载、后台持续刷屏和集中输出分别测量。快速键入 512 个 ASCII 字节和粘贴 1,400 个 UTF-8 字节都由对端计算 SHA-256。VM 仅接收有限的终端数据，四路文件传输及故障注入全部在本机临时目录执行。

### 本机回环的逐键回显

| 场景 | 按键数 | P50 | P95 | P99 | 最大 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 优化前，无其他标签输出 | 120 | 19.7 ms | 29.2 ms | 30.3 ms | 30.7 ms |
| 最终 MSI，无其他标签输出 | 120 | 6.6 ms | 11.6 ms | 13.3 ms | 13.3 ms |
| 优化前，后台两个标签 18 s 内各输出 16 MiB | 120 | 22.8 ms | 30.8 ms | 34.0 ms | 40.5 ms |
| 最终 MSI，后台两个标签 18 s 内各输出 16 MiB | 120 | 7.6 ms | 11.9 ms | 14.8 ms | 17.5 ms |
| 最终 MSI，后台三个标签 48 s 内各输出 32 MiB | 600 | 7.1 ms | 12.1 ms | 13.8 ms | 15.9 ms |
| 最终 MSI，后台三个标签各以全速输出 64 MiB | 150 | 9.2 ms | 25.4 ms | 39.2 ms | 40.3 ms |

表中有后台输出的按键均在至少一个后台标签尚未显示完成标记时测得。三标签测试等待全部后台流完成后，再向前台连续输出 32 MiB，1.751 s 后显示结束标记，合计 18.28 MiB/s。随后关闭并重新打开会话 10 次，每次校验新连接返回的命令摘要，从点击打开到验证远端回显的中位数为 119 ms，最大为 144 ms。

另做 25 次关闭和重开，每次验证不同的远端摘要。打开至收到有效输出的 P95 为 144 ms。所有测试标签关闭并强制 JS 垃圾回收后，WebView 的已用 JS 堆在第 0、5、25 轮分别为 8.74、9.31、9.42 MiB。此读数只覆盖 JS 堆以及本轮运行时长。

### 真实 VM 的逐键回显

| 路径（每行 120 键） | P50 | P95 | P99 | 最大 |
| --- | ---: | ---: | ---: | ---: |
| 优化前 XSH | 56.3 ms | 413.7 ms | 775.0 ms | 940.8 ms |
| 开发中途的候选构建 | 93.9 ms | 710.4 ms | 1,418.0 ms | 1,440.1 ms |
| 最终 MSI 中的 XSH | 45.9 ms | 405.3 ms | 903.7 ms | 1,084.7 ms |
| 同时段独立 SSH 客户端 | 45.2 ms | 366.4 ms | 897.5 ms | 1,078.1 ms |
| 最终 XSH 收到字符并提交 xterm 后到渲染 | 2.6 ms | 8.3 ms | 10.3 ms | 12.3 ms |

最终桌面测试从打开保存的会话到显示已连接耗时 1.41 s。粘贴的 1,400 字节通过远端校验，1 MiB 文本从提交命令到显示结束标记耗时 7.15 s。独立 SSH 对照也出现超过 1 秒的单次往返。远端逐字操作仍可感到停顿，这组观测无法进一步区分链路与 VM 调度的贡献。

在同一台 VM 上另外验证了 SFTP 只读目录、手动重连后获得新的 SSH 连接、进入 `top` 再按 `q` 返回 shell。每一步都通过实际服务端响应确认。

终端「… → 本地命令输入」另测 187 个可见按键。按键到文本框更新的 P50/P95/P99 为 1.3/1.7/2.0 ms，到下一帧回调为 4.1/8.2/8.9 ms。Enter 前实际写入次数为零，Enter 后校验了唯一写入的连接 ID、完整草稿、行末回车及唯一远端结果。Esc 和切换标签均未发送草稿。这个结果适用于编辑普通命令，交互程序的显示仍取决于远端回显。

### SFTP 并发和故障恢复

使用生产 SFTP 管理器的 release 优化构建。每轮同时上传 4 个 32 MiB 文件，提交下载后立即释放文件面板，检查后台任务状态，并对比源文件、服务端文件和下载文件的 SHA-256。

| 本机回环（四路合计） | 第 1 轮 | 第 2 轮 | 第 3 轮 | 中位数 |
| --- | ---: | ---: | ---: | ---: |
| 上传 MiB/s | 193.67 | 225.53 | 255.95 | 225.53 |
| 后台下载 MiB/s | 187.83 | 171.56 | 240.57 | 187.83 |
| 故障后单任务续传耗时 | 0.116 s | 0.077 s | 0.110 s | 0.110 s |

每轮另在一个下载任务读到 8 MiB 时注入故障，其余三路完成。重试保留已有的 8 MiB，三轮均校验一致，非预期错误为零。调试构建另运行三轮，上传、后台下载中位数分别为 88.22 和 57.08 MiB/s。这些吞吐值适用于本机回环和本机存储。

## 身份验证和会话恢复

- 独立 SSH 服务要求先验证用户证书，再提交 OTP。验证了终端、独立 SFTP 的挑战流程，以及在已有终端连接上打开 SFTP。多轮与取消操作另由浏览器回归覆盖。
- 两级跳板夹具逐跳校验主机密钥，验证终端和 SFTP 均到达最终主机。首次信任的并发争用、旧单跳别名的默认用户名和显式身份覆盖有固定回归。
- 在 WSL 的 tmux 3.2a 上实际中断并重新连接，核对了会话、窗格、shell 与后台进程标识，启动命令执行一次。
- 加密会话迁移覆盖老格式、缺失私钥、Agent 身份重新绑定、事务回滚与重试。批量命令覆盖远端退出码 0、非零、退出状态未知和手动重选失败会话。
- 输入队列回归故意阻塞同一连接的首次写入，确认后续 6,000 字节及回车按序投递。阻塞时断开并重连，旧连接的尾部输入不能进入新连接。
- 工作区 Rust 测试通过 229 项。默认跳过的两项中，四路 SFTP 压测另行执行，联网验证 GitHub 安装包的测试未运行。前端单元测试 170 项、Chromium 界面工作流 19 项全部通过。Rust 格式检查及整个工作区的 Clippy 检查通过。

## 复测

给独立测试窗口设置 WebView2 回环 CDP 端口和单独的用户数据目录。窗口开始时保持零连接。以下命令从仓库根目录运行：

```powershell
uv run --with asyncssh --with playwright python tests/terminal-performance.py --cdp 19363 --samples 120 --mib 8
uv run --with asyncssh --with playwright python tests/terminal-performance.py --cdp 19363 --samples 120 --mib 16 --background 2 --background-seconds 18
uv run --with asyncssh --with playwright python tests/terminal-performance.py --cdp 19363 --samples 600 --mib 32 --background 3 --background-seconds 48 --reconnects 10
uv run --with asyncssh --with playwright python tests/terminal-performance.py --cdp 19363 --samples 150 --mib 64 --background 3
uv run --with asyncssh --with playwright python tests/terminal-performance.py --cdp 19363 --samples 30 --mib 1 --reconnects 25
cargo test --release -p xsh-sftp --example mock_sshd four_way_loopback -- --ignored --nocapture
```

真实主机的终端测量另加 `--host <已信任主机> --session-id <已保存会话的 UUID>`，使用 `--samples 120 --mib 1`。多标签输出与反复连接负载仅用于本机夹具。

真实界面验收可用 `uv run --with playwright python tests/terminal-interaction.py --cdp 19363 --host <主机> --session-id <UUID> --output output/terminal-interaction.json`。该测试要求远端提供 POSIX shell 和 procps 的 `top`。输入探针只统计实际 IPC POST，WebView2 的 CORS 预检不计作命令发送。

### 本次安装包

| Windows x64（项目版本 0.2.6） | 大小 | SHA-256 |
| --- | ---: | --- |
| NSIS EXE | 30,177,014 字节 | `1e9eee3bd8fc6e03ae4b8ad6c8d577272ae9d7303b91930617a72b251701bd35` |
| MSI | 33,787,904 字节 | `a2acd081b530d73675a05ac48031182a046fcd479335372e658000325afd6168` |

MSI 通过管理解包提取到本地独立目录，原生桌面测试使用其中的可执行程序。包内原生 RDP 库另行通过独立加载及初始化检查。
