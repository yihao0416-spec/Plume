import { api, extractErrorMessage } from "../api/tauri";
import { getVisibleEntries, usePaneStore } from "../stores/usePaneStore";
import { useTransferStore } from "../stores/useTransferStore";
import { useUiStore } from "../stores/useUiStore";
import type { FileEntry, PaneId } from "../types/fs";
import { joinPath } from "./path";

export function getSelectedEntries(paneId?: PaneId): {
  paneId: PaneId;
  dirPath: string;
  entries: FileEntry[];
  paths: string[];
  focusedEntry: FileEntry | null;
} {
  const paneStore = usePaneStore.getState();
  const pid = paneId ?? paneStore.activePaneId;
  const tab = paneStore.getActiveTab(pid);
  const visible = tab.error ? [] : getVisibleEntries(tab);
  const entries = visible.filter((e) => tab.selectedNames.has(e.name));
  const focusedEntry =
    tab.focusIndex >= 0 && tab.focusIndex < visible.length
      ? visible[tab.focusIndex]
      : entries[0] ?? null;
  const paths = entries.map((e) => joinPath(tab.path, e.name));
  return { paneId: pid, dirPath: tab.path, entries, paths, focusedEntry };
}

export async function openEntryAction(
  paneId: PaneId,
  entry: FileEntry
): Promise<void> {
  const paneStore = usePaneStore.getState();
  const tab = paneStore.getActiveTab(paneId);
  // Never operate on a list that is mid-navigation for a different target: entry must
  // belong to the currently committed `tab.entries` AND match the entry object identity
  // or name + dir pairing of the committed list.
  const currentEntry = tab.entries.find(
    (e) => e.name === entry.name && e.isDir === entry.isDir
  );
  if (!currentEntry) {
    useUiStore.getState().addToast("warning", "该列表项已不在当前目录中，操作已忽略");
    return;
  }
  const fullPath = joinPath(tab.path, currentEntry.name);
  if (currentEntry.isDir) {
    await paneStore.navigate(paneId, fullPath);
  } else {
    try {
      await api.openItem({ path: fullPath });
    } catch (err) {
      useUiStore
        .getState()
        .addToast("error", `打开失败：${extractErrorMessage(err)}`);
    }
  }
}

export async function copySelectedToClipboard(
  paneId?: PaneId,
  explicitPaths?: string[]
): Promise<void> {
  const paths = explicitPaths ?? getSelectedEntries(paneId).paths;
  if (paths.length === 0) return;
  try {
    await api.clipboardSetFiles({ paths, effect: "copy" });
    useUiStore.getState().clearCutPaths();
    useUiStore
      .getState()
      .addToast("info", `已复制 ${paths.length} 个项目到剪贴板`);
  } catch (err) {
    useUiStore
      .getState()
      .addToast("error", `复制失败：${extractErrorMessage(err)}`);
  }
}

export async function cutSelectedToClipboard(
  paneId?: PaneId,
  explicitPaths?: string[]
): Promise<void> {
  const paths = explicitPaths ?? getSelectedEntries(paneId).paths;
  if (paths.length === 0) return;
  try {
    await api.clipboardSetFiles({ paths, effect: "move" });
    useUiStore.getState().setCutPaths(paths);
    useUiStore
      .getState()
      .addToast("info", `已剪切 ${paths.length} 个项目`);
  } catch (err) {
    useUiStore
      .getState()
      .addToast("error", `剪切失败：${extractErrorMessage(err)}`);
  }
}

export async function pasteFromClipboard(
  paneId?: PaneId,
  explicitDestDir?: string
): Promise<void> {
  const paneStore = usePaneStore.getState();
  const pid = paneId ?? paneStore.activePaneId;
  const destDir = explicitDestDir ?? paneStore.getActiveTab(pid).path;
  if (!destDir) return;
  try {
    const clip = await api.clipboardGetFiles();
    if (!clip.paths || clip.paths.length === 0) {
      useUiStore.getState().addToast("info", "剪贴板中没有可粘贴的文件");
      return;
    }
    const kind = clip.effect === "move" ? "move" : "copy";
    await useTransferStore.getState().enqueue(clip.paths, destDir, kind);
  } catch (err) {
    useUiStore
      .getState()
      .addToast("error", `粘贴失败：${extractErrorMessage(err)}`);
  }
}

export async function trashSelectedAction(
  paneId?: PaneId,
  explicitPaths?: string[]
): Promise<void> {
  const sel = getSelectedEntries(paneId);
  const paths = explicitPaths ?? sel.paths;
  if (paths.length === 0) return;
  try {
    await api.trashEntries({ paths });
    useUiStore.getState().clearCutPaths();
    useUiStore
      .getState()
      .addToast("success", `已将 ${paths.length} 个项目移至回收站`);
    await usePaneStore.getState().refreshTab(sel.paneId, undefined, true);
  } catch (err) {
    useUiStore
      .getState()
      .addToast("error", `删除失败：${extractErrorMessage(err)}`);
  }
}

export function requestPermanentDelete(
  paneId?: PaneId,
  explicitPaths?: string[]
): void {
  const paths = explicitPaths ?? getSelectedEntries(paneId).paths;
  if (paths.length === 0) return;
  useUiStore.getState().setConfirmDeletePaths(paths);
}

export async function copyPathsAsText(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  try {
    await navigator.clipboard.writeText(paths.join("\r\n"));
    useUiStore.getState().addToast("info", "已复制路径");
  } catch {
    useUiStore.getState().addToast("error", "复制路径失败");
  }
}

/**
 * Resolves the single entry a non-Ctrl Enter key should act upon.
 * Always prefers an entry whose name is actually in `selectedNames` so the item opened
 * is identical to the item visually selected on screen.
 */
export function resolveEnterTarget(
  selectedNames: Set<string>,
  focusIndex: number,
  visible: FileEntry[]
): FileEntry | null {
  if (visible.length === 0) return null;
  if (focusIndex >= 0 && focusIndex < visible.length) {
    const cand = visible[focusIndex];
    if (selectedNames.size === 0 || selectedNames.has(cand.name)) {
      return cand;
    }
  }
  if (selectedNames.size > 0) {
    const bySelected = visible.find((v) => selectedNames.has(v.name));
    if (bySelected) return bySelected;
  }
  if (focusIndex >= 0 && focusIndex < visible.length) return visible[focusIndex];
  return null;
}
