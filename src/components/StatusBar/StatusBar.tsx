import React, { useMemo } from "react";
import { ArrowDownUp, LayoutGrid, List, RotateCcw } from "lucide-react";
import { getVisibleEntries, usePaneStore } from "../../stores/usePaneStore";
import { useTransferStore } from "../../stores/useTransferStore";
import { useUiStore } from "../../stores/useUiStore";
import { formatBytes, isThisPcPath } from "../../utils/path";
import { DENSITY_LABEL, LIST_DENSITIES } from "../../utils/zoom";

export const StatusBar: React.FC = () => {
  const activeTab = usePaneStore((s) => {
    const pane = s[s.activePaneId];
    return pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0];
  });

  const tasks = useTransferStore((s) => s.tasks);
  const togglePanel = useTransferStore((s) => s.togglePanel);

  const viewMode = useUiStore((s) => s.viewMode);
  const setViewMode = useUiStore((s) => s.setViewMode);
  const thumbnailSize = useUiStore((s) => s.thumbnailSize);
  const setThumbnailSize = useUiStore((s) => s.setThumbnailSize);
  const listDensity = useUiStore((s) => s.listDensity);
  const setListDensity = useUiStore((s) => s.setListDensity);
  const resetZoom = useUiStore((s) => s.resetZoom);

  const isThisPc = isThisPcPath(activeTab.path);

  const visible = useMemo(() => getVisibleEntries(activeTab), [
    activeTab.entries,
    activeTab.filterQuery,
  ]);

  const { selectedCount, selectedBytes } = useMemo(() => {
    let count = 0;
    let bytes = 0;
    for (const entry of visible) {
      if (activeTab.selectedNames.has(entry.name)) {
        count++;
        if (!entry.isDir) bytes += entry.size;
      }
    }
    return { selectedCount: count, selectedBytes: bytes };
  }, [visible, activeTab.selectedNames]);

  const taskList = Object.values(tasks);
  const activeTransfers = taskList.filter(
    (t) =>
      t.status === "running" ||
      t.status === "queued" ||
      t.status === "paused" ||
      t.status === "conflict"
  );

  const densityIdx = Math.max(0, LIST_DENSITIES.indexOf(listDensity));

  return (
    <footer className="flex items-center justify-between gap-2 max-w-full overflow-hidden h-[26px] px-2.5 bg-[var(--bg-toolbar)] border-t border-[var(--border-subtle)] text-[11.5px] text-[var(--text-secondary)] select-none shrink-0">
      <div className="flex items-center gap-3 min-w-0 overflow-hidden whitespace-nowrap" data-status-left="true">
        {isThisPc ? (
          <span className="text-[var(--text-secondary)]">此电脑 · 磁盘与常用位置概览</span>
        ) : activeTab.error ? (
          <span className="text-[var(--danger)]">目录不可用</span>
        ) : (
          <span>{activeTab.entries.length} 个项目</span>
        )}
        {!isThisPc && !activeTab.error && activeTab.filterQuery.trim() && (
          <span className="text-[var(--accent)]">
            筛选后 {visible.length} 项
          </span>
        )}
        {selectedCount > 0 && (
          <span className="text-[var(--text-primary)]">
            已选择 {selectedCount} 项
            {selectedBytes > 0 ? ` (${formatBytes(selectedBytes)})` : ""}
          </span>
        )}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {!isThisPc && activeTab.elapsedMs > 0 && (
          <span className="text-[var(--text-muted)]">
            加载 {activeTab.elapsedMs} ms
          </span>
        )}
        {taskList.length > 0 && (
          <button
            type="button"
            onClick={togglePanel}
            className={`flex items-center gap-1 px-1.5 py-0.5 rounded transition-colors ${
              activeTransfers.length > 0
                ? "bg-[var(--accent-soft)] text-[var(--accent)] font-medium"
                : "hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
            }`}
          >
            <ArrowDownUp className="w-3 h-3" />
            <span>
              {activeTransfers.length > 0
                ? `传输中 (${activeTransfers.length})`
                : `传输记录 (${taskList.length})`}
            </span>
          </button>
        )}

        {/* View switcher + zoom slider (hidden on This PC overview where list/grid modes do not apply) */}
        {!isThisPc && (
        <div className="flex items-center gap-1 pl-2 border-l border-[var(--border-subtle)]">
          <div className="flex items-center rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-[1px]">
            <button
              type="button"
              title="列表视图"
              onClick={() => setViewMode("list")}
              className={`p-0.5 rounded transition-colors ${
                viewMode === "list"
                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <List className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              title="缩略图视图"
              onClick={() => setViewMode("grid")}
              className={`p-0.5 rounded transition-colors ${
                viewMode === "grid"
                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <LayoutGrid className="w-3.5 h-3.5" />
            </button>
          </div>

          {viewMode === "grid" ? (
            <>
              <input
                type="range"
                min={72}
                max={280}
                step={4}
                value={thumbnailSize}
                title={`缩略图大小: ${thumbnailSize}px（Ctrl+滚轮同步）`}
                onChange={(e) => setThumbnailSize(Number(e.target.value))}
                className="w-[72px] accent-[var(--accent)] cursor-pointer"
              />
              <span className="w-[34px] text-right tabular-nums text-[10.5px] text-[var(--text-muted)]">
                {thumbnailSize}px
              </span>
            </>
          ) : (
            <>
              <input
                type="range"
                min={0}
                max={2}
                step={1}
                value={densityIdx}
                title={`列表行距: ${DENSITY_LABEL[listDensity]}（Ctrl+滚轮同步）`}
                onChange={(e) =>
                  setListDensity(LIST_DENSITIES[Number(e.target.value)] ?? "comfortable")
                }
                className="w-[60px] accent-[var(--accent)] cursor-pointer"
              />
              <span className="w-[26px] text-right text-[10.5px] text-[var(--text-muted)]">
                {DENSITY_LABEL[listDensity]}
              </span>
            </>
          )}

          <button
            type="button"
            title="重置缩放 (Ctrl+0)"
            onClick={resetZoom}
            className="p-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <RotateCcw className="w-3 h-3" />
          </button>
        </div>
        )}
      </div>
    </footer>
  );
};
