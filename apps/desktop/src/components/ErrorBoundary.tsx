import { Component, type ReactNode } from "react";
import { AlertTriangle, Copy, RotateCw } from "lucide-react";
import { version } from "../../package.json";
import { writeClipboardText } from "../clipboard";
import { reportFrontendError } from "../frontend-diagnostics";

interface ErrorBoundaryProps {
  children: ReactNode;
  area: "app" | "workspace";
}

interface ErrorBoundaryState {
  failedAt: string | null;
  showDetails: boolean;
  copyState: "idle" | "copying" | "copied" | "failed";
}

const healthy: ErrorBoundaryState = { failedAt: null, showDetails: false, copyState: "idle" };

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state = healthy;

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { ...healthy, failedAt: new Date().toISOString() };
  }

  componentDidCatch(): void {
    reportFrontendError("error", `界面渲染失败 [${this.props.area}] · XSH ${version}`);
  }

  private copy = async (details: string): Promise<void> => {
    this.setState({ copyState: "copying" });
    try {
      await writeClipboardText(details);
      this.setState({ copyState: "copied" });
    } catch {
      this.setState({ copyState: "failed", showDetails: true });
    }
  };

  render(): ReactNode {
    const { failedAt, showDetails, copyState } = this.state;
    if (!failedAt) return this.props.children;

    const wholeApp = this.props.area === "app";
    const area = wholeApp ? "应用界面" : "终端工作区";
    const code = wholeApp ? "RENDER_APP" : "RENDER_WORKSPACE";
    // Render errors and stack traces can contain local paths and connection data.
    const details = `XSH ${version}\n${code}\n${area}\n${failedAt}`;
    return <section className={`error-boundary ${wholeApp ? "app-recovery" : "terminal-column"}`} aria-labelledby={`xsh-error-${code}`}>
        <div className="error-boundary-card">
          <div role="alert">
            <span className="error-boundary-mark" aria-hidden="true"><AlertTriangle size={21} /></span>
            <h2 id={`xsh-error-${code}`}>{area}加载失败</h2>
            <p>{wholeApp ? "重新加载以恢复界面。若故障重复出现，可复制诊断摘要。" : "可以重试终端工作区，或使用侧栏打开其他会话。"}</p>
          </div>
          <div className="error-boundary-actions">
            <button type="button" onClick={() => wholeApp ? window.location.reload() : this.setState(healthy)} className="primary">
              <RotateCw size={15} aria-hidden="true" />{wholeApp ? "重新加载" : "重试工作区"}
            </button>
            <button type="button" disabled={copyState === "copying"} onClick={() => void this.copy(details)}>
              <Copy size={15} aria-hidden="true" />复制诊断摘要
            </button>
            <button type="button" aria-expanded={showDetails} onClick={() => this.setState(state => ({ showDetails: !state.showDetails }))}>
              {showDetails ? "隐藏详情" : "查看详情"}
            </button>
          </div>
          {copyState === "copied" && <p className="error-boundary-hint" role="status">已复制诊断摘要。</p>}
          {copyState === "failed" && <p className="error-boundary-hint" role="status">剪贴板不可用，请选中下方摘要手动复制。</p>}
          {showDetails ? <pre className="error-boundary-stack">{details}</pre> : null}
        </div>
      </section>;
  }
}
