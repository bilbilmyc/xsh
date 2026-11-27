import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check } from "lucide-react";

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
  const [openId, setOpenId] = useState<string | null>(null);
  const [tabStop, setTabStop] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const titles = useRef<(HTMLButtonElement | null)[]>([]);
  const popup = useRef<HTMLDivElement>(null);
  const initialItem = useRef(0);
  const menuId = useId();

  useLayoutEffect(() => {
    const items = popup.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
    if (items?.length) {
      items[initialItem.current === -1 ? items.length - 1 : 0].focus();
    }
    initialItem.current = 0;
  }, [openId]);

  useEffect(() => {
    if (openId === null) return;
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpenId(null);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [openId]);

  function focusTitle(index: number) {
    titles.current[index]?.focus();
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>, index: number) {
    const { key } = event;
    const inPopup = popup.current?.contains(event.target as Node);
    if (key === "Escape" && openId !== null) {
      event.preventDefault();
      event.stopPropagation();
      focusTitle(index);
      setOpenId(null);
    } else if (key === "Tab" && openId !== null) {
      focusTitle(index);
      setOpenId(null);
    } else if (key === "ArrowLeft" || key === "ArrowRight" || (!inPopup && (key === "Home" || key === "End"))) {
      event.preventDefault();
      let next = (index + (key === "ArrowLeft" ? -1 : 1) + menus.length) % menus.length;
      if (key === "Home") next = 0;
      if (key === "End") next = menus.length - 1;
      focusTitle(next);
      if (openId !== null) setOpenId(menus[next].id);
    } else if (key === "ArrowDown" || key === "ArrowUp" || (inPopup && (key === "Home" || key === "End"))) {
      event.preventDefault();
      if (openId === null) {
        initialItem.current = key === "ArrowUp" ? -1 : 0;
        setOpenId(menus[index].id);
        return;
      }
      const items = Array.from(popup.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
      if (!items.length) return;
      const current = items.indexOf(event.target as HTMLButtonElement);
      let next = (current + (key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
      if (key === "Home") next = 0;
      if (key === "End") next = items.length - 1;
      items[next].focus();
    }
  }

  return (
    <div ref={root} className="workbench-menubar" role="menubar" aria-label="应用菜单"
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpenId(null);
      }}>
      {menus.map((menu, index) => {
        const isOpen = openId === menu.id;
        const titleId = `${menuId}-${menu.id}`;
        return (
          <div key={menu.id} className="workbench-menu" role="none" onKeyDown={event => handleKey(event, index)}>
            <button type="button" role="menuitem" className="workbench-menu-title" id={titleId}
              ref={node => { titles.current[index] = node; }}
              aria-haspopup="menu" aria-expanded={isOpen} tabIndex={tabStop === index ? 0 : -1}
              onFocus={() => setTabStop(index)}
              onMouseEnter={() => {
                if (openId !== null && !isOpen) {
                  focusTitle(index);
                  setOpenId(menu.id);
                }
              }}
              onClick={() => setOpenId(isOpen ? null : menu.id)}>
              {menu.label.replace(/\([A-Z]\)$/, "")}
            </button>
            {isOpen && (
              <div ref={popup} className="workbench-menu-items" role="menu" aria-labelledby={titleId}>
                {menu.items.map(entry => (
                  <button type="button" key={entry.label}
                    role={entry.checked === undefined ? "menuitem" : "menuitemcheckbox"} aria-checked={entry.checked}
                    tabIndex={-1} disabled={entry.disabled} className={entry.separatorBefore ? "separated" : ""}
                    onClick={() => {
                      focusTitle(index);
                      setOpenId(null);
                      entry.onClick?.();
                    }}>
                    <span className="workbench-check">{entry.checked && <Check size={13} />}</span>
                    <span>{entry.label}</span>{entry.shortcut && <small>{entry.shortcut}</small>}
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
