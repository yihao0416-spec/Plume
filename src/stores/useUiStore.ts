import { create } from "zustand";
import type {
  ColumnWidths,
  ContextMenuState,
  ListDensity,
  PaneId,
  ThemeMode,
  ToastItem,
  ViewMode,
} from "../types/fs";
import {
  clampThumbnailSize,
  computeViewZoom,
  computeViewZoomReset,
  normalizeListDensity,
  zoomHudLabel,
} from "../utils/zoom";

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v)
    ? Math.max(min, Math.min(max, v))
    : fallback;
}

let onConfigDirty: (() => void) | null = null;
export function registerUiConfigDirtyCallback(cb: () => void): void {
  onConfigDirty = cb;
}

export interface NewItemDialogState {
  kind: "folder" | "file";
  parentPath: string;
  paneId: PaneId;
}

export interface CompressDialogState {
  paths: string[];
  destDir: string;
}

export interface InternalDragState {
  sourcePaneId: PaneId;
  paths: string[];
  cursor?: { x: number; y: number } | null;
  overDir?: string | null;
  active?: boolean;
}

interface UiState {
  theme: ThemeMode;
  dualPane: boolean;
  previewOpen: boolean;
  quickLookPath: string | null;
  viewMode: ViewMode;
  thumbnailSize: number;
  listDensity: ListDensity;
  sidebarWidth: number;
  previewWidth: number;
  dualPaneRatio: number;
  showHidden: boolean;
  showExtensions: boolean;
  columnWidths: ColumnWidths;
  zoomHud: { label: string; key: number } | null;
  /** Monotonic cache-busting epoch for explicit refresh of `thumb://` image URLs (not persisted). */
  thumbEpoch: number;

  contextMenu: ContextMenuState | null;
  searchModalOpen: boolean;
  batchRenamePaths: string[] | null;
  folderSizePath: string | null;
  confirmDeletePaths: string[] | null;
  newItemDialog: NewItemDialogState | null;
  compressDialog: CompressDialogState | null;

  cutPaths: Set<string>;
  toasts: ToastItem[];
  internalDrag: InternalDragState | null;
  hoveredPaneId: PaneId | null;
  lastInternalDrop: { at: number; pathsKey: string } | null;

  addressBarFocusTrigger: number;
  filterFocusTrigger: number;

  hydrateFromConfig: (cfg: {
    theme: ThemeMode;
    dualPane: boolean;
    previewOpen: boolean;
    viewMode: ViewMode;
    thumbnailSize: number;
    showHidden: boolean;
    showExtensions: boolean;
    columnWidths: ColumnWidths;
    listDensity?: ListDensity;
    sidebarWidth?: number;
    previewWidth?: number;
    dualPaneRatio?: number;
  }) => void;

  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setDualPane: (v: boolean) => void;
  toggleDualPane: () => void;
  setPreviewOpen: (v: boolean) => void;
  togglePreviewOpen: () => void;
  setQuickLookPath: (path: string | null) => void;
  setViewMode: (mode: ViewMode) => void;
  setThumbnailSize: (size: number) => void;
  setListDensity: (d: ListDensity) => void;
  setSidebarWidth: (w: number) => void;
  setPreviewWidth: (w: number) => void;
  setDualPaneRatio: (r: number) => void;
  resetLayoutWidths: () => void;
  applyZoomDirection: (dir: 1 | -1) => void;
  resetZoom: () => void;
  clearZoomHud: (key: number) => void;
  bumpThumbEpoch: () => void;
  setShowHidden: (v: boolean) => void;
  setShowExtensions: (v: boolean) => void;
  setColumnWidth: (col: keyof ColumnWidths, width: number) => void;

  openContextMenu: (menu: ContextMenuState) => void;
  closeContextMenu: () => void;
  setSearchModalOpen: (open: boolean) => void;
  setBatchRenamePaths: (paths: string[] | null) => void;
  setFolderSizePath: (path: string | null) => void;
  setConfirmDeletePaths: (paths: string[] | null) => void;
  setNewItemDialog: (dlg: NewItemDialogState | null) => void;
  setCompressDialog: (dlg: CompressDialogState | null) => void;

