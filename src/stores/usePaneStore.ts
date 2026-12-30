import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { api, extractErrorCode, extractErrorMessage } from "../api/tauri";
import type {
  FileEntry,
  PaneId,
  SavedTab,
  SortDir,
  SortField,
} from "../types/fs";
import {
  baseName,
  isThisPcPath,
  joinPath,
  matchFilter,
  normalizeWinPath,
  parentPath,
  pathsEqual,
  THIS_PC_PATH,
} from "../utils/path";
import { buildAddressListRequest, resolveLiteralAddressInputPath } from "../utils/addressComplete";
import { useUiStore } from "./useUiStore";

let onConfigDirty: (() => void) | null = null;
export function registerPaneConfigDirtyCallback(cb: () => void): void {
  onConfigDirty = cb;
}

export interface LoadDirectoryOptions {
  pushHistory?: boolean;
  silent?: boolean;
  highlightName?: string | null;
  preserveSelection?: boolean;
  expandEnv?: boolean;
  historyIndex?: number;
  /** Literal base directory used to resolve relative input without expanding `%` inside basePath. */
  basePath?: string;
  /** Exact disk path produced by autocomplete (Tab / click / double-click): never env-expand `%VAR%` inside it. */
  literalPath?: boolean;
}

export interface NavigationErrorState {
  targetPath: string;
  /** Exact rawPath argument of the failed loadDirectory call, replayed verbatim on retry. */
  rawPath: string;
  /** Literal current tab directory at the time of the failed request (base for relative paths). */
  baseDir?: string;
  message: string;
  /** Exact original options of the failed loadDirectory call (pushHistory / expandEnv / historyIndex...). */
  options: LoadDirectoryOptions;
}

export interface TabState {
  id: string;
  /** Directory currently shown in `entries` (never diverges from entries). */
  path: string;
  /** Target directory of an in-flight navigation, if any. Display only. */
  loadingPath: string | null;
  title: string;
  history: string[];
  historyIndex: number;
  entries: FileEntry[];
  /** Monotonic version incremented on EVERY entries replacement so async sort/refresh binds to exact list. */
  entriesVersion: number;
  requestId: number;
  loading: boolean;
  /** Current committed directory (`tab.path`) failed to enumerate / became unavailable (shows full error state). */
  error: string | null;
  /** A navigation to another target directory failed while `tab.path` remains a valid displayed directory. */
  navigationError: NavigationErrorState | null;
  elapsedMs: number;
  sortField: SortField;
  sortDir: SortDir;
  filterQuery: string;
  selectedNames: Set<string>;
  focusIndex: number;
  anchorIndex: number;
  renamingName: string | null;
  pendingScrollToName: string | null;
}

export interface PaneState {
  tabs: TabState[];
  activeTabId: string;
}

let tabSeq = 0;
let globalRequestSeq = 0;
/** Tracks exact in-flight requestIds per tab so stale cancels can never abort newer loads. */
const inFlightRequestByTab = new Map<string, number>();
/** Tracks the latest in-flight BACKGROUND refresh token per tab (separate from navigation). */
const backgroundRefreshSeqByTab = new Map<string, number>();
/** Monotonic sort sequence per tab so an older sort response can never overwrite a newer sort. */
const sortEpochByTab = new Map<string, number>();
/**
 * Navigation-bound highlight targets (targetTabKey -> { requestId, name }).
 * Kept OUT of React `tab.pendingScrollToName` while the old directory is still on screen,
 * so view effects cannot prematurely clear it before the target directory commits.
 */
const inFlightHighlightByTab = new Map<string, { requestId: number; name: string }>();
let backgroundRefreshSeq = 0;

function nextTabId(paneId: PaneId): string {
  return `${paneId}-tab-${++tabSeq}`;
}

function nextRequestId(): number {
  return ++globalRequestSeq;
}

function makeTab(
  paneId: PaneId,
  path: string,
  sortField: SortField,
  sortDir: SortDir
): TabState {
  const norm = normalizeWinPath(path) || "C:\\";
  return {
    id: nextTabId(paneId),
    path: norm,
    loadingPath: null,
    title: baseName(norm) || norm,
    history: [norm],
    historyIndex: 0,
    entries: [],
    entriesVersion: 0,
    requestId: 0,
    loading: false,
    error: null,
    navigationError: null,
    elapsedMs: 0,
    sortField,
    sortDir,
    filterQuery: "",
    selectedNames: new Set<string>(),
    focusIndex: -1,
    anchorIndex: -1,
    renamingName: null,
    pendingScrollToName: null,
  };
}

export function getVisibleEntries(tab: TabState): FileEntry[] {
  const q = tab.filterQuery.trim();
  if (!q) return tab.entries;
  return tab.entries.filter((entry) => matchFilter(entry.name, q) !== null);
}

/**
 * Recomputes focusIndex / anchorIndex / selectedNames by FILE NAME identity after entries
 * are reordered or replaced, so numeric indices never point at a different file.
 * `focusIndex` / `anchorIndex` are indices into `getVisibleEntries(tab)` (matching views).
 */
export function remapSelectionByIdentity(
  nextTab: TabState,
  prevVisible: FileEntry[],
  prevFocusIndex: number = nextTab.focusIndex,
  prevAnchorIndex: number = nextTab.anchorIndex
): Pick<TabState, "selectedNames" | "focusIndex" | "anchorIndex"> {
  const nextVisible = getVisibleEntries(nextTab);
  const validNames = new Set(nextTab.entries.map((e) => e.name));
  const selectedNames = new Set(
    [...nextTab.selectedNames].filter((n) => validNames.has(n))
  );

  const findByName = (name: string | undefined): number =>
    name ? nextVisible.findIndex((e) => e.name === name) : -1;

  let focusIndex = findByName(prevVisible[prevFocusIndex]?.name);
  let anchorIndex = findByName(prevVisible[prevAnchorIndex]?.name);

  if (nextVisible.length === 0) {
    focusIndex = -1;
    anchorIndex = -1;
  } else {
    if (focusIndex < 0 && selectedNames.size > 0) {
      const firstSel = nextVisible.findIndex((e) => selectedNames.has(e.name));
      if (firstSel >= 0) focusIndex = firstSel;
    }
    if (anchorIndex < 0) anchorIndex = focusIndex;
  }

  return { selectedNames, focusIndex, anchorIndex };
}

function entriesOrderEqual(a: readonly FileEntry[], b: readonly FileEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].name !== b[i].name) return false;
  }
  return true;
}

