import { api } from "../api/tauri";
import { usePaneStore } from "../stores/usePaneStore";
import { useTransferStore } from "../stores/useTransferStore";
import { useUiStore } from "../stores/useUiStore";
import type { PaneId, TransferKind } from "../types/fs";
import { isThisPcPath, normalizeWinPath } from "./path";

export interface PendingInternalDrag {
  sourcePaneId: PaneId;
  paths: string[];
  startX: number;
  startY: number;
}

const DRAG_THRESHOLD_PX = 5;

export function isInsideOrEqualPath(child: string, parent: string): boolean {
  const c = normalizeWinPath(child).toLowerCase();
  const p = normalizeWinPath(parent).toLowerCase();
  if (!c || !p) return false;
  return c === p || c.startsWith(p.endsWith("\\") ? p : `${p}\\`);
}

export function resolveInternalTransferKind(
  ctrlKey: boolean,
  shiftKey: boolean,
  sourcePath: string,
  destDir: string
): TransferKind {
  if (ctrlKey) return "copy";
  if (shiftKey) return "move";
  const srcDrive = sourcePath.slice(0, 2).toLowerCase();
  const dstDrive = destDir.slice(0, 2).toLowerCase();
  if (srcDrive && dstDrive && srcDrive === dstDrive && srcDrive[1] === ":") {
    return "move";
  }
  return "copy";
}

export function isValidInternalDropTarget(
  paths: string[],
  destDir: string
): boolean {
  if (isThisPcPath(destDir)) return false;
  const dest = normalizeWinPath(destDir);
  if (!dest || paths.length === 0) return false;
  return !paths.some((p) => isInsideOrEqualPath(dest, p));
}

export interface InternalDropTargetInfo {
  destDir: string | null;
  isInvalidSelfDrop: boolean;
}

export function findPointerDropTarget(
  clientX: number,
  clientY: number,
  draggedPaths: string[]
): InternalDropTargetInfo {
  const el = document.elementFromPoint(clientX, clientY);
  if (!el) return { destDir: null, isInvalidSelfDrop: false };

  const folderEl = el.closest("[data-drop-dir]");
  const folderDir = folderEl?.getAttribute("data-drop-dir") ?? null;
  if (folderDir) {
    const norm = normalizeWinPath(folderDir);
    const valid = isValidInternalDropTarget(draggedPaths, norm);
    return { destDir: valid ? norm : null, isInvalidSelfDrop: !valid };
  }

  const paneEl = el.closest("[data-pane-id]");
  const paneAttr = paneEl?.getAttribute("data-pane-id");
  if (paneAttr === "left" || paneAttr === "right") {
    const paneStore = usePaneStore.getState();
    const pane = paneStore[paneAttr];
    const tab = pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0];
    if (tab) {
      const valid = isValidInternalDropTarget(draggedPaths, tab.path);
      return { destDir: valid ? tab.path : null, isInvalidSelfDrop: !valid };
    }
  }
  return { destDir: null, isInvalidSelfDrop: false };
}

/**
 * Pointer-based internal file drag controller.
 * With `dragDropEnabled: true` wry replaces WebView2's OLE IDropTarget, which
 * swallows HTML5 drag-and-drop for non-CF_HDROP drags. Using pointer events
 * keeps internal file dragging and tab reorder working alongside native OS drop.
 */
export function startPointerFileDrag(pending: PendingInternalDrag): void {
  const paths = pending.paths;
  if (paths.length === 0) return;

  let dragging = false;
  let handedToOle = false;

  const cleanup = () => {
    window.removeEventListener("mousemove", onMove, true);
    window.removeEventListener("mouseup", onUp, true);
    window.removeEventListener("keydown", onKeyDown, true);
    useUiStore.getState().setInternalDrag(null);
  };

  const isOutsideClient = (ev: MouseEvent): boolean => {
    return (
      ev.clientX <= 0 ||
      ev.clientY <= 0 ||
      ev.clientX >= window.innerWidth ||
      ev.clientY >= window.innerHeight
    );
  };

  const handOffToExternalOle = () => {
    if (handedToOle) return;
    handedToOle = true;
    const snapshot = [...paths];
    cleanup();
    void api.startExternalDrag({ paths: snapshot }).catch(() => {});
  };

  const onMove = (ev: MouseEvent) => {
    if ((ev.buttons & 1) === 0) {
      cleanup();
      return;
    }
    if (!dragging) {
      const dx = ev.clientX - pending.startX;
      const dy = ev.clientY - pending.startY;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      dragging = true;
    }

    // Dragging out of the Plume client area (or holding Alt) switches to native OLE drag-out.
    if (ev.altKey || isOutsideClient(ev)) {
      handOffToExternalOle();
      return;
    }

    const hit = findPointerDropTarget(ev.clientX, ev.clientY, paths);
    useUiStore.getState().setInternalDrag({
      sourcePaneId: pending.sourcePaneId,
      paths,
      cursor: { x: ev.clientX, y: ev.clientY },
      overDir: hit.destDir,
      active: true,
    });

    const hoveredPaneEl = document
      .elementFromPoint(ev.clientX, ev.clientY)
      ?.closest("[data-pane-id]");
    const pAttr = hoveredPaneEl?.getAttribute("data-pane-id");
    if (pAttr === "left" || pAttr === "right") {
      usePaneStore.getState().setActivePane(pAttr);
      useUiStore.getState().setHoveredPaneId(pAttr);
    }
  };

  const onUp = (ev: MouseEvent) => {
    if (!dragging) {
      cleanup();
      return;
    }
    const hit = findPointerDropTarget(ev.clientX, ev.clientY, paths);
    const overDir =
      hit.destDir ?? useUiStore.getState().internalDrag?.overDir ?? null;
    cleanup();

    if (!overDir || hit.isInvalidSelfDrop) return;
    if (!isValidInternalDropTarget(paths, overDir)) return;

    const kind = resolveInternalTransferKind(
      ev.ctrlKey,
      ev.shiftKey,
      paths[0],
      overDir
    );
    useUiStore.getState().markInternalDrop(paths);
    void useTransferStore.getState().enqueue(paths, overDir, kind);
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      cleanup();
    }
  };

  window.addEventListener("mousemove", onMove, true);
  window.addEventListener("mouseup", onUp, true);
  window.addEventListener("keydown", onKeyDown, true);

  useUiStore.getState().setInternalDrag({
    sourcePaneId: pending.sourcePaneId,
    paths,
    cursor: null,
    overDir: null,
    active: false,
  });
}
