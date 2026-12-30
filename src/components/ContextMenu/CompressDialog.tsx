import React, { useEffect, useRef, useState } from "react";
import { Archive, FileArchive, Loader2, X } from "lucide-react";
import { api, extractErrorMessage } from "../../api/tauri";
import { useDriveStore } from "../../stores/useDriveStore";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import type { ArchiveFormat } from "../../types/fs";
import { isImeComposing } from "../../utils/ime";
import { baseName, joinPath } from "../../utils/path";

function stripArchiveExt(name: string): string {
  return name.replace(/\.(tar\.(gz|bz2|xz|zst)|zip|7z|rar|tar|gz|bz2|xz)$/i, "");
}

export const CompressDialog: React.FC = () => {
  const dialog = useUiStore((s) => s.compressDialog);
  const setDialog = useUiStore((s) => s.setCompressDialog);
  const archivers = useDriveStore((s) => s.archivers);

  const [fileName, setFileName] = useState("");
  const [format, setFormat] = useState<ArchiveFormat>("zip");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef<boolean>(false);

  useEffect(() => {
    if (dialog) {
      const first = baseName(dialog.paths[0] ?? "") || "Archive";
      const stem = stripArchiveExt(first) || "Archive";
      setFileName(`${stem}.${format}`);
      setError(null);
      setBusy(false);
      window.setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 30);
    }
    // Only re-initialize when dialog opens/changes target paths
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialog]);

  if (!dialog) return null;

  const switchFormat = (next: ArchiveFormat) => {
    setFormat(next);
    setFileName((prev) => {
      const stem = stripArchiveExt(prev) || "Archive";
      return `${stem}.${next}`;
    });
  };

  const close = () => {
    if (!busy) setDialog(null);
  };

  const submit = async () => {
    if (busy) return;
    const trimmed = fileName.trim();
    if (!trimmed) {
      setError("请输入压缩包文件名");
      return;
    }
    if (/[\\/:*?"<>|]/.test(trimmed) || trimmed.endsWith(".") || trimmed.endsWith(" ")) {
      setError("文件名包含非法字符（\\ / : * ? \" < > |）或以点/空格结尾");
      return;
    }
    const finalName = trimmed.toLowerCase().endsWith(`.${format}`)
      ? trimmed
      : `${trimmed}.${format}`;
    const archivePath = joinPath(dialog.destDir, finalName);
    setBusy(true);
    setError(null);
    try {
      await api.compressWithArchiver({
        paths: dialog.paths,
        archivePath,
        format,
      });
      useUiStore.getState().addToast("success", `已创建压缩包：${finalName}`);
      usePaneStore.getState().refreshAllVisibleTabs();
      setDialog(null);
    } catch (err) {
      setError(extractErrorMessage(err));
      useUiStore
        .getState()
        .addToast("error", `压缩失败：${extractErrorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[250] flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="plume-popover rounded-xl w-[min(480px,94vw)] overflow-hidden">
        <div className="flex items-center justify-between h-[44px] px-4 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)]">
          <div className="flex items-center gap-2">
            <Archive className="w-4 h-4 text-[var(--accent)]" />
            <span className="text-[13.5px] font-semibold">压缩文件</span>
            <span className="text-[11.5px] text-[var(--text-muted)] ml-1">
              共 {dialog.paths.length} 个项目
            </span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={close}
            className="p-1.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (isImeComposing(e, composingRef)) return;
            void submit();
          }}
          className="p-4 space-y-3.5"
        >
          <div>
            <div className="text-[11.5px] text-[var(--text-muted)] mb-1 truncate" title={dialog.destDir}>
              保存位置：{dialog.destDir}
            </div>
          </div>

          <div>
            <label className="block text-[12px] text-[var(--text-secondary)] mb-1.5">
              压缩包名称
            </label>
            <div className="flex items-center gap-2">
              <FileArchive className="w-4 h-4 text-[var(--accent)] shrink-0" />
              <input
                ref={inputRef}
                type="text"
                value={fileName}
                disabled={busy}
                onChange={(e) => setFileName(e.target.value)}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={() => {
                  composingRef.current = false;
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && isImeComposing(e, composingRef)) {
                    e.preventDefault();
                  }
                }}
                className="flex-1 h-8 px-2.5 rounded-md bg-[var(--bg-input)] border border-[var(--border-strong)] text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </div>
          </div>

          <div>
            <label className="block text-[12px] text-[var(--text-secondary)] mb-1.5">
              压缩格式
            </label>
            <div className="flex items-center gap-2">
              {(["zip", "7z"] as ArchiveFormat[]).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  disabled={busy}
                  onClick={() => switchFormat(fmt)}
                  className={`px-3.5 py-1.5 rounded-md text-[12.5px] font-medium border transition-colors ${
                    format === fmt
                      ? "bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent)]"
                      : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  {fmt === "zip" ? "ZIP（内置兼容）" : "7z（需 7-Zip / Bandizip）"}
                </button>
              ))}
            </div>
            {format === "7z" && archivers.length === 0 && (
              <p className="mt-1.5 text-[11.5px] text-[var(--warning)]">
                未检测到外部 7-Zip，可切换 ZIP 格式（内置 UTF-8 ZIP 压缩，无需外部工具）。
              </p>
            )}
          </div>

          {archivers.length > 0 && (
            <div className="text-[11px] text-[var(--text-muted)]">
              已检测到压缩工具：{archivers.map((a) => a.name).join("、")}
            </div>
          )}

          {error && (
            <div className="px-3 py-2 rounded-md bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] break-all">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={busy}
              onClick={close}
              className="px-3.5 h-8 rounded-md border border-[var(--border-subtle)] text-[12.5px] hover:bg-[var(--bg-hover)] text-[var(--text-primary)]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={busy}
              className="px-4 h-8 rounded-md bg-[var(--accent)] text-white text-[12.5px] font-medium hover:opacity-90 disabled:opacity-60 flex items-center gap-1.5"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {busy ? "正在压缩…" : "开始压缩"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
