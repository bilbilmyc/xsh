import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Activity, ArrowLeft, Bot, Files, Settings2, X } from "lucide-react";
import "./right-tool-panel.css";

const STORAGE_KEY = "xsh.right-tool-width.v1";
export type SideTool = "files" | "resources" | "ai";

function loadWidth() {
  try { const width = Number(localStorage.getItem(STORAGE_KEY)); return width >= 280 && width <= 560 ? width : 360; }
  catch { return 360; }
}

export function RightToolPanel({ tool, visible, onClose, onOpenAiSettings, children, expanded = false, onCollapseFiles }: {
  tool: SideTool;
  visible: boolean;
  onClose: () => void;
  onOpenAiSettings: () => void;
  children: ReactNode;
  expanded?: boolean;
  onCollapseFiles?: () => void;
}) {
  const [width, setWidth] = useState(loadWidth);
  const panelId = useId();
  const [resizing, setResizing] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const dragRef = useRef<{ start: number; width: number; next: number } | null>(null);
  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, String(width)); } catch {}
  }, [width]);
  const finishResize = () => {
    if (!dragRef.current) return;
    setWidth(dragRef.current.next);
    dragRef.current = null;
    setResizing(false);
  };
  return (
    <aside ref={panel} className={`right-tool-panel ${resizing ? "resizing" : ""} ${expanded ? "expanded" : ""}`} hidden={!visible} style={expanded ? undefined : { width }} aria-label="会话工具面板">
      {!expanded && <div className="right-tool-resize" role="separator" aria-label="调整工具面板宽度" aria-orientation="vertical" tabIndex={0}
        aria-valuemin={280} aria-valuemax={560} aria-valuenow={width}
        onPointerDown={event => {
          if (event.button !== 0 || !event.isPrimary) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          dragRef.current = { start: event.clientX, width, next: width };
          setResizing(true);
        }}
        onPointerMove={event => {
          const drag = dragRef.current;
          if (!drag || !panel.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          drag.next = Math.max(280, Math.min(560, drag.width + drag.start - event.clientX));
          panel.current.style.width = `${drag.next}px`;
        }}
        onLostPointerCapture={finishResize}
        onDoubleClick={() => setWidth(360)}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); setWidth((current) => Math.max(280, Math.min(560, current + (event.key === "ArrowLeft" ? 16 : -16)))); }
        }} />}
      <header className="right-tool-header">
        <h2 className="workbench-panel-title" id={panelId}>
          {tool === "ai" ? <Bot size={15} /> : tool === "files" ? <Files size={15} /> : <Activity size={15} />}
          {tool === "ai" ? "AI 助手" : tool === "files" ? "文件" : "主机资源"}
        </h2>
        <div className="right-tool-header-actions">
          {expanded && <button type="button" className="right-tool-return" onClick={onCollapseFiles}><ArrowLeft size={14} />返回终端</button>}
          {tool === "ai" && <button type="button" className="icon-button" aria-label="AI 服务设置" data-tooltip="AI 服务设置" onClick={onOpenAiSettings}><Settings2 size={15} /></button>}
          <button type="button" className="icon-button" aria-label="关闭工具面板" onClick={onClose}><X size={15} /></button>
        </div>
      </header>
      <div className="right-tool-content" role="region" aria-labelledby={panelId}>{children}</div>
    </aside>
  );
}
