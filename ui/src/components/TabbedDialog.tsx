import { useEffect, useId, useLayoutEffect, useRef, type ComponentType, type ReactNode } from "react";
import { TabStrip, type Tab } from "./TabStrip";
import { X } from "lucide-react";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { useI18n } from "../i18n";
import { useAppDialog } from "./AppDialog";

type Icon = ComponentType<{ className?: string }>;

interface Props<Id extends string> {
  icon: Icon;
  title: string;
  closeLabel?: string;
  tabsLabel?: string;
  tabs?: readonly Tab<Id>[];
  active?: Id;
  onSelect?: (id: Id) => void;
  onClose: () => void;
  busy?: boolean;
  children: ReactNode;
}

// Settings keeps its header in place while the panel scrolls.
// The standalone batch rename form has no tabs and keeps its compact size.
export function TabbedDialog<Id extends string>({
  icon: Icon, title, closeLabel, tabsLabel, tabs, active, onSelect, onClose, busy, children,
}: Props<Id>) {
  const { t } = useI18n();
  const { isDialogOpen } = useAppDialog();
  const modal = useDialogFocus(true, isDialogOpen);
  const body = useRef<HTMLDivElement>(null);
  const id = useId();

  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [active]);

  useEffect(() => {
    if (isDialogOpen || busy) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [isDialogOpen, busy, onClose]);

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-2 sm:p-5 bg-black/65 backdrop-blur-sm"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !busy && !isDialogOpen) onClose(); }}>
      <div role="dialog" ref={modal} aria-modal="true" aria-labelledby={id} tabIndex={-1}
        className={`rv-tabbed-dialog flex flex-col w-full min-w-0 max-h-full overflow-hidden rounded-2xl bg-zinc-900 border border-zinc-800 shadow-2xl text-zinc-100 outline-none ${
          tabs ? "h-full max-w-[1440px]" : "max-w-2xl"
        }`}>
        <header className="shrink-0 p-3 sm:px-5 sm:pt-4 space-y-3 border-b border-zinc-800">
          <div className="flex items-center justify-between">
            <h2 id={id} className="flex gap-2.5 items-center text-base font-semibold">
              <span className="grid place-items-center size-8 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400">
                <Icon className="size-4" />
              </span>
              {title}
            </h2>
            <button type="button" aria-label={closeLabel ?? t("common.close")} onClick={onClose} disabled={busy}
              className="rounded-lg p-2 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer disabled:opacity-35">
              <X className="size-4" />
            </button>
          </div>
          {tabs && <TabStrip id={id} label={tabsLabel ?? title} tabs={tabs} active={active} busy={busy} onSelect={onSelect} />}
        </header>
        <div id={`${id}-body`} ref={body} role={tabs ? "tabpanel" : undefined}
          aria-labelledby={tabs ? `${id}-${active}` : undefined}
          className="rv-dialog-body min-h-0 flex flex-col flex-auto overflow-y-auto overscroll-contain p-3 sm:p-5 gap-3">
          {children}
        </div>
      </div>
    </div>
  );
}
