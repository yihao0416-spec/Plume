import React from "react";
import { ExternalLink, X } from "lucide-react";
import { api, extractErrorMessage } from "../../api/tauri";
import { getVisibleEntries, usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import { baseName, formatBytes } from "../../utils/path";
import { PreviewContent } from "./PreviewPane";

export const QuickLookModal: React.FC = () => {
  const quickLookPath = useUiStore((s) => s.quickLookPath);
  const setQuickLookPath = useUiStore((s) => s.setQuickLookPath);

  const tab = usePaneStore((s) => {
    const pane = s[s.activePaneId];
    return pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0];
  });

  if (!quickLookPath) return null;

  const name = baseName(quickLookPath) || quickLookPath;
  const visible = getVisibleEntries(tab);
  const parentGuess = quickLookPath.slice(0, Math.max(0, quickLookPath.length - name.length - 1));
  const entry =
    parentGuess.toLowerCase() === tab.path.toLowerCase()
      ? visible.find((e) => e.name.toLowerCase() === name.toLowerCase()) ?? null
      : null;

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/45 p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setQuickLookPath(null);
      }}
    >
      <div className="plume-popover rounded-xl w-[min(960px,88vw)] h-[min(720px,86vh)] flex flex-col overflow-hidden">
        <div className="flex items-center justify-between h-[42px] px-4 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] shrink-0">
          <div className="min-w-0 flex-1 mr-3">
            <div className="text-[13px] font-medium text-[var(--text-primary)] truncate" title={name}>
              {name}
            </div>
            <div className="text-[11px] text-[var(--text-muted)] truncate" title={quickLookPath}>
              {entry ? `${formatBytes(entry.size)} · ` : ""}
              {parentGuess || quickLookPath}
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              title="使用默认程序打开"
              onClick={() => {
                void api.openItem({ path: quickLookPath }).catch((err) => {
                  useUiStore.getState().addToast("error", extractErrorMessage(err));
                });
              }}
              className="p-1.5 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
            >
              <ExternalLink className="w-4 h-4" />
            </button>
            <button
              type="button"
              title="关闭 (Space / Esc)"
              onClick={() => setQuickLookPath(null)}
              className="p-1.5 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        <div className="flex-1 min-h-0 flex flex-col bg-[var(--bg-surface)]">
          <PreviewContent
            path={quickLookPath}
            entry={entry}
          />
        </div>
        <div className="h-[24px] px-3 flex items-center justify-between text-[11px] text-[var(--text-muted)] border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] shrink-0">
          <span>Space / Esc 关闭</span>
          <span>{name}</span>
        </div>
      </div>
    </div>
  );
};
