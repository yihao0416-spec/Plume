import React from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Copy,
  FileSymlink,
  Loader2,
  Pause,
  Play,
  Trash2,
  X,
} from "lucide-react";
import { useTransferStore } from "../../stores/useTransferStore";
import type { TransferTaskProgress } from "../../types/fs";
import { formatBytes, formatSpeed } from "../../utils/path";

function statusLabel(t: TransferTaskProgress): string {
  switch (t.status) {
    case "queued":
      return "等待中";
    case "running":
      return "传输中";
    case "paused":
      return "已暂停";
    case "conflict":
      return "等待冲突决策";
    case "completed":
      return "已完成";
    case "cancelled":
      return "已取消";
    case "failed":
      return "失败";
    default:
      return t.status;
  }
}

const TaskRow: React.FC<{ task: TransferTaskProgress }> = ({ task }) => {
  const taskAction = useTransferStore((s) => s.taskAction);
  const pct =
    task.totalBytes > 0
      ? Math.min(100, (task.transferredBytes / task.totalBytes) * 100)
      : task.status === "completed"
        ? 100
        : 0;
  const isActive =
    task.status === "running" ||
    task.status === "paused" ||
    task.status === "queued" ||
    task.status === "conflict";
  return (
    <div className="px-3 py-2.5 border-b border-[var(--border-subtle)] last:border-b-0 hover:bg-[var(--bg-hover)]/40">
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 shrink-0">
          {task.status === "completed" ? (
            <CheckCircle2 className="w-4 h-4 text-[var(--success)]" />
          ) : task.status === "failed" ? (
            <AlertCircle className="w-4 h-4 text-[var(--danger)]" />
          ) : task.kind === "move" ? (
            <FileSymlink className="w-4 h-4 text-[var(--accent)]" />
          ) : (
            <Copy className="w-4 h-4 text-[var(--accent)]" />
          )}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-[var(--text-primary)] truncate">
              {task.currentFile || task.destDir}
            </span>
            <span
              className={`text-[11px] shrink-0 ${
                task.status === "failed"
                  ? "text-[var(--danger)]"
                  : task.status === "conflict" || task.status === "paused"
                    ? "text-[var(--warning)]"
                    : "text-[var(--text-secondary)]"
              }`}
            >
              {statusLabel(task)}
            </span>
          </div>
          <div className="mt-1.5 h-[4px] w-full rounded-full bg-[var(--bg-active)] overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-200 ${
                task.status === "failed"
                  ? "bg-[var(--danger)]"
                  : task.status === "completed"
                    ? "bg-[var(--success)]"
                    : "bg-[var(--accent)]"
              }`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="mt-1 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span>
              {formatBytes(task.transferredBytes)} / {formatBytes(task.totalBytes)} ({pct.toFixed(0)}%)
            </span>
            {task.status === "running" && <span>{formatSpeed(task.speedBytesPerSec)}</span>}
            {task.completedFiles < task.totalFiles && task.status === "running" && (
              <span className="ml-2">
                {task.completedFiles}/{task.totalFiles} 项
              </span>
            )}
          </div>
          {task.error && (
            <p
              className={`mt-1 text-[11px] break-words ${
                task.status === "failed" ? "text-[var(--danger)]" : "text-[var(--warning)]"
              }`}
              title={task.error}
            >
              {task.error}
            </p>
          )}
          <div className="mt-1.5 flex items-center justify-end gap-1">
            {(task.status === "running" || task.status === "queued") && (
              <button
                type="button"
                title="暂停"
                onClick={() => void taskAction(task.taskId, "pause")}
                className="p-1 rounded hover:bg-[var(--bg-active)] text-[var(--text-secondary)]"
              >
                <Pause className="w-3.5 h-3.5" />
              </button>
            )}
            {task.status === "paused" && (
              <button
                type="button"
                title="恢复"
                onClick={() => void taskAction(task.taskId, "resume")}
                className="p-1 rounded hover:bg-[var(--bg-active)] text-[var(--accent)]"
              >
                <Play className="w-3.5 h-3.5" />
              </button>
            )}
            {isActive && (
              <button
                type="button"
                title="取消任务"
                onClick={() => void taskAction(task.taskId, "cancel")}
                className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-[var(--danger)] hover:bg-[var(--danger-soft)]"
              >
                <X className="w-3 h-3" />
                取消
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export const TransferPanel: React.FC = () => {
  const panelOpen = useTransferStore((s) => s.panelOpen);
  const setPanelOpen = useTransferStore((s) => s.setPanelOpen);
  const tasks = useTransferStore((s) => s.tasks);
  const taskOrder = useTransferStore((s) => s.taskOrder);
  const clearFinished = useTransferStore((s) => s.clearFinished);

  if (!panelOpen) return null;

  const ordered = taskOrder.map((id) => tasks[id]).filter((t): t is TransferTaskProgress => Boolean(t));
  const activeCount = ordered.filter(
    (t) =>
      t.status === "running" ||
      t.status === "queued" ||
      t.status === "paused" ||
      t.status === "conflict"
  ).length;
  const finishedCount = ordered.length - activeCount;

  return (
    <div className="fixed bottom-9 right-4 z-[150] w-[360px] max-w-[calc(100vw-32px)] plume-popover rounded-xl flex flex-col overflow-hidden max-h-[min(480px,70vh)]">
      <div className="flex items-center justify-between h-[36px] px-3 bg-[var(--bg-toolbar)] border-b border-[var(--border-subtle)] shrink-0">
        <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--text-primary)]">
          {activeCount > 0 && <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent)]" />}
          <span>文件传输</span>
          {activeCount > 0 && (
            <span className="px-1.5 py-0.5 rounded-full bg-[var(--accent-soft)] text-[var(--accent)] text-[10.5px]">
              {activeCount} 进行中
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {finishedCount > 0 && (
            <button
              type="button"
              title="清空已完成/已结束记录"
              onClick={() => void clearFinished()}
              className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <Trash2 className="w-3 h-3" />
              清空
            </button>
          )}
          <button
            type="button"
            title="最小化面板"
            onClick={() => setPanelOpen(false)}
            className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
          >
            <ChevronDown className="w-4 h-4" />
          </button>
          <button
            type="button"
            title="关闭面板"
            onClick={() => setPanelOpen(false)}
            className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto min-h-[80px] bg-[var(--bg-surface)]">
        {ordered.length === 0 ? (
          <div className="py-8 text-center text-[12px] text-[var(--text-muted)]">暂无传输任务</div>
        ) : (
          ordered.map((t) => <TaskRow key={t.taskId} task={t} />)
        )}
      </div>
    </div>
  );
};
