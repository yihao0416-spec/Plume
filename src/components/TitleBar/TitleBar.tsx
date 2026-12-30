import React, { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Feather,
  Minus,
  Plus,
  Square,
  Copy,
  X,
} from "lucide-react";
import { usePaneStore, type TabState } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import type { PaneId } from "../../types/fs";

interface TabStripProps {
  paneId: PaneId;
  tabs: TabState[];
  activeTabId: string;
  isActivePane: boolean;
  compact?: boolean;
}

const TabStrip: React.FC<TabStripProps> = ({
  paneId,
  tabs,
  activeTabId,
  isActivePane,
  compact,
}) => {
  const setActiveTab = usePaneStore((s) => s.setActiveTab);
  const openTab = usePaneStore((s) => s.openTab);
  const closeTab = usePaneStore((s) => s.closeTab);
  const reorderTab = usePaneStore((s) => s.reorderTab);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const suppressClickRef = useRef(false);

  return (
    <div
      className={`flex items-center gap-0.5 min-w-0 h-full overflow-x-auto no-scrollbar ${
        compact ? "flex-1 px-1" : "flex-1 pr-2"
      }`}
    >
      {compact && (
        <span
          className={`text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded mr-0.5 shrink-0 ${
            isActivePane
              ? "bg-[var(--accent-soft)] text-[var(--accent)]"
              : "text-[var(--text-muted)]"
          }`}
        >
          {paneId === "left" ? "L" : "R"}
        </span>
      )}
      {tabs.map((tab, idx) => {
        const isActive = tab.id === activeTabId;
        return (
          <div
            key={tab.id}
            data-tab-id={tab.id}
            data-tab-pane={paneId}
            data-tab-index={idx}
            draggable={false}
            onMouseDown={(e) => {
              if (e.button !== 0) return;
              if ((e.target as HTMLElement).closest("button")) return;
              e.preventDefault();

              const startX = e.clientX;
              let dragging = false;

              const cleanup = () => {
                window.removeEventListener("mousemove", onMove, true);
                window.removeEventListener("mouseup", onUp, true);
                window.removeEventListener("keydown", onKey, true);
                setDragIndex(null);
                setOverIndex(null);
              };

              const onMove = (ev: MouseEvent) => {
                if ((ev.buttons & 1) === 0) {
                  cleanup();
                  return;
                }
                if (!dragging) {
                  if (Math.abs(ev.clientX - startX) < 5) return;
                  dragging = true;
                  suppressClickRef.current = true;
                }

                const latestTabs = usePaneStore.getState()[paneId].tabs;
                const curIdx = latestTabs.findIndex((tb) => tb.id === tab.id);
                if (curIdx < 0) {
                  cleanup();
                  return;
                }
                setDragIndex(curIdx);

                const el = document
                  .elementFromPoint(ev.clientX, ev.clientY)
                  ?.closest(`[data-tab-pane="${paneId}"]`);
                const targetIdxStr = el?.getAttribute("data-tab-index");
                if (targetIdxStr !== null && targetIdxStr !== undefined) {
                  const rawIdx = Number(targetIdxStr);
                  if (!Number.isNaN(rawIdx)) {
                    const rect = el!.getBoundingClientRect();
                    const afterHalf = ev.clientX > rect.left + rect.width / 2;
                    let dest = afterHalf ? rawIdx + 1 : rawIdx;
                    if (curIdx < dest) dest -= 1;
                    dest = Math.max(0, Math.min(latestTabs.length - 1, dest));
                    setOverIndex(dest);
                    if (dest !== curIdx) {
                      reorderTab(paneId, curIdx, dest);
                    }
                  }
                }
              };

              const onUp = () => {
                if (dragging) {
                  window.setTimeout(() => {
                    suppressClickRef.current = false;
                  }, 0);
                }
                cleanup();
              };

              const onKey = (ev: KeyboardEvent) => {
                if (ev.key === "Escape") {
                  suppressClickRef.current = false;
                  cleanup();
                }
              };

              window.addEventListener("mousemove", onMove, true);
              window.addEventListener("mouseup", onUp, true);
              window.addEventListener("keydown", onKey, true);
            }}
            onClick={() => {
              if (suppressClickRef.current) return;
              setActiveTab(paneId, tab.id);
            }}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                closeTab(paneId, tab.id);
              }
            }}
            title={tab.path}
            className={`group relative flex items-center gap-1.5 h-[27px] my-[4px] px-2.5 rounded-[7px] text-[12px] cursor-pointer transition-all duration-150 shrink-0 ${
              compact ? "max-w-[140px] min-w-[72px]" : "max-w-[200px] min-w-[96px]"
            } ${
              isActive
                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-medium shadow-sm border border-[var(--border-subtle)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] border border-transparent"
            } ${dragIndex !== null && overIndex === idx ? "ring-1 ring-[var(--accent)]" : ""} ${dragIndex === idx ? "opacity-75 scale-[0.98]" : ""}`}
          >
            {isActive && isActivePane && (
              <span className="absolute top-[-1px] left-3 right-3 h-[2px] rounded-full bg-[var(--accent)]" />
            )}
            <span className="truncate flex-1">{tab.title || tab.path}</span>
            {tabs.length > 1 && (
              <button
                type="button"
                aria-label="关闭标签页"
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(paneId, tab.id);
                }}
                className="p-0.5 rounded opacity-0 group-hover:opacity-100 hover:bg-[var(--bg-active)] text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-opacity"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        );
      })}
      <button
        type="button"
        title="新建标签页 (Ctrl+T)"
        onClick={() => openTab(paneId)}
        className="flex items-center justify-center w-6 h-6 mt-[3px] ml-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] shrink-0 transition-colors"
      >
        <Plus className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};

