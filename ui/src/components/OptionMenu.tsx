import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";

type Option<T extends string> = { value: T; label: string };
interface Props<T extends string> {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly Option<T>[];
  compact?: boolean;
  trigger?: string;
  className?: string;
}

export function OptionMenu<T extends string>({
  label, value, onChange, options, compact, trigger, className = "",
}: Props<T>) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const current = options.find((item) => item.value === value);
  const show = () => {
    setActive(Math.max(0, options.findIndex((item) => item.value === value)));
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  };
  const choose = (next: T) => {
    close();
    onChange(next);
  };
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      const panel = menu.current;
      const rect = button.current?.getBoundingClientRect();
      if (!panel || !rect) return;
      const width = Math.min(Math.max(rect.width, 174), window.innerWidth - 16);
      const below = window.innerHeight - rect.bottom - 14;
      const above = rect.top - 14;
      const up = below < Math.min(290, panel.scrollHeight) && above > below;
      Object.assign(panel.style, {
        width: `${width}px`,
        left: `${Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width))}px`,
        top: up ? "auto" : `${rect.bottom + 6}px`,
        bottom: up ? `${window.innerHeight - rect.top + 6}px` : "auto",
        maxHeight: `${Math.max(72, Math.min(290, up ? above : below))}px`,
      });
    };
    const outside = (e: Event) => {
      const target = e.target as Node;
      if (!button.current?.contains(target) && !menu.current?.contains(target)) setOpen(false);
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (open) menu.current?.children[active]?.scrollIntoView?.({ block: "nearest" });
  }, [open, active]);

  return (
    <>
      <button type="button" ref={button} role="combobox" aria-label={label} title={label}
        aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined}
        aria-activedescendant={open ? `${id}-${active}` : undefined}
        className={`inline-flex shrink-0 items-center justify-between whitespace-nowrap gap-1.5 text-xs rounded-lg hover:bg-zinc-800 text-zinc-200 cursor-pointer transition focus-visible:outline-emerald-500 ${
          compact ? "px-1.5 py-1.5" : "px-3 py-2 bg-zinc-900 border border-zinc-800"
        } ${className}`}
        onClick={(e) => { e.stopPropagation(); if (open) close(); else show(); }}
        onKeyDown={(e) => {
          if (e.key === "Tab") { setOpen(false); return; }
          if (!open) {
            if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) { e.preventDefault(); show(); }
            return;
          }
          e.stopPropagation();
          if (e.key === "Escape") close();
          else if (e.key === "ArrowDown") setActive((active + 1) % options.length);
          else if (e.key === "ArrowUp") setActive((active + options.length - 1) % options.length);
          else if (e.key === "Home") setActive(0);
          else if (e.key === "End") setActive(options.length - 1);
          else if (e.key === "Enter" || e.key === " ") choose(options[active].value);
          else return;
          e.preventDefault();
        }}>
        {trigger ?? current?.label}
        <ChevronDown className={`w-3.5 h-3.5 shrink-0 text-zinc-400 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && createPortal(
        <div ref={menu} id={id} role="listbox" aria-label={label}
          onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.preventDefault()}
          className="fixed z-[140] overflow-y-auto rounded-xl border border-zinc-700 bg-zinc-900 shadow-xl p-1 text-xs">
          {options.map((item, i) => (
            <button id={`${id}-${i}`} key={item.value} role="option" aria-selected={item.value === value}
              type="button" tabIndex={-1} onClick={() => choose(item.value)} onMouseEnter={() => setActive(i)}
              className={`w-full min-h-9 flex items-center gap-2 px-3 py-2 rounded-lg text-left cursor-pointer ${
                i === active ? "bg-zinc-800" : ""
              } ${item.value === value ? "text-emerald-400 font-medium" : "text-zinc-200"}`}>
              <span className="flex-1">{item.label}</span>
              {item.value === value && <Check className="w-4 h-4" />}
            </button>
          ))}
        </div>, document.body)}
    </>
  );
}
