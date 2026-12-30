import React, { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  Columns2,
  Eye,
  EyeOff,
  FileType2,
  LayoutGrid,
  List,
  Moon,
  PanelRight,
  PieChart,
  RefreshCw,
  RotateCcw,
  Search,
  Sun,
  TextCursorInput,
  Wrench,
} from "lucide-react";
import { useWindowWidth } from "../../hooks/useWindowWidth";
import { useDriveStore } from "../../stores/useDriveStore";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import { getSelectedEntries } from "../../utils/fileActions";
import { isCompactToolbarWidth } from "../../utils/layout";
import { isThisPcPath, parentPath } from "../../utils/path";
import { AddressBar } from "./AddressBar";
import { FilterInput } from "./FilterInput";

interface IconBtnProps {
  title: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
  className?: string;
}

const IconBtn: React.FC<IconBtnProps> = ({
  title,
  active,
  disabled,
  onClick,
  children,
  className = "",
}) => (
  <button
    type="button"
    title={title}
    aria-label={title}
    disabled={disabled}
    onClick={onClick}
    className={`flex items-center justify-center w-7 h-7 rounded-md transition-colors shrink-0 ${
      disabled
        ? "opacity-35 cursor-not-allowed text-[var(--text-muted)]"
        : active
          ? "bg-[var(--accent-soft)] text-[var(--accent)]"
          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
    } ${className}`}
  >
    {children}
  </button>
);

