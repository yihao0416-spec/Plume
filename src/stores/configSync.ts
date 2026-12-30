import { api } from "../api/tauri";
import type { AppConfig } from "../types/fs";
import {
  registerDriveConfigDirtyCallback,
  useDriveStore,
} from "./useDriveStore";
import {
  registerPaneConfigDirtyCallback,
  usePaneStore,
} from "./usePaneStore";
import { registerUiConfigDirtyCallback, useUiStore } from "./useUiStore";

let saveTimer: number | null = null;
let initialized = false;

function buildAppConfig(): AppConfig {
  const ui = useUiStore.getState();
  const drives = useDriveStore.getState();
  const panes = usePaneStore.getState();
  const leftActiveTab = Math.max(
    0,
    panes.left.tabs.findIndex((t) => t.id === panes.left.activeTabId)
  );
  const rightActiveTab = Math.max(
    0,
    panes.right.tabs.findIndex((t) => t.id === panes.right.activeTabId)
  );
  const activeTab = panes.getActiveTab("left");

  return {
    theme: ui.theme,
    showHidden: ui.showHidden,
    showExtensions: ui.showExtensions,
    dualPane: ui.dualPane,
    previewOpen: ui.previewOpen,
    viewMode: ui.viewMode,
    thumbnailSize: ui.thumbnailSize,
    listDensity: ui.listDensity,
    sidebarWidth: ui.sidebarWidth,
    previewWidth: ui.previewWidth,
    dualPaneRatio: ui.dualPaneRatio,
    configVersion: 2,
    columnWidths: ui.columnWidths,
    sortField: activeTab.sortField,
    sortDir: activeTab.sortDir,
    pinnedFolders: drives.pinnedFolders,
    leftTabs: panes.left.tabs.map((t) => ({ path: t.path })),
    leftActiveTab,
    rightTabs: panes.right.tabs.map((t) => ({ path: t.path })),
    rightActiveTab,
  };
}

export function scheduleConfigSave(): void {
  if (!initialized) return;
  if (saveTimer !== null) {
    window.clearTimeout(saveTimer);
  }
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    const config = buildAppConfig();
    void api.saveConfig({ config }).catch(() => {});
  }, 400);
}

async function doBootstrapApp(): Promise<void> {
  registerUiConfigDirtyCallback(scheduleConfigSave);
  registerDriveConfigDirtyCallback(scheduleConfigSave);
  registerPaneConfigDirtyCallback(scheduleConfigSave);

  const driveStore = useDriveStore.getState();
  await Promise.all([
    driveStore.refreshDrives(),
    driveStore.refreshQuickAccess(),
    driveStore.refreshArchivers(),
  ]);

  const fallbackPath =
    useDriveStore.getState().quickAccess[0]?.path ||
    useDriveStore.getState().drives[0]?.path ||
    "C:\\";

  try {
    const cfg = await api.loadConfig();
    useUiStore.getState().hydrateFromConfig({
      theme: cfg.theme === "dark" ? "dark" : "light",
      dualPane: Boolean(cfg.dualPane),
      previewOpen: Boolean(cfg.previewOpen),
      viewMode: cfg.viewMode === "grid" ? "grid" : "list",
      thumbnailSize: cfg.thumbnailSize || 136,
      showHidden: cfg.showHidden ?? true,
      showExtensions: cfg.showExtensions ?? true,
      columnWidths: cfg.columnWidths,
      listDensity: cfg.listDensity,
      sidebarWidth: cfg.sidebarWidth,
      previewWidth: cfg.previewWidth,
      dualPaneRatio: cfg.dualPaneRatio,
    });
    if (Array.isArray(cfg.pinnedFolders)) {
      useDriveStore.getState().setPinnedFolders(cfg.pinnedFolders);
    }
    await usePaneStore.getState().initFromConfig({
      leftTabs: cfg.leftTabs,
      leftActiveTab: cfg.leftActiveTab,
      rightTabs: cfg.rightTabs,
      rightActiveTab: cfg.rightActiveTab,
      sortField: cfg.sortField || "name",
      sortDir: cfg.sortDir || "asc",
      fallbackPath,
    });
  } catch {
    await usePaneStore.getState().initFromConfig({
      leftTabs: [{ path: fallbackPath }],
      leftActiveTab: 0,
      rightTabs: [{ path: fallbackPath }],
      rightActiveTab: 0,
      sortField: "name",
      sortDir: "asc",
      fallbackPath,
    });
  } finally {
    initialized = true;
  }
}

let bootstrapPromise: Promise<void> | null = null;

export function bootstrapApp(): Promise<void> {
  if (!bootstrapPromise) {
    bootstrapPromise = doBootstrapApp().catch((err) => {
      bootstrapPromise = null;
      throw err;
    });
  }
  return bootstrapPromise;
}

let inFlightSave: Promise<void> | null = null;

export function flushConfigSave(): Promise<void> {
  if (saveTimer !== null) {
    window.clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!initialized) return Promise.resolve();
  const config = buildAppConfig();
  const p = api.saveConfig({ config })
    .catch(() => {})
    .finally(() => {
      if (inFlightSave === p) inFlightSave = null;
    });
  inFlightSave = p;
  return p;
}

export function getPendingConfigSave(): Promise<void> | null {
  return inFlightSave;
}
