import { useEffect } from "react";
import { usePaneStore } from "../stores/usePaneStore";
import { useUiStore } from "../stores/useUiStore";
import { isThisPcPath } from "../utils/path";

/**
 * Global non-passive Ctrl+wheel interceptor:
 *  - Always preventDefault() on Ctrl+wheel so WebView2 never performs whole-page zoom.
 *  - Inside a file pane area (outside image zoom surfaces), perform view-level zoom
 *    (thumbnail size or list density with automatic view switching).
 */
export function useViewZoom(): void {
  useEffect(() => {
    let accum = 0;
    let accumDir = 0;
    let lastWheelAt = 0;
    let lastStepAt = 0;

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      // Always block WebView2 page zoom.
      e.preventDefault();

      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest("[data-preview-zoom-surface]")) {
        // Image preview surface handles its own zoom.
        return;
      }

      const paneArea = target?.closest("[data-file-pane-area]");
      if (!paneArea) return;

      const paneIdAttr = paneArea.getAttribute("data-file-pane-area");
      const paneStore = usePaneStore.getState();
      if (paneIdAttr === "left" || paneIdAttr === "right") {
        if (paneStore.activePaneId !== paneIdAttr) {
          paneStore.setActivePane(paneIdAttr);
        }
        const tab = paneStore.getActiveTab(paneIdAttr);
        if (isThisPcPath(tab.path) || isThisPcPath(tab.loadingPath ?? "")) return;
      }

      const now = performance.now();
      if (now - lastWheelAt > 260) {
        accum = 0;
        accumDir = 0;
      }
      lastWheelAt = now;

      const dir: 1 | -1 = e.deltaY < 0 ? 1 : -1;
      if (dir !== accumDir) {
        accum = 0;
        accumDir = dir;
      }
      accum += Math.abs(e.deltaY);
      // Apply a short cooldown to avoid runaway multi-step jumps on trackpad streams.
      const cooldownOk = now - lastStepAt >= 110;
      if (accum >= 30 && cooldownOk) {
        accum = 0;
        lastStepAt = now;
        useUiStore.getState().applyZoomDirection(dir);
      }
    };

    window.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => {
      window.removeEventListener("wheel", onWheel, { capture: true });
    };
  }, []);
}
