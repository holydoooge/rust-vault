import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useI18n } from "../i18n";

interface Props {
  open: boolean;
  trigger: RefObject<HTMLButtonElement>;
  onClose: () => void;
  children: () => ReactNode;
}

/** Let the drawer slide out without keeping a second interactive sidebar.
 * A quick reopen reverses the CSS transition and invalidates the old close. */
export function MobileNavDrawer({ open, trigger, onClose, children }: Props) {
  const { t } = useI18n();
  const panel = useRef<HTMLDivElement>(null);
  const [retained, setRetained] = useState(false);
  useLayoutEffect(() => {
    const drawer = panel.current;
    if (!drawer) return;
    if (!open && drawer.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
    drawer.inert = !open;
    if (open) {
      setRetained(true);
      return;
    }
    const exits = drawer.querySelector("aside")?.getAnimations?.() ?? [];
    if (!exits.length) {
      setRetained(false);
      return;
    }
    let current = true;
    void Promise.allSettled(exits.map(animation => animation.finished)).then(() => {
      if (current) setRetained(false);
    });
    return () => { current = false; };
  }, [open]);

  if (!open && !retained) return null;
  return (
    <div ref={panel} role="dialog" aria-modal="true" aria-hidden={!open}
      aria-label={t("nav.ariaMenu")} className="rv-nav-drawer fixed inset-0 z-40 flex md:hidden">
      <div className="fixed inset-0 bg-black/65 backdrop-blur-xs" onClick={onClose} />
      <aside className="rv-sidebar relative z-10 w-72 max-w-[82vw] h-full border-r border-zinc-800 bg-zinc-950 flex flex-col shadow-2xl">
        {children()}
      </aside>
    </div>
  );
}
