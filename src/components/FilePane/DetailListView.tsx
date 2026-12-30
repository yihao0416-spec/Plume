import React, { useCallback, useEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, Link2 } from "lucide-react";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import type {
  ColumnWidths,
  FileEntry,
  PaneId,
  SortDir,
  SortField,
} from "../../types/fs";
import { openEntryAction } from "../../utils/fileActions";
import { startPointerFileDrag } from "../../utils/dragDrop";
import {
  formatBytes,
  formatDate,
  getDisplayName,
  getFileTypeLabel,
  iconUrl,
  joinPath,
} from "../../utils/path";
import { getRowHeight } from "../../utils/zoom";
import { resolveDetailColumns, type ResolvedDetailColumns } from "../../utils/columnLayout";
import { HighlightText } from "./HighlightText";
import { InlineRenameInput } from "./InlineRenameInput";

interface FileRowProps {
  entry: FileEntry;
  index: number;
  top: number;
  rowHeight: number;
  paneId: PaneId;
  dirPath: string;
  isActivePane: boolean;
  isSelected: boolean;
  isFocused: boolean;
  isCut: boolean;
  isRenaming: boolean;
  isDropOver: boolean;
  showExtensions: boolean;
  filterQuery: string;
  cols: ResolvedDetailColumns;
  onRowClick: (e: React.MouseEvent, index: number) => void;
  onRowDoubleClick: (entry: FileEntry) => void;
  onRowContextMenu: (e: React.MouseEvent, index: number, entry: FileEntry) => void;
  onCommitRename: (oldName: string, newName: string) => void;
  onCancelRename: () => void;
  onRowMouseDown: (e: React.MouseEvent, entry: FileEntry) => void;
}

const FileRow = React.memo<FileRowProps>(
  ({
    entry,
    index,
    top,
    rowHeight,
    dirPath,
    isActivePane,
    isSelected,
    isFocused,
    isCut,
    isRenaming,
    isDropOver,
    showExtensions,
    filterQuery,
    cols,
    onRowClick,
    onRowDoubleClick,
    onRowContextMenu,
    onCommitRename,
    onCancelRename,
    onRowMouseDown,
  }) => {
    const displayName = getDisplayName(entry, showExtensions);
    const typeLabel = getFileTypeLabel(entry);

    const rowBg = isDropOver
      ? "bg-[var(--bg-drop)] ring-1 ring-inset ring-[var(--accent)]"
      : isSelected
        ? isActivePane
          ? "bg-[var(--bg-selected)] hover:bg-[var(--bg-selected-hover)]"
          : "bg-[var(--bg-selected-inactive)]"
        : "hover:bg-[var(--bg-hover)]";

    return (
      <div
        role="row"
        data-drop-dir={entry.isDir ? joinPath(dirPath, entry.name) : undefined}
        aria-selected={isSelected}
        draggable={false}
        onMouseDown={(e) => onRowMouseDown(e, entry)}
        onClick={(e) => onRowClick(e, index)}
        onDoubleClick={() => {
          if (!isRenaming) onRowDoubleClick(entry);
        }}
        onContextMenu={(e) => onRowContextMenu(e, index, entry)}
        style={{
          transform: `translateY(${top}px)`,
          height: rowHeight,
          width: `${cols.totalWidth}px`,
        }}
        className={`absolute top-0 flex items-center cursor-default rounded-[6px] transition-colors ${rowBg} ${
          isFocused && isActivePane
            ? "ring-1 ring-inset ring-[var(--accent)]/70"
            : ""
        } ${isCut ? "opacity-50" : ""}`}
      >
        {/* Name column */}
        <div
          style={{ width: cols.name }}
          className="flex items-center gap-2 pl-2 pr-2 min-w-0 shrink-0"
        >
          <div className="relative w-4 h-4 shrink-0 flex items-center justify-center">
            <img
              src={iconUrl(entry, dirPath)}
              alt=""
              width={16}
              height={16}
              draggable={false}
              className="w-4 h-4 object-contain"
            />
            {entry.isSymlink && (
              <Link2 className="w-2.5 h-2.5 absolute -bottom-0.5 -right-0.5 text-[var(--accent)] bg-[var(--bg-surface)] rounded-full" />
            )}
          </div>
          {isRenaming ? (
            <InlineRenameInput
              initialName={entry.name}
              isDir={entry.isDir}
              onCommit={(next) => onCommitRename(entry.name, next)}
              onCancel={onCancelRename}
            />
          ) : (
            <HighlightText
              text={displayName}
              query={filterQuery}
              className={`truncate text-[12.5px] ${
                entry.isHidden
                  ? "text-[var(--text-secondary)] opacity-80"
                  : entry.isDir
                    ? "text-[var(--text-primary)] font-medium"
                    : "text-[var(--text-primary)]"
              }`}
            />
          )}
        </div>

        {/* Modified column */}
        {cols.showModified && (
          <div
            style={{ width: cols.modified }}
            className="px-2 truncate text-[12px] text-[var(--text-secondary)] shrink-0 tabular-nums"
          >
            {formatDate(entry.modifiedMs)}
          </div>
        )}

        {/* Type column */}
        {cols.showType && (
          <div
            style={{ width: cols.type }}
            className="px-2 truncate text-[12px] text-[var(--text-secondary)] shrink-0"
          >
            {typeLabel}
          </div>
        )}

        {/* Size column */}
        {cols.showSize && (
          <div
            style={{ width: cols.size }}
            className="pl-2 pr-2 truncate text-[12px] text-[var(--text-secondary)] text-right shrink-0 tabular-nums"
          >
            {entry.isDir ? "" : formatBytes(entry.size)}
          </div>
        )}
      </div>
    );
  }
);

