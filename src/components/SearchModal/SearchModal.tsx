import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  CornerDownLeft,
  FileText,
  Folder,
  HardDrive,
  Loader2,
  Search,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import { api, extractErrorCode, extractErrorMessage } from "../../api/tauri";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import type { SearchResultItem, SearchResponse } from "../../types/fs";
import { isImeComposing } from "../../utils/ime";
import {
  canJumpToSearchItem,
  isBoundSearchCurrent,
  resolveScopeSelection,
  type BoundSearchResult,
  type SearchScopeMode,
} from "../../utils/searchSession";
import { baseName, formatBytes, formatDate } from "../../utils/path";

type ScopeMode = SearchScopeMode;

function driveRootOf(path: string): string {
  const norm = path.replace(/\//g, "\\");
  if (/^[a-zA-Z]:\\/.test(norm)) return norm.slice(0, 3);
  if (norm.startsWith("\\\\")) {
    const parts = norm.slice(2).split("\\").filter(Boolean);
    if (parts.length >= 2) return `\\\\${parts[0]}\\${parts[1]}`;
  }
  return "C:\\";
}

export const SearchModal: React.FC = () => {
  const open = useUiStore((s) => s.searchModalOpen);
  const setOpen = useUiStore((s) => s.setSearchModalOpen);
  const currentDir = usePaneStore((s) => {
    const pane = s[s.activePaneId];
    const tab = pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0];
    return tab.path;
  });

  const [query, setQuery] = useState<string>("");
  const [scopeMode, setScopeMode] = useState<ScopeMode>("all");
  const [boundResp, setBoundRespState] = useState<BoundSearchResult<SearchResponse> | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [compositionVersion, setCompositionVersion] = useState<number>(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const composingRef = useRef<boolean>(false);
  const requestSeqRef = useRef<number>(1000);
  const openSeqRef = useRef<number>(0);
  const boundRespRef = useRef<BoundSearchResult<SearchResponse> | null>(null);
  const latestInputRef = useRef<{ query: string; scopePath: string }>({ query: "", scopePath: "" });

  const computeScopePath = useCallback(
    (mode: ScopeMode): string =>
      mode === "current" ? currentDir : mode === "drive" ? driveRootOf(currentDir) : "",
    [currentDir]
  );
  const scopePath = computeScopePath(scopeMode);

  const setBoundResp = useCallback((next: BoundSearchResult<SearchResponse> | null) => {
    // Update ref synchronously so same-tick Enter/click handlers never see stale results.
    boundRespRef.current = next;
    setBoundRespState(next);
  }, []);

  const invalidateResultsNow = useCallback(
    (nextQuery: string, nextScopePath: string) => {
      requestSeqRef.current += 1;
      latestInputRef.current = { query: nextQuery, scopePath: nextScopePath };
      setBoundResp(null);
      setError(null);
      setActiveIndex(0);
      setLoading(nextQuery.trim().length > 0);
      void api.cancelSearch().catch(() => {});
    },
    [setBoundResp]
  );

  const selectScope = useCallback(
    (nextMode: ScopeMode) => {
      const decision = resolveScopeSelection(scopeMode, nextMode, computeScopePath);
      if (decision.shouldInvalidate) {
        invalidateResultsNow(query, decision.nextScopePath);
      }
      setScopeMode(decision.nextScopeMode);
    },
    [scopeMode, computeScopePath, query, invalidateResultsNow]
  );

  const closeModal = useCallback(() => {
    requestSeqRef.current += 1;
    latestInputRef.current = { query: "", scopePath: "" };
    boundRespRef.current = null;
    void api.cancelSearch().catch(() => {});
    setOpen(false);
  }, [setOpen]);

  useEffect(() => {
    if (open) {
      openSeqRef.current += 1;
      requestSeqRef.current += 1;
      latestInputRef.current = { query: "", scopePath: computeScopePath("all") };
      boundRespRef.current = null;
      setQuery("");
      setBoundRespState(null);
      setError(null);
      setLoading(false);
      setActiveIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 30);
    } else {
      requestSeqRef.current += 1;
      boundRespRef.current = null;
      void api.cancelSearch().catch(() => {});
    }
  }, [open, computeScopePath]);

  useEffect(() => {
    if (!open) return;
    latestInputRef.current = { query, scopePath };
    // Capture current generation WITHOUT incrementing here (onChange/scope already bumped).
    const myReqId = requestSeqRef.current;
    const q = query.trim();
    if (!q || composingRef.current) {
      setBoundResp(null);
      setLoading(false);
      setError(null);
      return;
    }

    // Never show results belonging to a previous query/scope while a new query is pending.
    setBoundResp(null);
    setActiveIndex(0);
    setLoading(true);
    setError(null);

    const timer = window.setTimeout(() => {
      api
        .searchFiles({
          query: q,
          scopePath,
          requestId: myReqId,
          maxResults: 300,
        })
        .then((res) => {
          const latest = latestInputRef.current;
          if (
            requestSeqRef.current !== myReqId ||
            latest.query.trim() !== q ||
            latest.scopePath !== scopePath
          ) {
            return;
          }
          setBoundResp({ reqId: myReqId, query: q, scopePath, data: res });
          setActiveIndex(0);
          setLoading(false);
        })
        .catch((err) => {
          if (requestSeqRef.current !== myReqId) return;
          if (extractErrorCode(err) === "Cancelled") {
            setLoading(false);
            return;
          }
          setError(extractErrorMessage(err));
          setLoading(false);
        });
    }, 200);

    return () => {
      window.clearTimeout(timer);
    };
  }, [query, scopePath, open, compositionVersion, setBoundResp]);

  const jumpToItem = useCallback(
    (item: SearchResultItem) => {
      const latest = latestInputRef.current;
      const ok = canJumpToSearchItem(
        boundRespRef.current,
        {
          reqId: requestSeqRef.current,
          query: latest.query,
          scopePath: latest.scopePath,
        },
        item.fullPath
      );
      if (!ok) return; // Stale result from a superseded query: never navigate.
      const paneId = usePaneStore.getState().activePaneId;
      closeModal();
      void usePaneStore
        .getState()
        .navigateAndHighlight(paneId, item.parentPath, item.name);
    },
    [closeModal]
  );

  const currentBound = isBoundSearchCurrent(boundResp, {
    reqId: requestSeqRef.current,
    query,
    scopePath,
  })
    ? boundResp
    : null;

  useEffect(() => {
    if (!listRef.current || !currentBound) return;
    const el = listRef.current.querySelector<HTMLElement>(`[data-idx="${activeIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, currentBound]);

  if (!open) return null;

  const resp = currentBound?.data ?? null;
  const results = currentBound ? currentBound.data.results : [];

  return (
    <div
      className="fixed inset-0 z-[220] flex items-start justify-center pt-[12vh] bg-black/45 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeModal();
      }}
    >
      <div className="plume-popover rounded-xl w-[min(820px,94vw)] max-h-[76vh] flex flex-col overflow-hidden">
        <div className="flex items-center gap-3 px-4 py-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <Search className="w-5 h-5 text-[var(--accent)] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            placeholder="输入文件名关键词（支持空格分隔多个关键词，Everything 实时秒搜）…"
            onChange={(e) => {
              const val = e.target.value;
              invalidateResultsNow(val, scopePath);
              setQuery(val);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              setCompositionVersion((v) => v + 1);
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e, composingRef)) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                if (results.length > 0) {
                  setActiveIndex((i) => Math.min(results.length - 1, i + 1));
                }
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                if (results.length > 0) {
                  setActiveIndex((i) => Math.max(0, i - 1));
                }
              } else if (e.key === "Enter") {
                e.preventDefault();
                const target = results[activeIndex] ?? results[0];
                if (target) jumpToItem(target);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeModal();
              }
            }}
            className="flex-1 bg-transparent outline-none text-[14px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
          />
          {loading && <Loader2 className="w-4 h-4 animate-spin text-[var(--accent)]" />}
          <button
            type="button"
            title="关闭 (Esc)"
            onClick={closeModal}
            className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center justify-between px-4 py-2 bg-[var(--bg-toolbar)] border-b border-[var(--border-subtle)] text-[12px] shrink-0">
          <div className="flex items-center gap-1.5">
            <span className="text-[var(--text-muted)] mr-1">范围：</span>
            <button
              type="button"
              onClick={() => selectScope("current")}
              title={currentDir}
              className={`px-2 py-0.5 rounded-md transition-colors max-w-[200px] truncate ${
                scopeMode === "current"
                  ? "bg-[var(--accent-soft)] text-[var(--accent)] font-medium"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              当前目录（{baseName(currentDir) || currentDir}）
            </button>
            <button
              type="button"
              onClick={() => selectScope("drive")}
              className={`px-2 py-0.5 rounded-md transition-colors ${
                scopeMode === "drive"
                  ? "bg-[var(--accent-soft)] text-[var(--accent)] font-medium"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              当前盘（{driveRootOf(currentDir)}）
            </button>
            <button
              type="button"
              onClick={() => selectScope("all")}
              className={`flex items-center gap-1 px-2 py-0.5 rounded-md transition-colors ${
                scopeMode === "all"
                  ? "bg-[var(--accent-soft)] text-[var(--accent)] font-medium"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <HardDrive className="w-3 h-3" />
              全部本地磁盘
            </button>
          </div>
          {resp && (
            <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
              <span
                className={`flex items-center gap-1 px-1.5 py-0.5 rounded font-medium ${
                  resp.engine === "everything"
                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "bg-[var(--bg-active)] text-[var(--text-secondary)]"
                }`}
              >
                {resp.engine === "everything" ? (
                  <>
                    <Zap className="w-3 h-3" />
                    Everything
                  </>
                ) : (
                  <>
                    <Sparkles className="w-3 h-3" />
                    Fallback
                  </>
                )}
              </span>
              <span>
                {resp.results.length} 项 · {resp.elapsedMs} ms
              </span>
              {resp.truncated && <span className="text-[var(--warning)]">（结果过多已截断）</span>}
            </div>
          )}
        </div>

        <div ref={listRef} className="flex-1 overflow-y-auto min-h-[200px] max-h-[52vh] bg-[var(--bg-surface)]">
          {error ? (
            <div className="p-8 text-center text-[13px] text-[var(--danger)]">{error}</div>
          ) : !query.trim() ? (
            <div className="p-10 flex flex-col items-center gap-2 text-center text-[var(--text-muted)]">
              <Search className="w-9 h-9 opacity-30" />
              <p className="text-[13px]">输入文件名或扩展名开始全盘搜索</p>
              <p className="text-[11.5px] opacity-80">
                若本机运行了 Voidtools Everything 将自动毫秒级返回；否则自动使用多线程本地遍历。
                <br />
                ↑↓ 选择，Enter 跳转到所在目录并高亮定位。
              </p>
            </div>
          ) : results.length === 0 && !loading ? (
            <div className="p-10 text-center text-[13px] text-[var(--text-muted)]">
              没有找到匹配 “{query.trim()}” 的项目
            </div>
          ) : (
            results.map((item, idx) => (
              <div
                key={`${item.fullPath}-${idx}`}
                data-idx={idx}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => jumpToItem(item)}
                onDoubleClick={() => {
                  jumpToItem(item);
                }}
                className={`flex items-center gap-3 px-4 py-2 cursor-pointer border-b border-[var(--border-subtle)]/50 ${
                  idx === activeIndex ? "bg-[var(--bg-selected)]" : "hover:bg-[var(--bg-hover)]"
                }`}
              >
                {item.isDir ? (
                  <Folder className="w-4 h-4 text-[var(--accent)] shrink-0" />
                ) : (
                  <FileText className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
                )}
                <div className="flex-1 min-w-0">
                  <div className="text-[12.5px] text-[var(--text-primary)] truncate font-medium">
                    {item.name}
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)] truncate" title={item.parentPath}>
                    {item.parentPath}
                  </div>
                </div>
                <div className="text-[11px] text-[var(--text-muted)] text-right shrink-0 w-28">
                  <div>{item.isDir ? "文件夹" : formatBytes(item.size)}</div>
                  <div className="opacity-75">{formatDate(item.modifiedMs)}</div>
                </div>
                {idx === activeIndex && (
                  <CornerDownLeft className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
