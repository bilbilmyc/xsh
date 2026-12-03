import { useEffect, useRef } from "react";
import { Info, X } from "lucide-react";

interface AboutModalProps {
  version: string;
  onClose: () => void;
}

const FEATURES = [
  { icon: "🔐", title: "SSH2 完整实现", desc: "密码 / 私钥 / SSH Agent / 交互式认证，TOFU 主机指纹，ProxyJump 多级跳板" },
  { icon: "📁", title: "SFTP 文件传输", desc: "断点续传、目录递归、并发队列、限速、冲突处理、失败重试" },
  { icon: "🌐", title: "FTP / SFTP 文件会话", desc: "独立的文件会话类型，支持明文 FTP（被动模式）和 SFTP-only 主机" },
  { icon: "🖥️", title: "VNC / RDP 远程桌面", desc: "内置 noVNC 和 FreeRDP，支持直连和 SSH 隧道，应用内渲染" },
  { icon: "🔀", title: "端口转发", desc: "本地 / 远程 / 动态转发，按会话保存配置，自动启动和重连恢复" },
  { icon: "🤖", title: "AI 助手", desc: "命令生成、错误诊断、分步计划、终端输出上下文，本地脱敏" },
];

export function AboutModal({ version, onClose }: AboutModalProps) {
  const dialogRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  return (
    <div
      className="modal-backdrop about-backdrop"
      onMouseDown={(event) => {
        if (event.button === 0 && event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="about-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-modal-title"
        tabIndex={-1}
      >
        <header className="modal-header">
          <div className="modal-title-wrap">
            <span className="modal-icon"><Info size={18} /></span>
            <div>
              <h2 id="about-modal-title">关于 XSH</h2>
              <p>本地优先的跨平台 SSH 客户端</p>
            </div>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="关闭关于">
            <X size={18} />
          </button>
        </header>

        <div className="about-body">
          <div className="about-hero">
            <div className="about-logo" aria-hidden="true">X</div>
            <div className="about-hero-text">
              <strong>XSH</strong>
              <span className="about-version">v{version}</span>
              <p>安全、高效、本地优先的远程连接工具</p>
            </div>
          </div>

          <div className="about-features">
            {FEATURES.map((feature) => (
              <div className="about-feature" key={feature.title}>
                <span className="about-feature-icon" aria-hidden="true">{feature.icon}</span>
                <div>
                  <strong>{feature.title}</strong>
                  <p>{feature.desc}</p>
                </div>
              </div>
            ))}
          </div>

          <div className="about-links">
            <span>MIT / Apache-2.0 开源协议</span>
            <span>© 2026 XSH contributors</span>
          </div>
        </div>
      </section>
    </div>
  );
}
