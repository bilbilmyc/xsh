# Linux 桌面包与 SSH 配置导入验收

2026-11-30 在 Windows x64 工作站的隔离 Linux 容器中验收了本地开发版。React 界面使用相同的前端构建产物，Rust 程序和随包分发的 FreeRDP 原生库在 Ubuntu 22.04.5 x86_64 上编译。开发版沿用版本号 0.3.0。

| 环境 | 安装和实际窗口验收 |
| --- | --- |
| Ubuntu 22.04.5 x86_64 | 用 APT 安装 DEB。以普通用户打开 XSH，通过命令面板进入 OpenSSH 导入，读取嵌套 Include 里的 Host 并保存。SQLite 中的别名、地址、用户名、端口均与夹具一致。 |
| Ubuntu 24.04.5 x86_64 | 在干净容器中由 APT 解析安装包声明的依赖。普通用户在 Xvfb 上启动已安装的程序，打开导入预览并保存样例主机。该轮虚拟显示器测试单独关闭了 WebKit 子进程沙箱。 |
| Rocky Linux 10.3 x86_64 | 启用 EPEL 和 CRB，由 DNF 安装 RPM。以普通用户启动 GTK 与 WebKit，在中文界面导入 Include 中的主机，再打开预览确认已有主机默认未选中。关闭窗口后程序退出。 |
| Rocky Linux 9.9 x86_64 | 在 BaseOS、AppStream、CRB、EPEL 中实际运行 DNF 依赖解析，结果缺少 `libwebkit2gtk-4.1.so.0()(64bit)`。这个 RPM 的目标为 Rocky 10。 |

各成功安装的环境均检查了 `.desktop` 启动项、`/usr/bin/xsh` 的 ELF 依赖及重定位，并从安装目录加载和初始化私有 RDP 模块。窗口测试使用独立用户与合成的 SSH 配置。日常使用需要图形桌面。Linux ARM64 已接入原生 CI 构建及安装检查，本次本地验收硬件为 x86_64。

在 Rocky 10 还导入了带 `IdentityFile` 的回环测试主机。XSH 显示的主机密钥指纹与临时 OpenSSH 服务的主机公钥一致。使用临时 Ed25519 私钥登录后，在真实终端逐键输入命令，返回的摘要与服务端独立计算结果一致。

## 验证本地构建

在安装了项目构建依赖的 Ubuntu 22.04 环境运行以下命令。发行包写入 `target/release/bundle/deb` 和 `target/release/bundle/rpm`。

```sh
pnpm install --frozen-lockfile
pnpm --filter desktop exec tauri build --bundles deb,rpm
sudo apt install ./target/release/bundle/deb/*.deb
python3 scripts/verify-linux-install.py
```

Rocky 10 使用 EPEL 提供的 WebKitGTK 4.1。复制生成的 RPM，在目标系统安装后也可运行同一验证脚本。[Fedora EPEL 软件包](https://packages.fedoraproject.org/pkgs/webkitgtk/webkit2gtk4.1/)

```sh
sudo dnf install epel-release
sudo dnf --enablerepo=crb install ./XSH-0.3.0-1.x86_64.rpm
```
