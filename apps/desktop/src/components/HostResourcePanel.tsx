import { useEffect, useState } from "react";
import { api } from "../api";
import type { HostResources } from "../types";
import "./host-resource-panel.css";

const pending = new Map<string, Promise<HostResources>>();

function sample(connectionId: string) {
  const existing = pending.get(connectionId);
  if (existing) return existing;
  const request = api.hostResources(connectionId).finally(() => pending.delete(connectionId));
  pending.set(connectionId, request);
  return request;
}

export function HostResourcePanel({ connectionId, name }: { connectionId: string | null; name: string }) {
  const [data, setData] = useState<HostResources | null>(null);
  const [updated, setUpdated] = useState<Date | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!connectionId) return;
    let disposed = false;
    let busy = false;
    let failed = false;
    let timer: number;
    const refresh = async () => {
      window.clearTimeout(timer);
      if (disposed || busy || failed || document.hidden) return;
      busy = true;
      try {
        const next = await sample(connectionId);
        if (disposed) return;
        setData(next);
        setUpdated(new Date());
      } catch (reason) {
        if (disposed) return;
        failed = true;
        setError(String(reason));
      } finally {
        busy = false;
        if (!disposed && !failed && !document.hidden) timer = window.setTimeout(refresh, 5000);
      }
    };
    timer = window.setTimeout(refresh, 0);
    document.addEventListener("visibilitychange", refresh);
    return () => { disposed = true; window.clearTimeout(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [connectionId, attempt]);

  const used = data && data.memoryAvailableKib !== null ? data.memoryTotalKib - data.memoryAvailableKib : null;
  const percent = data && used !== null ? Math.round(100 * used / data.memoryTotalKib) : null;
  return <section className="host-resources" aria-label="Linux 主机资源">
    <header><strong>{name}</strong></header>
    {!connectionId ? <p role="status">SSH 连接就绪后开始采样。</p> : <>
      {error && <div role="alert"><p>{error}</p><button className="secondary-button" onClick={() => { setError(""); setAttempt(n => n + 1); }}>重新采样</button></div>}
      {data && <>
        <h3>平均负载</h3><dl className="host-load">{data.load.map((value, i) => <div key={i}><dt>{[1, 5, 15][i]} 分钟</dt><dd>{value.toFixed(2)}</dd></div>)}</dl>
        <h3>内存使用</h3><p>{data && used !== null ? `${(used / 1048576).toFixed(2)} / ${(data.memoryTotalKib / 1048576).toFixed(2)} GiB · ${percent}%` : "远端未提供可用内存"}</p>
        {percent !== null && <meter aria-label="内存使用率" min={0} max={100} value={percent} />}
        <h3>根文件系统</h3><p>{data.rootDiskPercent !== null ? `/ · 已使用 ${data.rootDiskPercent}%` : "远端未提供磁盘用量"}</p>
        {data.rootDiskPercent !== null && <meter aria-label="根文件系统使用率" min={0} max={100} value={Math.min(100, data.rootDiskPercent)} />}
      </>}
      <small>{updated ? `${updated.toLocaleTimeString()} 更新${error ? " · 采样已暂停" : " · 每 5 秒采样"}` : error ? "采样已暂停" : "正在读取 Linux 主机资源…"}</small>
    </>}
  </section>;
}
