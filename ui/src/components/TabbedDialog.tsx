import { useEffect, useId, useLayoutEffect, useRef, type ComponentType, type ReactNode } from "react";
import { X } from "lucide-react";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { useI18n } from "../i18n";
import { useAppDialog } from "./AppDialog";

type Icon = ComponentType<{ className?: string }>;

interface Tab<Id extends string> {
  id: Id;
  label: string;
  icon: Icon;
  badge?: boolean;
  badgeTitle?: string;
}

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

// Both dialogs keep the same frame and header. Only the panel scrolls.
// The standalone batch rename form has no tabs and keeps its compact size.
export function TabbedDialog<Id extends string>({
  icon: Icon, title, closeLabel, tabsLabel, tabs, active, onSelect, onClose, busy, children,
}: Props<Id>) {
  const { t, locale } = useI18n();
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
          {tabs && <div role="tablist" aria-label={tabsLabel ?? title}
            className={`grid gap-1 p-1 rounded-xl bg-zinc-950/80 border border-zinc-800/90 ${
              locale === "zh-CN" ? "grid-cols-4" : "grid-cols-2 min-[620px]:grid-cols-4"
            }`}>
            {tabs.map(({ id: key, label, icon: TabIcon, badge, badgeTitle }, index) => (
              <button key={key} type="button" role="tab" id={`${id}-${key}`}
                aria-selected={active === key} aria-controls={`${id}-body`} tabIndex={active === key ? 0 : -1}
                disabled={busy} onClick={() => onSelect?.(key)}
                onKeyDown={event => {
                  const next = event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
                    : event.key === "ArrowRight" ? (index + 1) % tabs.length
                    : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : undefined;
                  if (next === undefined) return;
                  event.preventDefault();
                  onSelect?.(tabs[next].id);
                  document.getElementById(`${id}-${tabs[next].id}`)?.focus();
                }}
                className={`relative flex min-w-0 items-center justify-center gap-1.5 rounded-lg px-1 py-2 text-[11px] sm:text-xs font-medium cursor-pointer disabled:cursor-default ${
                  active === key ? "bg-zinc-800 text-emerald-300 shadow-sm" : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900/60"
                }`}>
                <TabIcon className="hidden md:block size-3.5 shrink-0" />
                <span className="truncate" title={label}>{label}</span>
                {badge && <span title={badgeTitle} className="absolute top-1 right-1 sm:static size-1.5 rounded-full bg-emerald-400 shrink-0" />}
              </button>
            ))}
          </div>}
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
