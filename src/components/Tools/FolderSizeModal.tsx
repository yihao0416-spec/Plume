import React, { useEffect, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { FolderOpen, HardDrive, Loader2, RotateCw, X } from "lucide-react";
import { api, extractErrorCode, extractErrorMessage } from "../../api/tauri";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import type { FolderSizeProgressEvent, FolderSizeResult } from "../../types/fs";
import { formatBytes } from "../../utils/path";

export const FolderSizeModal: React.FC = () => {
  const folderSizePath = useUiStore((s) => s.folderSizePath);
  const setFolderSizePath = useUiStore((s) => s.setFolderSizePath);
  const activePaneId = usePaneStore((s) => s.activePaneId);

  const [result, setResult] = useState<FolderSizeResult | null>(null);
  const [progress, setProgress] = useState<FolderSizeProgressEvent | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef<number>(1);

  const startAnalysis = (targetPath: string) => {
    const reqId = ++requestSeqRef.current;
    setLoading(true);
    setResult(null);
    setProgress(null);
    setError(null);

    void api.cancelFolderSize().catch(() => {});
    api
      .analyzeFolderSize({ path: targetPath, requestId: reqId })
      .then((res) => {
        if (requestSeqRef.current !== reqId) return;
        setResult(res);
        setLoading(false);
      })
      .catch((err) => {
        if (requestSeqRef.current !== reqId) return;
        if (extractErrorCode(err) === "Cancelled") {
          setLoading(false);
          return;
        }
        setError(extractErrorMessage(err));
        setLoading(false);
      });
  };

  useEffect(() => {
    if (!folderSizePath) {
      requestSeqRef.current += 1;
      void api.cancelFolderSize().catch(() => {});
      return;
    }
    startAnalysis(folderSizePath);
  }, [folderSizePath]);

  useEffect(() => {
    if (!folderSizePath) return;
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    void listen<FolderSizeProgressEvent>("folder-size:progress", (ev) => {
      if (ev.payload && ev.payload.requestId === requestSeqRef.current) {
        setProgress(ev.payload);
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [folderSizePath]);

  if (!folderSizePath) return null;

  const close = () => {
    requestSeqRef.current += 1;
    void api.cancelFolderSize().catch(() => {});
    setFolderSizePath(null);
  };

  const maxBytes = result ? Math.max(1, ...result.items.map((i) => i.sizeBytes)) : 1;

  return (
    <div
      className="fixed inset-0 z-[230] flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="plume-popover rounded-xl w-[min(780px,94vw)] h-[min(680px,86vh)] flex flex-col overflow-hidden">
        <div className="flex items-center justify-between h-[44px] px-4 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <HardDrive className="w-4 h-4 text-[var(--accent)] shrink-0" />
            <span className="text-[14px] font-semibold text-[var(--text-primary)] shrink-0">目录体积分析</span>
            <span className="text-[12px] text-[var(--text-muted)] truncate" title={folderSizePath}>
              {folderSizePath}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              title="重新分析"
              onClick={() => startAnalysis(folderSizePath)}
              className="p-1.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
            >
              <RotateCw className="w-4 h-4" />
            </button>
            <button
              type="button"
              title="关闭并取消分析"
              onClick={close}
              className="p-1.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {loading ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-4 p-8">
            <Loader2 className="w-8 h-8 animate-spin text-[var(--accent)]" />
            <div className="text-[14px] text-[var(--text-primary)] font-medium">正在扫描目录体积…</div>
            {progress && (
              <div className="w-full max-w-md space-y-2 text-center">
                <div className="h-1.5 rounded-full bg-[var(--bg-active)] overflow-hidden">
                  <div className="h-full w-1/3 bg-[var(--accent)] plume-loading-bar" />
                </div>
                <div className="text-[12px] text-[var(--text-secondary)]">
                  已统计 {progress.scannedFiles} 个文件 · {formatBytes(progress.scannedBytes)}
                </div>
                <div className="text-[11px] text-[var(--text-muted)] truncate" title={progress.currentPath}>
                  {progress.currentPath}
                </div>
              </div>
            )}
            <button
              type="button"
              onClick={close}
              className="mt-2 px-4 py-1.5 rounded-md text-[12px] border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)]"
            >
              取消并关闭
            </button>
          </div>
        ) : error ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-center">
            <p className="text-[13px] text-[var(--danger)] break-all">{error}</p>
            <button
              type="button"
              onClick={() => startAnalysis(folderSizePath)}
              className="px-3 py-1.5 rounded-md bg-[var(--accent)] text-white text-[12px]"
            >
              重试
            </button>
          </div>
        ) : result ? (
          <>
            <div className="grid grid-cols-4 gap-3 px-4 py-3 bg-[var(--bg-surface)] border-b border-[var(--border-subtle)] shrink-0">
              <div className="rounded-lg bg-[var(--bg-toolbar)] p-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">总体积</div>
                <div className="text-[15px] font-semibold text-[var(--text-primary)] mt-0.5">
                  {formatBytes(result.totalBytes)}
                </div>
              </div>
              <div className="rounded-lg bg-[var(--bg-toolbar)] p-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">文件数</div>
                <div className="text-[15px] font-semibold text-[var(--text-primary)] mt-0.5">
                  {result.totalFiles.toLocaleString()}
                </div>
              </div>
              <div className="rounded-lg bg-[var(--bg-toolbar)] p-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">子文件夹数</div>
                <div className="text-[15px] font-semibold text-[var(--text-primary)] mt-0.5">
                  {result.totalDirs.toLocaleString()}
                </div>
              </div>
              <div className="rounded-lg bg-[var(--bg-toolbar)] p-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">耗时</div>
                <div className="text-[15px] font-semibold text-[var(--text-primary)] mt-0.5">
                  {result.elapsedMs} ms
                </div>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto bg-[var(--bg-surface)] min-h-0">
              {result.items.length === 0 ? (
                <div className="py-16 text-center text-[var(--text-muted)] text-[13px]">此文件夹为空</div>
              ) : (
                result.items.map((item, idx) => (
                  <div
                    key={item.path}
                    onDoubleClick={() => {
                      close();
                      if (item.isDir) {
                        void usePaneStore.getState().navigate(activePaneId, item.path);
                      } else {
                        void usePaneStore.getState().navigateAndHighlight(activePaneId, result.rootPath, item.name);
                      }
                    }}
                    onClick={() => {
                      close();
                      void usePaneStore.getState().navigateAndHighlight(activePaneId, result.rootPath, item.name);
                    }}
                    className="px-4 py-2 border-b border-[var(--border-subtle)]/60 hover:bg-[var(--bg-hover)] cursor-pointer"
                    title={`单击定位：${item.path}${item.isDir ? "\n双击进入该文件夹" : ""}`}
                  >
                    <div className="flex items-center justify-between gap-3 text-[12px]">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-[var(--text-muted)] w-5 text-right shrink-0">{idx + 1}</span>
                        {item.isDir && <FolderOpen className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />}
                        <span className="text-[var(--text-primary)] font-medium truncate" title={item.name}>
                          {item.name}
                        </span>
                      </div>
                      <div className="flex items-center gap-4 shrink-0 text-[11.5px]">
                        <span className="text-[var(--text-muted)] w-28 text-right">
                          {item.isDir ? `${item.fileCount} 文件` : "文件"}
                        </span>
                        <span className="w-20 text-right font-medium text-[var(--text-primary)]">
                          {formatBytes(item.sizeBytes)}
                        </span>
                        <span className="w-14 text-right text-[var(--text-secondary)]">
                          {item.percent.toFixed(1)}%
                        </span>
                      </div>
                    </div>
                    <div className="mt-1.5 ml-7 h-[4px] rounded-full bg-[var(--bg-active)] overflow-hidden">
                      <div
                        className="h-full bg-[var(--accent)] rounded-full"
                        style={{ width: `${Math.max(1, (item.sizeBytes / maxBytes) * 100)}%` }}
                      />
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        ) : (
          <div className="flex-1" />
        )}

        <div className="h-[28px] px-4 flex items-center justify-between text-[11px] text-[var(--text-muted)] border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] shrink-0">
          <span>点击任意项可在文件列表中定位高亮（重解析点已安全跳过）</span>
          <span className="truncate ml-4">{result?.rootPath ?? folderSizePath}</span>
        </div>
      </div>
    </div>
  );
};
