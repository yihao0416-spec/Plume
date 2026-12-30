import { create } from "zustand";
import { api } from "../api/tauri";
import type {
  ArchiverInfo,
  DriveInfo,
  PinnedFolder,
  QuickAccessItem,
} from "../types/fs";
import { baseName, normalizeWinPath, pathsEqual } from "../utils/path";

let onConfigDirty: (() => void) | null = null;
export function registerDriveConfigDirtyCallback(cb: () => void): void {
  onConfigDirty = cb;
}

interface DriveState {
  drives: DriveInfo[];
  quickAccess: QuickAccessItem[];
  pinnedFolders: PinnedFolder[];
  archivers: ArchiverInfo[];
  loadingDrives: boolean;

  refreshDrives: () => Promise<void>;
  refreshQuickAccess: () => Promise<void>;
  refreshArchivers: () => Promise<void>;
  setPinnedFolders: (folders: PinnedFolder[]) => void;
  pinFolder: (path: string, customName?: string) => void;
  unpinFolder: (path: string) => void;
  isPinned: (path: string) => boolean;
}

export const useDriveStore = create<DriveState>((set, get) => ({
  drives: [],
  quickAccess: [],
  pinnedFolders: [],
  archivers: [],
  loadingDrives: false,

  refreshDrives: async () => {
    set({ loadingDrives: true });
    try {
      const drives = await api.listDrives();
      set({ drives });
    } catch {
      // ignore if backend unavailable in preview
    } finally {
      set({ loadingDrives: false });
    }
  },

  refreshQuickAccess: async () => {
    try {
      const quickAccess = await api.getQuickAccess();
      set({ quickAccess });
    } catch {
      // ignore
    }
  },

  refreshArchivers: async () => {
    try {
      const archivers = await api.detectArchivers();
      set({ archivers });
    } catch {
      // ignore
    }
  },

  setPinnedFolders: (pinnedFolders) => set({ pinnedFolders }),

  pinFolder: (path, customName) => {
    const norm = normalizeWinPath(path);
    if (!norm) return;
    if (get().pinnedFolders.some((p) => pathsEqual(p.path, norm))) return;
    const name = customName?.trim() || baseName(norm) || norm;
    set((s) => ({
      pinnedFolders: [...s.pinnedFolders, { name, path: norm }],
    }));
    onConfigDirty?.();
  },

  unpinFolder: (path) => {
    set((s) => ({
      pinnedFolders: s.pinnedFolders.filter((p) => !pathsEqual(p.path, path)),
    }));
    onConfigDirty?.();
  },

  isPinned: (path) => {
    return get().pinnedFolders.some((p) => pathsEqual(p.path, path));
  },
}));
