import React, { useMemo } from "react";
import {
  AlertTriangle,
  ArrowUp,
  ClipboardPaste,
  FilePlus2,
  FolderOpen,
  FolderPlus,
  RefreshCw,
  X,
  XCircle,
} from "lucide-react";
import { getVisibleEntries, usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import type { PaneId } from "../../types/fs";
import { pasteFromClipboard } from "../../utils/fileActions";
import { isThisPcPath, parentPath } from "../../utils/path";
import { DetailListView } from "./DetailListView";
import { ThumbnailGridView } from "./ThumbnailGridView";
import { ThisPcView } from "./ThisPcView";

interface FilePaneProps {
  paneId: PaneId;
  style?: React.CSSProperties;
}

export const FilePane: React.FC<FilePaneProps> = ({ paneId, style }) => {
  const activePaneId = usePaneStore((s) => s.activePaneId);
  const setActivePane = usePaneStore((s) => s.setActivePane);
  const refreshTab = usePaneStore((s) => s.refreshTab);
  const goUp = usePaneStore((s) => s.goUp);
  const loadDirectory = usePaneStore((s) => s.loadDirectory);
  const clearNavigationError = usePaneStore((s) => s.clearNavigationError);
  const retryNavigationTarget = usePaneStore((s) => s.retryNavigationTarget);
  const setFilter = usePaneStore((s) => s.setFilter);
  const tab = usePaneStore((s) => {
    const pane = s[paneId];
    return pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0];
  });

  const dualPane = useUiStore((s) => s.dualPane);
  const viewMode = useUiStore((s) => s.viewMode);
  const openContextMenu = useUiStore((s) => s.openContextMenu);
  const setHoveredPaneId = useUiStore((s) => s.setHoveredPaneId);
  const setNewItemDialog = useUiStore((s) => s.setNewItemDialog);
  const zoomHud = useUiStore((s) => s.zoomHud);
  const internalDrag = useUiStore((s) => s.internalDrag);
  const paneDropOver = Boolean(
    internalDrag?.active &&
      internalDrag.overDir !== null &&
      internalDrag.overDir!.toLowerCase() === tab.path.toLowerCase()
  );

  const isActivePane = activePaneId === paneId;
  const isThisPc = isThisPcPath(tab.path);

  const visibleEntries = useMemo(
    () => (tab.error ? [] : getVisibleEntries(tab)),
    [tab.entries, tab.filterQuery, tab.error]
  );

  const handleEmptyContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    if (isThisPc) return;
    setActivePane(paneId);
    openContextMenu({
      x: e.clientX,
      y: e.clientY,
      paneId,
      targetDir: tab.path,
      targetEntry: null,
      selectedEntries: [],
    });
  };

  const handleNewFolder = () => {
    setNewItemDialog({ kind: "folder", parentPath: tab.path, paneId });
  };
  const handleNewFile = () => {
    setNewItemDialog({ kind: "file", parentPath: tab.path, paneId });
  };

  return (
    <section
      data-pane-id={paneId}
      data-file-pane-area={paneId}
      style={style}
      onMouseDown={() => {
        if (!isActivePane) setActivePane(paneId);
      }}
      onMouseEnter={() => setHoveredPaneId(paneId)}
      className={`relative flex min-w-0 flex-col bg-[var(--bg-surface)] overflow-hidden transition-colors ${
        dualPane
          ? isActivePane
            ? "ring-1 ring-inset ring-[var(--accent)]/45"
            : ""
          : ""
      } ${paneDropOver ? "bg-[var(--bg-drop)]" : ""}`}
    >
      {/* Dual-pane compact path header */}
      {dualPane && (
        <div
          className={`flex items-center justify-between h-[25px] px-2.5 text-[11px] border-b border-[var(--border-subtle)] shrink-0 ${
            isActivePane
              ? "bg-[var(--accent-soft)] text-[var(--accent)] font-medium"
              : "bg-[var(--bg-toolbar)] text-[var(--text-muted)]"
          }`}
        >
          <span className="truncate" title={tab.path}>
            {isThisPc ? "此电脑" : tab.loadingPath ?? tab.path}
          </span>
          <span className="ml-2 shrink-0 text-[10.5px]">
            {isThisPc ? "概览" : `${visibleEntries.length} 项`}
          </span>
        </div>
      )}

      {/* Top Indeterminate Loading Bar */}
      {tab.loading && (
        <div className="absolute top-0 left-0 right-0 h-[2px] overflow-hidden z-20 pointer-events-none">
          <div className="h-full w-1/3 bg-[var(--accent)] plume-loading-bar" />
        </div>
      )}

      {/* Main content: This PC overview, current-dir error, initial nav error, or listing */}
      {isThisPc ? (
        <ThisPcView paneId={paneId} />
      ) : tab.error ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center select-none" data-dir-error="true">
          <div className="w-16 h-16 rounded-2xl bg-[var(--danger-soft)] flex items-center justify-center mb-1">
            <AlertTriangle className="w-8 h-8 text-[var(--danger)] opacity-85" />
          </div>
          <p className="text-[14px] font-medium text-[var(--text-primary)]">无法访问此文件夹</p>
          <p className="text-[12px] text-[var(--text-muted)] max-w-md break-words leading-relaxed">{tab.error}</p>
          <p className="text-[11.5px] text-[var(--text-muted)] opacity-80 break-all max-w-md" title={tab.path}>{tab.path}</p>
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            {parentPath(tab.path) && (
              <button
                type="button"
                onClick={() => void goUp(paneId)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--accent)] text-white text-[12px] hover:bg-[var(--accent-hover)] transition-colors shadow-sm"
              >
                <ArrowUp className="w-3.5 h-3.5" />
                返回上一级
              </button>
            )}
            <button
              type="button"
              onClick={() => void refreshTab(paneId, undefined, true, true)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] text-[12px] hover:bg-[var(--bg-hover)] transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              重试加载
            </button>
          </div>
        </div>
      ) : tab.navigationError && visibleEntries.length === 0 && tab.entries.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center select-none" data-dir-error="nav" data-nav-error="true">
          <div className="w-16 h-16 rounded-2xl bg-[var(--danger-soft)] flex items-center justify-center mb-1">
            <AlertTriangle className="w-8 h-8 text-[var(--danger)] opacity-85" />
          </div>
          <p className="text-[14px] font-medium text-[var(--text-primary)]">无法打开目标文件夹</p>
          <p className="text-[12px] text-[var(--text-muted)] max-w-md break-words leading-relaxed">{tab.navigationError.message}</p>
          <p className="text-[11.5px] text-[var(--text-muted)] opacity-80 break-all max-w-md" title={tab.navigationError.targetPath}>{tab.navigationError.targetPath}</p>
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              data-retry-target="true"
              onClick={() => void retryNavigationTarget(paneId, tab.id)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--accent)] text-white text-[12px] hover:bg-[var(--accent-hover)] transition-colors shadow-sm"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              重试加载目标
            </button>
            {tab.path && (
              <button
                type="button"
                onClick={() => void loadDirectory(paneId, tab.id, tab.path, { pushHistory: false })}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] text-[12px] hover:bg-[var(--bg-hover)] transition-colors"
              >
                返回当前目录
              </button>
            )}
          </div>
        </div>
      ) : visibleEntries.length === 0 && !tab.loading ? (
        <div
          onContextMenu={handleEmptyContextMenu}
          className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center"
        >
          <div className="w-16 h-16 rounded-2xl bg-[var(--accent-soft)] flex items-center justify-center mb-1">
            <FolderOpen className="w-8 h-8 text-[var(--accent)] opacity-75" />
          </div>
          {tab.filterQuery.trim() ? (
            <>
              <p className="text-[13.5px] font-medium text-[var(--text-primary)]">
                没有匹配当前筛选条件的项目
              </p>
              <p className="text-[12px] text-[var(--text-muted)]">
                筛选关键词：{tab.filterQuery.trim()}
              </p>
              <button
                type="button"
                onClick={() => setFilter(paneId, "")}
                className="mt-1 flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border-subtle)] text-[12px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <XCircle className="w-3.5 h-3.5" />
                清除筛选
              </button>
            </>
          ) : (
            <>
              <p className="text-[13.5px] font-medium text-[var(--text-primary)]">此文件夹为空</p>
              <p className="text-[12px] text-[var(--text-muted)]">可新建文件夹或文件，或粘贴剪贴板内容</p>
              <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={handleNewFolder}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--accent)] text-white text-[12px] hover:bg-[var(--accent-hover)] transition-colors shadow-sm"
                >
                  <FolderPlus className="w-3.5 h-3.5" />
                  新建文件夹
                </button>
                <button
                  type="button"
                  onClick={handleNewFile}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] text-[12px] hover:bg-[var(--bg-hover)] transition-colors"
                >
                  <FilePlus2 className="w-3.5 h-3.5" />
                  新建文件
                </button>
                <button
                  type="button"
                  onClick={() => void pasteFromClipboard(paneId, tab.path)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] text-[12px] hover:bg-[var(--bg-hover)] transition-colors"
                >
                  <ClipboardPaste className="w-3.5 h-3.5" />
                  粘贴
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        <>
      {tab.navigationError && (
        <div
          className="flex items-center justify-between gap-2 px-3 py-1.5 bg-[var(--danger-soft)] border-b border-[var(--danger)]/25 text-[11.5px] text-[var(--text-primary)] shrink-0"
          role="status"
          data-nav-error-banner="true"
        >
          <div className="flex items-center gap-1.5 min-w-0 flex-1" title={`${tab.navigationError.targetPath}\n${tab.navigationError.message}`}>
            <AlertTriangle className="w-3.5 h-3.5 text-[var(--danger)] shrink-0" />
            <span className="truncate text-[var(--danger)]">打开目标文件夹失败：</span>
            <span className="truncate font-medium">{tab.navigationError.targetPath}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-retry-target="true"
              onClick={() => void retryNavigationTarget(paneId, tab.id)}
              className="px-2 py-0.5 rounded bg-[var(--accent)] text-white text-[11px] hover:bg-[var(--accent-hover)]"
            >
              重试目标
            </button>
            <button
              type="button"
              aria-label="关闭提示"
              title="关闭提示"
              onClick={() => clearNavigationError(paneId, tab.id)}
              className="p-0.5 rounded hover:bg-black/10"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
      {viewMode === "list" ? (
        <DetailListView
          paneId={paneId}
          tabId={tab.id}
          dirPath={tab.path}
          entries={visibleEntries}
          sortField={tab.sortField}
          sortDir={tab.sortDir}
          filterQuery={tab.filterQuery}
          selectedNames={tab.selectedNames}
          focusIndex={tab.focusIndex}
          renamingName={tab.renamingName}
          pendingScrollToName={tab.pendingScrollToName}
          isActivePane={isActivePane}
          onEmptyContextMenu={handleEmptyContextMenu}
        />
      ) : (
        <ThumbnailGridView
          paneId={paneId}
          tabId={tab.id}
          dirPath={tab.path}
          entries={visibleEntries}
          filterQuery={tab.filterQuery}
          selectedNames={tab.selectedNames}
          focusIndex={tab.focusIndex}
          renamingName={tab.renamingName}
          pendingScrollToName={tab.pendingScrollToName}
          isActivePane={isActivePane}
          onEmptyContextMenu={handleEmptyContextMenu}
        />
      )}
        </>
      )}

      {/* Zoom HUD pill (bottom-right, auto fade-out in 1.2s) */}
      {isActivePane && zoomHud && (
        <div
          key={zoomHud.key}
          data-zoom-hud="true"
          className="plume-zoom-hud pointer-events-none absolute bottom-4 right-4 z-30 px-3.5 py-1.5 rounded-full bg-slate-900/85 text-white text-[12px] font-medium shadow-lg backdrop-blur-sm flex items-center gap-2.5"
        >
          <span>{zoomHud.label}</span>
          <span className="h-3 w-px bg-white/25" aria-hidden="true" />
          <span className="text-[10.5px] text-white/70 font-normal">Ctrl+滚轮</span>
        </div>
      )}
    </section>
  );
};
