import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Copy, Minus, Square, X } from "lucide-react";
import { vaultApi } from "../api";
import { useI18n } from "../i18n";
import { useAppDialog } from "./AppDialog";

declare global {
  interface Window {
    // Set before page load only by the undecorated Windows host.
    __RV_CAPTION_HEIGHT__?: number;
  }
}

interface Props {
  height: number;
  hasUnsavedText: () => boolean;
}

export function WindowTitleBar({ height, hasUnsavedText }: Props) {
  const { t } = useI18n();
  const { confirm, isDialogOpen } = useAppDialog();
  const [frame] = useState(getCurrentWindow);
  const [maximized, setMaximized] = useState(false);
  const maximizeButton = useRef<HTMLButtonElement>(null);
  const [snapHover, setSnapHover] = useState(false);
  const closing = useRef(false);

  useLayoutEffect(() => {
    // Fixed overlays and portaled menus use the same viewport coordinates.
    const root = document.documentElement;
    root.style.setProperty("--rv-caption-height", `${height}px`);
    return () => { root.style.removeProperty("--rv-caption-height"); };
  }, [height]);

  useEffect(() => {
    // A transparent HWND supplies the native snap hit test. Measure the
    // actual button so monitor scaling and WebView zoom round identically.
    const button = maximizeButton.current;
    if (!button) return;
    const sync = () => {
      const rect = button.getBoundingClientRect();
      const px = (n: number) => Math.round(n * window.devicePixelRatio);
      const bounds = document.fullscreenElement || !rect.width ? null : {
        left: px(rect.left), right: px(rect.right), bottom: px(rect.bottom),
      };
      if (!bounds) setSnapHover(false);
      void invoke("sync_snap_button", { bounds }).catch(() => {});
    };
    const stop = frame.listen<boolean>("snap-button-hover", event => setSnapHover(event.payload));
    sync();
    window.addEventListener("resize", sync);
    document.addEventListener("fullscreenchange", sync);
    return () => {
      window.removeEventListener("resize", sync);
      document.removeEventListener("fullscreenchange", sync);
      void stop.then(unlisten => unlisten()).catch(() => {});
      void invoke("sync_snap_button", { bounds: null }).catch(() => {});
    };
  }, [frame]);

  useEffect(() => {
    // A double-click, dragging, or an OS shortcut can change the window state.
    let request = 0;
    const sync = () => {
      const id = ++request;
      void frame.isMaximized().then(value => {
        if (id === request) setMaximized(value);
      }).catch(() => {});
    };
    sync();
    window.addEventListener("resize", sync);
    return () => {
      request++;
      window.removeEventListener("resize", sync);
    };
  }, [frame]);

  const close = async () => {
    if (closing.current) return;
    closing.current = true;
    try {
      if (hasUnsavedText()) {
        if (isDialogOpen) return;
        const hideToTray = await vaultApi.getAppBehaviorSettings()
          .then(settings => settings.close_to_tray).catch(() => false);
        if (!hideToTray && !await confirm({
          title: t("preview.discardTitle"),
          message: t("window.unsaved"),
          confirmText: t("window.close"),
          danger: true,
        })) return;
      }
      // Native CloseRequested handles media pause, hide-to-tray, and locking.
      await frame.close();
    } finally {
      closing.current = false;
    }
  };
  const maximizeLabel = t(maximized ? "window.restore" : "window.maximize");
  const MaximizeIcon = maximized ? Copy : Square;

  return (
    <div className="rv-titlebar" data-tauri-drag-region="deep">
      <span className="pointer-events-none absolute left-1/2 -translate-x-1/2 text-xs font-medium tracking-wide">
        RustVault
      </span>
      <div className="flex h-full" data-tauri-drag-region="false">
        <button type="button" title={t("window.minimize")} aria-label={t("window.minimize")}
          onClick={() => void frame.minimize()}>
          <Minus className="size-4" aria-hidden="true" />
        </button>
        <button ref={maximizeButton} type="button" title={maximizeLabel} aria-label={maximizeLabel}
          data-snap-hover={snapHover || undefined}
          onClick={() => void frame.toggleMaximize()}>
          <MaximizeIcon className="size-3.5" aria-hidden="true" />
        </button>
        <button type="button" title={t("window.close")} aria-label={t("window.close")}
          className="rv-close-window" onClick={() => void close()}>
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
