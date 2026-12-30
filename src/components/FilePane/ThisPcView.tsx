import React, { useEffect, useState } from "react";
import {
  Download,
  FileText,
  Folder,
  HardDrive,
  Home,
  Image,
  Monitor,
  Music,
  Network,
  RefreshCw,
  WifiOff,
  Video,
} from "lucide-react";
import { useDriveStore } from "../../stores/useDriveStore";
import { usePaneStore } from "../../stores/usePaneStore";
import type { DriveInfo, PaneId, QuickAccessItem } from "../../types/fs";
import { formatBytes } from "../../utils/path";

function QuickAccessGlyph({ item }: { item: QuickAccessItem }) {
  const key = `${item.icon || ""} ${item.id}`.toLowerCase();
  const cls = "w-6 h-6 text-[var(--accent)]";
  if (key.includes("desktop")) return <Monitor className={cls} />;
  if (key.includes("download")) return <Download className={cls} />;
  if (key.includes("document")) return <FileText className={cls} />;
  if (key.includes("picture") || key.includes("image")) return <Image className={cls} />;
  if (key.includes("music")) return <Music className={cls} />;
  if (key.includes("video")) return <Video className={cls} />;
  if (key.includes("home") || key.includes("user")) return <Home className={cls} />;
  return <Folder className={cls} />;
}

function driveTitle(d: DriveInfo): string {
  const base = d.label || (d.driveType === "network" ? "网络驱动器" : "本地磁盘");
  return d.letter ? `${base} (${d.letter})` : d.path;
}

