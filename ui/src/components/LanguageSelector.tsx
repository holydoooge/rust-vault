import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Globe } from "lucide-react";
import {
  LANGUAGE_OPTIONS,
  resolveLocale,
  useI18n,
  type AppLocale,
  type LanguagePref,
} from "../i18n";

export interface LanguageSelectorProps {
  /**
   * - `icon`: floating icon on the login screen
   * - `sidebar`: full-width compact row trigger (e.g., WebUI sidebar bottom)
   * - `field`: form-field style dropdown trigger (e.g., Settings -> General)
   */
  variant?: "icon" | "sidebar" | "field";
  /** Preferred pop direction; auto-flips if viewport space is tight */
  preferredPlacement?: "down" | "up";
  /** Whether to include the "Follow System" option at the top */
  includeSystem?: boolean;
  /** Optional custom handler (defaults to calling `setLanguage(pref)`) */
  onChange?: (pref: LanguagePref) => void;
  /** Optional horizontal alignment when menu is wider than trigger */
  align?: "left" | "right" | "stretch";
  /** Extra classes for the wrapper element */
  className?: string;
  /** data-testid applied to the trigger button */
  testId?: string;
}

interface MenuCoords {
  top?: number;
  bottom?: number;
  left: number;
  minWidth: number;
  maxHeight: number;
  placement: "down" | "up";
}

function getLocaleNativeLabel(locale: AppLocale): string {
  const found = LANGUAGE_OPTIONS.find((opt) => opt.value === locale);
  return found ? found.nativeLabel : locale;
}