/**
 * Ends an uncommitted navigation (failed / cancelled / exhausted retries) by:
 *  1. Keeping the currently displayed `tab.path` and `tab.entries` paired together.
 *  2. Re-sorting retained `entries` to match the FINAL header `sortField`/`sortDir` so
 *     even when the user changed sort during a failed navigation, header & list never diverge.
 */
async function settleRetainedNavigationEnd(
  get: () => PaneStoreState,
  set: (updater: (state: PaneStoreState) => Partial<PaneStoreState>) => void,
  paneId: PaneId,
  tabId: string,
  requestId: number,
  flightKey: string,
  failure: NavigationErrorState | null
): Promise<void> {
  if (inFlightRequestByTab.get(flightKey) === requestId) {
    inFlightRequestByTab.delete(flightKey);
  }
  const hl = inFlightHighlightByTab.get(flightKey);
  if (hl && hl.requestId === requestId) {
    inFlightHighlightByTab.delete(flightKey);
  }

  for (let attempt = 0; attempt < 8; attempt++) {
    const cur = get()[paneId].tabs.find((t) => t.id === tabId);
    if (!cur || cur.requestId !== requestId) return;
    const fieldNow = cur.sortField;
    const dirNow = cur.sortDir;
    const versionNow = cur.entriesVersion;
    let sorted = cur.entries;
    if (cur.entries.length > 1) {
      try {
        sorted = await api.sortEntries({
          entries: cur.entries,
          sortField: fieldNow,
          sortDir: dirNow,
        });
      } catch {
        sorted = cur.entries;
      }
    }

    let settled = false;
    set((state) => ({
      ...state,
      ...updateTab(state, paneId, tabId, (t) => {
        if (
          t.requestId !== requestId ||
          t.entriesVersion !== versionNow ||
          t.sortField !== fieldNow ||
          t.sortDir !== dirNow
        ) {
          return t;
        }
        settled = true;
        const orderChanged = !entriesOrderEqual(t.entries, sorted);
        let selectedNames = t.selectedNames;
        let focusIndex = t.focusIndex;
        let anchorIndex = t.anchorIndex;
        if (orderChanged) {
          const prevVisible = getVisibleEntries(t);
          const remapped = remapSelectionByIdentity(
            { ...t, entries: sorted },
            prevVisible
          );
          selectedNames = remapped.selectedNames;
          focusIndex = remapped.focusIndex;
          anchorIndex = remapped.anchorIndex;
        }
        return {
          ...t,
          entries: orderChanged ? sorted : t.entries,
          entriesVersion: orderChanged ? t.entriesVersion + 1 : t.entriesVersion,
          loading: false,
          loadingPath: null,
          selectedNames,
          focusIndex,
          anchorIndex,
          navigationError: failure ? failure : t.navigationError,
          ...(failure
            ? {
                error:
                  t.error && pathsEqual(t.path, failure.targetPath) ? t.error : null,
              }
            : {}),
        };
      }),
    }));
    if (settled) return;
  }

  set((state) => ({
    ...state,
    ...updateTab(state, paneId, tabId, (t) =>
      t.requestId === requestId ? { ...t, loading: false, loadingPath: null } : t
    ),
  }));
}

interface PaneStoreState {
  activePaneId: PaneId;
  left: PaneState;
  right: PaneState;

  setActivePane: (paneId: PaneId) => void;
  getActiveTab: (paneId?: PaneId) => TabState;
  initFromConfig: (params: {
    leftTabs: SavedTab[];
    leftActiveTab: number;
    rightTabs: SavedTab[];
    rightActiveTab: number;
    sortField: SortField;
    sortDir: SortDir;
    fallbackPath: string;
  }) => Promise<void>;

  openTab: (paneId: PaneId, path?: string) => void;
  closeTab: (paneId: PaneId, tabId: string) => void;
  setActiveTab: (paneId: PaneId, tabId: string) => void;
  cycleTab: (paneId: PaneId, delta: 1 | -1) => void;
  reorderTab: (paneId: PaneId, fromIndex: number, toIndex: number) => void;

  loadDirectory: (
    paneId: PaneId,
    tabId: string,
    path: string,
    options?: LoadDirectoryOptions
  ) => Promise<void>;
  navigate: (
    paneId: PaneId,
    path: string,
    tabId?: string,
    options?: { expandEnv?: boolean; literalPath?: boolean }
  ) => Promise<void>;
  navigateAndHighlight: (
    paneId: PaneId,
    dirPath: string,
    targetName: string
  ) => Promise<void>;
  goBack: (paneId: PaneId) => Promise<void>;
  goForward: (paneId: PaneId) => Promise<void>;
  goUp: (paneId: PaneId) => Promise<void>;
  refreshTab: (
    paneId: PaneId,
    tabId?: string,
    silent?: boolean,
    explicit?: boolean
  ) => Promise<void>;
  refreshByPath: (dirPath: string) => void;
  refreshAllVisibleTabs: () => void;

  setSort: (paneId: PaneId, field: SortField, dir?: SortDir) => Promise<void>;
  setFilter: (paneId: PaneId, query: string) => void;

  selectSingle: (paneId: PaneId, index: number) => void;
  toggleSelect: (paneId: PaneId, index: number) => void;
  selectRange: (paneId: PaneId, toIndex: number) => void;
  selectAll: (paneId: PaneId) => void;
  clearSelection: (paneId: PaneId) => void;
  setSelectionByNames: (
    paneId: PaneId,
    names: Set<string>,
    focusIndex?: number,
    targetTabId?: string
  ) => void;
  setFocusIndex: (paneId: PaneId, index: number) => void;
  clearPendingScroll: (paneId: PaneId, tabId: string) => void;
  clearNavigationError: (paneId: PaneId, tabId?: string) => void;
  retryNavigationTarget: (paneId: PaneId, tabId?: string) => Promise<void>;

  startRename: (paneId: PaneId, name?: string) => void;
  cancelRename: (paneId: PaneId) => void;
  commitRename: (
    paneId: PaneId,
    oldName: string,
    newName: string
  ) => Promise<void>;
}

function updateTab(
  state: PaneStoreState,
  paneId: PaneId,
  tabId: string,
  updater: (tab: TabState) => TabState
): Partial<PaneStoreState> {
  const pane = state[paneId];
  let changed = false;
  const tabs = pane.tabs.map((t) => {
    if (t.id !== tabId) return t;
    changed = true;
    return updater(t);
  });
  if (!changed) return {};
  return { [paneId]: { ...pane, tabs } } as Partial<PaneStoreState>;
}

const initialLeftTab = makeTab("left", "C:\\", "name", "asc");
const initialRightTab = makeTab("right", "C:\\", "name", "asc");

