/** Pure binding between a search input generation and its returned results. */
export interface BoundSearchResult<T> {
  reqId: number;
  /** Trimmed query string that produced this result set. */
  query: string;
  /** Scope path (or "" for all drives) that produced this result set. */
  scopePath: string;
  data: T;
}

export function normalizeSearchQuery(query: string): string {
  return query.trim();
}

export function isBoundSearchCurrent<T>(
  bound: BoundSearchResult<T> | null,
  input: { reqId: number; query: string; scopePath: string }
): bound is BoundSearchResult<T> {
  return (
    bound !== null &&
    bound.reqId === input.reqId &&
    bound.query === normalizeSearchQuery(input.query) &&
    bound.scopePath === input.scopePath
  );
}

export function canJumpToSearchItem<T extends { fullPath: string }>(
  bound: BoundSearchResult<{ results: T[] }> | null,
  input: { reqId: number; query: string; scopePath: string },
  itemFullPath: string
): boolean {
  if (!isBoundSearchCurrent(bound, input)) return false;
  return bound.data.results.some((r) => r.fullPath === itemFullPath);
}


export type SearchScopeMode = "current" | "drive" | "all";

export interface ScopeSelectionResult {
  shouldInvalidate: boolean;
  nextScopeMode: SearchScopeMode;
  nextScopePath: string;
}

/**
 * Pure decision for clicking a scope button in SearchModal.
 * - Clicking the already-active scope again: NEVER clear/invalidate results (`shouldInvalidate: false`).
 * - Switching to another scope mode that resolves to the exact SAME directory path
 *   (e.g. at drive root `C:\` where "当前目录" and "当前盘" both equal `C:\`):
 *   keep the current results because the scope directory did not change (`shouldInvalidate: false`).
 * - Switching to a different scope directory: invalidate stale results and re-run search for that scope.
 */
export function resolveScopeSelection(
  prevMode: SearchScopeMode,
  nextMode: SearchScopeMode,
  computeScopePath: (mode: SearchScopeMode) => string
): ScopeSelectionResult {
  const prevPath = computeScopePath(prevMode);
  const nextPath = computeScopePath(nextMode);
  const sameTarget = prevMode === nextMode || prevPath.toLowerCase() === nextPath.toLowerCase();
  return {
    shouldInvalidate: !sameTarget,
    nextScopeMode: nextMode,
    nextScopePath: nextPath,
  };
}
