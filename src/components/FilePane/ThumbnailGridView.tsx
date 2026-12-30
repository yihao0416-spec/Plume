import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import type { FileEntry, PaneId } from "../../types/fs";
import { startPointerFileDrag } from "../../utils/dragDrop";
import { openEntryAction } from "../../utils/fileActions";
import {
  computeGridMetrics,
  gridTileMaxWidth,
  quantizeThumbSize,
} from "../../utils/thumbPlan";
import {
  computeMarqueeIndices,
  computeMarqueeRect,
  gridColumnState,
} from "../../utils/gridNav";
import {
  getDisplayName,
  iconUrlSized,
  joinPath,
  thumbUrl,
} from "../../utils/path";
import { HighlightText } from "./HighlightText";
import { InlineRenameInput } from "./InlineRenameInput";

/** Pick HD icon tier for fallback rendering (never blurry 32px stretched to 200px). */
export function hdIconSizeForGrid(thumbnailSize: number): number {
  if (thumbnailSize <= 80) return 64;
  if (thumbnailSize <= 160) return 128;
  return 256;
}

interface ThumbnailCardProps {
  entry: FileEntry;
  index: number;
  dirPath: string;
  thumbnailSize: number;
  previewHeight: number;
  thumbTier: number;
  thumbEpoch?: number;
  iconSize: number;
  isActivePane: boolean;
  isSelected: boolean;
  isCut: boolean;
  isRenaming: boolean;
  isDropOver: boolean;
  showExtensions: boolean;
  filterQuery: string;
  onCardClick: (e: React.MouseEvent, index: number) => void;
  onCardDoubleClick: (entry: FileEntry) => void;
  onCardContextMenu: (
    e: React.MouseEvent,
    index: number,
    entry: FileEntry
  ) => void;
  onCommitRename: (oldName: string, newName: string) => void;
  onCancelRename: () => void;
  onCardMouseDown: (e: React.MouseEvent, entry: FileEntry) => void;
}

/**
 * Thumb load stage per item:
 *  - "thumb": try `thumb://` (works for folders, images, videos and any Shell preview handler)
 *  - "hdIcon": thumb failed -> render crisp `SHIL_JUMBO` HD icon (`icon://`)
 *  - "tinyIcon": ultra-safe fallback 32px icon if HD icon also fails
 */
type ThumbStage = "thumb" | "hdIcon" | "tinyIcon";

