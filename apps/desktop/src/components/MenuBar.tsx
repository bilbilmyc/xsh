import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import xshIcon from "../assets/xsh-icon.svg";

export interface MenuBarEntry {
  label: string;
  /** Extra search terms for actions offered in the workspace palette. */
  palette?: string;
  onClick?: () => void;
  checked?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  shortcut?: string;
}
export interface MenuBarMenu {
  id: string;
  label: string;
  items: MenuBarEntry[];
}

interface MenuBarProps {
  menus: MenuBarMenu[];
}

export function MenuBar({ menus }: MenuBarProps) {
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState("file");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const selected = menus.find(menu => menu.id === category) ?? menus[0];
  const focusAction = () => root.current?.querySelector<HTMLButtonElement>('.workbench-menu-items button:not(:disabled)')?.focus();
  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLButtonElement>('.workbench-menu-categories [aria-pressed="true"]')?.focus();
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  return <div className="workbench-menu" ref={root}
    onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
    onKeyDown={e => {
      if (!open) return;
      if (e.key === "Escape") {
        e.preventDefault(); e.stopPropagation(); setOpen(false); trigger.current?.focus(); return;
      }
      const inCategories = (e.target as Element).closest(".workbench-menu-categories");
      if (e.key === "ArrowRight" && inCategories) { e.preventDefault(); focusAction(); return; }
      if (e.key === "ArrowLeft" && !inCategories) {
        e.preventDefault(); root.current?.querySelector<HTMLButtonElement>('.workbench-menu-categories [aria-pressed="true"]')?.focus(); return;
      }
      if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
      const group = (e.target as Element).closest(".workbench-menu-categories, .workbench-menu-items");
      if (!group) return;
      const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
      const index = buttons.indexOf(e.target as HTMLButtonElement);
      e.preventDefault();
      buttons[e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 :
        (index + (e.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length]?.focus();
    }}>
    <button type="button" ref={trigger} className="workbench-brand" aria-label="XSH 应用菜单" aria-haspopup="dialog" aria-controls={menuId}
      aria-expanded={open} onClick={() => setOpen(v => !v)}>
      <img src={xshIcon} width="22" height="22" alt="" /><strong>XSH</strong><ChevronDown size={13} />
    </button>
    {open && <div className="workbench-menu-popup" id={menuId} role="dialog" aria-label="应用菜单">
      <div className="workbench-menu-categories" aria-label="菜单分类">
        {menus.map(menu => <button type="button" key={menu.id} aria-pressed={menu.id === category}
          onFocus={() => setCategory(menu.id)} onClick={() => setCategory(menu.id)}>
          {menu.label.replace(/\([A-Z]\)$/, "")}<ChevronRight size={13} /></button>)}
      </div>
      <div className="workbench-menu-items" aria-label={selected.label}>
        {selected.items.map((entry, i) => <button type="button" disabled={entry.disabled} key={entry.label + i}
          className={entry.separatorBefore ? "separated" : ""} onClick={() => {
            setOpen(false); trigger.current?.focus(); entry.onClick?.();
          }}>
          <span className="workbench-check">{entry.checked && <Check size={13} />}</span>
          <span>{entry.label}</span>{entry.shortcut && <small>{entry.shortcut}</small>}
        </button>)}
      </div>
    </div>}
  </div>;
}
