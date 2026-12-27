import { Globe } from "lucide-react";
import { OptionMenu } from "./OptionMenu";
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
  const iconOnly = variant === "icon";
  const sidebar = variant === "sidebar";
  const currentLocaleNative = getLocaleNativeLabel(locale);
  const triggerLabel = includeSystem && pref === "system"
    ? `${t("lang.system")} · ${currentLocaleNative}`
    : currentLocaleNative;
  const label = t("lang.switcherAria");
  const options = LANGUAGE_OPTIONS.filter(opt => includeSystem || opt.value !== "system").map(opt => ({
    value: opt.value,
    label: opt.value === "system" ? t("lang.system") : opt.nativeLabel,
    detail: opt.value === "system" ? `(${getLocaleNativeLabel(resolveLocale("system"))})` : undefined,
    testId: `lang-opt-${opt.value}`,
  }));

  return (
    <div className={`${iconOnly ? "inline-flex" : sidebar ? "w-full" : "w-full sm:w-auto"} ${className}`}>
      <OptionMenu<LanguagePref>
        value={includeSystem ? pref : locale}
        options={options}
        onChange={onChange ?? setLanguage}
        label={iconOnly ? `${label} · ${triggerLabel}` : label}
        testId={testId}
        iconOnly={iconOnly}
        align={align ?? (sidebar ? "stretch" : "right")}
        preferredPlacement={preferredPlacement ?? (sidebar ? "up" : "down")}
        minWidth={sidebar ? 174 : 216}
        className={sidebar ? "w-full" : "w-full sm:min-w-[210px]"}
        trigger={iconOnly ? <Globe className="size-[18px]" aria-hidden="true" /> : (
          <span className="inline-flex items-center gap-2 min-w-0">
            <Globe className="size-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
            <span className="truncate">{triggerLabel}</span>
          </span>
        )}
      />
    </div>
  );
}
