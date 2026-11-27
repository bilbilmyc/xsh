import type { ReactNode } from "react";
import "./app-toolbar.css";

interface ToolbarAction {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  tooltip: string;
  disabled?: boolean;
  active?: boolean;
}

export interface ToolbarGroup {
  label: string;
  actions: ToolbarAction[];
}

export function AppToolbar({ groups }: { groups: ToolbarGroup[] }) {
  return <aside className="workbench-rail" role="toolbar" aria-label="工作区工具" aria-orientation="vertical"
    onKeyDown={event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
      const index = buttons.indexOf(event.target as HTMLButtonElement);
      if (index < 0) return;
      event.preventDefault();
      buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length].focus();
    }}>
    {groups.map(group => <div className="workbench-rail-group" role="group" aria-label={group.label} key={group.label}>
      {group.actions.map(action => <button type="button" key={action.label} disabled={action.disabled}
        aria-label={action.tooltip} title={action.tooltip} aria-pressed={action.active} onClick={action.onClick}>
        {action.icon}<span>{action.label}</span>
      </button>)}
    </div>)}
  </aside>;
}
