import { create } from "zustand";
import { api, extractErrorMessage } from "../api/tauri";
import type {
  ConflictInfo,
  ConflictResolution,
  TransferAction,
  TransferKind,
  TransferTaskProgress,
} from "../types/fs";
import { useUiStore } from "./useUiStore";

interface TransferState {
  tasks: Record<string, TransferTaskProgress>;
  taskOrder: string[];
  panelOpen: boolean;
  activeConflict: ConflictInfo | null;

  setPanelOpen: (open: boolean) => void;
  togglePanel: () => void;
  syncTasks: () => Promise<void>;
  upsertProgress: (task: TransferTaskProgress) => void;
  enqueue: (
    sources: string[],
    destDir: string,
    kind: TransferKind
  ) => Promise<string | null>;
  taskAction: (taskId: string, action: TransferAction) => Promise<void>;
  resolveConflict: (
    taskId: string,
    resolution: ConflictResolution,
    applyAll: boolean
  ) => Promise<void>;
  clearFinished: () => Promise<void>;
}

export const useTransferStore = create<TransferState>((set, get) => ({
  tasks: {},
  taskOrder: [],
  panelOpen: false,
  activeConflict: null,

  setPanelOpen: (panelOpen) => set({ panelOpen }),
  togglePanel: () => set((s) => ({ panelOpen: !s.panelOpen })),

  syncTasks: async () => {
    try {
      const list = await api.listTransfers();
      const tasks: Record<string, TransferTaskProgress> = {};
      const taskOrder: string[] = [];
      let conflict: ConflictInfo | null = null;
      for (const item of list) {
        tasks[item.taskId] = item;
        taskOrder.push(item.taskId);
        if (item.status === "conflict" && item.conflict && !conflict) {
          conflict = item.conflict;
        }
      }
      set({ tasks, taskOrder, activeConflict: conflict });
    } catch {
      // ignore
    }
  },

  upsertProgress: (task) => {
    set((s) => {
      const exists = Boolean(s.tasks[task.taskId]);
      const tasks = { ...s.tasks, [task.taskId]: task };
      const taskOrder = exists ? s.taskOrder : [task.taskId, ...s.taskOrder];

      let activeConflict = s.activeConflict;
      if (task.status === "conflict" && task.conflict) {
        activeConflict = task.conflict;
      } else if (activeConflict?.taskId === task.taskId) {
        // Find next unresolved conflict if any
        activeConflict =
          Object.values(tasks).find(
            (t) => t.status === "conflict" && t.conflict
          )?.conflict ?? null;
      }

      const shouldAutoOpen =
        !exists && (task.status === "running" || task.status === "queued");

      return {
        tasks,
        taskOrder,
        activeConflict,
        panelOpen: s.panelOpen || shouldAutoOpen,
      };
    });
  },

  enqueue: async (sources, destDir, kind) => {
    if (sources.length === 0 || !destDir) return null;
    try {
      const taskId = await api.enqueueTransfer({ sources, destDir, kind });
      set({ panelOpen: true });
      if (kind === "move") {
        useUiStore.getState().clearCutPaths();
      }
      return taskId;
    } catch (err) {
      useUiStore
        .getState()
        .addToast("error", `传输启动失败：${extractErrorMessage(err)}`);
      return null;
    }
  },

  taskAction: async (taskId, action) => {
    try {
      await api.transferAction({ taskId, action });
    } catch (err) {
      useUiStore
        .getState()
        .addToast("error", `操作失败：${extractErrorMessage(err)}`);
    }
  },

  resolveConflict: async (taskId, resolution, applyAll) => {
    try {
      await api.transferResolveConflict({ taskId, resolution, applyAll });
      set((s) => {
        if (s.activeConflict?.taskId !== taskId) return s;
        const next =
          Object.values(s.tasks).find(
            (t) =>
              t.taskId !== taskId && t.status === "conflict" && t.conflict
          )?.conflict ?? null;
        return { activeConflict: next };
      });
    } catch (err) {
      useUiStore
        .getState()
        .addToast("error", `冲突处理失败：${extractErrorMessage(err)}`);
    }
  },

  clearFinished: async () => {
    try {
      await api.clearFinishedTransfers();
      await get().syncTasks();
    } catch (err) {
      useUiStore
        .getState()
        .addToast("error", `清理记录失败：${extractErrorMessage(err)}`);
    }
  },
}));
