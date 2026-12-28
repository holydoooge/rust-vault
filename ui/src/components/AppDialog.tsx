import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { AlertTriangle, HelpCircle, X } from "lucide-react";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { useI18n } from "../i18n";

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

export interface PromptOptions {
  title: string;
  label?: string;
  defaultValue?: string;
  selectionEnd?: number;
  placeholder?: string;
  confirmText?: string;
  cancelText?: string;
}

interface DialogContextValue {
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
  prompt: (opts: PromptOptions) => Promise<string | null>;
  dismissDialog: () => void;
  isDialogOpen: boolean;
}

const DialogContext = createContext<DialogContextValue | null>(null);

export function useAppDialog(): DialogContextValue {
  const ctx = useContext(DialogContext);
  if (!ctx) {
    throw new Error("useAppDialog must be used inside DialogProvider");
  }
  return ctx;
}

type ActiveDialog =
  | { kind: "confirm"; opts: ConfirmOptions; resolve: (val: boolean) => void }
  | { kind: "prompt"; opts: PromptOptions; resolve: (val: string | null) => void };

export const DialogProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useI18n();
  const [active, setActive] = useState<ActiveDialog | null>(null);
  const modal = useDialogFocus(active !== null);
  const [promptValue, setPromptValue] = useState("");
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const activeRef = useRef<ActiveDialog | null>(null);
  activeRef.current = active;

  const closeWithCancel = useCallback(() => {
    const cur = activeRef.current;
    if (!cur) return;
    setActive(null);
    if (cur.kind === "confirm") {
      cur.resolve(false);
    } else {
      cur.resolve(null);
    }
  }, []);

  const confirm = useCallback((opts: ConfirmOptions): Promise<boolean> => {
    return new Promise<boolean>((resolve) => {
      // Cancel any previously dangling dialog defensively
      if (activeRef.current) {
        if (activeRef.current.kind === "confirm") activeRef.current.resolve(false);
        else activeRef.current.resolve(null);
      }
      setActive({ kind: "confirm", opts, resolve });
    });
  }, []);

  const prompt = useCallback((opts: PromptOptions): Promise<string | null> => {
    return new Promise<string | null>((resolve) => {
      if (activeRef.current) {
        if (activeRef.current.kind === "confirm") activeRef.current.resolve(false);
        else activeRef.current.resolve(null);
      }
      setPromptValue(opts.defaultValue ?? "");
      setActive({ kind: "prompt", opts, resolve });
    });
  }, []);

  // Capture-phase Escape handler so dismissing a confirm/prompt NEVER also closes PreviewModal underneath!
  useEffect(() => {
    if (!active) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeWithCancel();
      }
    };
    window.addEventListener("keydown", onKeyCapture, true);
    return () => window.removeEventListener("keydown", onKeyCapture, true);
  }, [active, closeWithCancel]);

  // Safe default focus: for danger confirms, focus Cancel button so accidental Enter never permanently deletes!
  useEffect(() => {
    if (!active) return;
    if (active.kind === "confirm") {
      cancelBtnRef.current?.focus();
    } else {
      const end = active.opts.selectionEnd;
      const frame = window.requestAnimationFrame(() => {
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(0, end ?? input.value.length);
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, [active]);

  const handleConfirmAccept = () => {
    const cur = activeRef.current;
    if (!cur || cur.kind !== "confirm") return;
    setActive(null);
    cur.resolve(true);
  };

  const handlePromptSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cur = activeRef.current;
    if (!cur || cur.kind !== "prompt") return;
    const val = promptValue.trim();
    if (!val) return;
    setActive(null);
    cur.resolve(val);
  };

  return (
    <DialogContext.Provider
      value={{ confirm, prompt, dismissDialog: closeWithCancel, isDialogOpen: active !== null }}
    >
      {children}

      {active && active.kind === "confirm" && (
        <div
          role="dialog"
          tabIndex={-1}
          ref={modal}
          aria-modal="true"
          aria-labelledby="app-confirm-title"
          className="rv-dialog-overlay fixed inset-0 z-[120] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeWithCancel();
          }}
        >
          <div className="w-full max-w-md rounded-2xl bg-zinc-900 border border-zinc-800 shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-zinc-800 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div
                  className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                    active.opts.danger
                      ? "bg-rose-500/15 text-rose-400 border border-rose-500/30"
                      : "bg-amber-500/15 text-amber-400 border border-amber-500/30"
                  }`}
                >
                  {active.opts.danger ? (
                    <AlertTriangle className="w-4 h-4" />
                  ) : (
                    <HelpCircle className="w-4 h-4" />
                  )}
                </div>
                <h3 id="app-confirm-title" className="text-sm font-semibold text-zinc-100">
                  {active.opts.title}
                </h3>
              </div>
              <button
                type="button"
                aria-label={t("common.closeDialog")}
                onClick={closeWithCancel}
                className="p-1 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="px-5 py-4 text-xs text-zinc-300 leading-relaxed whitespace-pre-line [overflow-wrap:anywhere] max-h-[50dvh] overflow-y-auto select-text">
              {active.opts.message}
            </div>

            <div className="px-5 py-3.5 border-t border-zinc-800 bg-zinc-950/50 flex justify-end gap-2">
              <button
                ref={cancelBtnRef}
                type="button"
                onClick={closeWithCancel}
                className="px-4 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-zinc-200 transition cursor-pointer"
              >
                {active.opts.cancelText ?? t("common.cancel")}
              </button>
              <button
                type="button"
                onClick={handleConfirmAccept}
                className={`px-4 py-1.5 rounded-xl text-xs font-medium text-white transition cursor-pointer ${
                  active.opts.danger
                    ? "bg-rose-600 hover:bg-rose-500"
                    : "bg-emerald-600 hover:bg-emerald-500"
                }`}
              >
                {active.opts.confirmText ?? t("common.confirm")}
              </button>
            </div>
          </div>
        </div>
      )}

      {active && active.kind === "prompt" && (
        <div
          role="dialog"
          tabIndex={-1}
          ref={modal}
          aria-modal="true"
          aria-labelledby="app-prompt-title"
          className="rv-dialog-overlay fixed inset-0 z-[120] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeWithCancel();
          }}
        >
          <form
            onSubmit={handlePromptSubmit}
            className="w-full max-w-md rounded-2xl bg-zinc-900 border border-zinc-800 shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-zinc-800 flex items-center justify-between gap-3">
              <h3 id="app-prompt-title" className="text-sm font-semibold text-zinc-100">
                {active.opts.title}
              </h3>
              <button
                type="button"
                aria-label={t("common.closeDialog")}
                onClick={closeWithCancel}
                className="p-1 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-2">
              {active.opts.label && (
                <label className="block text-xs text-zinc-400">{active.opts.label}</label>
              )}
              <input
                ref={inputRef}
                type="text"
                value={promptValue}
                onChange={(e) => setPromptValue(e.target.value)}
                placeholder={active.opts.placeholder}
                className="w-full rounded-xl bg-zinc-950 border border-zinc-800 focus:border-emerald-500/70 outline-none px-3.5 py-2 text-sm text-zinc-100"
              />
            </div>

            <div className="px-5 py-3.5 border-t border-zinc-800 bg-zinc-950/50 flex justify-end gap-2">
              <button
                type="button"
                onClick={closeWithCancel}
                className="px-4 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-zinc-200 transition cursor-pointer"
              >
                {active.opts.cancelText ?? t("common.cancel")}
              </button>
              <button
                type="submit"
                disabled={!promptValue.trim()}
                className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-xs font-medium text-white transition cursor-pointer"
              >
                {active.opts.confirmText ?? t("common.confirm")}
              </button>
            </div>
          </form>
        </div>
      )}
    </DialogContext.Provider>
  );
};
