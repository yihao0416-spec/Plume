import React, { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  Folder,
  HardDrive,
  Home,
  Image,
  Monitor,
  Music,
  Network,
  Pin,
  RefreshCw,
  Video,
  WifiOff,
  X,
} from "lucide-react";
import { useDriveStore } from "../../stores/useDriveStore";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import { formatBytes, isThisPcPath, pathsEqual, THIS_PC_PATH } from "../../utils/path";

function QuickAccessIcon({ icon }: { icon: string }) {
  const lower = icon.toLowerCase();
  const cls = "w-3.5 h-3.5 shrink-0 text-[var(--accent)]";
  if (lower.includes("desktop")) return <Monitor className={cls} />;
  if (lower.includes("download")) return <Download className={cls} />;
  if (lower.includes("document")) return <FileText className={cls} />;
  if (lower.includes("picture") || lower.includes("image"))
    return <Image className={cls} />;
  if (lower.includes("music")) return <Music className={cls} />;
  if (lower.includes("video")) return <Video className={cls} />;
  if (lower.includes("home") || lower.includes("user"))
    return <Home className={cls} />;
  return <Folder className={cls} />;
}

export const Sidebar: React.FC<{ width?: number }> = ({ width }) => {
  const drives = useDriveStore((s) => s.drives);
  const quickAccess = useDriveStore((s) => s.quickAccess);
  const pinnedFolders = useDriveStore((s) => s.pinnedFolders);
  const loadingDrives = useDriveStore((s) => s.loadingDrives);
  const refreshDrives = useDriveStore((s) => s.refreshDrives);
  const unpinFolder = useDriveStore((s) => s.unpinFolder);

  const activePaneId = usePaneStore((s) => s.activePaneId);
  const currentPath = usePaneStore((s) => {
    const pane = s[s.activePaneId];
    return pane.tabs.find((t) => t.id === pane.activeTabId)?.path ?? "";
  });
  const navigate = usePaneStore((s) => s.navigate);

  const dragOverDir = useUiStore((s) => s.internalDrag?.overDir ?? null);
  const storeSidebarWidth = useUiStore((s) => s.sidebarWidth);
  const effectiveSidebarWidth = width ?? storeSidebarWidth;

  const [openPinned, setOpenPinned] = useState(true);
  const [openQuick, setOpenQuick] = useState(true);
  const [openLocal, setOpenLocal] = useState(true);
  const [openNetwork, setOpenNetwork] = useState(true);
  const [canScrollDown, setCanScrollDown] = useState(false);
  const asideRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const el = asideRef.current;
    if (!el) return;
    const check = () => {
      setCanScrollDown(el.scrollHeight - el.scrollTop - el.clientHeight > 6);
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    el.addEventListener("scroll", check, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", check);
    };
  }, [openPinned, openQuick, openLocal, openNetwork, drives.length, pinnedFolders.length]);

  const dropTargetPath = dragOverDir;

  const localDrives = drives.filter(
    (d) => d.driveType.toLowerCase() !== "network" && !d.uncTarget
  );
  const networkDrives = drives.filter(
    (d) => d.driveType.toLowerCase() === "network" || Boolean(d.uncTarget)
  );

  const handleNavigate = (path: string) => {
    void navigate(activePaneId, path);
  };

  const thisPcActive = isThisPcPath(currentPath);

  return (
    <div className="relative shrink-0 h-full" style={{ width: effectiveSidebarWidth }}>
    <aside
      ref={asideRef}
      data-sidebar-scroll="true"
      style={{ width: effectiveSidebarWidth, minWidth: 0 }}
      className="w-full h-full bg-[var(--bg-sidebar)] flex flex-col overflow-y-auto pt-1.5 pb-7 px-1.5 select-none"
    >
      {/* This PC Home Entry */}
      <button
        type="button"
        data-sidebar-this-pc="true"
        onClick={() => handleNavigate(THIS_PC_PATH)}
        title="此电脑 — 查看常用目录、本地磁盘与网络位置"
        className={`w-full flex items-center gap-2.5 px-2.5 py-2 mb-2 rounded-lg text-left transition-all ${
          thisPcActive
            ? "bg-[var(--bg-selected)] text-[var(--accent)] font-semibold shadow-sm"
            : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)] font-medium"
        }`}
      >
        <Monitor className="w-4 h-4 shrink-0 text-[var(--accent)]" />
        <span className="truncate text-[13px]">此电脑</span>
      </button>

      {/* Pinned Favorites */}
      {pinnedFolders.length > 0 && (
        <section className="mb-1">
          <button
            type="button"
            onClick={() => setOpenPinned((v) => !v)}
            className="w-full flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            {openPinned ? (
              <ChevronDown className="w-3 h-3" />
            ) : (
              <ChevronRight className="w-3 h-3" />
            )}
            <span>已固定</span>
          </button>
          {openPinned && (
            <div className="px-1.5 space-y-0.5">
              {pinnedFolders.map((item) => {
                const active = pathsEqual(currentPath, item.path);
                const isDrop = dropTargetPath === item.path;
                return (
                  <div
                    key={item.path}
                    data-drop-dir={item.path}
                    onClick={() => handleNavigate(item.path)}
                    title={item.path}
                    className={`group flex items-center gap-2 px-2 py-1.5 rounded-md cursor-pointer transition-colors ${
                      isDrop
                        ? "bg-[var(--bg-drop)] ring-1 ring-[var(--accent)]"
                        : active
                          ? "bg-[var(--bg-selected)] text-[var(--text-primary)] font-medium"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Pin className="w-3.5 h-3.5 shrink-0 text-amber-400" />
                    <span className="truncate flex-1 text-[12.5px]">
                      {item.name}
                    </span>
                    <button
                      type="button"
                      title="取消固定"
                      onClick={(e) => {
                        e.stopPropagation();
                        unpinFolder(item.path);
                      }}
                      className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-[var(--bg-active)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Quick Access */}
      <section className="mb-1">
        <button
          type="button"
          onClick={() => setOpenQuick((v) => !v)}
          className="w-full flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          {openQuick ? (
            <ChevronDown className="w-3 h-3" />
          ) : (
            <ChevronRight className="w-3 h-3" />
          )}
          <span>快速访问</span>
        </button>
        {openQuick && (
          <div className="px-1.5 space-y-0.5">
            {quickAccess.map((item) => {
              const active = pathsEqual(currentPath, item.path);
              const isDrop = dropTargetPath === item.path;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-drop-dir={item.path}
                  onClick={() => handleNavigate(item.path)}
                  title={item.path}
                  className={`w-full flex items-center gap-2 px-2 py-1 rounded-md text-left transition-colors ${
                    isDrop
                      ? "bg-[var(--bg-drop)] ring-1 ring-[var(--accent)]"
                      : active
                        ? "bg-[var(--bg-selected)] text-[var(--text-primary)] font-medium"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <QuickAccessIcon icon={item.icon || item.id} />
                  <span className="truncate text-[12.5px]">{item.name}</span>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Local Drives */}
      <section className="mb-0.5">
        <div className="flex items-center justify-between px-2.5 py-0.5">
          <button
            type="button"
            onClick={() => setOpenLocal((v) => !v)}
            className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            {openLocal ? (
              <ChevronDown className="w-3 h-3" />
            ) : (
              <ChevronRight className="w-3 h-3" />
            )}
            <span>本地磁盘</span>
          </button>
          <button
            type="button"
            title="刷新驱动器"
            onClick={() => void refreshDrives()}
            className="p-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw
              className={`w-3 h-3 ${loadingDrives ? "animate-spin" : ""}`}
            />
          </button>
        </div>

        {openLocal && (
          <div className="px-1.5 space-y-0.5">
            {localDrives.map((drive) => {
              const active = pathsEqual(currentPath, drive.path);
              const isDrop = dropTargetPath === drive.path;
              const usedBytes = Math.max(0, drive.totalBytes - drive.freeBytes);
              const pct =
                drive.totalBytes > 0
                  ? Math.min(100, Math.round((usedBytes / drive.totalBytes) * 100))
                  : 0;
              const barColor =
                pct >= 90
                  ? "bg-red-500"
                  : pct >= 80
                    ? "bg-amber-400"
                    : "bg-[var(--accent)]";

              return (
                <button
                  key={drive.path}
                  type="button"
                  data-drop-dir={drive.path}
                  onClick={() => handleNavigate(drive.path)}
                  title={`${drive.label || "本地磁盘"} (${drive.letter})`}
                  className={`w-full flex flex-col gap-1 px-2 py-1 rounded-md text-left transition-colors ${
                    isDrop
                      ? "bg-[var(--bg-drop)] ring-1 ring-[var(--accent)]"
                      : active
                        ? "bg-[var(--bg-selected)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <HardDrive className="w-3.5 h-3.5 shrink-0 text-[var(--text-secondary)]" />
                    <span className="truncate text-[12.5px] font-medium flex-1">
                      {drive.label ? `${drive.label} (${drive.letter})` : drive.letter}
                    </span>
                  </div>
                  {drive.totalBytes > 0 && (
                    <div className="pl-5">
                      <div className="h-[4px] w-full rounded-full bg-[var(--border-strong)] overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${barColor}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                        可用 {formatBytes(drive.freeBytes)} /{" "}
                        {formatBytes(drive.totalBytes)}
                      </div>
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Network Drives */}
      {networkDrives.length > 0 && (
        <section className="mb-1">
          <button
            type="button"
            onClick={() => setOpenNetwork((v) => !v)}
            className="w-full flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            {openNetwork ? (
              <ChevronDown className="w-3 h-3" />
            ) : (
              <ChevronRight className="w-3 h-3" />
            )}
            <span>网络位置</span>
          </button>
          {openNetwork && (
            <div className="px-1.5 space-y-0.5">
              {networkDrives.map((drive) => {
                const active = pathsEqual(currentPath, drive.path);
                return (
                  <button
                    key={drive.path}
                    type="button"
                    data-drop-dir={drive.path}
                    onClick={() => handleNavigate(drive.path)}
                    title={drive.uncTarget || drive.path}
                    className={`w-full flex items-center gap-2 px-2 py-1 rounded-md text-left transition-colors ${
                      dropTargetPath === drive.path
                        ? "bg-[var(--bg-drop)] ring-1 ring-[var(--accent)]"
                        : active
                        ? "bg-[var(--bg-selected)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Network className="w-3.5 h-3.5 shrink-0 text-[var(--accent)]" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12.5px]">
                        {drive.label
                          ? `${drive.label} (${drive.letter})`
                          : drive.letter || drive.path}
                      </div>
                      {drive.uncTarget && (
                        <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                          {drive.uncTarget}
                        </div>
                      )}
                    </div>
                    {drive.offline && (
                      <span
                        title="离线"
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] bg-[var(--danger-soft)] text-[var(--danger)] shrink-0"
                      >
                        <WifiOff className="w-2.5 h-2.5" />
                        离线
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}
    </aside>
    {canScrollDown && (
      <div
        data-sidebar-scroll-hint="true"
        title="向下滚动查看更多位置"
        onClick={() => {
          const el = asideRef.current;
          if (el) el.scrollBy({ top: Math.max(120, el.clientHeight * 0.6), behavior: "smooth" });
        }}
        className="absolute bottom-0 left-0 right-0 h-7 cursor-pointer flex items-end justify-center pb-0.5 text-[10px] text-[var(--accent)] select-none"
        style={{ background: "linear-gradient(to top, var(--bg-sidebar) 35%, transparent)" }}
      >
        <ChevronDown className="w-3.5 h-3.5 animate-bounce" />
      </div>
    )}
    </div>
  );
};
