import { useId, useRef, useState } from "react";
import { X } from "lucide-react";

interface Props {
  onSend: (command: string) => Promise<void>;
  onClose: () => void;
  host: string;
}

// Control characters in a paste can submit a line or invoke terminal shortcuts.
const terminalControls = /[\u0000-\u001f\u007f-\u009f]/;

export function LocalCommandInput({ onSend, onClose, host }: Props) {
  const field = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const revision = useRef(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const hint = useId();

  const submit = async () => {
    const input = field.current;
    if (!input || inFlight.current || !input.value.trim()) return;
    const command = input.value;
    if (terminalControls.test(command)) { setError("请输入一行普通文本。"); return; }
    const submittedRevision = revision.current;
    inFlight.current = true;
    setSending(true);
    setError("");
    // A slow write must not block the next local edit. Select the line so the
    // next keystroke can replace it; only clear an unchanged draft on success.
    input.focus();
    input.select();
    try {
      await onSend(command);
      if (field.current === input && revision.current === submittedRevision) input.value = "";
    } catch (caught) {
      if (field.current === input) setError(String(caught instanceof Error ? caught.message : caught));
    } finally {
      inFlight.current = false;
      if (field.current === input) setSending(false);
    }
  };

  return <div className="local-command-input" role="group" aria-label="本地命令输入"
    onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      onClose();
    }}>
    <label>
      <span>本地命令 · {host}</span>
      <input ref={field} autoFocus aria-label="本地命令草稿" aria-describedby={hint}
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        onChange={() => { revision.current += 1; if (error) setError(""); }}
        onPaste={event => {
          if (terminalControls.test(event.clipboardData.getData("text/plain"))) {
            event.preventDefault();
            setError("本地命令每次只接收一行，请分行发送。");
          }
        }}
        onKeyDown={event => {
          if (event.key !== "Enter") return;
          event.stopPropagation();
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          if (!event.repeat) void submit();
        }} />
    </label>
    <button className="secondary-button" type="button" onClick={() => void submit()} disabled={sending}>{sending ? "发送中…" : "发送"}</button>
    <button className="icon-button" type="button" onClick={onClose} aria-label="关闭本地命令输入" title="关闭（Esc）"><X size={14} /></button>
    <small id={hint}>慢线路可在本机编辑，Enter 发送。密码和交互程序请直接在终端输入。</small>
    {error && <small role="alert">{error}</small>}
  </div>;
}
