import React, { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronRight, Copy, Folder, Monitor } from "lucide-react";
import { useDriveStore } from "../../stores/useDriveStore";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import type { DirectoryListing } from "../../types/fs";
import {
  buildAddressListRequest,
  buildAutocompleteQuery,
  filterSuggestionsForDraft,
  resolveAddressTab,
  type AddressSuggestion,
} from "../../utils/addressComplete";
import { isImeComposing } from "../../utils/ime";
import {
  isThisPcPath,
  joinPath,
  splitBreadcrumbs,
} from "../../utils/path";

type SuggestionItem = AddressSuggestion;

interface SuggestionState {
  items: SuggestionItem[];
  draft: string;
}

const EMPTY_SUGGESTIONS: SuggestionState = { items: [], draft: "" };

let acRequestSeq = 500_000;

export const AddressBar: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const activePaneId = usePaneStore((s) => s.activePaneId);
  const currentPath = usePaneStore((s) => {
    const pane = s[s.activePaneId];
    return pane.tabs.find((t) => t.id === pane.activeTabId)?.path ?? "";
  });
  const loadingPath = usePaneStore((s) => {
    const pane = s[s.activePaneId];
    return pane.tabs.find((t) => t.id === pane.activeTabId)?.loadingPath ?? null;
  });
  const activeTabId = usePaneStore((s) => {
    const pane = s[s.activePaneId];
    return pane.tabs.find((t) => t.id === pane.activeTabId)?.id ?? "";
  });
  const displayPath = loadingPath ?? currentPath;
  const navigate = usePaneStore((s) => s.navigate);
  const focusTrigger = useUiStore((s) => s.addressBarFocusTrigger);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(currentPath);
  // Suggestions are bound to the exact `draft` they were computed for.
  // Whenever `draft` changes (or a new input event arrives), stale items are
  // synchronously excluded during render — never waiting for useEffect.
  const [suggestionState, setSuggestionState] =
    useState<SuggestionState>(EMPTY_SUGGESTIONS);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [dismissed, setDismissed] = useState(false);
  const [compositionTick, setCompositionTick] = useState(0);
  const [acRunNonce, setAcRunNonce] = useState(0);
  const pendingTabCompleteRef = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const acSeqRef = useRef(0);
  const userEditedRef = useRef(false);
  // When non-null, `draft` still matches text inserted verbatim from an on-disk completion
  // (Tab or double-click). Committing such text navigates by LITERAL path (never env-expands
  // a folder whose literal name happens to be `%VAR%`), whereas manual typing expands vars.
  const literalDraftRef = useRef<string | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const suggestionStateRef = useRef(suggestionState);
  suggestionStateRef.current = suggestionState;

  const segments = useMemo(() => splitBreadcrumbs(displayPath), [displayPath]);

  const suggestions = useMemo(() => {
    if (!editing || suggestionState.draft !== draft) return [];
    return filterSuggestionsForDraft(suggestionState.items, draft, currentPath);
  }, [editing, suggestionState, draft, currentPath]);

  const dropdownVisible =
    editing &&
    !dismissed &&
    suggestions.length > 0 &&
    suggestionState.draft === draft &&
    !composingRef.current;

  const applySuggestionState = (next: SuggestionState) => {
    suggestionStateRef.current = next;
    setSuggestionState(next);
  };

  const clearSuggestions = () => {
    suggestionStateRef.current = EMPTY_SUGGESTIONS;
    setSuggestionState(EMPTY_SUGGESTIONS);
    setHighlightIdx(-1);
  };

  useEffect(() => {
    if (!editing) {
      setDraft(currentPath);
      clearSuggestions();
    }
  }, [currentPath, editing]);

  useEffect(() => {
    if (focusTrigger === 0) return;
    literalDraftRef.current = currentPath;
    userEditedRef.current = false;
    acSeqRef.current += 1;
    setDraft(currentPath);
    setSuggestionState(EMPTY_SUGGESTIONS);
    setEditing(true);
    setDismissed(false);
    setHighlightIdx(-1);
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [focusTrigger]);

  const enterEditMode = () => {
    literalDraftRef.current = currentPath;
    userEditedRef.current = false;
    acSeqRef.current += 1;
    setDraft(currentPath);
    setSuggestionState(EMPTY_SUGGESTIONS);
    setEditing(true);
    setDismissed(false);
    setHighlightIdx(-1);
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  };

  // Debounced, cancellable directory autocomplete (IME safe, isolated ::ac tab key).
  useEffect(() => {
    const baseDir = currentPath && !isThisPcPath(currentPath) ? currentPath : undefined;
    const tabRequested =
      pendingTabCompleteRef.current !== null &&
      pendingTabCompleteRef.current === draft;

    if (
      !editing ||
      (!userEditedRef.current && !tabRequested) ||
      composingRef.current ||
      isThisPcPath(draft.trim())
    ) {
      clearSuggestions();
      return;
    }

    const q = buildAutocompleteQuery(draft, baseDir);
    if (!q || (!q.parentQuery && !q.prefix)) {
      clearSuggestions();
      return;
    }

    let cancelled = false;
    const seq = ++acSeqRef.current;
    const acTabKey = `${activeTabId}::ac`;
    let dispatched = false;
    let reqId = 0;

    // Local drive-letter prefix completion (e.g. "c" or "C:" -> C:\).
    if (q.isDriveShorthand) {
      const normDrive = q.parentQuery.toLowerCase();
      const matches = useDriveStore
        .getState()
        .drives.filter((d) => d.path.toLowerCase().startsWith(normDrive))
        .slice(0, 8)
        .map((d) => ({ name: d.letter, path: d.path }));
      const timer = window.setTimeout(() => {
        if (!cancelled && acSeqRef.current === seq && draftRef.current === draft) {
          const safe = filterSuggestionsForDraft(matches, draft, baseDir);
          if (tabRequested) {
            pendingTabCompleteRef.current = null;
            applyTabDecision(resolveAddressTab(draft, safe, baseDir), baseDir, safe);
            return;
          }
          applySuggestionState({ items: safe, draft });
          setHighlightIdx(-1);
        }
      }, tabRequested ? 0 : 80);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }

    // Avoid listing UNC server root when only "\\" or "\\server" is typed.
    if (q.parentQuery.startsWith("\\\\")) {
      const parts = q.parentQuery.slice(2).split("\\").filter(Boolean);
      if (parts.length < 2) {
        clearSuggestions();
        return;
      }
    }

    const parentQuery = q.parentQuery.endsWith("\\") ? q.parentQuery : `${q.parentQuery}\\`;
    const prefix = q.prefix.toLowerCase();

    const timer = window.setTimeout(() => {
      if (cancelled || acSeqRef.current !== seq || draftRef.current !== draft) {
        return;
      }
      dispatched = true;
      reqId = ++acRequestSeq;
      const acReq = q.request ?? buildAddressListRequest(q.parentQuery, baseDir);
      invoke<DirectoryListing>("list_directory", {
        paneId: activePaneId,
        tabId: acTabKey,
        path: acReq.path,
        requestId: reqId,
        sortField: "name",
        sortDir: "asc",
        showHidden: true,
        ...(acReq.expandEnv
          ? { expandEnv: true, ...(acReq.basePath ? { basePath: acReq.basePath } : {}) }
          : {}),
      })
        .then((listing) => {
          if (
            cancelled ||
            acSeqRef.current !== seq ||
            draftRef.current !== draft
          ) {
            return;
          }
          const resolvedBase = listing.parentPath || parentQuery;
          const items = listing.entries
            .filter(
              (e) => e.isDir && e.name.toLowerCase().startsWith(prefix)
            )
            .slice(0, 8)
            .map((e) => ({ name: e.name, path: joinPath(resolvedBase, e.name) }));
          // Validate against candidate paths relative to resolvedBase (handles ".." & env).
          // For lexical relative paths (`..`, `.`) always validate against the user's current
          // directory (`baseDir`), NOT `resolvedBase` (which IS the resolved parent itself!).
          const filterBase = baseDir;
          const safe = filterSuggestionsForDraft(items, draft, filterBase);
          const finalSafe = safe;
          if (tabRequested) {
            pendingTabCompleteRef.current = null;
            applyTabDecision(resolveAddressTab(draft, finalSafe, filterBase), filterBase, finalSafe);
            return;
          }
          applySuggestionState({ items: finalSafe, draft });
          setHighlightIdx(-1);
        })
        .catch(() => {
          if (
            !cancelled &&
            acSeqRef.current === seq &&
            draftRef.current === draft
          ) {
            clearSuggestions();
          }
        });
    }, tabRequested ? 0 : 170);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (dispatched && reqId > 0) {
        // Cancel ONLY this exact autocomplete ticket, never the active listing load.
        void invoke("cancel_directory_load", {
          paneId: activePaneId,
          tabId: acTabKey,
          requestId: reqId,
        }).catch(() => {});
      }
    };
  }, [draft, editing, activePaneId, activeTabId, currentPath, compositionTick, acRunNonce]);

  const commit = () => {
    pendingTabCompleteRef.current = null;
    const liveDomVal = inputRef.current?.value;
    const typed = (typeof liveDomVal === "string" ? liveDomVal : draft).trim();
    const literalCompletion =
      literalDraftRef.current !== null && literalDraftRef.current.trim() === typed;
    setEditing(false);
    acSeqRef.current += 1;
    clearSuggestions();
    literalDraftRef.current = null;
    if (typed) {
      if (literalCompletion) {
        // Tab-completed / double-click-completed text came from a real directory entry:
        // preserve its literal path semantics (do NOT expand `%VAR%` segments on disk).
        void navigate(activePaneId, typed, undefined, { literalPath: true });
      } else {
        // Manual user input: expand THIS input's `%VAR%` / `~` against literal current directory.
        void navigate(activePaneId, typed, undefined, { expandEnv: true });
      }
    }
  };

  const validSuggestionsForCurrentInput = (curDraft: string, items: SuggestionItem[]): SuggestionItem[] => {
    // Strictly match BOTH leaf prefix and resolved parent directory of current input.
    // Never fall back to prefix-only matching across different parent paths.
    const baseDir = currentPath && !isThisPcPath(currentPath) ? currentPath : undefined;
    return filterSuggestionsForDraft(items, curDraft, baseDir);
  };

  const navigateToSuggestion = (s: SuggestionItem) => {
    const curDraft = draftRef.current;
    const st = suggestionStateRef.current;
    const validNow =
      st.draft === curDraft &&
      validSuggestionsForCurrentInput(curDraft, st.items).some(
        (item) => item.path === s.path && item.name === s.name
      );
    pendingTabCompleteRef.current = null;
    setEditing(false);
    acSeqRef.current += 1;
    clearSuggestions();
    setDismissed(false);
    literalDraftRef.current = null;
    if (validNow) {
      // Clicking / Enter on a highlighted suggestion always navigates by its literal disk path.
      void navigate(activePaneId, s.path, undefined, { literalPath: true });
    }
  };

  const setInputDraftValue = (nextDraft: string) => {
    literalDraftRef.current = nextDraft;
    acSeqRef.current += 1;
    userEditedRef.current = true;
    setDraft(nextDraft);
    draftRef.current = nextDraft;
    applySuggestionState(EMPTY_SUGGESTIONS);
    setHighlightIdx(-1);
    setDismissed(false);
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      const len = inputRef.current?.value.length ?? 0;
      inputRef.current?.setSelectionRange(len, len);
    });
  };

  const applyTabDecision = (
    decision: ReturnType<typeof resolveAddressTab>,
    baseDir: string | undefined,
    candidates: readonly SuggestionItem[]
  ): void => {
    if (decision.kind === "complete") {
      const nextDraft = decision.nextDraft;
      literalDraftRef.current = nextDraft;
      const rem = filterSuggestionsForDraft(candidates, nextDraft, baseDir);
      acSeqRef.current += 1;
      userEditedRef.current = true;
      setDraft(nextDraft);
      draftRef.current = nextDraft;
      applySuggestionState(
        rem.length > 0 ? { items: rem, draft: nextDraft } : EMPTY_SUGGESTIONS
      );
      setHighlightIdx(-1);
      setDismissed(false);
      window.requestAnimationFrame(() => {
        inputRef.current?.focus();
        const len = inputRef.current?.value.length ?? 0;
        inputRef.current?.setSelectionRange(len, len);
      });
      return;
    }
    // No matching candidate (even after fetch): Tab never navigates — keep user's input intact.
    pendingTabCompleteRef.current = null;
    clearSuggestions();
  };

  const handleTabKey = () => {
    const liveVal = inputRef.current?.value;
    const curDraft =
      typeof liveVal === "string" && liveVal !== draftRef.current
        ? liveVal
        : draftRef.current;
    draftRef.current = curDraft;
    const baseDir = currentPath && !isThisPcPath(currentPath) ? currentPath : undefined;
    const st = suggestionStateRef.current;

    if (st.draft === curDraft) {
      const decision = resolveAddressTab(curDraft, st.items, baseDir);
      if (decision.kind === "complete") {
        pendingTabCompleteRef.current = null;
        applyTabDecision(decision, baseDir, st.items);
        return;
      }

    }

    // Candidate list is empty, stale or still loading: request an immediate fetch for THIS exact draft
    // and complete when it resolves (never commit partial input, never use stale items).
    pendingTabCompleteRef.current = curDraft;
    setAcRunNonce((n) => n + 1);
  };

  /** Completes only when `idx` refers to a suggestion valid for current input (mouse double-click). */
  const completeIntoInput = (idx: number): boolean => {
    const liveDomVal = inputRef.current?.value;
    const curDraft =
      typeof liveDomVal === "string" && liveDomVal !== draftRef.current
        ? liveDomVal
        : draftRef.current;
    const st = suggestionStateRef.current;
    if (st.draft !== curDraft) return false;
    const validNow = validSuggestionsForCurrentInput(curDraft, st.items);
    const s = validNow[idx];
    if (!s) return false;
    const nextDraft = s.path.endsWith("\\") ? s.path : `${s.path}\\`;
    setInputDraftValue(nextDraft);
    return true;
  };
  const copyCurrentPath = (e: React.MouseEvent) => {
    e.stopPropagation();
    const text = isThisPcPath(currentPath) ? "此电脑" : currentPath;
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        useUiStore.getState().addToast("success", "已复制当前路径");
      })
      .catch(() => {
        useUiStore.getState().addToast("error", "复制路径失败");
      });
  };

  const minWidthCls = compact ? "min-w-[96px]" : "min-w-[160px]";

  if (editing) {
    return (
      <div className={`relative flex-1 ${minWidthCls} z-[120]`}>
        <div className="flex items-center h-[32px] px-2.5 rounded-lg bg-[var(--bg-input)] border border-[var(--accent)] shadow-[0_0_0_3px_var(--accent-soft)]">
          <Folder className="w-3.5 h-3.5 text-[var(--accent)] mr-2 shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={draft}
            data-address-input="true"
            onChange={(e) => {
              const next = e.target.value;
              literalDraftRef.current = null;
              pendingTabCompleteRef.current = null;
              userEditedRef.current = true;
              // Immediately invalidate both displayed candidates and any in-flight request.
              acSeqRef.current += 1;
              setDraft(next);
              draftRef.current = next;
              suggestionStateRef.current = EMPTY_SUGGESTIONS;
              setSuggestionState(EMPTY_SUGGESTIONS);
              setHighlightIdx(-1);
              setDismissed(false);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              literalDraftRef.current = null;
              composingRef.current = false;
              userEditedRef.current = true;
              setDraft(e.currentTarget.value);
              suggestionStateRef.current = EMPTY_SUGGESTIONS;
              setSuggestionState(EMPTY_SUGGESTIONS);
              setHighlightIdx(-1);
              setCompositionTick((n) => n + 1);
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e, composingRef)) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                e.stopPropagation();
                if (suggestions.length > 0) {
                  setDismissed(false);
                  setHighlightIdx((i) =>
                    i < 0 || i >= suggestions.length - 1 ? 0 : i + 1
                  );
                }
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                e.stopPropagation();
                if (suggestions.length > 0) {
                  setDismissed(false);
                  setHighlightIdx((i) =>
                    i <= 0 ? suggestions.length - 1 : i - 1
                  );
                }
                return;
              }
              if (e.key === "Tab") {
                e.preventDefault();
                e.stopPropagation();
                handleTabKey();
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                if (
                  dropdownVisible &&
                  highlightIdx >= 0 &&
                  suggestions[highlightIdx]
                ) {
                  navigateToSuggestion(suggestions[highlightIdx]);
                } else {
                  commit();
                }
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                if (suggestions.length > 0 && !dismissed) {
                  setDismissed(true);
                  setHighlightIdx(-1);
                  return;
                }
                literalDraftRef.current = null;
                acSeqRef.current += 1;
                setDraft(currentPath);
                draftRef.current = currentPath;
                setEditing(false);
                clearSuggestions();
              }
            }}
            onBlur={() => {
              // Allow suggestion mousedown (preventDefault keeps focus) to run first.
              window.setTimeout(() => {
                if (document.activeElement !== inputRef.current) {
                  setEditing(false);
                  acSeqRef.current += 1;
                  clearSuggestions();
                }
              }, 120);
            }}
            className="w-full bg-transparent text-[12.5px] text-[var(--text-primary)] outline-none"
            spellCheck={false}
            autoComplete="off"
          />
        </div>

        {dropdownVisible && (
          <div className="absolute left-0 right-0 top-[38px] z-[300] plume-popover rounded-xl py-1.5 overflow-hidden">
            <div className="max-h-[264px] overflow-y-auto">
              {suggestions.map((s, idx) => (
                <button
                  key={s.path}
                  type="button"
                  title={s.path}
                  data-address-suggestion={s.path}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => navigateToSuggestion(s)}
                  onDoubleClick={() => completeIntoInput(idx)}
                  onMouseEnter={() => setHighlightIdx(idx)}
                  className={`w-full flex items-center gap-2 px-3 h-[30px] text-left text-[12.5px] transition-colors ${
                    highlightIdx === idx
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <Folder className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
                  <span className="truncate font-medium">{s.name}</span>
                  <span className="truncate text-[11px] text-[var(--text-muted)] ml-auto max-w-[45%]">
                    {s.path}
                  </span>
                </button>
              ))}
            </div>
            <div className="px-3 py-1 border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[10.5px] text-[var(--text-muted)] flex items-center justify-between">
              <span>↑↓ 选择 · 单击打开</span>
              <span>Tab 补全 · Enter 打开</span>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          enterEditMode();
        }
      }}
      onDoubleClick={enterEditMode}
      title="点击空白处或按 Ctrl+L 编辑路径（支持自动补全）"
      className={`group flex-1 ${minWidthCls} h-[32px] flex items-center gap-0.5 px-2.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] overflow-hidden no-scrollbar cursor-text transition-colors`}
    >
      {isThisPcPath(displayPath) ? (
        <Monitor
          onClick={enterEditMode}
          className="w-3.5 h-3.5 text-[var(--accent)] mr-1 shrink-0 cursor-pointer"
        />
      ) : (
        <Folder
          onClick={enterEditMode}
          className="w-3.5 h-3.5 text-[var(--accent)] mr-1 shrink-0 cursor-pointer"
        />
      )}
      {segments.map((seg, idx) => {
        const isLast = idx === segments.length - 1;
        return (
          <React.Fragment key={seg.path}>
            {idx > 0 && (
              <ChevronRight className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void navigate(activePaneId, seg.path);
              }}
              className={`px-1.5 py-0.5 rounded-md text-[12.5px] truncate max-w-[180px] transition-colors shrink-0 ${
                isLast
                  ? "text-[var(--text-primary)] font-medium hover:bg-[var(--bg-hover)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              {seg.label}
            </button>
          </React.Fragment>
        );
      })}
      <div
        onClick={enterEditMode}
        className="flex-1 min-w-[16px] h-full cursor-text"
      />
      <button
        type="button"
        title="复制当前路径"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={copyCurrentPath}
        className="ml-1 p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--accent)] hover:bg-[var(--accent-soft)] transition-colors shrink-0"
      >
        <Copy className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};