export const usePaneStore = create<PaneStoreState>((set, get) => ({
  activePaneId: "left",
  left: {
    tabs: [initialLeftTab],
    activeTabId: initialLeftTab.id,
  },
  right: {
    tabs: [initialRightTab],
    activeTabId: initialRightTab.id,
  },

  setActivePane: (activePaneId) => set({ activePaneId }),

  getActiveTab: (paneId) => {
    const s = get();
    const pid = paneId ?? s.activePaneId;
    const pane = s[pid];
    return pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0];
  },

  initFromConfig: async ({
    leftTabs,
    leftActiveTab,
    rightTabs,
    rightActiveTab,
    sortField,
    sortDir,
    fallbackPath,
  }) => {
    const buildPane = (
      paneId: PaneId,
      saved: SavedTab[],
      activeIdx: number
    ): PaneState => {
      const list =
        saved && saved.length > 0
          ? saved.map((st) =>
              makeTab(paneId, st.path || fallbackPath, sortField, sortDir)
            )
          : [makeTab(paneId, fallbackPath, sortField, sortDir)];
      const safeIdx = Math.max(0, Math.min(list.length - 1, activeIdx || 0));
      return {
        tabs: list,
        activeTabId: list[safeIdx].id,
      };
    };

    const left = buildPane("left", leftTabs, leftActiveTab);
    const right = buildPane("right", rightTabs, rightActiveTab);
    set({ left, right });

    const leftActive = left.tabs.find((t) => t.id === left.activeTabId)!;
    const rightActive = right.tabs.find((t) => t.id === right.activeTabId)!;

    await Promise.all([
      get().loadDirectory("left", leftActive.id, leftActive.path, {
        pushHistory: false,
      }),
      get().loadDirectory("right", rightActive.id, rightActive.path, {
        pushHistory: false,
      }),
    ]);
  },

  openTab: (paneId, path) => {
    const s = get();
    const currentTab = s.getActiveTab(paneId);
    const targetPath = path ? normalizeWinPath(path) : currentTab.path;
    const newTab = makeTab(
      paneId,
      targetPath,
      currentTab.sortField,
      currentTab.sortDir
    );
    set((state) => ({
      activePaneId: paneId,
      [paneId]: {
        tabs: [...state[paneId].tabs, newTab],
        activeTabId: newTab.id,
      },
    }));
    onConfigDirty?.();
    void get().loadDirectory(paneId, newTab.id, newTab.path, {
      pushHistory: false,
    });
  },

  closeTab: (paneId, tabId) => {
    const pane = get()[paneId];
    if (pane.tabs.length <= 1) {
      // Keep at least one tab open
      return;
    }
    const idx = pane.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return;

    backgroundRefreshSeqByTab.set(`${paneId}:${tabId}`, ++backgroundRefreshSeq);
    void api.unwatchDirectory({ tabId }).catch(() => {});
    void api.cancelDirectoryLoad({ paneId, tabId }).catch(() => {});

    const nextTabs = pane.tabs.filter((t) => t.id !== tabId);
    let nextActiveId = pane.activeTabId;
    if (pane.activeTabId === tabId) {
      const nextIdx = Math.min(idx, nextTabs.length - 1);
      nextActiveId = nextTabs[nextIdx].id;
    }

    set({
      [paneId]: {
        tabs: nextTabs,
        activeTabId: nextActiveId,
      },
    } as Partial<PaneStoreState>);
    onConfigDirty?.();

    const activeTab = nextTabs.find((t) => t.id === nextActiveId);
    if (
      activeTab &&
      activeTab.entries.length === 0 &&
      !activeTab.loading &&
      !isThisPcPath(activeTab.path)
    ) {
      void get().loadDirectory(paneId, activeTab.id, activeTab.path, {
        pushHistory: false,
      });
    }
  },

  setActiveTab: (paneId, tabId) => {
    const pane = get()[paneId];
    const target = pane.tabs.find((t) => t.id === tabId);
    if (!target) return;
    set({
      activePaneId: paneId,
      [paneId]: {
        ...pane,
        activeTabId: tabId,
      },
    } as Partial<PaneStoreState>);
    onConfigDirty?.();
    if (
      target.entries.length === 0 &&
      !target.loading &&
      !target.error &&
      !isThisPcPath(target.path)
    ) {
      void get().loadDirectory(paneId, target.id, target.path, {
        pushHistory: false,
      });
    }
  },

  cycleTab: (paneId, delta) => {
    const pane = get()[paneId];
    if (pane.tabs.length <= 1) return;
    const idx = pane.tabs.findIndex((t) => t.id === pane.activeTabId);
    const nextIdx = (idx + delta + pane.tabs.length) % pane.tabs.length;
    get().setActiveTab(paneId, pane.tabs[nextIdx].id);
  },

  reorderTab: (paneId, fromIndex, toIndex) => {
    const pane = get()[paneId];
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= pane.tabs.length ||
      toIndex >= pane.tabs.length
    ) {
      return;
    }
    const nextTabs = [...pane.tabs];
    const [moved] = nextTabs.splice(fromIndex, 1);
    nextTabs.splice(toIndex, 0, moved);
    set({
      [paneId]: {
        ...pane,
        tabs: nextTabs,
      },
    } as Partial<PaneStoreState>);
    onConfigDirty?.();
  },

  loadDirectory: async (paneId, tabId, rawPath, options) => {
    const literalInput = options?.literalPath ?? false;
    const expandEnv = !literalInput && (options?.expandEnv ?? false);
    const trimmedRaw = rawPath.trim();
    const targetIsThisPc = isThisPcPath(trimmedRaw);
    const pushHistory = options?.pushHistory ?? true;
    const silent = options?.silent ?? false;
    const highlightName = options?.highlightName ?? null;
    const preserveSelection = options?.preserveSelection ?? false;
    const explicitHistoryIndex = options?.historyIndex;

    const currentPane = get()[paneId];
    const existingTab = currentPane.tabs.find((t) => t.id === tabId);
    if (!existingTab) return;

    // Shared resolution rule with autocomplete: only THIS input's %VAR% / ~ is expanded;
    // the current tab directory (`baseDir`) is ALWAYS treated as a literal path (never env-expanded).
    const baseDir =
      options?.basePath && !isThisPcPath(options.basePath)
        ? options.basePath
        : existingTab.path && !isThisPcPath(existingTab.path)
          ? existingTab.path
          : undefined;
    const listReq = targetIsThisPc
      ? { path: THIS_PC_PATH, expandEnv: false }
      : literalInput
        ? { path: resolveLiteralAddressInputPath(trimmedRaw, baseDir), expandEnv: false }
        : expandEnv
          ? buildAddressListRequest(trimmedRaw, baseDir)
          : {
              path: normalizeWinPath(trimmedRaw),
              expandEnv: false,
            };
    // Preview/label path shown in address bar while loading (literal baseDir joined for relative input).
    const previewPath = targetIsThisPc
      ? THIS_PC_PATH
      : listReq.expandEnv
        ? (trimmedRaw.includes("\\") || /^[a-zA-Z]:/.test(trimmedRaw) || trimmedRaw.startsWith("~")
            ? trimmedRaw
            : (baseDir ? `${baseDir.replace(/\\+$/, "")}\\${trimmedRaw}` : trimmedRaw))
        : listReq.path;
    const path = listReq.path;
    if (!path) return;

    const flightKey = `${paneId}:${tabId}`;
    inFlightHighlightByTab.delete(flightKey);
    // Invalidate pending sort results of this tab as soon as navigation begins.
    sortEpochByTab.set(flightKey, (sortEpochByTab.get(flightKey) ?? 0) + 1);
    const previousRequestId =
      inFlightRequestByTab.get(flightKey) ??
      (existingTab.loading ? existingTab.requestId : undefined);
    if (previousRequestId !== undefined) {
      // Cancel ONLY the specific previous requestId (never a newer load).
      void invoke("cancel_directory_load", {
        paneId,
        tabId,
        requestId: previousRequestId,
      }).catch(() => {});
    }

    const requestId = nextRequestId();
    inFlightRequestByTab.set(flightKey, requestId);

    if (targetIsThisPc) {
      // Virtual "This PC" overview: purely local navigation, never hits list_directory,
      // cancels any in-flight real directory load, stops watching old directory and
      // invalidates any pending background refresh for this tab.
      inFlightRequestByTab.delete(flightKey);
      inFlightHighlightByTab.delete(flightKey);
      backgroundRefreshSeqByTab.set(flightKey, ++backgroundRefreshSeq);
      void api.unwatchDirectory({ tabId }).catch(() => {});

      set((state) =>
        updateTab(state, paneId, tabId, (tab) => {
          let history = tab.history;
          let historyIndex = tab.historyIndex;
          const targetDirChanged = !isThisPcPath(tab.path);
          if (explicitHistoryIndex !== undefined) {
            historyIndex = Math.max(
              0,
              Math.min(tab.history.length - 1, explicitHistoryIndex)
            );
            history = [...tab.history];
            history[historyIndex] = THIS_PC_PATH;
          } else if (pushHistory) {
            if (targetDirChanged || tab.history[tab.historyIndex] !== THIS_PC_PATH) {
              history = [...tab.history.slice(0, tab.historyIndex + 1), THIS_PC_PATH];
              historyIndex = history.length - 1;
            }
          } else if (history.length === 0) {
            history = [THIS_PC_PATH];
            historyIndex = 0;
          } else {
            history = [...history];
            history[Math.min(historyIndex, history.length - 1)] = THIS_PC_PATH;
          }

          return {
            ...tab,
            path: THIS_PC_PATH,
            loadingPath: null,
            title: "此电脑",
            history,
            historyIndex,
            requestId,
            entries: [],
            entriesVersion: tab.entriesVersion + 1,
            loading: false,
            error: null,
            navigationError: null,
            elapsedMs: 0,
            filterQuery: "",
            selectedNames: new Set<string>(),
            focusIndex: -1,
            anchorIndex: -1,
            renamingName: null,
            pendingScrollToName: null,
          };
        })
      );

      if (pushHistory || explicitHistoryIndex !== undefined) {
        onConfigDirty?.();
      }
      return;
    }

    const showHidden = useUiStore.getState().showHidden;

    // IMPORTANT: Keep `tab.path` and `tab.entries` untouched during loading.
    // They represent the currently displayed directory listing; committing a new
    // `path` before its entries arrive would pair new paths with old file names
    // and cause delete/rename to target the wrong folder's same-named files.
    if (highlightName) {
      inFlightHighlightByTab.set(flightKey, { requestId, name: highlightName });
    }
    // Capture sort order at request time (do not read mutable existingTab later).
    const sortFieldAtStart = existingTab.sortField;
    const sortDirAtStart = existingTab.sortDir;
    set((state) =>
      updateTab(state, paneId, tabId, (tab) => ({
        ...tab,
        loadingPath: previewPath || path || trimmedRaw,
        requestId,
        loading: !silent,
        // Starting a fresh navigation clears any prior navigation error banner; keep current dir `error` until commit.
        navigationError: null,
        renamingName: null,
        // Clear any previous directory's pending scroll target; new highlight is committed atomically with entries.
        pendingScrollToName: null,
      }))
    );

    try {
      const listing = await invoke<
        Awaited<ReturnType<typeof api.listDirectory>>
      >("list_directory", {
        paneId,
        tabId,
        path: listReq.path,
        requestId,
        sortField: sortFieldAtStart,
        sortDir: sortDirAtStart,
        showHidden,
        // expandEnv=true ONLY when THIS raw input itself has %VAR% / ~; basePath is literal (never expanded).
        ...(listReq.expandEnv
          ? { expandEnv: true, ...(listReq.basePath ? { basePath: listReq.basePath } : {}) }
          : {}),
      });

      if (inFlightRequestByTab.get(flightKey) === requestId) {
        inFlightRequestByTab.delete(flightKey);
      }

      // Discard stale out-of-order responses or responses for closed tabs.
      const initialAfter = get()[paneId].tabs.find((t) => t.id === tabId);
      if (!initialAfter || initialAfter.requestId !== requestId) {
        return;
      }

      // Sort the incoming entries using the CURRENT tab sort condition. If the user changes
      // sort WHILE sort_entries is in flight (e.g. size-asc -> size-desc), re-sort for the new
      // condition and retry until the exact committed sortField/sortDir matches header sort.
      for (let attempt = 0; attempt < 10; attempt++) {
        const beforeSort = get()[paneId].tabs.find((t) => t.id === tabId);
        if (!beforeSort || beforeSort.requestId !== requestId) return;
        const fieldNow = beforeSort.sortField;
        const dirNow = beforeSort.sortDir;

        let entriesCandidate = listing.entries;
        if (fieldNow !== sortFieldAtStart || dirNow !== sortDirAtStart) {
          try {
            entriesCandidate = await api.sortEntries({
              entries: listing.entries,
              sortField: fieldNow,
              sortDir: dirNow,
            });
          } catch {
            entriesCandidate = listing.entries;
          }
        }

        let committed = false;
        let resolvedForWatch = "";
        set((state) => ({
          ...state,
          ...updateTab(state, paneId, tabId, (tab) => {
            if (
              tab.requestId !== requestId ||
              tab.sortField !== fieldNow ||
              tab.sortDir !== dirNow
            ) {
              return tab;
            }
            const resolvedPath = normalizeWinPath(listing.parentPath || path);
            resolvedForWatch = resolvedPath;
            const highlightTarget = inFlightHighlightByTab.get(flightKey);
            const effectiveHighlight =
              highlightTarget && highlightTarget.requestId === requestId
                ? highlightTarget.name
                : highlightName;
            inFlightHighlightByTab.delete(flightKey);

            let selectedNames = new Set<string>();
            let focusIndex = -1;
            let anchorIndex = -1;
            let pendingScrollToName: string | null = null;
            const nextFilterQuery =
              effectiveHighlight
                ? ""
                : (pushHistory || explicitHistoryIndex !== undefined) &&
                    !pathsEqual(tab.path, resolvedPath)
                  ? ""
                  : tab.filterQuery;

            if (preserveSelection && !effectiveHighlight) {
              const validSet = new Set(entriesCandidate.map((e) => e.name));
              selectedNames = new Set(
                [...tab.selectedNames].filter((n) => validSet.has(n))
              );
              const prevVisible = getVisibleEntries(tab);
              const nextTab = { ...tab, entries: entriesCandidate, filterQuery: nextFilterQuery };
              const remapped = remapSelectionByIdentity(
                { ...nextTab, selectedNames },
                prevVisible,
                tab.focusIndex,
                tab.anchorIndex
              );
              focusIndex = remapped.focusIndex;
              anchorIndex = remapped.anchorIndex;
            }

            if (effectiveHighlight) {
              const matchIdx = entriesCandidate.findIndex(
                (e) => e.name.toLowerCase() === effectiveHighlight.toLowerCase()
              );
              if (matchIdx !== -1) {
                selectedNames = new Set([entriesCandidate[matchIdx].name]);
                const baseTab = { ...tab, entries: entriesCandidate, filterQuery: nextFilterQuery, selectedNames };
                const visIdx = getVisibleEntries(baseTab).findIndex((e) => e.name === entriesCandidate[matchIdx].name);
                focusIndex = visIdx !== -1 ? visIdx : matchIdx;
                anchorIndex = focusIndex;
                pendingScrollToName = entriesCandidate[matchIdx].name;
              } else {
                selectedNames = new Set<string>();
                focusIndex = -1;
                anchorIndex = -1;
                pendingScrollToName = null;
              }
            }

            let history = tab.history;
            let historyIndex = tab.historyIndex;
            const targetDirChanged = !pathsEqual(tab.path, resolvedPath);

            if (explicitHistoryIndex !== undefined) {
              historyIndex = Math.max(
                0,
                Math.min(tab.history.length - 1, explicitHistoryIndex)
              );
              history = [...tab.history];
              history[historyIndex] = resolvedPath;
            } else if (pushHistory) {
              if (targetDirChanged) {
                history = [
                  ...tab.history.slice(0, tab.historyIndex + 1),
                  resolvedPath,
                ];
                historyIndex = history.length - 1;
              }
            } else {
              if (history.length === 0) {
                history = [resolvedPath];
                historyIndex = 0;
              } else {
                history = [...history];
                history[historyIndex] = resolvedPath;
              }
            }

            committed = true;
            return {
              ...tab,
              path: resolvedPath,
              loadingPath: null,
              title: baseName(resolvedPath) || resolvedPath,
              history,
              historyIndex,
              entries: entriesCandidate,
              entriesVersion: tab.entriesVersion + 1,
              loading: false,
              error: null,
              navigationError: null,
              elapsedMs: listing.elapsedMs,
              filterQuery: nextFilterQuery,
              selectedNames,
              focusIndex,
              anchorIndex,
              pendingScrollToName,
            };
          }),
        }));

        if (committed) {
          const committedTab = get()[paneId].tabs.find((t) => t.id === tabId);
          if (!committedTab || !pathsEqual(committedTab.path, resolvedForWatch) || committedTab.loadingPath !== null) {
            return;
          }
          void api.watchDirectory({ tabId, path: resolvedForWatch }).catch(() => {});
          if (pushHistory || explicitHistoryIndex !== undefined) {
            onConfigDirty?.();
          }
          return;
        }
      }
      // Exhausted retries (extreme sort toggling churn): settle by sorting retained entries
      // to match the final header sort instead of leaving mismatched order.
      await settleRetainedNavigationEnd(get, set, paneId, tabId, requestId, flightKey, null);
      return;
    } catch (err) {
      const latestTab = get()[paneId].tabs.find((t) => t.id === tabId);
      if (!latestTab || latestTab.requestId !== requestId) {
        if (inFlightRequestByTab.get(flightKey) === requestId) {
          inFlightRequestByTab.delete(flightKey);
        }
        return;
      }

      if (extractErrorCode(err) === "Cancelled") {
        // Cancelled navigation also keeps retained entries in the exact current header sort.
        await settleRetainedNavigationEnd(get, set, paneId, tabId, requestId, flightKey, null);
        return;
      }

      const msg = extractErrorMessage(err);
      const failedTarget = previewPath || path || trimmedRaw;
      // Record original rawPath + literal baseDir + exact original options so retryNavigationTarget replays
      // the identical request (history position, pushHistory, expandEnv, baseDir semantics).
      const failure: NavigationErrorState = {
        targetPath: failedTarget,
        rawPath,
        baseDir,
        message: msg,
        options: { ...options },
      };
      await settleRetainedNavigationEnd(get, set, paneId, tabId, requestId, flightKey, failure);
    }
  },

  navigate: async (paneId, path, tabId, options) => {
    const targetTab = tabId
      ? get()[paneId].tabs.find((t) => t.id === tabId)
      : get().getActiveTab(paneId);
    if (!targetTab) return;
    set({ activePaneId: paneId });
    await get().loadDirectory(paneId, targetTab.id, path, {
      pushHistory: true,
      ...(options?.literalPath
        ? { literalPath: true }
        : { expandEnv: options?.expandEnv }),
    });
  },

  navigateAndHighlight: async (paneId, dirPath, targetName) => {
    const pane = get()[paneId];
    const tab =
      pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0];
    if (!tab) return;
    set({ activePaneId: paneId });

    const noNavInFlight =
      !tab.loading &&
      tab.loadingPath === null &&
      !inFlightRequestByTab.has(`${paneId}:${tab.id}`);

    if (noNavInFlight && pathsEqual(tab.path, dirPath)) {
      const targetEntry = tab.entries.find(
        (e) => e.name.toLowerCase() === targetName.toLowerCase()
      );
      if (targetEntry) {
        const nextTab = {
          ...tab,
          filterQuery: "",
          selectedNames: new Set([targetEntry.name]),
          pendingScrollToName: targetEntry.name,
        };
        const visIdx = getVisibleEntries(nextTab).findIndex(
          (e) => e.name === targetEntry.name
        );
        set((state) =>
          updateTab(state, paneId, tab.id, (cur) =>
            // Only apply if this tab has not started navigating away meanwhile.
            cur.id === tab.id && cur.requestId === tab.requestId
              ? {
                  ...nextTab,
                  focusIndex: visIdx,
                  anchorIndex: visIdx,
                }
              : cur
          )
        );
        return;
      }
    }
    await get().loadDirectory(paneId, tab.id, dirPath, {
      pushHistory: !pathsEqual(tab.path, dirPath),
      highlightName: targetName,
    });
  },

  goBack: async (paneId) => {
    const tab = get().getActiveTab(paneId);
    if (tab.historyIndex <= 0) return;
    const nextIdx = tab.historyIndex - 1;
    const targetPath = tab.history[nextIdx];
    await get().loadDirectory(paneId, tab.id, targetPath, {
      pushHistory: false,
      historyIndex: nextIdx,
    });
  },

  goForward: async (paneId) => {
    const tab = get().getActiveTab(paneId);
    if (tab.historyIndex >= tab.history.length - 1) return;
    const nextIdx = tab.historyIndex + 1;
    const targetPath = tab.history[nextIdx];
    await get().loadDirectory(paneId, tab.id, targetPath, {
      pushHistory: false,
      historyIndex: nextIdx,
    });
  },

  goUp: async (paneId) => {
    const tab = get().getActiveTab(paneId);
    const up = parentPath(tab.path);
    if (!up) return;
    const currentFolderName = baseName(tab.path);
    await get().loadDirectory(paneId, tab.id, up, {
      pushHistory: true,
      highlightName: currentFolderName || null,
    });
  },

  refreshTab: async (paneId, tabId, _silent = true, explicit = false) => {
    const tab = tabId
      ? get()[paneId].tabs.find((t) => t.id === tabId)
      : get().getActiveTab(paneId);
    if (!tab || isThisPcPath(tab.path)) return;

    const flightKey = `${paneId}:${tab.id}`;

    // 1) Never cancel or overwrite an in-flight user navigation on this tab.
    //    If a navigation was already running when this background refresh was
    //    requested, just SKIP this refresh entirely: the in-flight navigation
    //    already loads the latest listing for its target directory.
    const initial = get()[paneId].tabs.find((t) => t.id === tab.id);
    if (!initial) return;
    const initialNavInFlight =
      initial.loading ||
      initial.loadingPath !== null ||
      inFlightRequestByTab.has(flightKey);
    if (initialNavInFlight) {
      // Wait (bounded) ONLY so the caller's promise resolves after pending work,
      // but do NOT dispatch any list_directory for this stale refresh.
      for (let waitStep = 0; waitStep < 40; waitStep++) {
        const cur = get()[paneId].tabs.find((t) => t.id === tab.id);
        if (!cur) return;
        if (!cur.loading && cur.loadingPath === null && !inFlightRequestByTab.has(flightKey)) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      return;
    }

    // Capture the exact navigation generation AND path of the tab right now.
    const navRequestIdAtStart = tab.requestId;
    const refreshPath = tab.path;
    const sortField = tab.sortField;
    const sortDir = tab.sortDir;

    // Coalesce concurrent background refreshes on the same tab: only the newest
    // background refresh is allowed to commit.
    const refreshToken = ++backgroundRefreshSeq;

    // Explicit user refresh (F5 / toolbar refresh): invalidate thumbnail caches for this folder
    // subtree and bump the frontend thumb epoch so `<img>` URLs bypass WebView2 HTTP cache.
    if (explicit) {
      // Frontend epoch is a distinct namespace per refresh (never collides with epoch=0 keys).
      // Subtree eviction + force-epoch extraction bypass both Plume LRU and Windows disk thumb cache.
      useUiStore.getState().bumpThumbEpoch();
      void api.invalidateThumbnails({ dirPath: refreshPath }).catch(() => {});
    }
    backgroundRefreshSeqByTab.set(flightKey, refreshToken);
    const requestId = nextRequestId();
    const showHidden = useUiStore.getState().showHidden;

    const isRefreshStillValid = (t: TabState | undefined): t is TabState => {
      if (!t) return false;
      if (t.loading || t.loadingPath !== null || inFlightRequestByTab.has(flightKey)) {
        return false;
      }
      // Path equality alone is NOT enough (A -> B -> A keeps same path):
      // must also be the exact same navigation generation (requestId).
      if (t.requestId !== navRequestIdAtStart) return false;
      return pathsEqual(t.path, refreshPath);
    };

    const sortFieldAtStart = sortField;
    const sortDirAtStart = sortDir;

    try {
      const listing = await invoke<Awaited<ReturnType<typeof api.listDirectory>>>(
        "list_directory",
        {
          paneId,
          tabId: `${tab.id}::refresh`,
          path: refreshPath,
          requestId,
          sortField: sortFieldAtStart,
          sortDir: sortDirAtStart,
          showHidden,
        }
      );

      // Ensure committed entries always match the CURRENT tab sort condition.
      // If sort changed while list_directory was in flight, sort the refreshed entries
      // with the latest sort condition before committing (and re-verify after each await).
      for (let attempt = 0; attempt < 6; attempt++) {
        if (backgroundRefreshSeqByTab.get(flightKey) !== refreshToken) return;
        const curBefore = get()[paneId].tabs.find((t) => t.id === tab.id);
        if (!isRefreshStillValid(curBefore)) return;

        const fieldNow = curBefore.sortField;
        const dirNow = curBefore.sortDir;
        let entriesForCommit = listing.entries;
        if (fieldNow !== sortFieldAtStart || dirNow !== sortDirAtStart) {
          entriesForCommit = await api.sortEntries({
            entries: listing.entries,
            sortField: fieldNow,
            sortDir: dirNow,
          });
        }

        if (backgroundRefreshSeqByTab.get(flightKey) !== refreshToken) return;
        const curAfter = get()[paneId].tabs.find((t) => t.id === tab.id);
        if (!isRefreshStillValid(curAfter)) return;
        if (curAfter.sortField !== fieldNow || curAfter.sortDir !== dirNow) continue;

        let committed = false;
        set((state) =>
          updateTab(state, paneId, tab.id, (t) => {
            if (
              backgroundRefreshSeqByTab.get(flightKey) !== refreshToken ||
              !isRefreshStillValid(t) ||
              t.sortField !== fieldNow ||
              t.sortDir !== dirNow
            ) {
              return t;
            }
            committed = true;
            const prevVisible = getVisibleEntries(t);
            const nextCandidate = { ...t, entries: entriesForCommit };
            const remapped = remapSelectionByIdentity(nextCandidate, prevVisible);
            const selectedNames =
              t.selectedNames.size === 0
                ? new Set<string>()
                : remapped.selectedNames;
            const nextFocusIndex =
              selectedNames.size === 0 && t.focusIndex < 0 ? -1 : remapped.focusIndex;
            return {
              ...t,
              entries: entriesForCommit,
              entriesVersion: t.entriesVersion + 1,
              selectedNames,
              focusIndex: nextFocusIndex,
              anchorIndex: remapped.anchorIndex,
              elapsedMs: listing.elapsedMs,
              renamingName:
                t.renamingName && entriesForCommit.some((e) => e.name === t.renamingName)
                  ? t.renamingName
                  : null,
              error: null,
            };
          })
        );
        if (committed) return;
      }
    } catch (err) {
      if (backgroundRefreshSeqByTab.get(flightKey) !== refreshToken) return;
      if (extractErrorCode(err) === "Cancelled") return;
      const latest = get()[paneId].tabs.find((t) => t.id === tab.id);
      if (!isRefreshStillValid(latest)) return;
      set((state) =>
        updateTab(state, paneId, tab.id, (t) =>
          isRefreshStillValid(t)
            ? {
                ...t,
                error: extractErrorMessage(err),
                entries: [],
                entriesVersion: t.entriesVersion + 1,
                selectedNames: new Set<string>(),
                focusIndex: -1,
                anchorIndex: -1,
                renamingName: null,
              }
            : t
        )
      );
    }
  },

  refreshByPath: (dirPath) => {
    if (isThisPcPath(dirPath)) return;
    const s = get();
    const panes: PaneId[] = ["left", "right"];
    for (const pid of panes) {
      for (const tab of s[pid].tabs) {
        // Refresh tabs currently showing `dirPath` (silently), and let refreshTab
        // defer to an in-flight navigation target if the user is already moving to it.
        if (pathsEqual(tab.path, dirPath)) {
          void get().refreshTab(pid, tab.id, true);
        }
      }
    }
  },

  refreshAllVisibleTabs: () => {
    const s = get();
    void get().refreshTab("left", s.left.activeTabId, true);
    if (useUiStore.getState().dualPane) {
      void get().refreshTab("right", s.right.activeTabId, true);
    }
  },

  setSort: async (paneId, field, explicitDir) => {
    const tab = get().getActiveTab(paneId);
    const nextDir: SortDir =
      explicitDir ??
      (tab.sortField === field
        ? tab.sortDir === "asc"
          ? "desc"
          : "asc"
        : "asc");
    const tabId = tab.id;
    const sortKey = `${paneId}:${tabId}`;
    const epoch = (sortEpochByTab.get(sortKey) ?? 0) + 1;
    sortEpochByTab.set(sortKey, epoch);
    const navRequestIdAtStart = tab.requestId;
    const pathAtStart = tab.path;

    set((state) =>
      updateTab(state, paneId, tabId, (t) => ({
        ...t,
        sortField: field,
        sortDir: nextDir,
      }))
    );
    onConfigDirty?.();

    const isSortStillRequested = (t: TabState | undefined): t is TabState =>
      Boolean(
        t &&
          sortEpochByTab.get(sortKey) === epoch &&
          t.requestId === navRequestIdAtStart &&
          pathsEqual(t.path, pathAtStart) &&
          t.sortField === field &&
          t.sortDir === nextDir
      );

    try {
      // Bind the sorted output to the EXACT list version that was fed into sortEntries.
      // If a refresh/navigation replaced `entries` while sorting, re-sort the latest list
      // against its new version; never write a stale sorted snapshot back over newer data.
      for (let attempt = 0; attempt < 6; attempt++) {
        const curBefore = get()[paneId].tabs.find((t) => t.id === tabId);
        if (!isSortStillRequested(curBefore)) return;
        // Even during foreground navigation, old entries remain on screen until navigation commits:
        // sort them so header and visible list stay consistent if navigation later fails or is cancelled.
        // `entriesVersion` + `requestId` + `path` guards prevent overwriting a committed new directory.
        const inputVersion = curBefore.entriesVersion;
        const inputEntries = curBefore.entries;

        const sorted = await api.sortEntries({
          entries: inputEntries,
          sortField: field,
          sortDir: nextDir,
        });

        const curAfter = get()[paneId].tabs.find((t) => t.id === tabId);
        if (!isSortStillRequested(curAfter)) return;
        if (curAfter.entriesVersion !== inputVersion) continue; // re-sort fresh entries

        set((state) => ({
          ...state,
          ...updateTab(state, paneId, tabId, (t) => {
            if (!isSortStillRequested(t)) return t;
            if (t.entriesVersion !== inputVersion) return t; // list changed since sort input
            const prevVisible = getVisibleEntries(t);
            const nextTab: TabState = { ...t, entries: sorted };
            const remapped = remapSelectionByIdentity(nextTab, prevVisible);
            return {
              ...nextTab,
              entriesVersion: t.entriesVersion + 1,
              selectedNames: remapped.selectedNames,
              focusIndex: remapped.focusIndex,
              anchorIndex: remapped.anchorIndex,
            };
          }),
        }));
        return;
      }
    } catch {
      // Sorting failure leaves current entries untouched (never triggers refresh/sort loops).
    }
  },

  setFilter: (paneId, query) => {
    const tab = get().getActiveTab(paneId);
    set((state) =>
      updateTab(state, paneId, tab.id, (t) => {
        const nextTab = { ...t, filterQuery: query };
        const visibleNames = new Set(getVisibleEntries(nextTab).map((e) => e.name));
        const nextSelected = new Set(
          [...t.selectedNames].filter((n) => visibleNames.has(n))
        );
        return {
          ...t,
          filterQuery: query,
          selectedNames: nextSelected,
          focusIndex: -1,
          anchorIndex: -1,
          renamingName: t.renamingName && visibleNames.has(t.renamingName) ? t.renamingName : null,
        };
      })
    );
  },

  selectSingle: (paneId, index) => {
    const tab = get().getActiveTab(paneId);
    const visible = getVisibleEntries(tab);
    if (index < 0 || index >= visible.length) return;
    const entry = visible[index];
    set((state) => ({
      activePaneId: paneId,
      ...updateTab(state, paneId, tab.id, (t) => ({
        ...t,
        selectedNames: new Set([entry.name]),
        focusIndex: index,
        anchorIndex: index,
      })),
    }));
  },

  toggleSelect: (paneId, index) => {
    const tab = get().getActiveTab(paneId);
    const visible = getVisibleEntries(tab);
    if (index < 0 || index >= visible.length) return;
    const entry = visible[index];
    set((state) => ({
      activePaneId: paneId,
      ...updateTab(state, paneId, tab.id, (t) => {
        const next = new Set(t.selectedNames);
        if (next.has(entry.name)) {
          next.delete(entry.name);
        } else {
          next.add(entry.name);
        }
        return {
          ...t,
          selectedNames: next,
          focusIndex: index,
          anchorIndex: index,
        };
      }),
    }));
  },

  selectRange: (paneId, toIndex) => {
    const tab = get().getActiveTab(paneId);
    const visible = getVisibleEntries(tab);
    if (toIndex < 0 || toIndex >= visible.length) return;
    const anchor = tab.anchorIndex >= 0 ? tab.anchorIndex : 0;
    const start = Math.min(anchor, toIndex);
    const end = Math.max(anchor, toIndex);
    const next = new Set<string>();
    for (let i = start; i <= end; i++) {
      next.add(visible[i].name);
    }
    set((state) => ({
      activePaneId: paneId,
      ...updateTab(state, paneId, tab.id, (t) => ({
        ...t,
        selectedNames: next,
        focusIndex: toIndex,
        anchorIndex: anchor,
      })),
    }));
  },

  selectAll: (paneId) => {
    const tab = get().getActiveTab(paneId);
    const visible = getVisibleEntries(tab);
    set((state) =>
      updateTab(state, paneId, tab.id, (t) => ({
        ...t,
        selectedNames: new Set(visible.map((e) => e.name)),
      }))
    );
  },

  clearSelection: (paneId) => {
    const tab = get().getActiveTab(paneId);
    set((state) =>
      updateTab(state, paneId, tab.id, (t) => ({
        ...t,
        selectedNames: new Set<string>(),
      }))
    );
  },

  setSelectionByNames: (paneId, names, focusIndex, targetTabId) => {
    const pane = get()[paneId];
    const tab = targetTabId
      ? pane.tabs.find((t) => t.id === targetTabId)
      : get().getActiveTab(paneId);
    if (!tab) return;
    set((state) =>
      updateTab(state, paneId, tab.id, (t) => {
        const nextFocus =
          focusIndex !== undefined
            ? focusIndex
            : t.focusIndex;
        const nextVisible = getVisibleEntries({ ...t, selectedNames: names });
        const validAnchor = (name: string | undefined) =>
          name ? nextVisible.findIndex((e) => e.name === name) : -1;
        // Keep anchorIndex pointing at the same file when selection set is preserved.
        const prevVis = getVisibleEntries(t);
        const prevAnchorName = prevVis[t.anchorIndex]?.name;
        const anchorIdx = validAnchor(prevAnchorName);
        return {
          ...t,
          selectedNames: names,
          focusIndex: nextFocus,
          anchorIndex: anchorIdx >= 0 ? anchorIdx : nextFocus,
        };
      })
    );
  },

  setFocusIndex: (paneId, index) => {
    const tab = get().getActiveTab(paneId);
    set((state) =>
      updateTab(state, paneId, tab.id, (t) => ({
        ...t,
        focusIndex: index,
      }))
    );
  },

  clearNavigationError: (paneId, tabId) => {
    set((state) => {
      const pane = state[paneId];
      const targetId = tabId ?? pane.activeTabId;
      return updateTab(state, paneId, targetId, (t) =>
        t.navigationError ? { ...t, navigationError: null } : t
      );
    });
  },

  retryNavigationTarget: async (paneId, tabId) => {
    const pane = get()[paneId];
    const tab = tabId
      ? pane.tabs.find((t) => t.id === tabId)
      : get().getActiveTab(paneId);
    const navErr = tab?.navigationError;
    if (!tab || !navErr) return;
    // Replay the exact original loadDirectory request (same rawPath, literal baseDir, pushHistory, expandEnv, historyIndex...).
    await get().loadDirectory(paneId, tab.id, navErr.rawPath, {
      ...navErr.options,
      ...(navErr.baseDir ? { basePath: navErr.baseDir } : {}),
    });
  },

  clearPendingScroll: (paneId, tabId) => {
    set((state) =>
      updateTab(state, paneId, tabId, (t) => ({
        ...t,
        pendingScrollToName: null,
      }))
    );
  },

  startRename: (paneId, name) => {
    const tab = get().getActiveTab(paneId);
    const visible = getVisibleEntries(tab);
    let targetName = name;
    if (!targetName) {
      if (tab.focusIndex >= 0 && tab.focusIndex < visible.length) {
        const focused = visible[tab.focusIndex];
        if (tab.selectedNames.has(focused.name)) {
          targetName = focused.name;
        }
      }
      if (!targetName && tab.selectedNames.size > 0) {
        targetName = [...tab.selectedNames][0];
      }
    }
    if (!targetName) return;
    set((state) =>
      updateTab(state, paneId, tab.id, (t) => ({
        ...t,
        renamingName: targetName!,
      }))
    );
  },

  cancelRename: (paneId) => {
    const tab = get().getActiveTab(paneId);
    if (!tab.renamingName) return;
    set((state) =>
      updateTab(state, paneId, tab.id, (t) => ({
        ...t,
        renamingName: null,
      }))
    );
  },

  commitRename: async (paneId, oldName, rawNewName) => {
    const tab = get().getActiveTab(paneId);
    const newName = rawNewName.trim();
    if (!newName || newName === oldName) {
      get().cancelRename(paneId);
      return;
    }
    const existingEntry = tab.entries.find((e) => e.name === oldName);
    if (!existingEntry) {
      get().cancelRename(paneId);
      return;
    }
    const oldPath = joinPath(tab.path, existingEntry.name);
    try {
      const updated = await api.renameEntry({ oldPath, newName });
      set((state) =>
        updateTab(state, paneId, tab.id, (t) => ({
          ...t,
          renamingName: null,
          selectedNames: new Set([updated.name]),
          pendingScrollToName: updated.name,
        }))
      );
      await get().refreshTab(paneId, tab.id, true);
    } catch (err) {
      useUiStore
        .getState()
        .addToast("error", `重命名失败：${extractErrorMessage(err)}`);
      get().cancelRename(paneId);
    }
  },
}));
