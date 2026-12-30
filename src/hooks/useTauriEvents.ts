import { useEffect } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { usePaneStore } from "../stores/usePaneStore";
import { isThisPcPath } from "../utils/path";
import { useTransferStore } from "../stores/useTransferStore";
import { useUiStore } from "../stores/useUiStore";
import type { PaneId, TransferTaskProgress } from "../types/fs";

interface DirChangedPayload {
  path: string;
}

interface CursorTarget {
  paneId: PaneId | null;
  dirPath: string | null;
}

function resolveCursorDropTarget(pos?: {
  x: number;
  y: number;
}): CursorTarget {
  if (!pos) return { paneId: null, dirPath: null };
  const scale = window.devicePixelRatio || 1;
  const x = pos.x / scale;
  const y = pos.y / scale;
  const el = document.elementFromPoint(x, y);
  if (!el) return { paneId: null, dirPath: null };

  const folderEl = el.closest("[data-drop-dir]");
  const folderDir = folderEl?.getAttribute("data-drop-dir") ?? null;

  const paneEl = el.closest("[data-pane-id]");
  const paneAttr = paneEl?.getAttribute("data-pane-id");
  const paneId: PaneId | null =
    paneAttr === "right" ? "right" : paneAttr === "left" ? "left" : null;

  return { paneId, dirPath: folderDir };
}

export function useTauriEvents(): void {
  useEffect(() => {
    const unlisteners: UnlistenFn[] = [];
    let cancelled = false;
    const pendingRefreshTimers = new Map<string, number>();

    const scheduleDirRefresh = (dirPath: string) => {
      const key = dirPath.toLowerCase();
      const existing = pendingRefreshTimers.get(key);
      if (existing !== undefined) {
        window.clearTimeout(existing);
      }
      const timer = window.setTimeout(() => {
        pendingRefreshTimers.delete(key);
        usePaneStore.getState().refreshByPath(dirPath);
      }, 150);
      pendingRefreshTimers.set(key, timer);
    };

    const register = async () => {
      try {
        const u1 = await listen<DirChangedPayload>(
          "fs:dir-changed",
          (event) => {
            if (event.payload?.path) {
              scheduleDirRefresh(event.payload.path);
            }
          }
        );
        if (cancelled) {
          u1();
          return;
        }
        unlisteners.push(u1);

        const u2 = await listen<TransferTaskProgress>(
          "transfer:progress",
          (event) => {
            const payload = event.payload;
            if (!payload) return;
            const prevStatus =
              useTransferStore.getState().tasks[payload.taskId]?.status;
            useTransferStore.getState().upsertProgress(payload);
            if (payload.status === "completed" && prevStatus !== "completed") {
              if (payload.destDir) {
                scheduleDirRefresh(payload.destDir);
              }
              usePaneStore.getState().refreshAllVisibleTabs();
            }
          }
        );
        if (cancelled) {
          u2();
          return;
        }
        unlisteners.push(u2);

        const webview = getCurrentWebview();
        const u3 = await webview.onDragDropEvent((event) => {
          const payload = event.payload;
          if (payload.type === "over" || payload.type === "enter") {
            const target = resolveCursorDropTarget(payload.position);
            if (target.paneId) {
              useUiStore.getState().setHoveredPaneId(target.paneId);
            }
            return;
          }
          if (payload.type === "leave") {
            return;
          }
          if (payload.type === "drop" && payload.paths.length > 0) {
            const incomingKey = payload.paths
              .map((p) => p.toLowerCase())
              .sort()
              .join("|");
            const lastInternal = useUiStore.getState().lastInternalDrop;
            if (
              lastInternal &&
              Date.now() - lastInternal.at < 800 &&
              lastInternal.pathsKey === incomingKey
            ) {
              return;
            }
            const target = resolveCursorDropTarget(payload.position);
            // Ignore drops landing on external/draggable text inputs or modals unless pane/folder matched
            if (
              !target.dirPath &&
              !target.paneId &&
              document.elementFromPoint(
                payload.position.x / (window.devicePixelRatio || 1),
                payload.position.y / (window.devicePixelRatio || 1)
              )?.closest("input, textarea, .plume-popover")
            ) {
              return;
            }
            const ui = useUiStore.getState();
            const paneStore = usePaneStore.getState();
            const targetPane: PaneId =
              target.paneId ??
              (ui.dualPane
                ? ui.hoveredPaneId ?? paneStore.activePaneId
                : paneStore.activePaneId);
            if (target.paneId) {
              paneStore.setActivePane(targetPane);
            }
            const destDir =
              target.dirPath ?? paneStore.getActiveTab(targetPane).path;
            if (destDir && !isThisPcPath(destDir)) {
              void useTransferStore
                .getState()
                .enqueue(payload.paths, destDir, "copy");
            } else if (isThisPcPath(destDir)) {
              useUiStore
                .getState()
                .addToast("info", "请将文件拖到具体的磁盘或文件夹卡片上");
            }
          }
        });
        if (cancelled) {
          u3();
          return;
        }
        unlisteners.push(u3);
      } catch {
        // Running outside Tauri webview (e.g. plain browser dev preview)
      }
    };

    void register();

    return () => {
      cancelled = true;
      for (const t of pendingRefreshTimers.values()) {
        window.clearTimeout(t);
      }
      pendingRefreshTimers.clear();
      for (const un of unlisteners) {
        try {
          un();
        } catch {
          // ignore
        }
      }
    };
  }, []);
}
