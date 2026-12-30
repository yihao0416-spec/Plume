import React, { useEffect, useRef } from "react";
import { Filter, X } from "lucide-react";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import { isImeComposing } from "../../utils/ime";
import { isThisPcPath } from "../../utils/path";

export const FilterInput: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const activePaneId = usePaneStore((s) => s.activePaneId);
  const filterQuery = usePaneStore((s) => {
    const pane = s[s.activePaneId];
    return pane.tabs.find((t) => t.id === pane.activeTabId)?.filterQuery ?? "";
  });
  const setFilter = usePaneStore((s) => s.setFilter);
  const isThisPc = usePaneStore((s) => {
    const pane = s[s.activePaneId];
    const tab = pane.tabs.find((t) => t.id === pane.activeTabId);
    return isThisPcPath(tab?.path ?? "");
  });
  const focusTrigger = useUiStore((s) => s.filterFocusTrigger);

  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);

  useEffect(() => {
    if (focusTrigger === 0 || isThisPc) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusTrigger, isThisPc]);

  return (
    <div
      title={isThisPc ? "请先进入一个文件夹再筛选内容" : undefined}
      className={`relative flex items-center ${compact ? "w-[104px]" : "w-[176px]"} shrink-0 h-[28px] px-2 rounded-md bg-[var(--bg-input)] border border-[var(--border-subtle)] focus-within:border-[var(--accent)] transition-colors ${isThisPc ? "opacity-50" : ""}`}
    >
      <Filter className="w-3.5 h-3.5 text-[var(--text-muted)] mr-1.5 shrink-0" />
      <input
        ref={inputRef}
        type="text"
        disabled={isThisPc}
        value={filterQuery}
        placeholder={isThisPc ? "此电脑概览" : compact ? "筛选 (Ctrl+F)" : "筛选当前目录 (Ctrl+F)"}
        onChange={(e) => setFilter(activePaneId, e.target.value)}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          setFilter(activePaneId, e.currentTarget.value);
        }}
        onKeyDown={(e) => {
          if (isImeComposing(e, composingRef)) return;
          if (e.key === "Escape") {
            e.preventDefault();
            if (filterQuery) {
              setFilter(activePaneId, "");
            } else {
              inputRef.current?.blur();
            }
          }
        }}
        className="w-full bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
        spellCheck={false}
      />
      {filterQuery && (
        <button
          type="button"
          aria-label="清除筛选"
          onClick={() => {
            setFilter(activePaneId, "");
            inputRef.current?.focus();
          }}
          className="ml-1 p-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          <X className="w-3 h-3" />
        </button>
      )}
    </div>
  );
};