export function LanguageSelector({
  variant = "field",
  preferredPlacement,
  includeSystem = true,
  onChange,
  align,
  className = "",
  testId,
}: LanguageSelectorProps) {
  const { pref, locale, t, setLanguage } = useI18n();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [coords, setCoords] = useState<MenuCoords | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const iconOnly = variant === "icon";

  const effectivePlacement = preferredPlacement ?? (variant === "sidebar" ? "up" : "down");
  const effectiveAlign = align ?? (variant === "sidebar" ? "stretch" : "right");

  const options = useMemo(() => {
    return includeSystem
      ? LANGUAGE_OPTIONS
      : LANGUAGE_OPTIONS.filter((opt) => opt.value !== "system");
  }, [includeSystem]);

  const selectedValue: LanguagePref = includeSystem ? pref : locale;
  const resolvedSystemNative = useMemo(
    () => getLocaleNativeLabel(resolveLocale("system")),
    // Re-evaluate whenever locale changes (e.g., navigator languagechange)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [locale]
  );
  const currentLocaleNative = getLocaleNativeLabel(locale);

  const triggerLabel = includeSystem && pref === "system"
    ? `${t("lang.system")} · ${currentLocaleNative}`
    : currentLocaleNative;
  const triggerHint = `${t("lang.switcherAria")} · ${triggerLabel}`;

  const computeCoords = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const margin = 8;
    const gap = 6;
    const estimatedMenuHeight = Math.min(264, options.length * 38 + 20);
    const minW = iconOnly
      ? Math.min(216, vw - 2 * margin)
      : Math.max(rect.width, effectiveAlign === "stretch" ? 160 : 200);

    const spaceBelow = Math.max(0, vh - rect.bottom - margin - gap);
    const spaceAbove = Math.max(0, rect.top - margin - gap);

    let placement: "down" | "up" = effectivePlacement;
    if (placement === "down" && spaceBelow < estimatedMenuHeight && spaceAbove > spaceBelow) {
      placement = "up";
    } else if (placement === "up" && spaceAbove < estimatedMenuHeight && spaceBelow > spaceAbove) {
      placement = "down";
    }

    let left = rect.left;
    if (effectiveAlign === "right") {
      left = rect.right - minW;
    }
    left = Math.max(margin, Math.min(left, vw - minW - margin));

    if (placement === "down") {
      setCoords({
        top: rect.bottom + gap,
        left,
        minWidth: minW,
        maxHeight: Math.min(280, Math.max(120, spaceBelow)),
        placement,
      });
    } else {
      setCoords({
        bottom: vh - rect.top + gap,
        left,
        minWidth: minW,
        maxHeight: Math.min(280, Math.max(120, spaceAbove)),
        placement,
      });
    }
  }, [effectiveAlign, effectivePlacement, options.length, iconOnly]);

  useLayoutEffect(() => {
    if (!open) return;
    computeCoords();
  }, [open, computeCoords]);

  // Keep the portal through the exit. Reverse the same animation on quick toggles.
  const motion = useRef<Animation | null>(null);
  const placement = coords?.placement;
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!iconOnly || !menu) {
      motion.current = null;
      return;
    }
    if (!menu.animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ||
        (!open && !motion.current?.currentTime)) {
      motion.current?.cancel();
      motion.current = null;
      if (!open) setCoords(null);
      return;
    }

    const animation = motion.current ??= menu.animate(
      [
        { opacity: 0, transform: `translateY(${placement === "up" ? 5 : -5}px) scale(0.96)` },
        { opacity: 1, transform: "none" },
      ],
      { duration: 180, easing: "cubic-bezier(0.2, 0.65, 0.35, 1)", fill: "both" }
    );
    if (open !== (animation.playbackRate > 0)) {
      animation.playbackRate = open ? 1 : -1.35;
      animation.play();
    }
    if (!open) animation.onfinish = () => setCoords(null);
    return () => { animation.onfinish = null; };
  }, [iconOnly, open, placement]);

  useEffect(() => {
    if (!open) return;
    const idx = options.findIndex((o) => o.value === selectedValue);
    setActiveIndex(idx >= 0 ? idx : 0);
  }, [open, options, selectedValue]);

  const handleSelect = useCallback(
    (nextPref: LanguagePref) => {
      setOpen(false);
      if (onChange) {
        onChange(nextPref);
      } else {
        setLanguage(nextPref);
      }
      triggerRef.current?.focus();
    },
    [onChange, setLanguage]
  );

  // Outside click, resize, and capture-phase Escape (so parent modals don't close!)
  useEffect(() => {
    if (!open) return;

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (iconOnly && e.key === "Tab") {
        setOpen(false);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        setActiveIndex((prev) => (prev + 1) % options.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        setActiveIndex((prev) => (prev - 1 + options.length) % options.length);
        return;
      }
      if (e.key === "Home") {
        e.preventDefault();
        setActiveIndex(0);
        return;
      }
      if (e.key === "End") {
        e.preventDefault();
        setActiveIndex(options.length - 1);
        return;
      }
      if (e.key === "Enter" || e.key === " ") {
        const chosen = options[activeIndex];
        if (chosen) {
          e.preventDefault();
          e.stopPropagation();
          handleSelect(chosen.value);
        }
      }
    };

    const onScroll = (e: Event) => {
      // Allow scrolling inside the dropdown listbox itself when there are many languages
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      computeCoords();
    };

    const onResize = () => computeCoords();

    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open, iconOnly, options, activeIndex, handleSelect, computeCoords]);

  const triggerClasses =
    iconOnly
      ? "rv-lock-action"
      : variant === "sidebar"
        ? "w-full inline-flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-zinc-900/80 hover:bg-zinc-800/80 border border-zinc-800/90 text-xs font-medium text-zinc-300 hover:text-zinc-100 transition cursor-pointer"
        : "w-full sm:w-auto sm:min-w-[210px] inline-flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl bg-zinc-950 hover:bg-zinc-900/90 border border-zinc-800 hover:border-zinc-700 text-xs font-medium text-zinc-100 transition cursor-pointer";

  const dropdownMenu =
    coords && (open || iconOnly)
      ? createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="listbox"
            aria-hidden={!open}
            aria-label={t("lang.switcherAria")}
            data-testid={testId ? `${testId}-menu` : "language-selector-menu"}
            style={{
              position: "fixed",
              top: coords.top,
              bottom: coords.bottom,
              left: coords.left,
              minWidth: coords.minWidth,
              width: iconOnly ? coords.minWidth : undefined,
              maxHeight: coords.maxHeight,
              transformOrigin: coords.placement === "down" ? "top right" : "bottom right",
              pointerEvents: open ? undefined : "none",
            }}
            className="z-[120] rounded-xl bg-zinc-900/95 backdrop-blur-xl border border-zinc-700/80 shadow-2xl p-1 overflow-y-auto overscroll-contain"
          >
            {options.map((opt, idx) => {
              const isSelected = selectedValue === opt.value;
              const isFocused = idx === activeIndex;
              const isSystem = opt.value === "system";
              const label = isSystem ? t("lang.system") : opt.nativeLabel;

              return (
                <div key={opt.value}>
                  <button
                    type="button"
                    role="option"
                    disabled={!open}
                    tabIndex={iconOnly ? -1 : undefined}
                    aria-selected={isSelected}
                    data-testid={`lang-opt-${opt.value}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => handleSelect(opt.value)}
                    className={`w-full flex items-center justify-between gap-3 px-2.5 py-2 rounded-lg text-xs text-left transition cursor-pointer ${
                      isSelected
                        ? "bg-emerald-500/15 text-emerald-300 font-medium"
                        : isFocused
                          ? "bg-zinc-800/90 text-zinc-100"
                          : "text-zinc-300 hover:bg-zinc-800/70 hover:text-zinc-100"
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="truncate">{label}</span>
                      {isSystem && (
                        <span className="text-[10px] text-zinc-500 font-normal truncate">
                          ({resolvedSystemNative})
                        </span>
                      )}
                    </span>
                    {isSelected && (
                      <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
                    )}
                  </button>
                  {isSystem && idx === 0 && options.length > 1 && (
                    <div className="my-1 border-t border-zinc-800/90" aria-hidden="true" />
                  )}
                </div>
              );
            })}
          </div>,
          document.body
        )
      : null;

  const wrapperWidthClass =
    variant === "sidebar" ? "w-full" : variant === "field" ? "w-full sm:w-auto" : "inline-flex";

  return (
    <div className={`relative ${wrapperWidthClass} ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        data-testid={testId}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={iconOnly ? triggerHint : t("lang.switcherAria")}
        title={iconOnly ? triggerHint : undefined}
        onClick={() => setOpen((v) => !v)}
        className={`${triggerClasses} ${open && !iconOnly ? "border-emerald-500/50 ring-2 ring-emerald-500/15" : ""}`}
      >
        {iconOnly ? (
          <Globe className="size-[18px]" aria-hidden="true" />
        ) : (
          <>
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <Globe className="size-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
              <span className="truncate">{triggerLabel}</span>
            </span>
            <ChevronDown
              className={`size-3.5 text-zinc-400 shrink-0 transition-transform duration-150 ${
                open ? "rotate-180 text-emerald-400" : ""
              }`}
              aria-hidden="true"
            />
          </>
        )}
      </button>
      {dropdownMenu}
    </div>
  );
}