const ThumbnailCard = React.memo<ThumbnailCardProps>(
  ({
    entry,
    index,
    dirPath,
    thumbnailSize,
    previewHeight,
    thumbTier,
    thumbEpoch,
    iconSize,
    isActivePane,
    isSelected,
    isCut,
    isRenaming,
    isDropOver,
    showExtensions,
    filterQuery,
    onCardClick,
    onCardDoubleClick,
    onCardContextMenu,
    onCommitRename,
    onCancelRename,
    onCardMouseDown,
  }) => {
    const fullPath = joinPath(dirPath, entry.name);
    const [stage, setStage] = useState<ThumbStage>("thumb");
    const [thumbLoaded, setThumbLoaded] = useState(false);
    const mainImgRef = useRef<HTMLImageElement | null>(null);

    // Reset ONLY when path or quantized tier changes (NOT every 16px wheel step).
    useEffect(() => {
      setStage("thumb");
      setThumbLoaded(false);
    }, [fullPath, thumbTier, thumbEpoch]);

    const imgSrc =
      stage === "thumb"
        ? thumbUrl(fullPath, thumbTier, thumbEpoch)
        : stage === "hdIcon"
          ? iconUrlSized(entry, iconSize, dirPath)
          : iconUrlSized(entry, 32, dirPath);

    // Cached images can finish loading before React attaches onLoad: verify via ref on mount/src change.
    useEffect(() => {
      const el = mainImgRef.current;
      if (el && el.complete && el.naturalWidth > 0) {
        setThumbLoaded(true);
      }
    }, [imgSrc]);

    const displayName = getDisplayName(entry, showExtensions);

    // Explorer p2 style: soft rounded fill on hover/selection, NO heavy outer borders.
    const tileStateCls = isDropOver
      ? "bg-[var(--bg-drop)] ring-2 ring-inset ring-[var(--accent)]"
      : isSelected
        ? isActivePane
          ? "bg-[var(--bg-selected)] hover:bg-[var(--bg-selected-hover)]"
          : "bg-[var(--bg-selected-inactive)] hover:bg-[var(--bg-hover)]"
        : "bg-transparent hover:bg-[var(--bg-hover)]";

    const fallbackDisplaySize = Math.max(
      32,
      Math.min(iconSize, Math.round(previewHeight * (stage === "thumb" ? 0.85 : 0.98)))
    );

    return (
      <div
        role="gridcell"
        data-grid-index={index}
        data-drop-dir={entry.isDir ? fullPath : undefined}
        aria-selected={isSelected}
        draggable={false}
        onMouseDown={(e) => onCardMouseDown(e, entry)}
        onClick={(e) => onCardClick(e, index)}
        onDoubleClick={() => {
          if (!isRenaming) onCardDoubleClick(entry);
        }}
        onContextMenu={(e) => onCardContextMenu(e, index, entry)}
        title={`${entry.name}\n${fullPath}`}
        style={{ maxWidth: `${gridTileMaxWidth(thumbnailSize)}px` }}
        data-grid-tile="true"
        className={`w-full justify-self-center flex flex-col items-center justify-start px-1.5 pt-1.5 pb-1 rounded-md cursor-default select-none transition-colors duration-100 ${tileStateCls} ${
          isCut ? "opacity-50" : entry.isHidden ? "opacity-75" : ""
        }`}
      >
        <div
          style={{ width: "100%", height: previewHeight }}
          className="relative flex items-center justify-center shrink-0 overflow-visible"
        >
          {/* Crisp placeholder while thumb:// is decoding; UNMOUNTED immediately after load. */}
          {stage === "thumb" && !thumbLoaded && (
            <img
              src={iconUrlSized(entry, iconSize, dirPath)}
              alt=""
              draggable={false}
              aria-hidden="true"
              style={{
                position: "absolute",
                width: fallbackDisplaySize,
                height: fallbackDisplaySize,
              }}
              className="object-contain pointer-events-none plume-grid-thumb opacity-90"
            />
          )}
          <img
            ref={mainImgRef}
            src={imgSrc}
            alt=""
            decoding="async"
            draggable={false}
            onLoad={() => {
              setThumbLoaded(true);
            }}
            onError={() => {
              if (stage === "thumb") {
                setThumbLoaded(false);
                setStage("hdIcon");
              } else if (stage === "hdIcon") {
                setThumbLoaded(false);
                setStage("tinyIcon");
              }
            }}
            style={
              stage === "thumb"
                ? {
                    position: "absolute",
                    maxWidth: "100%",
                    maxHeight: "100%",
                    width: "auto",
                    height: "100%",
                    opacity: thumbLoaded ? 1 : 0,
                    transition: "opacity 120ms ease-out",
                    visibility: thumbLoaded ? "visible" : "hidden",
                  }
                : {
                    width: fallbackDisplaySize,
                    height: fallbackDisplaySize,
                  }
            }
            className="object-contain relative z-[1] plume-grid-thumb pointer-events-none"
          />
        </div>
        <div className="mt-1.5 w-full h-[34px] text-center px-0.5 flex flex-col justify-start overflow-hidden">
          {isRenaming ? (
            <InlineRenameInput
              initialName={entry.name}
              isDir={entry.isDir}
              onCommit={(next) => onCommitRename(entry.name, next)}
              onCancel={onCancelRename}
              className="w-full h-[22px] px-1 text-center rounded bg-[var(--bg-input)] border border-[var(--accent)] text-[12px] text-[var(--text-primary)] outline-none"
            />
          ) : (
            <HighlightText
              text={displayName}
              query={filterQuery}
              className={`block w-full text-[12px] leading-[17px] line-clamp-2 break-words ${
                entry.isDir
                  ? "text-[var(--text-primary)] font-medium"
                  : "text-[var(--text-primary)]"
              }`}
            />
          )}
        </div>
      </div>
    );
  }
);

ThumbnailCard.displayName = "ThumbnailCard";

