import React from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import type { ThemeMode } from "../theme";
import { useI18n, type TranslationKey } from "../i18n";

interface ThemeCapsuleProps {
  value: ThemeMode;
  onChange: (mode: ThemeMode) => void;
  className?: string;
}

const THEME_OPTIONS: ReadonlyArray<{
  mode: ThemeMode;
  labelKey: TranslationKey;
  titleKey: TranslationKey;
  Icon: React.ComponentType<{ className?: string }>;
  activeIconClass: string;
}> = [
  {
    mode: "light",
    labelKey: "theme.lightShort",
    titleKey: "theme.light",
    Icon: Sun,
    activeIconClass: "text-amber-400",
  },
  {
    mode: "system",
    labelKey: "theme.systemShort",
    titleKey: "theme.system",
    Icon: Monitor,
    activeIconClass: "text-emerald-400",
  },
  {
    mode: "dark",
    labelKey: "theme.darkShort",
    titleKey: "theme.dark",
    Icon: Moon,
    activeIconClass: "text-sky-400",
  },
];

export const ThemeCapsule: React.FC<ThemeCapsuleProps> = ({
  value,
  onChange,
  className = "",
}) => {
  const { t } = useI18n();
  const activeIndex = Math.max(
    0,
    THEME_OPTIONS.findIndex((opt) => opt.mode === value)
  );

  return (
    <div
      role="radiogroup"
      aria-label={t("theme.ariaLabel")}
      className={`theme-capsule-track relative grid grid-cols-3 p-1 rounded-full select-none ${className}`}
    >
      {/* Animated sliding pill thumb */}
      <div className="pointer-events-none absolute inset-1" aria-hidden="true">
        <div
          data-theme-slider=""
          className="theme-capsule-thumb h-full w-1/3 rounded-full transition-transform duration-200 ease-out"
          style={{ transform: `translateX(${activeIndex * 100}%)` }}
        />
      </div>

      {THEME_OPTIONS.map(({ mode, labelKey, titleKey, Icon, activeIconClass }) => {
        const active = value === mode;
        const label = t(labelKey);
        const title = t(titleKey);
        return (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={title}
            title={title}
            onClick={() => onChange(mode)}
            className={`relative z-10 inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-full text-[11px] font-medium whitespace-nowrap transition-colors duration-150 cursor-pointer ${
              active
                ? "text-zinc-100"
                : "text-zinc-500 hover:text-zinc-300"
            }`}
          >
            <Icon
              className={`w-3.5 h-3.5 shrink-0 transition-colors duration-150 ${
                active ? activeIconClass : ""
              }`}
            />
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );
};
