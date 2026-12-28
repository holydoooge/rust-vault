import React, { useEffect, useLayoutEffect, useRef, useState } from "react";

export type ContextMenuItem =
  | {
      type: "divider";
      id: string;
    }
  | {
      type?: "action";
      id: string;
      label: string;
      icon?: React.ReactNode;
      danger?: boolean;
      disabled?: boolean;
      shortcut?: string;
      onSelect: () => void;
    };

export interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
}

interface ContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
}

export const ContextMenu: React.FC<ContextMenuProps> = ({ menu, onClose }) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useLayoutEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 200;
    const height = el?.offsetHeight ?? 240;
    const pad = 8;

    let left = menu.x;
    let top = menu.y;
    if (left + width + pad > window.innerWidth) {
      left = Math.max(pad, window.innerWidth - width - pad);
    }
    if (top + height + pad > window.innerHeight) {
      top = Math.max(pad, window.innerHeight - height - pad);
    }
    setPos({ left, top });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const close = () => onClose();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("touchstart", close);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("touchstart", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu, onClose]);

  if (!menu || menu.items.length === 0) return null;

  return (
    <div
      ref={menuRef}
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      className="animate-float-dock fixed z-[100] min-w-[196px] max-w-[min(260px,calc(100vw-16px))] rounded-xl bg-zinc-900/95 backdrop-blur-xl border border-zinc-700/80 shadow-2xl shadow-black/70 py-1.5 select-none"
    >
      {menu.items.map((item) => {
        if (item.type === "divider") {
          return <div key={item.id} className="my-1.5 h-px bg-zinc-800" />;
        }
        return (
          <button
            key={item.id}
            type="button"
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.onSelect();
            }}
            className={`w-full px-3.5 md:px-3 py-2.5 md:py-1.5 text-left text-sm md:text-xs flex items-center justify-between gap-3 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
              item.danger
                ? "text-rose-300 hover:bg-rose-500/15 hover:text-rose-200"
                : "text-zinc-200 hover:bg-zinc-800 hover:text-zinc-100"
            }`}
          >
            <span className="flex items-center gap-2.5 min-w-0">
              {item.icon && <span className="shrink-0 opacity-85">{item.icon}</span>}
              <span className="truncate">{item.label}</span>
            </span>
            {item.shortcut && (
              <span className="text-[10px] text-zinc-500 font-mono shrink-0">
                {item.shortcut}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};