export const ThisPcView: React.FC<{ paneId: PaneId }> = ({ paneId }) => {
  const drives = useDriveStore((s) => s.drives);
  const quickAccess = useDriveStore((s) => s.quickAccess);
  const loadingDrives = useDriveStore((s) => s.loadingDrives);
  const refreshDrives = useDriveStore((s) => s.refreshDrives);
  const refreshQuickAccess = useDriveStore((s) => s.refreshQuickAccess);
  const setActivePane = usePaneStore((s) => s.setActivePane);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  useEffect(() => {
    void refreshDrives();
    void refreshQuickAccess();
  }, [refreshDrives, refreshQuickAccess]);

  const openPath = (path: string) => {
    setActivePane(paneId);
    void usePaneStore.getState().navigate(paneId, path);
  };

  const localDrives = drives.filter(
    (d) => d.driveType.toLowerCase() !== "network" && !d.uncTarget
  );
  const networkDrives = drives.filter(
    (d) => d.driveType.toLowerCase() === "network" || Boolean(d.uncTarget)
  );

  const handleCardKeyDown = (e: React.KeyboardEvent, path: string) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      openPath(path);
    }
  };

  const cardShell = (path: string) =>
    `group relative flex flex-col rounded-xl border p-3.5 cursor-default transition-all duration-150 outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
      selectedPath && selectedPath.toLowerCase() === path.toLowerCase()
        ? "border-[var(--accent)]/60 bg-[var(--bg-selected)] shadow-sm"
        : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)] hover:-translate-y-[1px]"
    }`;

  return (
    <div
      data-this-pc-view="true"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setSelectedPath(null);
      }}
      onContextMenu={(e) => e.preventDefault()}
      className="flex-1 min-h-0 overflow-auto bg-[var(--bg-surface)] px-5 py-4"
    >
      <div className="max-w-[1100px] mx-auto space-y-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Monitor className="w-5 h-5 text-[var(--accent)]" />
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">此电脑</h2>
            <span className="text-[11.5px] text-[var(--text-muted)]">
              双击卡片快速进入目录或磁盘
            </span>
          </div>
          <button
            type="button"
            title="刷新驱动器状态"
            onClick={() => {
              void refreshDrives();
              void refreshQuickAccess();
            }}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[var(--border-subtle)] text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingDrives ? "animate-spin" : ""}`} />
            刷新
          </button>
        </div>

        {/* Quick access folders */}
        {quickAccess.length > 0 && (
          <section>
            <h3 className="text-[12px] font-semibold text-[var(--text-secondary)] mb-2.5">
              常用目录
            </h3>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2.5">
              {quickAccess.map((item) => (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  data-drop-dir={item.path}
                  data-this-pc-card={item.path}
                  title={`${item.name} — ${item.path}（双击打开）`}
                  onMouseDown={() => setActivePane(paneId)}
                  onClick={() => setSelectedPath(item.path)}
                  onDoubleClick={() => openPath(item.path)}
                  onKeyDown={(e) => handleCardKeyDown(e, item.path)}
                  style={{ boxShadow: "var(--shadow-card)" }}
                  className={`${cardShell(item.path)} flex-row items-center gap-3`}
                >
                  <div className="w-10 h-10 rounded-lg bg-[var(--accent-soft)] flex items-center justify-center shrink-0">
                    <QuickAccessGlyph item={item} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-medium text-[var(--text-primary)] truncate">
                      {item.name}
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)] truncate" title={item.path}>
                      {item.path}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Local drives */}
        <section>
          <h3 className="text-[12px] font-semibold text-[var(--text-secondary)] mb-2.5">
            本地磁盘和设备{loadingDrives ? "（正在检测…）" : ""}
          </h3>
          {localDrives.length === 0 ? (
            <div className="text-[12px] text-[var(--text-muted)] py-4">
              {loadingDrives ? "正在检测本地磁盘…" : "未检测到可用本地磁盘"}
            </div>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-3">
              {localDrives.map((drive) => {
                const used = Math.max(0, drive.totalBytes - drive.freeBytes);
                const pct =
                  drive.totalBytes > 0
                    ? Math.min(100, Math.round((used / drive.totalBytes) * 100))
                    : 0;
                const barColor =
                  pct >= 90 ? "bg-red-500" : pct >= 80 ? "bg-amber-400" : "bg-[var(--accent)]";
                return (
                  <div
                    key={drive.path}
                    role="button"
                    tabIndex={0}
                    data-drop-dir={drive.path}
                    data-this-pc-card={drive.path}
                    title={`${driveTitle(drive)} — 双击打开`}
                    onMouseDown={() => setActivePane(paneId)}
                    onClick={() => setSelectedPath(drive.path)}
                    onDoubleClick={() => openPath(drive.path)}
                    onKeyDown={(e) => handleCardKeyDown(e, drive.path)}
                    style={{ boxShadow: "var(--shadow-card)" }}
                    className={cardShell(drive.path)}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-9 h-9 rounded-lg bg-[var(--accent-soft)] flex items-center justify-center shrink-0">
                        <HardDrive className="w-5 h-5 text-[var(--accent)]" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium text-[var(--text-primary)] truncate">
                          {drive.label || "本地磁盘"}
                        </div>
                        <div className="text-[11.5px] text-[var(--text-muted)]">{drive.letter}</div>
                      </div>
                    </div>
                    {drive.totalBytes > 0 ? (
                      <div className="mt-3">
                        <div className="h-[5px] w-full rounded-full bg-[var(--border-subtle)] overflow-hidden">
                          <div
                            className={`h-full rounded-full ${barColor}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <div className="mt-1.5 flex items-center justify-between text-[11px] text-[var(--text-muted)] tabular-nums">
                          <span>可用 {formatBytes(drive.freeBytes)}</span>
                          <span>共 {formatBytes(drive.totalBytes)}</span>
                        </div>
                      </div>
                    ) : (
                      <div className="mt-3 text-[11px] text-[var(--text-muted)]">
                        {drive.offline ? "未就绪或离线" : "容量未知"}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Network locations */}
        {networkDrives.length > 0 && (
          <section>
            <h3 className="text-[12px] font-semibold text-[var(--text-secondary)] mb-2.5">
              网络位置
            </h3>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-3">
              {networkDrives.map((drive) => (
                <div
                  key={drive.path}
                  role="button"
                  tabIndex={0}
                  data-drop-dir={drive.offline ? undefined : drive.path}
                  data-this-pc-card={drive.path}
                  title={`${drive.uncTarget || drive.path} — ${drive.offline ? "离线" : "双击打开"}`}
                  onMouseDown={() => setActivePane(paneId)}
                  onClick={() => setSelectedPath(drive.path)}
                  onDoubleClick={() => openPath(drive.path)}
                  onKeyDown={(e) => handleCardKeyDown(e, drive.path)}
                  style={{ boxShadow: "var(--shadow-card)" }}
                  className={`${cardShell(drive.path)} ${drive.offline ? "opacity-75" : ""}`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-9 h-9 rounded-lg bg-[var(--accent-soft)] flex items-center justify-center shrink-0">
                      <Network className="w-5 h-5 text-[var(--accent)]" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-medium text-[var(--text-primary)] truncate">
                        {drive.label || drive.letter || drive.path}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)] truncate">
                        {drive.uncTarget || drive.path}
                      </div>
                    </div>
                  </div>
                  <div className="mt-3 flex items-center justify-between text-[11px]">
                    {drive.offline ? (
                      <span className="inline-flex items-center gap-1 text-[var(--danger)]">
                        <WifiOff className="w-3 h-3" />
                        离线
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-[var(--success)]">
                        <span className="w-1.5 h-1.5 rounded-full bg-current" />
                        在线
                      </span>
                    )}
                    <span className="text-[var(--text-muted)]">{drive.letter}</span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