interface ThumbnailGridViewProps {
  paneId: PaneId;
  tabId: string;
  dirPath: string;
  entries: FileEntry[];
  filterQuery: string;
  selectedNames: Set<string>;
  focusIndex: number;
  renamingName: string | null;
  pendingScrollToName: string | null;
  isActivePane: boolean;
  onEmptyContextMenu: (e: React.MouseEvent) => void;
}

export const ThumbnailGridView: React.FC<ThumbnailGridViewProps> = ({
  paneId,
  tabId,
  dirPath,
  entries,
  filterQuery,
  selectedNames,
  focusIndex,
  renamingName,
  pendingScrollToName,
  isActivePane,
  onEmptyContextMenu,
}) => {
  const thumbnailSize = useUiStore((s) => s.thumbnailSize);
  const showExtensions = useUiStore((s) => s.showExtensions);
  const cutPaths = useUiStore((s) => s.cutPaths);
  const openContextMenu = useUiStore((s) => s.openContextMenu);
  const dragOverDir = useUiStore((s) => s.internalDrag?.overDir ?? null);

  const selectSingle = usePaneStore((s) => s.selectSingle);
  const toggleSelect = usePaneStore((s) => s.toggleSelect);
  const selectRange = usePaneStore((s) => s.selectRange);
  const clearSelection = usePaneStore((s) => s.clearSelection);
  const setSelectionByNames = usePaneStore((s) => s.setSelectionByNames);
  const commitRename = usePaneStore((s) => s.commitRename);
  const cancelRename = usePaneStore((s) => s.cancelRename);
  const clearPendingScroll = usePaneStore((s) => s.clearPendingScroll);

  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const justMarqueedRef = useRef(false);
  const [containerWidth, setContainerWidth] = useState(800);
  const [marquee, setMarquee] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver((obsEntries) => {
      const w = obsEntries[0]?.contentRect.width;
      if (w && w > 0) setContainerWidth(w);
    });
    ro.observe(el);
    setContainerWidth(el.clientWidth || 800);
    return () => ro.disconnect();
  }, []);

  const metrics = useMemo(
    () => computeGridMetrics(thumbnailSize, containerWidth),
    [thumbnailSize, containerWidth]
  );
  const { columns, rowHeight, gap, padding, previewHeight } = metrics;
  const rowPitch = rowHeight + gap;

  // Expose current column count for global 2D keyboard navigation.
  useEffect(() => {
    gridColumnState[paneId] = columns;
  }, [columns, paneId]);

  const thumbTier = quantizeThumbSize(thumbnailSize);
  const thumbEpoch = useUiStore((s) => s.thumbEpoch);
  const iconSize = hdIconSizeForGrid(thumbnailSize);
  const rowCount = Math.ceil(entries.length / columns);

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowPitch,
    overscan: 5,
  });

  useEffect(() => {
    virtualizer.measure();
  }, [rowPitch, columns, virtualizer]);

  const isMarqueeActiveRef = useRef(false);
  const suppressPointerScrollRef = useRef(false);
  const lastScrolledFocusRef = useRef(focusIndex);

  useEffect(() => {
    if (isMarqueeActiveRef.current) {
      lastScrolledFocusRef.current = focusIndex;
      return;
    }
    if (focusIndex === lastScrolledFocusRef.current) return;
    lastScrolledFocusRef.current = focusIndex;
    // Mouse click / marquee selection never scrolls the viewport (Explorer parity).
    if (suppressPointerScrollRef.current) {
      suppressPointerScrollRef.current = false;
      return;
    }
    if (focusIndex >= 0 && focusIndex < entries.length) {
      const sc = scrollRef.current;
      if (sc) {
        // Scroll ONLY if the target row is outside (or partially outside) the visible content area.
        const rowIdx = Math.floor(focusIndex / columns);
        const topInContent = padding + rowIdx * rowPitch;
        const bottomInContent = topInContent + rowHeight;
        const viewTop = sc.scrollTop;
        const viewBottom = sc.scrollTop + sc.clientHeight;
        if (topInContent >= viewTop && bottomInContent <= viewBottom) {
          return; // Already fully visible: do not touch scroll position.
        }
        const targetScroll =
          topInContent < viewTop
            ? Math.max(0, topInContent - padding)
            : bottomInContent - sc.clientHeight + padding;
        sc.scrollTo({ top: targetScroll, behavior: "auto" });
      }
    }
  }, [focusIndex, entries.length, columns, rowPitch, rowHeight, padding, virtualizer]);

  useEffect(() => {
    if (!pendingScrollToName) return;
    const idx = entries.findIndex(
      (e) => e.name.toLowerCase() === pendingScrollToName.toLowerCase()
    );
    if (idx !== -1) {
      virtualizer.scrollToIndex(Math.floor(idx / columns), {
        align: "center",
      });
      clearPendingScroll(paneId, tabId);
    }
  }, [
    pendingScrollToName,
    entries,
    columns,
    virtualizer,
    paneId,
    tabId,
    clearPendingScroll,
  ]);

  const handleCardClick = useCallback(
    (e: React.MouseEvent, index: number) => {
      e.stopPropagation();
      suppressPointerScrollRef.current = true;
      window.setTimeout(() => { suppressPointerScrollRef.current = false; }, 0);
      if (justMarqueedRef.current) return;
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

  const handleCardDoubleClick = useCallback(
    (entry: FileEntry) => {
      void openEntryAction(paneId, entry);
    },
    [paneId]
  );

  const handleCardContextMenu = useCallback(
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

  const handleCardMouseDown = useCallback(
    (e: React.MouseEvent, entry: FileEntry) => {
      if (e.button !== 0 || renamingName === entry.name) return;
      suppressPointerScrollRef.current = true;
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

  // Marquee selection on empty canvas / background drag (2D grid accurate).
  const handleContainerMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const el = scrollRef.current;
    const canvas = canvasRef.current;
    if (!el || !canvas) return;
    const target = e.target as HTMLElement;
    if (target.closest("[role='gridcell']")) return;
    if (target.closest("input, button, textarea")) return;
    if (renamingName) return;

    const rect = el.getBoundingClientRect();
    if (e.clientX - rect.left > el.clientWidth) return;

    isMarqueeActiveRef.current = true;
    suppressPointerScrollRef.current = true;
    justMarqueedRef.current = false;
    usePaneStore.getState().setActivePane(paneId);

    const preserveNames =
      e.ctrlKey || e.metaKey || e.shiftKey
        ? new Set(usePaneStore.getState().getActiveTab(paneId).selectedNames)
        : new Set<string>();
    const preservedFocus = usePaneStore.getState().getActiveTab(paneId).focusIndex;

    // Canvas-content coordinates at mousedown: `client - canvasRect` already includes scroll offset,
    // so `startX/startY` are fixed content points even if the container scrolls during the drag.
    const cRectAtStart = canvas.getBoundingClientRect();
    const startX = e.clientX - cRectAtStart.left;
    const startY = e.clientY - cRectAtStart.top;
    let lastClientX = e.clientX;
    let lastClientY = e.clientY;
    const canvasWidth = canvas.clientWidth;

    const updateMarqueeAt = (clientX: number, clientY: number) => {
      // ALWAYS re-read canvas rect: never use a stale rect captured before scrolling.
      const cRect = canvas.getBoundingClientRect();
      const curX = clientX - cRect.left;
      const curY = clientY - cRect.top;
      const { x, y, w, h } = computeMarqueeRect(startX, startY, curX, curY);
      if (w < 5 && h < 5) return;

      justMarqueedRef.current = true;
      setMarquee({ x, y, w, h });

      const trackWidth = Math.max(
        1,
        (canvasWidth - padding * 2 - (columns - 1) * gap) / columns
      );
      const colPitch = trackWidth + gap;
      const verticalPitch = rowHeight + gap;

      const hitIdx = computeMarqueeIndices({
        rectX: x,
        rectY: y,
        rectW: w,
        rectH: h,
        totalItems: entries.length,
        columns,
        rowPitch: verticalPitch,
        firstColX: padding,
        colPitch,
        itemWidth: trackWidth,
        itemHeight: rowHeight,
        topOffset: padding,
        // Match ThumbnailCard's centered `maxWidth` so empty column gaps never select tiles.
        tileMaxWidth: gridTileMaxWidth(thumbnailSize),
      }).filter((idx) => {
        // Mounted tiles are checked against their real DOM bounding rect in the SAME
        // fresh canvas coordinate space so scrolling never shifts hit-testing.
        const tileEl = canvas.querySelector<HTMLElement>(`[data-grid-index="${idx}"]`);
        if (!tileEl) return true;
        const tr = tileEl.getBoundingClientRect();
        const tileLeft = tr.left - cRect.left;
        const tileRight = tileLeft + tr.width;
        const tileTop = tr.top - cRect.top;
        const tileBottom = tileTop + tr.height;
        return tileRight > x && tileLeft < x + w && tileBottom > y && tileTop < y + h;
      });

      const next = new Set(preserveNames);
      for (const i of hitIdx) {
        if (entries[i]) next.add(entries[i].name);
      }
      const nextFocus = preservedFocus >= 0 && next.has(entries[preservedFocus]?.name ?? "")
        ? preservedFocus
        : (hitIdx.length > 0 ? hitIdx[0] : preservedFocus);
      setSelectionByNames(paneId, next, nextFocus, tabId);
    };

    const onMove = (ev: MouseEvent) => {
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      updateMarqueeAt(ev.clientX, ev.clientY);
    };

    // Re-compute selection & marquee position immediately when scrolling while mouse is held down.
    const onScroll = () => {
      updateMarqueeAt(lastClientX, lastClientY);
    };

    const onUp = () => {
      setMarquee(null);
      isMarqueeActiveRef.current = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      el.removeEventListener("scroll", onScroll);
      if (justMarqueedRef.current) {
        window.setTimeout(() => {
          justMarqueedRef.current = false;
        }, 0);
      }
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    el.addEventListener("scroll", onScroll, { passive: true });
  };

  return (
    <div
      ref={scrollRef}
      onMouseDown={handleContainerMouseDown}
      onClick={(e) => {
        const target = e.target as HTMLElement;
        if (!target.closest("[role='gridcell']") && !target.closest("button, input")) {
          if (justMarqueedRef.current) return;
          usePaneStore.getState().setActivePane(paneId);
          if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
            clearSelection(paneId);
          }
        }
      }}
      onContextMenu={(e) => {
        const target = e.target as HTMLElement;
        if (!target.closest("[role='gridcell']")) {
          onEmptyContextMenu(e);
        }
      }}
      data-grid-scroll="true"
      className="relative flex-1 overflow-auto"
    >
      <div
        ref={canvasRef}
        style={{
          height: `${virtualizer.getTotalSize() + padding * 2}px`,
          position: "relative",
          width: "100%",
        }}
      >
        {virtualizer.getVirtualItems().map((vRow) => {
          const startIdx = vRow.index * columns;
          const rowItems = entries.slice(startIdx, startIdx + columns);
          return (
            <div
              key={vRow.index}
              style={{
                position: "absolute",
                top: 0,
                left: `${padding}px`,
                right: `${padding}px`,
                transform: `translateY(${padding + vRow.start}px)`,
                display: "grid",
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                columnGap: `${gap}px`,
                height: `${rowHeight}px`,
              }}
            >
              {rowItems.map((entry, offset) => {
                const index = startIdx + offset;
                const fullPathLower = joinPath(dirPath, entry.name).toLowerCase();
                return (
                  <ThumbnailCard
                    key={entry.name}
                    entry={entry}
                    index={index}
                    dirPath={dirPath}
                    thumbnailSize={thumbnailSize}
                    previewHeight={previewHeight}
                    thumbTier={thumbTier}
                    thumbEpoch={thumbEpoch}
                    iconSize={iconSize}
                    isActivePane={isActivePane}
                    isSelected={selectedNames.has(entry.name)}
                    isCut={cutPaths.has(fullPathLower)}
                    isRenaming={renamingName === entry.name}
                    isDropOver={
                      dragOverDir !== null &&
                      joinPath(dirPath, entry.name).toLowerCase() ===
                        dragOverDir.toLowerCase()
                    }
                    showExtensions={showExtensions}
                    filterQuery={filterQuery}
                    onCardClick={handleCardClick}
                    onCardDoubleClick={handleCardDoubleClick}
                    onCardContextMenu={handleCardContextMenu}
                    onCommitRename={handleCommitRename}
                    onCancelRename={handleCancelRename}
                    onCardMouseDown={handleCardMouseDown}
                  />
                );
              })}
            </div>
          );
        })}

        {marquee && (
          <div
            className="plume-marquee pointer-events-none absolute z-20"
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
  );
};
