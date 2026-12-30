import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2, Trash2, X } from "lucide-react";
import { api, extractErrorMessage } from "../../api/tauri";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";

export const ConfirmDeleteDialog: React.FC = () => {
  const paths = useUiStore((s) => s.confirmDeletePaths);
  const setPaths = useUiStore((s) => s.setConfirmDeletePaths);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    if (paths) {
      setBusy(false);
      busyRef.current = false;
      setError(null);
      window.setTimeout(() => confirmBtnRef.current?.focus(), 30);
    }
  }, [paths]);

  if (!paths || paths.length === 0) return null;

  const close = () => {
    if (!busyRef.current) setPaths(null);
  };

  const confirm = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await api.deleteEntriesPermanent({ paths });
      useUiStore.getState().clearCutPaths();
      useUiStore
        .getState()
        .addToast("success", `已永久删除 ${paths.length} 个项目`);
      usePaneStore.getState().refreshAllVisibleTabs();
      setPaths(null);
    } catch (err) {
      const msg = extractErrorMessage(err);
      setError(msg);
      useUiStore
        .getState()
        .addToast("error", `永久删除失败：${msg}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const preview = paths.slice(0, 6);

  return (
    <div
      className="fixed inset-0 z-[260] flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="plume-delete-title"
        onKeyDown={(e) => {
          if (e.key === "Enter" && !busyRef.current) {
            e.preventDefault();
            void confirm();
          }
        }}
        className="plume-popover rounded-xl w-[min(500px,94vw)] overflow-hidden"
      >
        <div className="flex items-center justify-between h-[46px] px-4 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)]">
          <div className="flex items-center gap-2 text-[var(--danger)]">
            <AlertTriangle className="w-4.5 h-4.5" />
            <span id="plume-delete-title" className="text-[13.5px] font-semibold">
              永久删除 {paths.length} 个项目？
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

        <div className="p-4 space-y-3">
          <p className="text-[12.5px] text-[var(--text-primary)]">
            这些项目将直接删除且<strong>不会进入回收站</strong>，删除后无法恢复！
          </p>
          <div className="max-h-40 overflow-y-auto rounded-md bg-[var(--bg-input)] border border-[var(--border-subtle)] p-2 space-y-1">
            {preview.map((p) => (
              <div
                key={p}
                className="text-[11.5px] text-[var(--text-secondary)] truncate"
                title={p}
              >
                {p}
              </div>
            ))}
            {paths.length > preview.length && (
              <div className="text-[11px] text-[var(--text-muted)]">
                …以及另外 {paths.length - preview.length} 个项目
              </div>
            )}
          </div>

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
              取消 (Esc)
            </button>
            <button
              ref={confirmBtnRef}
              type="button"
              disabled={busy}
              onClick={() => void confirm()}
              className="px-4 h-8 rounded-md bg-[var(--danger)] text-white text-[12.5px] font-medium hover:opacity-90 disabled:opacity-60 flex items-center gap-1.5"
            >
              {busy ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Trash2 className="w-3.5 h-3.5" />
              )}
              {busy ? "正在删除…" : "永久删除"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