  setCutPaths: (paths: string[]) => void;
  clearCutPaths: () => void;
  addToast: (kind: ToastItem["kind"], message: string) => void;
  removeToast: (id: string) => void;
  setInternalDrag: (drag: InternalDragState | null) => void;
  setHoveredPaneId: (paneId: PaneId | null) => void;
  markInternalDrop: (paths: string[]) => void;

  triggerAddressBarFocus: () => void;
  triggerFilterFocus: () => void;
}

function applyThemeClass(theme: ThemeMode): void {
  const root = document.documentElement;
  if (theme === "dark") {
    root.classList.add("dark");
  } else {
    root.classList.remove("dark");
  }
}

let toastCounter = 0;
let zoomHudSeq = 0;
let zoomHudTimer: ReturnType<typeof setTimeout> | null = null;

function emitZoomHud(label: string): { label: string; key: number } {
  if (zoomHudTimer !== null) {
    clearTimeout(zoomHudTimer);
  }
  const key = ++zoomHudSeq;
  zoomHudTimer = setTimeout(() => {
    zoomHudTimer = null;
    useUiStore.getState().clearZoomHud(key);
  }, 1200);
  return { label, key };
}

export const useUiStore = create<UiState>((set, get) => ({
  theme: "light",
  dualPane: false,
  previewOpen: false,
  quickLookPath: null,
  viewMode: "list",
  thumbnailSize: 136,
  listDensity: "comfortable",
  sidebarWidth: 228,
  previewWidth: 340,
  dualPaneRatio: 0.5,
  showHidden: true,
  showExtensions: true,
  columnWidths: {
    name: 340,
    modified: 150,
    type: 110,
    size: 96,
  },

  contextMenu: null,
  searchModalOpen: false,
  batchRenamePaths: null,
  folderSizePath: null,
  confirmDeletePaths: null,
  newItemDialog: null,
  compressDialog: null,

  cutPaths: new Set<string>(),
  toasts: [],
  internalDrag: null,
  hoveredPaneId: null,
  lastInternalDrop: null,
  zoomHud: null,
  thumbEpoch: 0,

  addressBarFocusTrigger: 0,
  filterFocusTrigger: 0,

  hydrateFromConfig: (cfg) => {
    const theme: ThemeMode = cfg.theme === "dark" ? "dark" : "light";
    applyThemeClass(theme);
    set({
      theme,
      dualPane: cfg.dualPane,
      previewOpen: cfg.previewOpen,
      viewMode: cfg.viewMode === "grid" ? "grid" : "list",
      thumbnailSize: clampThumbnailSize(cfg.thumbnailSize || 136),
      listDensity: normalizeListDensity(cfg.listDensity),
      sidebarWidth: clampNum(cfg.sidebarWidth, 180, 360, 228),
      previewWidth: clampNum(cfg.previewWidth, 260, 560, 340),
      dualPaneRatio: clampNum(cfg.dualPaneRatio, 0.25, 0.75, 0.5),
      showHidden: cfg.showHidden,
      showExtensions: cfg.showExtensions,
      columnWidths: {
        name: cfg.columnWidths?.name || 340,
        modified: cfg.columnWidths?.modified || 150,
        type: cfg.columnWidths?.type || 110,
        size: cfg.columnWidths?.size || 96,
      },
    });
  },

  setTheme: (theme) => {
    applyThemeClass(theme);
    set({ theme });
    onConfigDirty?.();
  },

  toggleTheme: () => {
    const next: ThemeMode = get().theme === "dark" ? "light" : "dark";
    get().setTheme(next);
  },

  setDualPane: (dualPane) => {
    set({ dualPane });
    onConfigDirty?.();
  },

  toggleDualPane: () => {
    set((s) => ({ dualPane: !s.dualPane }));
    onConfigDirty?.();
  },

  setPreviewOpen: (previewOpen) => {
    set({ previewOpen });
    onConfigDirty?.();
  },

  togglePreviewOpen: () => {
    set((s) => ({ previewOpen: !s.previewOpen }));
    onConfigDirty?.();
  },

  setQuickLookPath: (quickLookPath) => set({ quickLookPath }),

  setViewMode: (viewMode) => {
    set({ viewMode });
    onConfigDirty?.();
  },

  setThumbnailSize: (size) => {
    set({ thumbnailSize: clampThumbnailSize(size) });
    onConfigDirty?.();
  },

  setListDensity: (d) => {
    set({ listDensity: normalizeListDensity(d) });
    onConfigDirty?.();
  },

  setSidebarWidth: (w) => {
    set({ sidebarWidth: Math.round(clampNum(w, 180, 360, 228)) });
    onConfigDirty?.();
  },

  setPreviewWidth: (w) => {
    set({ previewWidth: Math.round(clampNum(w, 260, 560, 340)) });
    onConfigDirty?.();
  },

  setDualPaneRatio: (r) => {
    set({ dualPaneRatio: clampNum(r, 0.25, 0.75, 0.5) });
    onConfigDirty?.();
  },

  resetLayoutWidths: () => {
    set({ sidebarWidth: 228, previewWidth: 340, dualPaneRatio: 0.5 });
    onConfigDirty?.();
  },

  applyZoomDirection: (dir) => {
    const cur = get();
    const next = computeViewZoom(cur, dir);
    const changed =
      next.viewMode !== cur.viewMode ||
      next.thumbnailSize !== cur.thumbnailSize ||
      next.listDensity !== cur.listDensity;
    set({
      viewMode: next.viewMode,
      thumbnailSize: next.thumbnailSize,
      listDensity: next.listDensity,
      zoomHud: emitZoomHud(zoomHudLabel(next)),
    });
    if (changed) onConfigDirty?.();
  },

  resetZoom: () => {
    const cur = get();
    const next = computeViewZoomReset(cur);
    set({
      thumbnailSize: next.thumbnailSize,
      listDensity: next.listDensity,
      zoomHud: emitZoomHud(zoomHudLabel(next)),
    });
    onConfigDirty?.();
  },

  clearZoomHud: (key) =>
    set((s) => (s.zoomHud?.key === key ? { zoomHud: null } : s)),
  bumpThumbEpoch: () => set((s) => ({ thumbEpoch: s.thumbEpoch + 1 })),

  setShowHidden: (showHidden) => {
    set({ showHidden });
    onConfigDirty?.();
  },

  setShowExtensions: (showExtensions) => {
    set({ showExtensions });
    onConfigDirty?.();
  },

  setColumnWidth: (col, width) => {
    const clamped = Math.max(64, Math.min(900, Math.round(width)));
    set((s) => ({
      columnWidths: { ...s.columnWidths, [col]: clamped },
    }));
    onConfigDirty?.();
  },

  openContextMenu: (contextMenu) => set({ contextMenu }),
  closeContextMenu: () => set({ contextMenu: null }),
  setSearchModalOpen: (searchModalOpen) => set({ searchModalOpen }),
  setBatchRenamePaths: (batchRenamePaths) => set({ batchRenamePaths }),
  setFolderSizePath: (folderSizePath) => set({ folderSizePath }),
  setConfirmDeletePaths: (confirmDeletePaths) => set({ confirmDeletePaths }),
  setNewItemDialog: (newItemDialog) => set({ newItemDialog }),
  setCompressDialog: (compressDialog) => set({ compressDialog }),

  setCutPaths: (paths) =>
    set({
      cutPaths: new Set(paths.map((p) => p.toLowerCase())),
    }),

  clearCutPaths: () => set({ cutPaths: new Set<string>() }),

  addToast: (kind, message) => {
    const id = `toast-${++toastCounter}`;
    set((s) => ({
      toasts: [...s.toasts.slice(-4), { id, kind, message }],
    }));
    window.setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, 3600);
  },

  removeToast: (id) =>
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  setInternalDrag: (internalDrag) => set({ internalDrag }),
  setHoveredPaneId: (hoveredPaneId) => set({ hoveredPaneId }),
  markInternalDrop: (paths) =>
    set({
      lastInternalDrop: {
        at: Date.now(),
        pathsKey: paths.map((p) => p.toLowerCase()).sort().join("|"),
      },
    }),

  triggerAddressBarFocus: () =>
    set((s) => ({ addressBarFocusTrigger: s.addressBarFocusTrigger + 1 })),
  triggerFilterFocus: () =>
    set((s) => ({ filterFocusTrigger: s.filterFocusTrigger + 1 })),
}));
