import { ArrowRight, Laptop, Network } from "lucide-react";
import { sessionEndpoint } from "../session-display";
import type { SavedSession } from "../types";

export function ConnectionRoute({ session, state, label }: { session: SavedSession; state: string; label: string }) {
  const desktop = session.kind === "remoteDesktop" ? session.remoteDesktop : null;
  const viaSsh = session.kind === "ssh" || session.kind === "sftp" || desktop?.transport === "sshTunnel";
  const jump = session.proxyJump?.trim();
  const hops = viaSsh && jump && jump.toLowerCase() !== "none" ? [jump] : [];
  if (desktop?.transport === "sshTunnel") hops.push(sessionEndpoint(session));
  const target = desktop?.transport === "sshTunnel"
    ? `${desktop.targetHost}:${desktop.targetPort ?? (desktop.kind === "vnc" ? 5900 : 3389)}`
    : sessionEndpoint(session);

  return <div className="connection-route" aria-label="连接路径">
    <span className="connection-route-origin"><Laptop size={14} aria-hidden="true" />本机</span>
    {hops.map((hop, index) => <span key={index} className="connection-route-hop" title={hop}>
      <ArrowRight size={13} aria-hidden="true" /><span>{hop}</span>
    </span>)}
    <span className="connection-route-target" title={target}>
      <ArrowRight size={13} aria-hidden="true" /><Network size={14} aria-hidden="true" /><strong>{target}</strong>
    </span>
    <span className="connection-route-state" title={label}><i className={`connection-dot ${state}`} aria-hidden="true" />{label}</span>
  </div>;
}