FileRow.displayName = "FileRow";

interface DetailListViewProps {
  paneId: PaneId;
  tabId: string;
  dirPath: string;
  entries: FileEntry[];
  sortField: SortField;
  sortDir: SortDir;
  filterQuery: string;
  selectedNames: Set<string>;
  focusIndex: number;
  renamingName: string | null;
  pendingScrollToName: string | null;
  isActivePane: boolean;
  onEmptyContextMenu: (e: React.MouseEvent) => void;
}

export const DetailListView: React.FC<DetailListViewProps> = ({
  paneId,
  tabId,
  dirPath,
  entries,
  sortField,
  sortDir,
  filterQuery,
  selectedNames,
  focusIndex,
  renamingName,
  pendingScrollToName,
  isActivePane,
  onEmptyContextMenu,
}) => {
  const colWidths = useUiStore((s) => s.columnWidths);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 800
  );
  const listDensity = useUiStore((s) => s.listDensity);
  const rowHeight = getRowHeight(listDensity);
  const setColumnWidth = useUiStore((s) => s.setColumnWidth);
  const showExtensions = useUiStore((s) => s.showExtensions);
  const cutPaths = useUiStore((s) => s.cutPaths);
  const openContextMenu = useUiStore((s) => s.openContextMenu);
  const dragOverDir = useUiStore((s) => s.internalDrag?.overDir ?? null);

  const setSort = usePaneStore((s) => s.setSort);
  const selectSingle = usePaneStore((s) => s.selectSingle);
  const toggleSelect = usePaneStore((s) => s.toggleSelect);
  const selectRange = usePaneStore((s) => s.selectRange);
  const clearSelection = usePaneStore((s) => s.clearSelection);
  const setSelectionByNames = usePaneStore((s) => s.setSelectionByNames);
  const commitRename = usePaneStore((s) => s.commitRename);
  const cancelRename = usePaneStore((s) => s.cancelRename);
  const clearPendingScroll = usePaneStore((s) => s.clearPendingScroll);

  const scrollRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 0) setViewportWidth(w);
    };
    update();
    const raf = requestAnimationFrame(update);
    const ro = new ResizeObserver(update);
    ro.observe(el);
    if (el.parentElement) ro.observe(el.parentElement);
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, []);
  const cols = resolveDetailColumns(viewportWidth, colWidths);
  const [marquee, setMarquee] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);

  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 15,
  });

  useEffect(() => {
    virtualizer.measure();
  }, [rowHeight, virtualizer]);

  // Scroll only for keyboard focus changes when the target row is not fully visible.
  const lastScrolledFocusRef = useRef(focusIndex);
  const isMarqueeActiveRef = useRef(false);
  const justClickedSuppressRef = useRef(false);
  const suppressListPointerScrollRef = useRef(false);
  useEffect(() => {
    if (isMarqueeActiveRef.current) {
      lastScrolledFocusRef.current = focusIndex;
      return;
    }
    if (focusIndex === lastScrolledFocusRef.current) return;
    lastScrolledFocusRef.current = focusIndex;
    if (suppressListPointerScrollRef.current) {
      suppressListPointerScrollRef.current = false;
      return;
    }
    const sc = scrollRef.current;
    if (focusIndex >= 0 && focusIndex < entries.length && sc) {
      const itemTop = focusIndex * rowHeight;
      const itemBottom = itemTop + rowHeight;
      const viewTop = sc.scrollTop;
      const viewBottom = sc.scrollTop + sc.clientHeight;
      if (itemTop >= viewTop && itemBottom <= viewBottom) return;
      const target = itemTop < viewTop ? itemTop : itemBottom - sc.clientHeight;
      sc.scrollTo({ top: Math.max(0, target), behavior: "auto" });
    }
  }, [focusIndex, entries.length, rowHeight, virtualizer]);

  // Scroll to highlighted item after SearchModal jump or GoUp
  useEffect(() => {
    if (!pendingScrollToName) return;
    const idx = entries.findIndex(
      (e) => e.name.toLowerCase() === pendingScrollToName.toLowerCase()
    );
    if (idx !== -1) {
      virtualizer.scrollToIndex(idx, { align: "center" });
      clearPendingScroll(paneId, tabId);
    }
  }, [pendingScrollToName, entries, virtualizer, paneId, tabId, clearPendingScroll]);

  const handleRowClick = useCallback(
    (e: React.MouseEvent, index: number) => {
      e.stopPropagation();
      suppressListPointerScrollRef.current = true;
      window.setTimeout(() => { suppressListPointerScrollRef.current = false; }, 0);
      if (e.shiftKey) {
        selectRange(paneId, index);
      } else if (e.ctrlKey || e.metaKey) {
        toggleSelect(paneId, index);
      } else {
        selectSingle(paneId, index);
      }
    },
    [paneId, selectRange, toggleSelect, selectSingle]
  );

  const handleRowDoubleClick = useCallback(
    (entry: FileEntry) => {
      void openEntryAction(paneId, entry);
    },
    [paneId]
  );

  const handleRowContextMenu = useCallback(
    (e: React.MouseEvent, index: number, entry: FileEntry) => {
      e.preventDefault();
      e.stopPropagation();
      const paneStore = usePaneStore.getState();
      const tab = paneStore.getActiveTab(paneId);
      let selNames = tab.selectedNames;
      if (!selNames.has(entry.name)) {
        paneStore.selectSingle(paneId, index);
        selNames = new Set([entry.name]);
      } else {
        paneStore.setActivePane(paneId);
      }
      const selectedEntries = entries.filter((it) => selNames.has(it.name));
      openContextMenu({
        x: e.clientX,
        y: e.clientY,
        paneId,
        targetDir: dirPath,
        targetEntry: entry,
        selectedEntries,
      });
    },
    [paneId, dirPath, entries, openContextMenu]
  );

  const handleCommitRename = useCallback(
    (oldName: string, newName: string) => {
      void commitRename(paneId, oldName, newName);
    },
    [paneId, commitRename]
  );

  const handleCancelRename = useCallback(() => {
    cancelRename(paneId);
  }, [paneId, cancelRename]);

  const handleRowMouseDown = useCallback(
    (e: React.MouseEvent, entry: FileEntry) => {
      if (e.button !== 0 || renamingName === entry.name) return;
      // Ignore mousedown inside inline rename inputs or buttons.
      const target = e.target as HTMLElement;
      if (target.closest("input, button, textarea")) return;

      const paneStore = usePaneStore.getState();
      const tab = paneStore.getActiveTab(paneId);
      const paths = tab.selectedNames.has(entry.name)
        ? entries
            .filter((it) => tab.selectedNames.has(it.name))
            .map((it) => joinPath(dirPath, it.name))
        : [joinPath(dirPath, entry.name)];

      startPointerFileDrag({
        sourcePaneId: paneId,
        paths,
        startX: e.clientX,
        startY: e.clientY,
      });
    },
    [paneId, dirPath, entries, renamingName]
  );

  // Column resize handler
  const startResize = (col: keyof ColumnWidths, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = colWidths[col];
    const onMove = (ev: MouseEvent) => {
      setColumnWidth(col, startWidth + (ev.clientX - startX));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // Marquee box selection on empty background drag
  const handleContainerMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const el = scrollRef.current;
    if (!el) return;
    const target = e.target as HTMLElement;
    if (target.closest("[role='row']")) return;
    if (target.closest("button, input, textarea")) return;
    if (renamingName) return;

    const rect = el.getBoundingClientRect();
    if (e.clientX - rect.left > el.clientWidth) return;

    isMarqueeActiveRef.current = true;
    suppressListPointerScrollRef.current = true;
    justClickedSuppressRef.current = true;
    usePaneStore.getState().setActivePane(paneId);

    const preserveNames =
      e.ctrlKey || e.metaKey || e.shiftKey
        ? new Set(usePaneStore.getState().getActiveTab(paneId).selectedNames)
        : new Set<string>();
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
      clearSelection(paneId);
    }

    const startX = e.clientX - rect.left + el.scrollLeft;
    const startY = e.clientY - rect.top + el.scrollTop;
    let lastClientX = e.clientX;
    let lastClientY = e.clientY;

    const updateListMarquee = (clientX: number, clientY: number) => {
      const freshRect = el.getBoundingClientRect();
      // Content-local coordinates: canvas child div moves with scroll, so include current scrollLeft/Top.
      const curX = clientX - freshRect.left + el.scrollLeft;
      const curY = clientY - freshRect.top + el.scrollTop;
      const x = Math.min(startX, curX);
      const y = Math.min(startY, curY);
      const w = Math.abs(curX - startX);
      const h = Math.abs(curY - startY);
      if (w < 4 && h < 4) return;
      setMarquee({ x, y, w, h });

      const firstRow = Math.max(0, Math.floor(y / rowHeight));
      const lastRow = Math.min(
        entries.length - 1,
        Math.floor(Math.max(0, y + h - 0.5) / rowHeight)
      );
      const next = new Set(preserveNames);
      for (let i = firstRow; i <= lastRow; i++) {
        if (entries[i]) next.add(entries[i].name);
      }
      setSelectionByNames(paneId, next, usePaneStore.getState().getActiveTab(paneId).focusIndex);
    };

    const onMove = (ev: MouseEvent) => {
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      updateListMarquee(ev.clientX, ev.clientY);
    };

    const onScroll = () => {
      updateListMarquee(lastClientX, lastClientY);
    };

    const onUp = () => {
      setMarquee(null);
      isMarqueeActiveRef.current = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      el.removeEventListener("scroll", onScroll);
      window.setTimeout(() => {
        justClickedSuppressRef.current = false;
      }, 0);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    el.addEventListener("scroll", onScroll, { passive: true });
  };

  const renderSortIcon = (field: SortField) => {
    if (sortField !== field) return null;
    return sortDir === "asc" ? (
      <ArrowUp className="w-3 h-3 text-[var(--accent)] shrink-0" />
    ) : (
      <ArrowDown className="w-3 h-3 text-[var(--accent)] shrink-0" />
    );
  };

  const headerColumns = (
    [
      { key: "name" as const, field: "name" as SortField, label: "名称", align: "left", visible: true, width: cols.name },
      { key: "modified" as const, field: "modified" as SortField, label: "修改日期", align: "left", visible: cols.showModified, width: cols.modified },
      { key: "type" as const, field: "extension" as SortField, label: "类型", align: "left", visible: cols.showType, width: cols.type },
      { key: "size" as const, field: "size" as SortField, label: "大小", align: "right", visible: cols.showSize, width: cols.size },
    ] as const
  ).filter((c) => c.visible);

  const virtualItems = virtualizer.getVirtualItems();

  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
      {/* Column Header (synced with horizontal scroll if user widens columns beyond viewport) */}
      <div
        ref={headerRef}
        style={{ width: `${cols.totalWidth}px` }}
        className="flex items-center h-[28px] bg-[var(--bg-toolbar)] border-b border-[var(--border-subtle)] text-[11.5px] font-medium text-[var(--text-secondary)] shrink-0 overflow-hidden select-none"
      >
        {headerColumns.map((col) => (
          <div
            key={col.key}
            style={{ width: col.width }}
            className="relative flex items-center h-full shrink-0 group"
          >
            <button
              type="button"
              onClick={() => void setSort(paneId, col.field)}
              className={`flex items-center gap-1 w-full h-full pl-2 pr-2 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors ${
                col.align === "right" ? "justify-end" : "justify-start"
              }`}
            >
              <span className="truncate">{col.label}</span>
              {renderSortIcon(col.field)}
            </button>
            <div
              onMouseDown={(e) => startResize(col.key, e)}
              className="absolute right-0 top-1 bottom-1 w-[5px] cursor-col-resize hover:bg-[var(--accent)]/60 rounded-full"
            />
          </div>
        ))}
      </div>

      {/* Virtualized Rows Container */}
      <div
        ref={scrollRef}
        data-detail-scroll="true"
        onMouseDown={handleContainerMouseDown}
        onClick={(e) => {
          const target = e.target as HTMLElement;
          if (target.closest("[role='row']") || target.closest("button, input")) return;
          if (justClickedSuppressRef.current) return;
          usePaneStore.getState().setActivePane(paneId);
          if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
            clearSelection(paneId);
          }
        }}
        onContextMenu={(e) => {
          const target = e.target as HTMLElement;
          if (!target.closest("[role='row']")) {
            onEmptyContextMenu(e);
          }
        }}
        onScroll={(e) => {
          if (headerRef.current) {
            headerRef.current.style.transform = `translateX(${-e.currentTarget.scrollLeft}px)`;
          }
        }}
        className="relative flex-1 overflow-auto"
      >
        <div
          style={{
            height: `${virtualizer.getTotalSize()}px`,
            width: `${cols.totalWidth}px`,
            position: "relative",
          }}
        >
          {virtualItems.map((vi) => {
            const entry = entries[vi.index];
            const fullPathLower = joinPath(dirPath, entry.name).toLowerCase();
            return (
              <FileRow
                key={entry.name}
                entry={entry}
                index={vi.index}
                top={vi.start}
                rowHeight={rowHeight}
                paneId={paneId}
                dirPath={dirPath}
                isActivePane={isActivePane}
                isSelected={selectedNames.has(entry.name)}
                isFocused={focusIndex === vi.index}
                isCut={cutPaths.has(fullPathLower)}
                isRenaming={renamingName === entry.name}
                isDropOver={dragOverDir !== null && joinPath(dirPath, entry.name).toLowerCase() === dragOverDir.toLowerCase()}
                showExtensions={showExtensions}
                filterQuery={filterQuery}
                cols={cols}
                onRowClick={handleRowClick}
                onRowDoubleClick={handleRowDoubleClick}
                onRowContextMenu={handleRowContextMenu}
                onCommitRename={handleCommitRename}
                onCancelRename={handleCancelRename}
                onRowMouseDown={handleRowMouseDown}
              />
            );
          })}

          {marquee && (
            <div
              className="plume-marquee absolute z-20"
              style={{
                left: marquee.x,
                top: marquee.y,
                width: marquee.w,
                height: marquee.h,
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
};
