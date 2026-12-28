import type { ComponentType } from "react";
import { useSlidingIndicator } from "../hooks/useNavigationMotion";
import { useI18n } from "../i18n";

export interface Tab<Id extends string> {
  id: Id;
  label: string;
  icon: ComponentType<{ className?: string }>;
  badge?: boolean;
  badgeTitle?: string;
}

interface Props<Id extends string> {
  id: string;
  label: string;
  tabs: readonly Tab<Id>[];
  active?: Id;
  onSelect?: (id: Id) => void;
  busy?: boolean;
  page?: boolean;
}

export function TabStrip<Id extends string>({ id, label, tabs, active, onSelect, busy, page }: Props<Id>) {
  const { locale } = useI18n();
  const indicator = useSlidingIndicator("horizontal");
  // Five settings tabs fit in one row in Chinese. Use two balanced rows
  // for longer labels when the main pane is narrow.
  const fiveTabs = page && tabs.length === 5;
  const twoRows = fiveTabs && locale !== "zh-CN";
  const pageGrid = fiveTabs
    ? (twoRows ? "grid-cols-6" : "grid-cols-[auto_auto_auto_auto_auto]")
    : (locale === "zh-CN" ? "grid-cols-4" : "grid-cols-2");
  return (
    <div role="tablist" aria-label={label}
      className={page ? `grid ${pageGrid} @min-[520px]:flex @min-[520px]:px-3 border-b border-zinc-800/80 bg-zinc-900/25 shrink-0` : `grid gap-1 p-1 rounded-xl bg-zinc-950/80 border border-zinc-800/90 ${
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
          className={page ? `relative flex items-center justify-center min-w-0 gap-2 h-11 @min-[520px]:h-12 px-1 ${twoRows ? (index < 3 ? "col-span-2" : "col-span-3") : ""} @min-[520px]:px-3 @min-[700px]:px-4 text-xs @min-[700px]:text-sm font-medium cursor-pointer disabled:cursor-default border-b-2 border-transparent motion-safe:transition-colors focus-visible:outline-emerald-500 focus-visible:-outline-offset-4 ${
            active === key ? "text-emerald-300" : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/40"
          }` : `relative flex min-w-0 items-center justify-center gap-1.5 rounded-lg px-1 py-2 text-[11px] sm:text-xs font-medium cursor-pointer disabled:cursor-default ${
            active === key ? "bg-zinc-800 text-emerald-300 shadow-sm" : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900/60"
          }`}>
          {page && <span ref={active === key ? indicator : undefined} aria-hidden="true"
            className="rv-tab-indicator pointer-events-none absolute inset-x-0 -bottom-0.5 h-0.5 bg-emerald-500" />}
          <TabIcon className={page ? "hidden @min-[620px]:block size-4 shrink-0" : "hidden md:block size-3.5 shrink-0"} />
          <span className="truncate" title={label}>{label}</span>
          {badge && <span title={badgeTitle} className="absolute top-1 right-1 sm:static size-1.5 rounded-full bg-emerald-400 shrink-0" />}
        </button>
      ))}
    </div>
  );
}
