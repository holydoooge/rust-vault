import React, { Component, Suspense, useEffect, useState } from "react";
import { AlertCircle, Loader2, RotateCw, X } from "lucide-react";
import { useI18n } from "../i18n";

interface LazyErrorBoundaryProps {
  children: React.ReactNode;
  variant: "modal" | "inline";
  onRetry: () => void;
  onClose?: () => void;
}

interface LazyErrorBoundaryState {
  error: Error | null;
}

class LazyChunkErrorBoundary extends Component<LazyErrorBoundaryProps, LazyErrorBoundaryState> {
  state: LazyErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): LazyErrorBoundaryState {
    return { error };
  }

  private handleRetry = () => {
    this.setState({ error: null });
    this.props.onRetry();
  };

  render() {
    if (this.state.error) {
      return (
        <LazyErrorFallback
          variant={this.props.variant}
          errorMessage={this.state.error.message}
          onRetry={this.handleRetry}
          onClose={this.props.onClose}
        />
      );
    }
    return this.props.children;
  }
}

const LazyErrorFallback: React.FC<{
  variant: "modal" | "inline";
  errorMessage?: string;
  onRetry: () => void;
  onClose?: () => void;
}> = ({ variant, errorMessage, onRetry, onClose }) => {
  const { t } = useI18n();

  useEffect(() => {
    if (variant !== "modal" || !onClose) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [variant, onClose]);

  const card = (
    <div
      role="alert"
      data-testid="lazy-load-error"
      className="w-full max-w-sm rounded-2xl bg-zinc-900 border border-rose-500/35 p-6 text-center shadow-2xl space-y-3"
    >
      <div className="w-11 h-11 rounded-2xl bg-rose-500/15 border border-rose-500/30 text-rose-400 flex items-center justify-center mx-auto">
        <AlertCircle className="w-5 h-5" />
      </div>
      <div className="text-sm font-semibold text-zinc-100">{t("preview.moduleLoadFailed")}</div>
      <p className="text-xs text-zinc-400 leading-relaxed">{t("preview.moduleLoadFailedHint")}</p>
      {errorMessage && (
        <div className="text-[11px] font-mono text-rose-300/80 bg-zinc-950/70 border border-zinc-800 rounded-lg px-2.5 py-1.5 break-all">
          {errorMessage}
        </div>
      )}
      <div className="flex items-center justify-center gap-2 pt-1">
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white transition cursor-pointer"
        >
          <RotateCw className="w-3.5 h-3.5" />
          {t("common.retry")}
        </button>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-zinc-200 transition cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
            {t("common.close")}
          </button>
        )}
      </div>
    </div>
  );

  if (variant === "modal") {
    return (
      <div className="fixed inset-0 z-50 bg-zinc-950/95 backdrop-blur-md flex items-center justify-center p-4">
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.closeDialog")}
            className="absolute top-4 right-4 p-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 hover:text-zinc-100 transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        )}
        {card}
      </div>
    );
  }

  return <div className="w-full h-full flex items-center justify-center p-4">{card}</div>;
};

const LazyLoadingFallback: React.FC<{
  variant: "modal" | "inline";
  message: string;
  onClose?: () => void;
}> = ({ variant, message, onClose }) => {
  const { t } = useI18n();

  useEffect(() => {
    if (variant !== "modal" || !onClose) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [variant, onClose]);

  const spinner = (
    <div
      role="status"
      data-testid="lazy-load-spinner"
      className="flex items-center gap-2.5 px-4 py-3 rounded-2xl bg-zinc-900/90 border border-zinc-800 text-zinc-300 text-xs shadow-xl"
    >
      <Loader2 className="w-4 h-4 animate-spin text-emerald-400 shrink-0" />
      <span>{message}</span>
    </div>
  );

  if (variant === "modal") {
    return (
      <div className="fixed inset-0 z-50 bg-zinc-950/95 backdrop-blur-md flex items-center justify-center p-4">
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.closeDialog")}
            className="absolute top-4 right-4 p-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 hover:text-zinc-100 transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        )}
        {spinner}
      </div>
    );
  }

  return <div className="w-full h-full flex items-center justify-center p-4">{spinner}</div>;
};

export interface LazyBoundaryProps<TComp extends React.ComponentType<any>> {
  /** Initial React.lazy component (cached across opens when load succeeds) */
  initialComponent: React.LazyExoticComponent<TComp>;
  /** Dynamic import factory invoked again when user clicks Retry after a chunk failure */
  loader: () => Promise<{ default: TComp }>;
  variant?: "modal" | "inline";
  loadingText: string;
  onClose?: () => void;
  children: (ResolvedComponent: React.LazyExoticComponent<TComp>) => React.ReactNode;
}

export function LazyBoundary<TComp extends React.ComponentType<any>>({
  initialComponent,
  loader,
  variant = "inline",
  loadingText,
  onClose,
  children,
}: LazyBoundaryProps<TComp>) {
  const [retryState, setRetryState] = useState<{
    nonce: number;
    component: React.LazyExoticComponent<TComp>;
  }>(() => ({
    nonce: 0,
    component: initialComponent,
  }));

  const handleRetry = () => {
    setRetryState((prev) => ({
      nonce: prev.nonce + 1,
      component: React.lazy(() => loader()),
    }));
  };

  return (
    <LazyChunkErrorBoundary
      key={retryState.nonce}
      variant={variant}
      onRetry={handleRetry}
      onClose={onClose}
    >
      <Suspense
        fallback={
          <LazyLoadingFallback variant={variant} message={loadingText} onClose={onClose} />
        }
      >
        {children(retryState.component)}
      </Suspense>
    </LazyChunkErrorBoundary>
  );
}
