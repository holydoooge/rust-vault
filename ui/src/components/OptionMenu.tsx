import { useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { useDropdown } from "./useDropdown";

type Option<T extends string> = {
  value: T;
  label: string;
  detail?: string;
  testId?: string;
};

interface Props<T extends string> {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly Option<T>[];
  compact?: boolean;
  trigger?: ReactNode;
  className?: string;
  iconOnly?: boolean;
  testId?: string;
  align?: "left" | "right" | "stretch";
  preferredPlacement?: "down" | "up";
  minWidth?: number;
}

export function OptionMenu<T extends string>({
  label, value, onChange, options, compact, trigger, className = "",
  iconOnly, testId, align, preferredPlacement, minWidth,
}: Props<T>) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const { trigger: button, panel, id, panelProps, showContents } = useDropdown({
    open, setOpen, align, preferredPlacement, minWidth, anchorWrapper: iconOnly,
  });
  const selected = options.findIndex(item => item.value === value);
  const show = () => {
    setActive(Math.max(0, selected));
    setOpen(true);
  };
  const choose = (next: T) => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
    onChange(next);
  };

  useLayoutEffect(() => {
    if (open) panel.current?.children[active]?.scrollIntoView?.({ block: "nearest" });
  }, [open, active, panel]);

  return (
    <>
      <button type="button" ref={button} role={iconOnly ? undefined : "combobox"}
        aria-label={label} title={label} data-testid={testId}
        aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined}
        aria-activedescendant={open && !iconOnly ? `${id}-${active}` : undefined}
        className={iconOnly ? "rv-lock-action" : `rv-select-trigger ${
          compact ? "px-1.5 py-1.5" : "px-3 py-2 bg-zinc-900 border border-zinc-800"
        } ${className}`}
        onClick={e => { e.stopPropagation(); if (open) setOpen(false); else show(); }}
        onKeyDown={e => {
          if (e.key === "Tab") { setOpen(false); return; }
          if (!open) {
            if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) { e.preventDefault(); show(); }
            return;
          }
          e.stopPropagation();
          if (e.key === "ArrowDown") setActive((active + 1) % options.length);
          else if (e.key === "ArrowUp") setActive((active + options.length - 1) % options.length);
          else if (e.key === "Home") setActive(0);
          else if (e.key === "End") setActive(options.length - 1);
          else if ((e.key === "Enter" || e.key === " ") && options[active]) choose(options[active].value);
          else return;
          e.preventDefault();
        }}>
        {trigger ?? options[selected]?.label}
        {!iconOnly && <ChevronDown aria-hidden="true" className="rv-select-chevron" />}
      </button>
      {createPortal(
        <div {...panelProps} role="listbox" aria-label={label}
          data-testid={testId ? `${testId}-menu` : undefined}
          onClick={e => e.stopPropagation()} onMouseDown={e => e.preventDefault()}
          className="rv-dropdown overflow-y-auto">
          {showContents && options.map((item, i) => (
            <button id={`${id}-${i}`} key={item.value} role="option" aria-selected={i === selected}
              disabled={!open} data-testid={item.testId} data-active={i === active || undefined}
              type="button" tabIndex={-1} onClick={() => choose(item.value)} onMouseEnter={() => setActive(i)}
              className="rv-dropdown-item">
              <span className="min-w-0 flex-1">
                {item.label}
                {item.detail && <span className="ml-1.5 font-normal text-[11px] text-zinc-400">{item.detail}</span>}
              </span>
              {i === selected && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
            </button>
          ))}
        </div>, document.body)}
    </>
  );
}