export const TitleBar: React.FC = () => {
  const dualPane = useUiStore((s) => s.dualPane);
  const activePaneId = usePaneStore((s) => s.activePaneId);
  const left = usePaneStore((s) => s.left);
  const right = usePaneStore((s) => s.right);
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let active = true;
    const syncMax = async () => {
      try {
        const win = getCurrentWindow();
        const isMax = await win.isMaximized();
        if (active) setMaximized(isMax);
      } catch {
        // ignore outside tauri
      }
    };
    void syncMax();
    const onResize = () => void syncMax();
    window.addEventListener("resize", onResize);
    return () => {
      active = false;
      window.removeEventListener("resize", onResize);
    };
  }, []);

  const handleMinimize = () => {
    try {
      void getCurrentWindow().minimize();
    } catch {
      // ignore
    }
  };

  const handleToggleMaximize = async () => {
    try {
      const win = getCurrentWindow();
      await win.toggleMaximize();
      setMaximized(await win.isMaximized());
    } catch {
      // ignore
    }
  };

  const handleClose = () => {
    try {
      void getCurrentWindow().close();
    } catch {
      // ignore
    }
  };

  return (
    <header className="flex items-center h-[34px] bg-[var(--bg-titlebar)] border-b border-[var(--border-subtle)] select-none shrink-0">
      {/* App brand + drag area */}
      <div
        data-tauri-drag-region="deep"
        className="flex items-center gap-1.5 pl-3 pr-2.5 h-full shrink-0"
      >
        <Feather className="w-3.5 h-3.5 text-[var(--accent)] pointer-events-none" />
        <span className="text-[12px] font-semibold tracking-wide text-[var(--text-primary)] pointer-events-none">
          Plume
        </span>
      </div>

      {/* Integrated Tab Strip(s) */}
      <div className="flex items-center flex-1 min-w-0 h-full">
        <TabStrip
          paneId="left"
          tabs={left.tabs}
          activeTabId={left.activeTabId}
          isActivePane={activePaneId === "left"}
          compact={dualPane}
        />
        {dualPane && (
          <>
            <div className="w-px h-4 bg-[var(--border-strong)] mx-1 shrink-0" />
            <TabStrip
              paneId="right"
              tabs={right.tabs}
              activeTabId={right.activeTabId}
              isActivePane={activePaneId === "right"}
              compact
            />
          </>
        )}
        {/* Draggable spacer */}
        <div
          data-tauri-drag-region
          className="min-w-[40px] flex-1 h-full"
        />
      </div>

      {/* Windows 11 Caption Buttons */}
      <div className="flex items-center h-full shrink-0">
        <button
          type="button"
          aria-label="最小化"
          onClick={handleMinimize}
          className="flex items-center justify-center w-[42px] h-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
        >
          <Minus className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          aria-label={maximized ? "还原" : "最大化"}
          onClick={() => void handleToggleMaximize()}
          className="flex items-center justify-center w-[42px] h-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
        >
          {maximized ? (
            <Copy className="w-3 h-3" />
          ) : (
            <Square className="w-3 h-3" />
          )}
        </button>
        <button
          type="button"
          aria-label="关闭"
          onClick={handleClose}
          className="flex items-center justify-center w-[44px] h-full text-[var(--text-secondary)] hover:bg-[#e81123] hover:text-white transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </header>
  );
};
