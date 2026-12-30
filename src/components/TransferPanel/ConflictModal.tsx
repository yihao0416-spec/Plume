import React, { useEffect, useState } from "react";
import { AlertTriangle, CopyPlus, FileWarning, SkipForward } from "lucide-react";
import { useTransferStore } from "../../stores/useTransferStore";
import type { ConflictResolution } from "../../types/fs";
import { formatBytes } from "../../utils/path";

export const ConflictModal: React.FC = () => {
  const activeConflict = useTransferStore((s) => s.activeConflict);
  const resolveConflict = useTransferStore((s) => s.resolveConflict);
  const taskAction = useTransferStore((s) => s.taskAction);
  const [applyAll, setApplyAll] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);

  useEffect(() => {
    setBusy(false);
  }, [activeConflict?.taskId, activeConflict?.targetPath]);

  if (!activeConflict) return null;

  const choose = async (resolution: ConflictResolution) => {
    if (busy) return;
    setBusy(true);
    try {
      await resolveConflict(activeConflict.taskId, resolution, applyAll);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[250] flex items-center justify-center bg-black/45 p-4">
      <div className="plume-popover rounded-xl w-[480px] max-w-full overflow-hidden">
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)]">
          <AlertTriangle className="w-5 h-5 text-[var(--warning)] shrink-0" />
          <span className="text-[14px] font-semibold text-[var(--text-primary)]">
            目标位置存在同名项目
          </span>
        </div>
        <div className="p-4 space-y-4">
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-2">
            <div className="text-[12px] text-[var(--text-secondary)] flex items-center gap-1.5">
              <FileWarning className="w-3.5 h-3.5 text-[var(--warning)]" />
              文件名：<span className="font-medium text-[var(--text-primary)]">{activeConflict.fileName}</span>
            </div>
            <div className="text-[11.5px] space-y-1">
              <div className="flex justify-between gap-2">
                <span className="text-[var(--text-muted)]">源文件：</span>
                <span className="text-[var(--text-primary)] text-right truncate" title={activeConflict.sourcePath}>
                  {activeConflict.sourcePath}
                </span>
              </div>
              <div className="flex justify-between text-[var(--text-secondary)]">
                <span>源大小：{formatBytes(activeConflict.sourceSize)}</span>
                <span>目标大小：{formatBytes(activeConflict.targetSize)}</span>
              </div>
              <div className="flex justify-between gap-2 pt-1 border-t border-[var(--border-subtle)]">
                <span className="text-[var(--text-muted)]">目标位置：</span>
                <span className="text-[var(--text-primary)] text-right truncate" title={activeConflict.targetPath}>
                  {activeConflict.targetPath}
                </span>
              </div>
            </div>
          </div>
          <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={applyAll}
              onChange={(e) => setApplyAll(e.target.checked)}
              className="accent-[var(--accent)]"
            />
            将此选择应用到本任务后续所有同名冲突
          </label>
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void choose("overwrite")}
              className="flex flex-col items-center justify-center gap-1.5 py-2.5 rounded-lg bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-50 text-[12px] font-medium"
            >
              <FileWarning className="w-4 h-4" />
              覆盖目标
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void choose("rename")}
              className="flex flex-col items-center justify-center gap-1.5 py-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] text-[12px]"
            >
              <CopyPlus className="w-4 h-4 text-[var(--accent)]" />
              自动重命名
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void choose("skip")}
              className="flex flex-col items-center justify-center gap-1.5 py-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] text-[12px]"
            >
              <SkipForward className="w-4 h-4 text-[var(--text-secondary)]" />
              跳过此文件
            </button>
          </div>
          <div className="flex justify-end pt-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                void taskAction(activeConflict.taskId, "cancel");
              }}
              className="px-3 py-1.5 rounded-md text-[12px] text-[var(--danger)] hover:bg-[var(--danger-soft)]"
            >
              取消整个任务
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