export const Toolbar: React.FC = () => {
  const windowWidth = useWindowWidth();
  const compact = isCompactToolbarWidth(windowWidth);

  const activePaneId = usePaneStore((s) => s.activePaneId);
  const activeTab = usePaneStore((s) => {
    const pane = s[s.activePaneId];
    return pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0];
  });
  const goBack = usePaneStore((s) => s.goBack);
  const goForward = usePaneStore((s) => s.goForward);
  const goUp = usePaneStore((s) => s.goUp);
  const refreshTab = usePaneStore((s) => s.refreshTab);
  const refreshAllVisibleTabs = usePaneStore((s) => s.refreshAllVisibleTabs);

  const viewMode = useUiStore((s) => s.viewMode);
  const setViewMode = useUiStore((s) => s.setViewMode);
  const thumbnailSize = useUiStore((s) => s.thumbnailSize);
  const setThumbnailSize = useUiStore((s) => s.setThumbnailSize);
  const dualPane = useUiStore((s) => s.dualPane);
  const toggleDualPane = useUiStore((s) => s.toggleDualPane);
  const previewOpen = useUiStore((s) => s.previewOpen);
  const togglePreviewOpen = useUiStore((s) => s.togglePreviewOpen);
  const showHidden = useUiStore((s) => s.showHidden);
  const setShowHidden = useUiStore((s) => s.setShowHidden);
  const showExtensions = useUiStore((s) => s.showExtensions);
  const setShowExtensions = useUiStore((s) => s.setShowExtensions);
  const theme = useUiStore((s) => s.theme);
  const toggleTheme = useUiStore((s) => s.toggleTheme);
  const setSearchModalOpen = useUiStore((s) => s.setSearchModalOpen);
  const setFolderSizePath = useUiStore((s) => s.setFolderSizePath);

  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!toolsOpen) return;
    const onDown = (e: MouseEvent) => {
      if (toolsRef.current && !toolsRef.current.contains(e.target as Node)) {
        setToolsOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setToolsOpen(false);
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [toolsOpen]);

  const canBack = activeTab.historyIndex > 0;
  const canForward = activeTab.historyIndex < activeTab.history.length - 1;
  const canUp = parentPath(activeTab.path) !== null;
  const onThisPc = isThisPcPath(activeTab.path);

  const handleToggleHidden = () => {
    setShowHidden(!showHidden);
    refreshAllVisibleTabs();
  };

  const handleAnalyzeSize = () => {
    setToolsOpen(false);
    if (onThisPc) {
      useUiStore.getState().addToast("info", "请先进入一个磁盘或文件夹再分析体积");
      return;
    }
    setFolderSizePath(activeTab.path);
  };

  const handleBatchRenameSelected = () => {
    setToolsOpen(false);
    const paths = getSelectedEntries(activePaneId).paths;
    if (paths.length === 0) {
      useUiStore.getState().addToast("info", "请先在列表中选择要重命名的文件或文件夹");
      return;
    }
    useUiStore.getState().setBatchRenamePaths(paths);
  };

  const handleResetLayout = () => {
    setToolsOpen(false);
    useUiStore.getState().resetLayoutWidths();
    useUiStore.getState().addToast("success", "已恢复默认面板布局（侧栏 228px / 预览 340px / 双栏均分）");
  };

  const segGroup = compact
    ? "flex items-center gap-0.5 p-[2px] rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-[0_1px_2px_rgba(15,23,42,0.03)] shrink-0"
    : "flex items-center gap-0.5 p-[3px] rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-[0_1px_2px_rgba(15,23,42,0.03)] shrink-0";

  const navBtnCls = compact ? "w-7 h-7" : "w-8 h-8";

  return (
    <div
      className={`flex items-center max-w-full h-[46px] bg-[var(--bg-toolbar)] border-b border-[var(--border-subtle)] shrink-0 ${
        compact ? "gap-1 px-1.5" : "gap-2 px-2.5"
      }`}
    >
      {/* Navigation cluster */}
      <div className="flex items-center gap-0.5 shrink-0">
        <IconBtn
          title="后退 (Alt+Left)"
          disabled={!canBack}
          onClick={() => void goBack(activePaneId)}
          className={navBtnCls}
        >
          <ArrowLeft className="w-4 h-4" />
        </IconBtn>
        <IconBtn
          title="前进 (Alt+Right)"
          disabled={!canForward}
          onClick={() => void goForward(activePaneId)}
          className={navBtnCls}
        >
          <ArrowRight className="w-4 h-4" />
        </IconBtn>
        <IconBtn
          title="上一级 (Alt+Up / Backspace)"
          disabled={!canUp}
          onClick={() => void goUp(activePaneId)}
          className={navBtnCls}
        >
          <ArrowUp className="w-4 h-4" />
        </IconBtn>
        <IconBtn
          title="刷新 (F5)"
          onClick={() => {
            if (onThisPc) {
              void useDriveStore.getState().refreshDrives();
            } else {
              void refreshTab(activePaneId, undefined, true, true);
            }
          }}
          className={navBtnCls}
        >
          <RefreshCw
            className={`w-3.5 h-3.5 ${activeTab.loading ? "animate-spin text-[var(--accent)]" : ""}`}
          />
        </IconBtn>
      </div>

      {/* Breadcrumb / Editable Address Bar */}
      <AddressBar compact={compact} />

      {/* Current-folder Instant Filter */}
      <FilterInput compact={compact} />

      {/* Full-disk Everything Search */}
      <button
        type="button"
        title="全盘极速搜索 (Ctrl+Shift+F)"
        onClick={() => setSearchModalOpen(true)}
        className={`flex items-center justify-center gap-1.5 h-[30px] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--accent)] text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors shrink-0 ${
          compact ? "w-[30px] px-0" : "px-2.5"
        }`}
      >
        <Search className="w-3.5 h-3.5 text-[var(--accent)]" />
        <span className={compact ? "hidden" : "hidden xl:inline"}>搜索</span>
      </button>

      {/* View Mode Segmented Control (not applicable to This PC overview cards) */}
      <div
        className={`${segGroup} ${onThisPc ? "opacity-50" : ""}`}
        title={onThisPc ? "此电脑概览使用卡片视图，进入文件夹后可切换列表或网格" : undefined}
      >
        <IconBtn
          title="详细信息列表视图"
          active={!onThisPc && viewMode === "list"}
          disabled={onThisPc}
          onClick={() => setViewMode("list")}
        >
          <List className="w-4 h-4" />
        </IconBtn>
        <IconBtn
          title="缩略图网格视图"
          active={!onThisPc && viewMode === "grid"}
          disabled={onThisPc}
          onClick={() => setViewMode("grid")}
        >
          <LayoutGrid className="w-4 h-4" />
        </IconBtn>
        {viewMode === "grid" && !compact && !onThisPc && (
          <input
            type="range"
            min={72}
            max={280}
            step={4}
            value={thumbnailSize}
            title={`缩略图尺寸: ${thumbnailSize}px（Ctrl+滚轮缩放）`}
            onChange={(e) => setThumbnailSize(Number(e.target.value))}
            className="w-[64px] mx-1 accent-[var(--accent)] cursor-pointer"
          />
        )}
      </div>

      {/* Layout & Utility Segmented Control */}
      <div className={segGroup}>
        <IconBtn
          title="双栏视图 (F3)"
          active={dualPane}
          onClick={toggleDualPane}
        >
          <Columns2 className="w-4 h-4" />
        </IconBtn>
        <IconBtn
          title="右侧预览窗格"
          active={previewOpen}
          onClick={togglePreviewOpen}
        >
          <PanelRight className="w-4 h-4" />
        </IconBtn>
        {!compact && (
          <>
            <IconBtn
              title={showHidden ? "隐藏隐藏文件" : "显示隐藏文件"}
              active={showHidden}
              onClick={handleToggleHidden}
            >
              {showHidden ? (
                <Eye className="w-4 h-4" />
              ) : (
                <EyeOff className="w-4 h-4" />
              )}
            </IconBtn>
            <IconBtn
              title={showExtensions ? "隐藏文件扩展名" : "显示文件扩展名"}
              active={showExtensions}
              onClick={() => setShowExtensions(!showExtensions)}
            >
              <FileType2 className="w-4 h-4" />
            </IconBtn>
          </>
        )}

        {/* Tools Dropdown */}
        <div ref={toolsRef} className="relative shrink-0">
          <button
            type="button"
            title="实用工具菜单"
            aria-label="实用工具菜单"
            onClick={() => setToolsOpen((v) => !v)}
            className={`flex items-center justify-center gap-0.5 h-7 rounded-md transition-colors ${
              compact ? "w-8 px-0.5" : "px-1.5"
            } ${
              toolsOpen
                ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Wrench className="w-4 h-4" />
            {!compact && <ChevronDown className="w-3 h-3" />}
          </button>
          {toolsOpen && (
            <div className="absolute right-0 top-[36px] z-[250] w-[240px] plume-popover rounded-xl py-1.5 shadow-xl">
              {compact && (
                <>
                  <button
                    type="button"
                    title={showHidden ? "隐藏隐藏文件" : "显示隐藏文件"}
                    onClick={handleToggleHidden}
                    className="w-full flex items-center gap-2.5 px-3 h-8 text-left text-[12.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    {showHidden ? (
                      <Eye className="w-3.5 h-3.5 text-[var(--accent)]" />
                    ) : (
                      <EyeOff className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                    )}
                    <span className="flex-1">显示隐藏文件</span>
                    {showHidden && <Check className="w-3.5 h-3.5 text-[var(--accent)]" />}
                  </button>
                  <button
                    type="button"
                    title={showExtensions ? "隐藏文件扩展名" : "显示文件扩展名"}
                    onClick={() => setShowExtensions(!showExtensions)}
                    className="w-full flex items-center gap-2.5 px-3 h-8 text-left text-[12.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    <FileType2 className="w-3.5 h-3.5 text-[var(--accent)]" />
                    <span className="flex-1">显示文件扩展名</span>
                    {showExtensions && <Check className="w-3.5 h-3.5 text-[var(--accent)]" />}
                  </button>
                  <div className="my-1 mx-2.5 h-px bg-[var(--border-subtle)]" />
                </>
              )}
              <button
                type="button"
                title="目录体积占用分析"
                onClick={handleAnalyzeSize}
                className="w-full flex items-center gap-2.5 px-3 h-8 text-left text-[12.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <PieChart className="w-3.5 h-3.5 text-[var(--accent)]" />
                目录体积占用分析
              </button>
              <button
                type="button"
                title="批量重命名选中项"
                onClick={handleBatchRenameSelected}
                className="w-full flex items-center gap-2.5 px-3 h-8 text-left text-[12.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <TextCursorInput className="w-3.5 h-3.5 text-[var(--accent)]" />
                批量重命名选中项
              </button>
              <div className="my-1 mx-2.5 h-px bg-[var(--border-subtle)]" />
              <button
                type="button"
                title="恢复默认面板布局"
                onClick={handleResetLayout}
                className="w-full flex items-center gap-2.5 px-3 h-8 text-left text-[12.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <RotateCcw className="w-3.5 h-3.5 text-[var(--accent)]" />
                恢复默认面板布局
              </button>
              <div className="px-3 pt-1.5 pb-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
                提示：文件区按 Ctrl+滚轮 或 Ctrl + / - 可缩放视图
              </div>
            </div>
          )}
        </div>

        <IconBtn
          title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
          onClick={toggleTheme}
        >
          {theme === "dark" ? (
            <Sun className="w-4 h-4" />
          ) : (
            <Moon className="w-4 h-4" />
          )}
        </IconBtn>
      </div>
    </div>
  );
};
