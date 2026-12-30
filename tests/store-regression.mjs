import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(
  path.join(root, "node_modules/.pnpm/node_modules/_resolve.js")
);
const esbuild = require("esbuild");

const mockCorePath = path.join(os.tmpdir(), `plume-mock-core-${Date.now()}.mjs`);
fs.writeFileSync(
  mockCorePath,
  `export const pendingCalls = [];
export const recordedCalls = [];
export function __setListHandler(fn) { globalThis.__plumeListHandler = fn; }
export async function invoke(cmd, args) {
  recordedCalls.push({ cmd, args });
  if (cmd === "list_directory") {
    if (globalThis.__plumeListHandler) return globalThis.__plumeListHandler(args);
    throw new Error("unexpected list_directory");
  }
  if (cmd === "sort_entries") {
    if (globalThis.__plumeSortHandler) return globalThis.__plumeSortHandler(args);
    const arr = (args.entries || []).slice();
    arr.sort((a, b) => a.name.localeCompare(b.name));
    if (args.sortDir === "desc") arr.reverse();
    return Promise.resolve(arr);
  }
  if (cmd === "unwatch_directory" || cmd === "watch_directory" || cmd === "cancel_directory_load" || cmd === "invalidate_thumbnails" || cmd === "cancel_search") {
    return Promise.resolve(null);
  }
  return undefined;
}
export function __reset() {
  recordedCalls.length = 0;
  globalThis.__plumeListHandler = null;
  globalThis.__plumeSortHandler = null;
}
export function __setSortHandler(fn) { globalThis.__plumeSortHandler = fn; }
`,
  "utf8"
);

const testEntry = path.join(os.tmpdir(), `plume-test-entry-${Date.now()}.ts`);
fs.writeFileSync(
  testEntry,
  `
export { usePaneStore, getVisibleEntries } from ${JSON.stringify(
    path.join(root, "src/stores/usePaneStore.ts").replace(/\\/g, "/")
  )};
export { getSelectedEntries, openEntryAction } from ${JSON.stringify(
    path.join(root, "src/utils/fileActions.ts").replace(/\\/g, "/")
  )};
export { useUiStore } from ${JSON.stringify(
    path.join(root, "src/stores/useUiStore.ts").replace(/\\/g, "/")
  )};
export {
  isValidInternalDropTarget,
  resolveInternalTransferKind,
  isInsideOrEqualPath,
} from ${JSON.stringify(
    path.join(root, "src/utils/dragDrop.ts").replace(/\\/g, "/")
  )};
export { recordedCalls, __reset, __setListHandler, __setSortHandler } from ${JSON.stringify(
    mockCorePath.replace(/\\/g, "/")
  )};
export { TypeAheadMatcher } from ${JSON.stringify(path.join(root, "src/utils/typeAhead.ts").replace(/\\/g, "/"))};
export { computeViewZoom, computeViewZoomReset } from ${JSON.stringify(path.join(root, "src/utils/zoom.ts").replace(/\\/g, "/"))};
export { computeEffectiveLayout, isCompactToolbarWidth, allocateWithinBudget } from ${JSON.stringify(path.join(root, "src/utils/layout.ts").replace(/\\/g, "/"))};
export { isSuggestionValidForDraft, filterSuggestionsForDraft, normalizePathLexical, resolveParentDir, buildAutocompleteQuery, resolveAddressTab, resolveAddressInputPath, resolveLiteralAddressInputPath, inputHasEnvOrHome, buildAddressListRequest } from ${JSON.stringify(path.join(root, "src/utils/addressComplete.ts").replace(/\\/g, "/"))};
export { quantizeThumbSize, computeGridMetrics } from ${JSON.stringify(path.join(root, "src/utils/thumbPlan.ts").replace(/\\/g, "/"))};
export { resolveDetailColumns, DEFAULT_COLUMN_WIDTHS } from ${JSON.stringify(path.join(root, "src/utils/columnLayout.ts").replace(/\\/g, "/"))};
export { computeGridNavTarget, computeMarqueeIndices, computeTileTrackRect, computeMarqueeRect } from ${JSON.stringify(path.join(root, "src/utils/gridNav.ts").replace(/\\/g, "/"))};
export { gridTileMaxWidth } from ${JSON.stringify(path.join(root, "src/utils/thumbPlan.ts").replace(/\\/g, "/"))};
export { resolveEnterTarget } from ${JSON.stringify(path.join(root, "src/utils/fileActions.ts").replace(/\\/g, "/"))};
export { isBoundSearchCurrent, canJumpToSearchItem, normalizeSearchQuery, resolveScopeSelection } from ${JSON.stringify(path.join(root, "src/utils/searchSession.ts").replace(/\\/g, "/"))};
export { THIS_PC_PATH, isThisPcPath, baseName, parentPath, normalizeWinPath, splitBreadcrumbs, iconUrl, iconUrlSized, thumbUrl } from ${JSON.stringify(path.join(root, "src/utils/path.ts").replace(/\\/g, "/"))};
`,
  "utf8"
);

const mockPlugin = {
  name: "tauri-core-mock",
  setup(build) {
    build.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({
      path: mockCorePath,
    }));
    build.onResolve({ filter: /^@tauri-apps\/api\/event$/ }, () => ({
      path: "mock-event",
      namespace: "mock-event",
    }));
    build.onLoad({ filter: /.*/, namespace: "mock-event" }, () => ({
      contents: "export const listen = async () => () => {};",
      loader: "js",
    }));
  },
};

const outPath = path.join(os.tmpdir(), `plume-store-test-bundle-${Date.now()}.mjs`);
try {
  await esbuild.build({
    entryPoints: [testEntry],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: outPath,
    plugins: [mockPlugin],
    logLevel: "warning",
    absWorkingDir: root,
  });

  const mod = await import(pathToFileURL(outPath).href);
  const { usePaneStore, getSelectedEntries, useUiStore, recordedCalls, __reset } = mod;
  const {
    isValidInternalDropTarget,
    resolveInternalTransferKind,
    isInsideOrEqualPath,
  } = mod;

  // Minimal document shim for applyThemeClass in Node environment.
  if (typeof globalThis.document === "undefined") {
    const classes = new Set();
    globalThis.document = {
      documentElement: {
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
        },
      },
    };
  }

  const makeEntry = (name) => ({
    name,
    extension: name.includes(".") ? name.split(".").pop().toLowerCase() : "",
    size: 10,
    modifiedMs: 1,
    isDir: false,
    isHidden: false,
    isSystem: false,
    isSymlink: false,
    isReadonly: false,
  });

  const pendingResolvers = [];
  __reset();
  mod.__setListHandler(
    (args) =>
      new Promise((resolve, reject) => {
        pendingResolvers.push({ args, resolve, reject });
      })
  );

  const BS = String.fromCharCode(92);
  const store = () => usePaneStore.getState();
  const tabId = store().left.activeTabId;

  // 1. Initial load of A:\ completes.
  const loadA = store().loadDirectory("left", tabId, "A:\\", { pushHistory: false });
  assert.equal(pendingResolvers.length, 1);
  pendingResolvers[0].resolve({
    requestId: pendingResolvers[0].args.requestId,
    parentPath: "A:\\",
    entries: [makeEntry("same.txt"), makeEntry("%USERNAME%.txt")],
    totalCount: 2,
    elapsedMs: 3,
  });
  await loadA;

  let tab = store().getActiveTab("left");
  assert.equal(tab.path, "A:\\");
  assert.equal(tab.entries.length, 2);

  // Select same.txt and %USERNAME%.txt
  store().selectSingle("left", 0);
  store().toggleSelect("left", 1);

  // 2. Start slow navigation to B:\ (still pending).
  const loadB = store().loadDirectory("left", tabId, "B:\\");
  const bReq = pendingResolvers[1];
  tab = store().getActiveTab("left");
  assert.equal(tab.loading, true);
  assert.equal(tab.path, "A:\\", "path must stay A:\\ while B:\\ loads");
  assert.equal(tab.loadingPath, "B:\\");
  assert.equal(tab.entries.length, 2, "old entries retained while loading");
  assert.equal(tab.renamingName, null, "inline rename cleared when navigating");

  const selWhileLoading = getSelectedEntries("left");
  assert.equal(selWhileLoading.dirPath, "A:\\");
  for (const p of selWhileLoading.paths) {
    assert.ok(p.startsWith("A:\\"), `path must belong to A:\\, got ${p}`);
    assert.ok(!p.startsWith("B:\\"));
  }

  // 3. Switch to C:\ before B:\ finishes; stale B:\ response must be discarded.
  const loadC = store().loadDirectory("left", tabId, "C:\\");
  const cReq = pendingResolvers[2];

  // Verify cancel_directory_load carried B's specific requestId (not unconditional).
  const cancelCalls = recordedCalls.filter((c) => c.cmd === "cancel_directory_load");
  assert.ok(cancelCalls.length >= 1);
  assert.equal(cancelCalls[cancelCalls.length - 1].args.requestId, bReq.args.requestId);

  // Resolve B first (out of order, stale)
  bReq.resolve({
    requestId: bReq.args.requestId,
    parentPath: "B:\\",
    entries: [makeEntry("wrong.txt")],
    totalCount: 1,
    elapsedMs: 20,
  });
  await loadB;
  tab = store().getActiveTab("left");
  assert.equal(tab.path, "A:\\", "late B:\\ response must be ignored");
  assert.ok(tab.entries.every((e) => e.name !== "wrong.txt"));

  // Resolve C (latest) -> path + entries commit together atomically.
  cReq.resolve({
    requestId: cReq.args.requestId,
    parentPath: "C:\\",
    entries: [makeEntry("c_only.txt")],
    totalCount: 1,
    elapsedMs: 5,
  });
  await loadC;
  tab = store().getActiveTab("left");
  assert.equal(tab.path, "C:\\");
  assert.equal(tab.loadingPath, null);
  assert.equal(tab.entries.length, 1);
  assert.equal(tab.entries[0].name, "c_only.txt");
  assert.ok(tab.history.includes("C:\\"), "history updated on successful commit");

  // 4. Failed navigation keeps prior valid path + entries together (no mismatch).
  const loadFail = store().loadDirectory("left", tabId, "Z:\\missing");
  const fReq = pendingResolvers[3];
  assert.equal(store().getActiveTab("left").path, "C:\\");
  fReq.reject({ code: "NotFound", message: "path missing" });
  await loadFail;
  tab = store().getActiveTab("left");
  assert.equal(tab.path, "C:\\");
  assert.equal(tab.entries[0].name, "c_only.txt");
  assert.equal(tab.error, null, "failed navigation to another target must NOT mark current directory as broken");
  assert.ok(tab.navigationError, "failed navigation sets navigationError banner state");
  assert.ok(tab.navigationError.targetPath.includes("missing"), "navigationError remembers failed target for retry");

  // 5. Cancelled error never sets tab.error.
  const loadCancel = store().loadDirectory("left", tabId, "D:\\slow");
  const dReq = pendingResolvers[4];
  dReq.reject({ code: "Cancelled", message: "cancelled" });
  await loadCancel;
  tab = store().getActiveTab("left");
  assert.equal(tab.error, null, "Cancelled is not a user-facing error");
  assert.equal(tab.path, "C:\\");

  // 6. expandEnv only sent when explicitly requested (address bar), not on normal navigation.
  __reset();
  pendingResolvers.length = 0;
  mod.__setListHandler(
    (args) =>
      new Promise((resolve, reject) => {
        pendingResolvers.push({ args, resolve, reject });
      })
  );
  const pNormal = store().navigate("left", "%USERNAME%");
  pendingResolvers[0].reject({ code: "Cancelled", message: "stop" });
  await pNormal;
  const normalListCall = recordedCalls.find((c) => c.cmd === "list_directory");
  assert.equal(normalListCall.args.expandEnv, undefined, "normal navigation must not expand env");
  assert.equal(normalListCall.args.path, "%USERNAME%");

  __reset();
  pendingResolvers.length = 0;
  mod.__setListHandler(
    (args) =>
      new Promise((resolve, reject) => {
        pendingResolvers.push({ args, resolve, reject });
      })
  );
  const pExpand = store().navigate("left", "%USERPROFILE%\\Downloads", undefined, {
    expandEnv: true,
  });
  pendingResolvers[0].reject({ code: "Cancelled", message: "stop" });
  await pExpand;
  const expandListCall = recordedCalls.find((c) => c.cmd === "list_directory");
  assert.equal(expandListCall.args.expandEnv, true);

  // 7. Pointer drag drop rules: never drop folder into itself or descendant.
  assert.equal(isValidInternalDropTarget(["C:\\work\\proj"], "C:\\work\\proj"), false);
  assert.equal(isValidInternalDropTarget(["C:\\a.txt"], "plume://this-pc"), false, "THIS_PC background is not a drop destination");
  assert.equal(isValidInternalDropTarget(["C:\\work\\proj"], "C:\\work\\proj\\sub"), false);
  assert.equal(isValidInternalDropTarget(["C:\\work\\proj"], "C:\\other"), true);
  assert.equal(isInsideOrEqualPath("C:\\work\\proj2", "C:\\work\\proj"), false, "prefix sibling is not descendant");
  assert.equal(resolveInternalTransferKind(false, false, "C:\\a.txt", "C:\\b"), "move");
  assert.equal(resolveInternalTransferKind(false, false, "C:\\a.txt", "D:\\b"), "copy");
  assert.equal(resolveInternalTransferKind(true, false, "C:\\a.txt", "C:\\b"), "copy");
  assert.equal(resolveInternalTransferKind(false, true, "C:\\a.txt", "D:\\b"), "move");

  // 8. Background refresh (watcher fs:dir-changed / transfer completed) arriving
  //    while navigating A -> B must NEVER cancel B's navigation, and must end up at B.
  __reset();
  pendingResolvers.length = 0;
  mod.__setListHandler(
    (args) =>
      new Promise((resolve, reject) => {
        pendingResolvers.push({ args, resolve, reject });
      })
  );

  // Currently on C:\. Navigate to B:\ (slow).
  const navToB = store().navigate("left", "B:\\");
  assert.equal(pendingResolvers.length, 1, "navigation to B starts 1 list_directory call");
  const bNavCall = pendingResolvers[0];

  // Simulate directory watcher event for OLD directory C:\ (A's watcher refresh).
  store().refreshByPath("C:\\");
  // Also simulate direct refreshTab on the same tab + refreshAllVisibleTabs + transfer complete refresh.
  const rTabPromise = store().refreshTab("left", tabId, true);
  store().refreshAllVisibleTabs();

  // Give microtasks / short timers a chance to run (they must defer while B is loading).
  await new Promise((r) => setTimeout(r, 80));
  const myRefreshKey = `${tabId}::refresh`;
  const refreshCallsDuringNav = recordedCalls.filter(
    (c) => c.cmd === "list_directory" && c.args.tabId === myRefreshKey
  );
  assert.equal(
    refreshCallsDuringNav.length,
    0,
    "background refresh must NOT dispatch list_directory while navigation A->B is in flight"
  );
  const cancelDuringNav = recordedCalls.filter(
    (c) => c.cmd === "cancel_directory_load" && c.args.requestId === bNavCall.args.requestId
  );
  assert.equal(cancelDuringNav.length, 0, "A's background refresh must NOT cancel navigation to B");

  tab = store().getActiveTab("left");
  assert.equal(tab.loadingPath, "B:\\", "navigation target B must remain the active loadingPath");
  assert.equal(tab.requestId, bNavCall.args.requestId, "navigation requestId must not be replaced by refresh");

  // B navigation finishes.
  bNavCall.resolve({
    requestId: bNavCall.args.requestId,
    parentPath: "B:\\",
    entries: [makeEntry("in_b.txt")],
    totalCount: 1,
    elapsedMs: 12,
  });
  await navToB;
  assert.equal(store().getActiveTab("left").path, "B:\\", "after B commits, current path must be B:\\");

  // While navigation A->B was in flight, those background refreshes were SKIPPED
  // (not deferred-dispatched for the old tab requestId), so NO refresh for this
  // tab's `::refresh` key is pending right now.
  await new Promise((r) => setTimeout(r, 120));
  await rTabPromise;
  let afterSkipRefreshes = recordedCalls.filter(
    (c) => c.cmd === "list_directory" && c.args.tabId === myRefreshKey
  );
  assert.equal(
    afterSkipRefreshes.length,
    0,
    "background refresh triggered during navigation must be skipped, not fired afterwards for a stale generation"
  );
  assert.equal(store().getActiveTab("left").path, "B:\\");

  // A fresh refresh AFTER navigation commits runs on the committed path B:\\.
  const postNavRefresh = store().refreshTab("left", tabId, true);
  await new Promise((r) => setTimeout(r, 30));
  const deferredRefreshCalls = recordedCalls.filter(
    (c) => c.cmd === "list_directory" && c.args.tabId === myRefreshKey
  );
  assert.ok(deferredRefreshCalls.length >= 1, "post-navigation refresh should run");
  assert.ok(
    deferredRefreshCalls.every((c) => c.args.path === "B:\\"),
    `refresh must target B:\\, got ${JSON.stringify(deferredRefreshCalls.map((c) => c.args.path))}`
  );
  for (const req of pendingResolvers) {
    if (String(req.args.tabId).includes("::refresh")) {
      req.resolve({
        requestId: req.args.requestId,
        parentPath: "B:\\",
        entries: [makeEntry("in_b.txt"), makeEntry("new_in_b.txt")],
        totalCount: 2,
        elapsedMs: 4,
      });
    }
  }
  await postNavRefresh;
  tab = store().getActiveTab("left");
  assert.equal(tab.path, "B:\\");
  assert.ok(tab.entries.some((e) => e.name === "new_in_b.txt"), "refresh updates entries for current dir B");

  // 9. If user starts navigating B -> D WHILE a background refresh on B is in flight,
  //    the refresh result must NOT clobber the subsequent navigation to D.
  __reset();
  pendingResolvers.length = 0;
  mod.__setListHandler(
    (args) =>
      new Promise((resolve, reject) => {
        pendingResolvers.push({ args, resolve, reject });
      })
  );
  const bgRefreshPromise = store().refreshTab("left", tabId, true);
  await new Promise((r) => setTimeout(r, 30)); // allow background refresh IPC to dispatch
  const navToD = store().navigate("left", "D:\\");
  const dNavCall = pendingResolvers.find((r) => r.args.tabId === tabId && r.args.path === "D:\\");
  assert.ok(dNavCall, "navigation to D:\\ must dispatch immediately while background refresh is in flight");
  dNavCall.resolve({
    requestId: dNavCall.args.requestId,
    parentPath: "D:\\",
    entries: [makeEntry("in_d.txt")],
    totalCount: 1,
    elapsedMs: 8,
  });
  await navToD;
  for (const req of pendingResolvers) {
    if (req !== dNavCall) {
      req.resolve({
        requestId: req.args.requestId,
        parentPath: "B:\\",
        entries: [makeEntry("stale_b_entry.txt")],
        totalCount: 1,
        elapsedMs: 2,
      });
    }
  }
  await bgRefreshPromise;
  await new Promise((r) => setTimeout(r, 40));
  tab = store().getActiveTab("left");
  assert.equal(tab.path, "D:\\");
  assert.ok(tab.entries.every((e) => e.name !== "stale_b_entry.txt"));

  // 10. EXACT REVIEWER SCENARIO: Refresh on A hangs -> navigate A -> B -> A ->
  //     fresh A listing commits -> late refresh on A returns. Path matches A,
  //     but navigation requestId differs, so stale refresh MUST be discarded.
  __reset();
  pendingResolvers.length = 0;
  mod.__setListHandler(
    (args) =>
      new Promise((resolve, reject) => {
        pendingResolvers.push({ args, resolve, reject });
      })
  );
  const ensureA = store().navigate("left", "A:\\");
  const initAReq = pendingResolvers[pendingResolvers.length - 1];
  initAReq.resolve({
    requestId: initAReq.args.requestId,
    parentPath: "A:\\",
    entries: [makeEntry("a_initial.txt")],
    totalCount: 1,
    elapsedMs: 2,
  });
  await ensureA;
  const firstARequestId = store().getActiveTab("left").requestId;
  assert.equal(store().getActiveTab("left").path, "A:\\");

  // Start background refresh on A and leave it hanging.
  const hungRefreshA = store().refreshTab("left", tabId, true);
  await new Promise((r) => setTimeout(r, 30));
  const hungRefreshReq = pendingResolvers.find(
    (r) => r.args.tabId === myRefreshKey && r.args.path === "A:\\"
  );
  assert.ok(hungRefreshReq, "background refresh for A must have started on dedicated ::refresh key");

  // User navigates A -> B (resolves).
  const goB = store().navigate("left", "B:\\");
  const bReq10 = pendingResolvers.find((r) => r.args.tabId === tabId && r.args.path === "B:\\");
  assert.ok(bReq10);
  bReq10.resolve({
    requestId: bReq10.args.requestId,
    parentPath: "B:\\",
    entries: [makeEntry("b_file.txt")],
    totalCount: 1,
    elapsedMs: 5,
  });
  await goB;
  assert.equal(store().getActiveTab("left").path, "B:\\");

  // User navigates back B -> A (resolves with fresh A listing).
  const goA2 = store().navigate("left", "A:\\");
  const aReq2 = pendingResolvers.filter((r) => r.args.tabId === tabId && r.args.path === "A:\\").pop();
  assert.ok(aReq2 && aReq2.args.requestId > firstARequestId, "second visit to A has a newer navigation requestId");
  aReq2.resolve({
    requestId: aReq2.args.requestId,
    parentPath: "A:\\",
    entries: [makeEntry("a_fresh_after_return.txt"), makeEntry("shared.txt")],
    totalCount: 2,
    elapsedMs: 4,
  });
  await goA2;
  assert.equal(store().getActiveTab("left").path, "A:\\");
  assert.equal(store().getActiveTab("left").requestId, aReq2.args.requestId);

  // NOW the old hung refresh for A returns with stale contents.
  hungRefreshReq.resolve({
    requestId: hungRefreshReq.args.requestId,
    parentPath: "A:\\",
    entries: [makeEntry("a_stale_from_old_refresh.txt"), makeEntry("shared.txt")],
    totalCount: 2,
    elapsedMs: 99,
  });
  await hungRefreshA;
  tab = store().getActiveTab("left");
  assert.equal(tab.path, "A:\\", "path stays A:\\");
  assert.equal(tab.requestId, aReq2.args.requestId, "navigation requestId unchanged by stale refresh");
  assert.ok(
    tab.entries.some((e) => e.name === "a_fresh_after_return.txt"),
    "fresh A entries from second navigation must be preserved"
  );
  assert.ok(
    tab.entries.every((e) => e.name !== "a_stale_from_old_refresh.txt"),
    "stale refresh from before A->B->A round-trip must NOT overwrite current A listing"
  );

  // 11. Refresh triggered during A->B, then B->A before any refresh fired:
  //     no stale refresh may fire after return using old generation.
  __reset();
  pendingResolvers.length = 0;
  mod.__setListHandler(
    (args) =>
      new Promise((resolve, reject) => {
        pendingResolvers.push({ args, resolve, reject });
      })
  );
  const navB11 = store().navigate("left", "B:\\");
  const refDuringNav11 = store().refreshTab("left", tabId, true);
  const navA11 = store().navigate("left", "A:\\");
  const reqs11 = pendingResolvers.filter((r) => r.args.tabId === tabId);
  for (const r of reqs11) {
    r.resolve({
      requestId: r.args.requestId,
      parentPath: r.args.path,
      entries: [makeEntry(r.args.path === "A:\\" ? "latest_a_11.txt" : "b_11.txt")],
      totalCount: 1,
      elapsedMs: 3,
    });
  }
  await Promise.all([navB11, navA11, refDuringNav11]);
  await new Promise((r) => setTimeout(r, 80));
  tab = store().getActiveTab("left");
  assert.equal(tab.path, "A:\\");
  assert.ok(tab.entries.some((e) => e.name === "latest_a_11.txt"));

  // Also static guard: PreviewContent must call readTextPreview inside its effect body (not after an early return),
  // and oversized images must not buffer full blobs via fetchImageViaRanges.
  const previewSrc = fs.readFileSync(path.join(root, "src/components/PreviewPane/PreviewPane.tsx"), "utf8");
  assert.ok(previewSrc.includes(".readTextPreview({ path"), "PreviewContent source must call api.readTextPreview");
  assert.ok(!previewSrc.includes("fetchImageViaRanges"), "oversized images must not buffer full blobs via ranges");
  const effStart = previewSrc.indexOf("  useEffect(() => {");
  const effEnd = previewSrc.indexOf("  const openExternally = () => {");
  assert.ok(effStart !== -1 && effEnd > effStart, "effect boundaries must exist");
  const effSlice = previewSrc.slice(effStart, effEnd);
  const readPos = effSlice.indexOf(".readTextPreview(");
  const lastReturnPos = effSlice.lastIndexOf("return () =>");
  assert.ok(readPos !== -1, "readTextPreview call must be inside useEffect");
  assert.ok(lastReturnPos > readPos, "final cleanup return must come AFTER readTextPreview call, not before it");

  // 12. Default UI config: light theme + showHidden true + comfortable 136px defaults.
  {
    const u = useUiStore.getState();
    assert.equal(u.theme, "light", "default theme must be light");
    assert.equal(u.showHidden, true, "showHidden must default to true");
    assert.equal(u.thumbnailSize, 136, "default thumbnailSize must be 136");
    assert.equal(u.listDensity, "comfortable", "default listDensity must be comfortable");
    assert.equal(u.sidebarWidth, 228);
    assert.equal(u.previewWidth, 340);
    assert.equal(u.dualPaneRatio, 0.5);

    u.hydrateFromConfig({
      theme: "dark",
      dualPane: false,
      previewOpen: false,
      viewMode: "grid",
      thumbnailSize: 999,
      showHidden: false,
      showExtensions: true,
      columnWidths: { name: 340, modified: 150, type: 110, size: 96 },
      listDensity: "spacious",
    });
    assert.equal(useUiStore.getState().theme, "dark");
    assert.equal(useUiStore.getState().showHidden, false);
    assert.equal(useUiStore.getState().thumbnailSize, 280, "thumbnailSize clamped to 280");
    assert.equal(useUiStore.getState().listDensity, "spacious");
    assert.equal(document.documentElement.classList.contains("dark"), true);

    useUiStore.getState().setTheme("light");
    assert.equal(document.documentElement.classList.contains("dark"), false);

    useUiStore.getState().setSidebarWidth(9999);
    assert.equal(useUiStore.getState().sidebarWidth, 360);
    useUiStore.getState().setSidebarWidth(10);
    assert.equal(useUiStore.getState().sidebarWidth, 180);
    useUiStore.getState().setSidebarWidth(228);
    useUiStore.getState().setPreviewWidth(9999);
    assert.equal(useUiStore.getState().previewWidth, 560);
    useUiStore.getState().setPreviewWidth(340);
    useUiStore.getState().setDualPaneRatio(0.05);
    assert.equal(useUiStore.getState().dualPaneRatio, 0.25);
    useUiStore.getState().setDualPaneRatio(0.5);
  }

  // 13. Zoom range & view auto-linkage (pure functions + store applyZoomDirection).
  {
    const { computeViewZoom, computeViewZoomReset } = mod;
    let z = { viewMode: "list", thumbnailSize: 136, listDensity: "comfortable" };
    z = computeViewZoom(z, 1);
    assert.equal(z.listDensity, "spacious");
    assert.equal(z.viewMode, "list");
    z = computeViewZoom(z, 1);
    assert.equal(z.viewMode, "grid", "spacious list zoomed in must switch to grid");
    assert.equal(z.thumbnailSize, 136);

    z = computeViewZoom(z, 1);
    assert.equal(z.thumbnailSize, 152);
    for (let i = 0; i < 30; i++) z = computeViewZoom(z, 1);
    assert.equal(z.thumbnailSize, 280, "thumbnail size must cap at 280px");
    assert.equal(z.viewMode, "grid");

    for (let i = 0; i < 13; i++) z = computeViewZoom(z, -1);
    assert.equal(z.thumbnailSize, 72, "thumbnail size must floor at 72px before leaving grid");
    assert.equal(z.viewMode, "grid");
    z = computeViewZoom(z, -1);
    assert.equal(z.viewMode, "list", "72px grid zoomed out further must return to list view");
    assert.equal(z.listDensity, "comfortable");

    z = { viewMode: "list", thumbnailSize: 136, listDensity: "compact" };
    const z2 = computeViewZoom(z, -1);
    assert.equal(z2.listDensity, "compact");
    assert.equal(z2.viewMode, "list");
    assert.equal(computeViewZoomReset(z).thumbnailSize, 136);

    useUiStore.getState().setViewMode("list");
    useUiStore.getState().setListDensity("comfortable");
    useUiStore.getState().setThumbnailSize(136);
    useUiStore.getState().applyZoomDirection(1);
    assert.equal(useUiStore.getState().listDensity, "spacious");
    useUiStore.getState().applyZoomDirection(1);
    assert.equal(useUiStore.getState().viewMode, "grid");
    assert.ok(useUiStore.getState().zoomHud && useUiStore.getState().zoomHud.label.includes("缩略图"), "zoom HUD must show label");
    useUiStore.getState().setThumbnailSize(72);
    useUiStore.getState().applyZoomDirection(-1);
    assert.equal(useUiStore.getState().viewMode, "list", "store applyZoomDirection exits grid at 72px");

    useUiStore.getState().resetZoom();
    assert.equal(useUiStore.getState().thumbnailSize, 136);
    assert.equal(useUiStore.getState().listDensity, "comfortable");
    const hudKey = useUiStore.getState().zoomHud.key;
    useUiStore.getState().clearZoomHud(hudKey);
    assert.equal(useUiStore.getState().zoomHud, null);
  }

  // 14. Type-ahead matcher (800ms timeout + repeated char cycle + prefix matching).
  {
    const { TypeAheadMatcher } = mod;
    let fakeNow = 1000;
    const m = new TypeAheadMatcher(800, () => fakeNow);
    const names = ["Alpha.txt", "Beta.txt", "apple.md", "apricot.md", "Banana.zip", "config.ts"];

    assert.equal(m.feed("a", names, -1), 0, "'a' selects first a* item");
    fakeNow += 200;
    assert.equal(m.feed("a", names, 0), 2, "second 'a' cycles to next a* item (apple.md)");
    fakeNow += 200;
    assert.equal(m.feed("a", names, 2), 3, "third 'a' cycles to apricot.md");
    fakeNow += 200;
    assert.equal(m.feed("a", names, 3), 0, "cycle wraps around to Alpha.txt");

    fakeNow += 900;
    assert.equal(m.feed("b", names, 0), 1, "expired buffer starts fresh query 'b'");
    fakeNow += 100;
    assert.equal(m.feed("a", names, 1), 4, "buffer 'ba' matches Banana.zip");

    assert.equal(m.feed("z", names, -1), -1, "no match returns -1");
  }

  // 15. THIS_PC virtual path navigation (local commit, no list_directory, unwatch, history).
  {
    const { THIS_PC_PATH, isThisPcPath, baseName, parentPath, normalizeWinPath, splitBreadcrumbs } = mod;
    assert.equal(normalizeWinPath("plume://this-pc"), THIS_PC_PATH);
    assert.equal(isThisPcPath("PLUME://THIS-PC"), true);
    assert.equal(baseName(THIS_PC_PATH), "此电脑");
    assert.equal(parentPath(THIS_PC_PATH), null);
    assert.deepEqual(splitBreadcrumbs(THIS_PC_PATH), [{ label: "此电脑", path: THIS_PC_PATH }]);

    __reset();
    pendingResolvers.length = 0;
    mod.__setListHandler(
      (args) =>
        new Promise((resolve, reject) => {
          pendingResolvers.push({ args, resolve, reject });
        })
    );
    const navA15 = store().navigate("left", "A:\\");
    pendingResolvers[0].resolve({
      requestId: pendingResolvers[0].args.requestId,
      parentPath: "A:\\",
      entries: [makeEntry("a.txt")],
      totalCount: 1,
      elapsedMs: 2,
    });
    await navA15;
    assert.equal(store().getActiveTab("left").path, "A:\\");

    __reset();
    pendingResolvers.length = 0;
    mod.__setListHandler(
      (args) =>
        new Promise((resolve, reject) => {
          pendingResolvers.push({ args, resolve, reject });
        })
    );

    await store().navigate("left", THIS_PC_PATH);
    tab = store().getActiveTab("left");
    assert.equal(tab.path, THIS_PC_PATH);
    assert.equal(tab.title, "此电脑");
    assert.equal(tab.entries.length, 0);
    assert.equal(tab.loading, false);
    assert.equal(tab.loadingPath, null);
    assert.equal(
      recordedCalls.filter((c) => c.cmd === "list_directory").length,
      0,
      "THIS_PC navigation must NOT call list_directory"
    );
    assert.ok(
      recordedCalls.some((c) => c.cmd === "unwatch_directory" && c.args.tabId === tabId),
      "THIS_PC navigation must unwatch previous directory"
    );

    await store().refreshTab("left", tabId, true);
    store().refreshByPath(THIS_PC_PATH);
    await store().goUp("left");
    assert.equal(store().getActiveTab("left").path, THIS_PC_PATH);
    assert.equal(
      recordedCalls.filter((c) => c.cmd === "list_directory").length,
      0,
      "refresh/goUp on THIS_PC must not trigger list_directory"
    );

    const backP = store().goBack("left");
    assert.equal(pendingResolvers.length, 1, "goBack to A:\\ loads A:\\ normally");
    pendingResolvers[0].resolve({
      requestId: pendingResolvers[0].args.requestId,
      parentPath: "A:\\",
      entries: [makeEntry("a.txt")],
      totalCount: 1,
      elapsedMs: 2,
    });
    await backP;
    assert.equal(store().getActiveTab("left").path, "A:\\");

    const slowB = store().navigate("left", "B:\\");
    const bSlowReq = pendingResolvers[pendingResolvers.length - 1];
    await store().navigate("left", THIS_PC_PATH);
    assert.equal(store().getActiveTab("left").path, THIS_PC_PATH);
    const cancels15 = recordedCalls.filter(
      (c) => c.cmd === "cancel_directory_load" && c.args.requestId === bSlowReq.args.requestId
    );
    assert.ok(cancels15.length >= 1, "switching to THIS_PC cancels in-flight slow directory load");
    bSlowReq.resolve({
      requestId: bSlowReq.args.requestId,
      parentPath: "B:\\",
      entries: [makeEntry("late_b.txt")],
      totalCount: 1,
      elapsedMs: 99,
    });
    await slowB;
    assert.equal(store().getActiveTab("left").path, THIS_PC_PATH, "late B response cannot displace THIS_PC");

    const restoreP = store().navigate("left", "C:\\");
    const cRestore = pendingResolvers[pendingResolvers.length - 1];
    cRestore.resolve({
      requestId: cRestore.args.requestId,
      parentPath: "C:\\",
      entries: [],
      totalCount: 0,
      elapsedMs: 1,
    });
    await restoreP;
  }

  // 16. Narrow-window layout constraint (900x600 dual-pane + preview + max widths).
  {
    const { computeEffectiveLayout, isCompactToolbarWidth, allocateWithinBudget } = mod;

    const normal = computeEffectiveLayout({
      windowWidth: 1440, sidebarWidth: 228, previewWidth: 340, dualPane: false, previewOpen: true,
    });
    assert.equal(normal.sidebarWidth, 228);
    assert.equal(normal.previewWidth, 340);
    assert.equal(normal.fileAreaWidth, 1440 - 228 - 340);

    const narrow = computeEffectiveLayout({
      windowWidth: 900, sidebarWidth: 360, previewWidth: 560, dualPane: true, previewOpen: true,
    });
    assert.ok(narrow.sidebarWidth >= 96, `sidebar should stay usable, got ${narrow.sidebarWidth}`);
    assert.ok(narrow.previewWidth >= 96, `preview should stay usable, got ${narrow.previewWidth}`);
    assert.ok(narrow.sidebarWidth <= 360 && narrow.previewWidth <= 560);
    assert.ok(narrow.fileAreaWidth >= 300, `file area must be >= 300px on 900px window, got ${narrow.fileAreaWidth}`);
    assert.ok(
      narrow.sidebarWidth + narrow.previewWidth + narrow.fileAreaWidth <= 900,
      "sum of layout widths must fit inside 900px window"
    );

    const noPrev = computeEffectiveLayout({
      windowWidth: 600, sidebarWidth: 360, previewWidth: 560, dualPane: false, previewOpen: false,
    });
    assert.equal(noPrev.previewWidth, 0);
    assert.ok(noPrev.fileAreaWidth >= 200);

    for (const w of [640, 480, 320, 200]) {
      const l = computeEffectiveLayout({
        windowWidth: w, sidebarWidth: 360, previewWidth: 560, dualPane: true, previewOpen: true,
      });
      assert.ok(l.fileAreaWidth > 0, `fileAreaWidth must be > 0 at windowWidth=${w}`);
      assert.ok(l.sidebarWidth >= 0 && l.previewWidth >= 0);
      assert.ok(l.sidebarWidth + l.previewWidth + l.fileAreaWidth <= w + 1e-6);
    }

    for (let b = 10; b <= 900; b += 17) {
      const alloc = allocateWithinBudget([360, 560], [180, 260], b);
      assert.ok(alloc[0] >= 0 && alloc[1] >= 0);
      assert.ok(alloc[0] <= 360 + 1e-6 && alloc[1] <= 560 + 1e-6);
      assert.ok(alloc[0] + alloc[1] <= b + 1e-6);
    }

    assert.equal(isCompactToolbarWidth(900), true);
    assert.equal(isCompactToolbarWidth(1179), true);
    assert.equal(isCompactToolbarWidth(1180), false);
    assert.equal(isCompactToolbarWidth(1440), false);

    useUiStore.getState().setSidebarWidth(360);
    useUiStore.getState().setPreviewWidth(560);
    useUiStore.getState().setDualPaneRatio(0.7);
    useUiStore.getState().resetLayoutWidths();
    assert.equal(useUiStore.getState().sidebarWidth, 228);
    assert.equal(useUiStore.getState().previewWidth, 340);
    assert.equal(useUiStore.getState().dualPaneRatio, 0.5);
  }

  // 17. Address bar autocomplete stale-suggestion guard.
  {
    const { isSuggestionValidForDraft, filterSuggestionsForDraft } = mod;
    const alpha = { name: "AlphaDirTest", path: "C:\\dir\\AlphaDirTest" };
    const beta = { name: "BetaDirTest", path: "C:\\dir\\BetaDirTest" };
    const other = { name: "AlphaOther", path: "D:\\other\\AlphaOther" };
    const all = [alpha, beta, other];

    assert.equal(isSuggestionValidForDraft(alpha, "C:\\dir\\Al"), true);
    assert.equal(isSuggestionValidForDraft(alpha, "C:\\dir\\al"), true, "case-insensitive prefix match");
    assert.equal(isSuggestionValidForDraft(alpha, "C:\\dir\\Be"), false, "Alpha must NOT match Be draft");
    assert.deepEqual(filterSuggestionsForDraft(all, "C:\\dir\\Be"), [beta]);
    assert.deepEqual(filterSuggestionsForDraft([alpha], "C:\\dir\\Be"), []);
    assert.equal(isSuggestionValidForDraft(other, "C:\\dir\\Al"), false);
    assert.equal(isSuggestionValidForDraft(alpha, ""), false);
    assert.equal(isSuggestionValidForDraft(alpha, "plume://this-pc"), false);

    const cDrive = { name: "C:", path: "C:\\" };
    assert.equal(isSuggestionValidForDraft(cDrive, "c"), true);
    assert.equal(isSuggestionValidForDraft(cDrive, "C:"), true);
    assert.equal(isSuggestionValidForDraft(cDrive, "d"), false);

    const envItem = { name: "AlphaEnv", path: "C:\\Users\\test\\AlphaEnv" };
    assert.equal(isSuggestionValidForDraft(envItem, "%USERPROFILE%\\Al"), true);
    assert.equal(isSuggestionValidForDraft(envItem, "%USERPROFILE%\\Be"), false);
  }

  // 18. Thumbnail size quantization & grid metrics (zero-refetch across tiers, crisp fallbacks).
  {
    const { quantizeThumbSize, computeGridMetrics } = mod;
    assert.equal(quantizeThumbSize(72), 96);
    assert.equal(quantizeThumbSize(96), 96);
    assert.equal(quantizeThumbSize(97), 160);
    assert.equal(quantizeThumbSize(136), 160);
    assert.equal(quantizeThumbSize(160), 160);
    assert.equal(quantizeThumbSize(161), 256);
    assert.equal(quantizeThumbSize(280), 256);
    assert.equal(quantizeThumbSize(NaN), 160, "NaN falls back to default tier 160");

    const m = computeGridMetrics(136, 800);
    assert.ok(m.columns >= 3, `expected >=3 columns at 800px for 136px thumbs, got ${m.columns}`);
    assert.equal(m.previewHeight, Math.round(136 * 0.82), "preview slot hugs thumbnail aspect ratio (balanced with HD icons)");
    assert.equal(m.rowHeight, m.previewHeight + 50, "row height = preview + fixed 2-line top-aligned label block");
    const mNarrow = computeGridMetrics(280, 200);
    assert.equal(mNarrow.columns, 1, "very narrow container still has >=1 column");

    // Grid view source guard: ALL entries (folders + zip/pdf/office) request thumb:// first, and no heavy card chrome.
    const gridSrc = fs.readFileSync(path.join(root, "src/components/FilePane/ThumbnailGridView.tsx"), "utf8");
    assert.ok(gridSrc.includes("thumbUrl(fullPath, thumbTier, thumbEpoch)"), "grid must request thumb:// for ALL entries (with refresh epoch)");
    assert.ok(!gridSrc.includes("isImageExt") && !gridSrc.includes("shouldThumb"), "grid must not restrict thumbs to image/video only");
    assert.ok(gridSrc.includes("iconUrlSized(entry, iconSize, dirPath)"), "grid fallback must use sized HD icons with real path");
    assert.ok(!gridSrc.includes('loading="lazy"'), "grid thumbnails must not use lazy loading on top of virtual list (causes stuck placeholders)");
    assert.ok(gridSrc.includes('stage === "thumb" && !thumbLoaded'), "placeholder icon must unmount once thumbnail loads");
    assert.ok(!gridSrc.includes("thumbLoaded ? 0 : 0.92"), "placeholder must not linger invisibly in DOM after thumb loads");
    assert.ok(gridSrc.includes("el.complete && el.naturalWidth > 0"), "cached image complete check must mark thumbnail loaded immediately");
    assert.ok(gridSrc.includes("topInContent >= viewTop && bottomInContent <= viewBottom"), "grid must never auto-scroll when focused item is already fully visible");
    assert.ok(!gridSrc.includes("boxShadow: \"var(--shadow-card)\""), "grid tiles must not use heavy card shadows");
    assert.ok(!gridSrc.includes("ring-[var(--accent)]/40") && !gridSrc.includes("ring-[var(--accent)]/65"), "selected/focused grid tiles must use soft rounded fill without bright blue rings (p2 parity)");
    assert.ok(gridSrc.includes("line-clamp-2") && gridSrc.includes("h-[34px]") && gridSrc.includes("leading-[17px]"), "label slot fixed at 34px (2 lines of 17px) so single/two-line names align");
    assert.ok(gridSrc.includes("pt-1.5 pb-1"), "tile compact vertical padding");

    // Adaptive detail columns: 4 cols on wide panes, 3 cols on medium, name+size on narrow dual-pane, never exceeding viewport.
    const { resolveDetailColumns, DEFAULT_COLUMN_WIDTHS } = mod;
    const wide = resolveDetailColumns(1000, DEFAULT_COLUMN_WIDTHS);
    assert.equal(wide.showModified && wide.showType && wide.showSize, true);
    assert.equal(wide.totalWidth, 1000, "wide columns fill exact viewport width with size hugging right edge");
    const dual900 = resolveDetailColumns(425, DEFAULT_COLUMN_WIDTHS);
    assert.equal(dual900.showType, false, "425px pane hides redundant type column");
    assert.equal(dual900.showModified, true, "425px pane keeps modified date");
    assert.equal(dual900.totalWidth, 425);
    assert.ok(dual900.name >= 120 && dual900.modified >= 124 && dual900.size >= 76);
    const narrowDual = resolveDetailColumns(183, DEFAULT_COLUMN_WIDTHS);
    assert.equal(narrowDual.showSize, true, "183px dual pane still shows Size alongside Name");
    assert.equal(narrowDual.showModified, false);
    assert.equal(narrowDual.totalWidth, 183);
    const tiny = resolveDetailColumns(120, DEFAULT_COLUMN_WIDTHS);
    assert.equal(tiny.showSize, false);
    assert.equal(tiny.totalWidth, 120);
    for (const vw of [80, 120, 169, 170, 183, 220, 300, 359, 360, 420, 559, 560, 900, 1440]) {
      const c = resolveDetailColumns(vw, DEFAULT_COLUMN_WIDTHS);
      assert.equal(c.totalWidth, vw, `totalWidth must equal viewportWidth ${vw}, got ${c.totalWidth}`);
      assert.ok(c.name >= 40, `name column must stay >=40px at ${vw}`);
    }

    // This PC status bar & filter guard: no misleading "0 个项目" and disabled filter input on This PC.
    const statusSrc = fs.readFileSync(path.join(root, "src/components/StatusBar/StatusBar.tsx"), "utf8");
    assert.ok(statusSrc.includes("isThisPc ? (") && statusSrc.includes("此电脑 · 磁盘与常用位置概览"), "StatusBar must show overview label on This PC");
    const filterSrc = fs.readFileSync(path.join(root, "src/components/Toolbar/FilterInput.tsx"), "utf8");
    assert.ok(filterSrc.includes("disabled={isThisPc}") && filterSrc.includes("focusTrigger === 0 || isThisPc"), "FilterInput disabled on This PC and ignores Ctrl+F focus");
  }

  // 19. 2D grid keyboard navigation & 2D marquee hit testing.
  {
    const { computeGridNavTarget, computeMarqueeIndices } = mod;
    // 4 columns, 11 items: indices 0..10 -> row0:0,1,2,3 row1:4,5,6,7 row2:8,9,10
    assert.equal(computeGridNavTarget({ currentIndex: 0, totalItems: 11, columns: 4, key: "ArrowRight" }), 1);
    assert.equal(computeGridNavTarget({ currentIndex: 3, totalItems: 11, columns: 4, key: "ArrowRight" }), 4);
    assert.equal(computeGridNavTarget({ currentIndex: 1, totalItems: 11, columns: 4, key: "ArrowDown" }), 5);
    assert.equal(computeGridNavTarget({ currentIndex: 9, totalItems: 11, columns: 4, key: "ArrowDown" }), 10, "clamps to last item");
    assert.equal(computeGridNavTarget({ currentIndex: 5, totalItems: 11, columns: 4, key: "ArrowUp" }), 1);
    assert.equal(computeGridNavTarget({ currentIndex: 1, totalItems: 11, columns: 4, key: "ArrowUp" }), 0, "clamps to 0");
    assert.equal(computeGridNavTarget({ currentIndex: -1, totalItems: 11, columns: 4, key: "ArrowUp" }), 10, "from unfocused ArrowUp selects last");
    assert.equal(computeGridNavTarget({ currentIndex: -1, totalItems: 11, columns: 4, key: "ArrowDown" }), 0);
    assert.equal(computeGridNavTarget({ currentIndex: 0, totalItems: 11, columns: 4, key: "PageDown", viewportRows: 2 }), 8);
    assert.equal(computeGridNavTarget({ currentIndex: 8, totalItems: 11, columns: 4, key: "PageUp", viewportRows: 2 }), 0);
    assert.equal(computeGridNavTarget({ currentIndex: 5, totalItems: 11, columns: 4, key: "Home" }), 0);
    assert.equal(computeGridNavTarget({ currentIndex: 5, totalItems: 11, columns: 4, key: "End" }), 10);
    assert.equal(computeGridNavTarget({ currentIndex: -1, totalItems: 0, columns: 4, key: "ArrowDown" }), -1);

    // Marquee over 2D area: column 0 of rows 0 and 1 (indices 0 and 4).
    // Cell x: 10 + c*100, width 90; row y: 10 + r*200, height 180.
    const hits = computeMarqueeIndices({
      rectX: 12, rectY: 12, rectW: 80, rectH: 380,
      totalItems: 11, columns: 4, rowPitch: 200,
      firstColX: 10, colPitch: 100, itemWidth: 90, itemHeight: 180, topOffset: 10,
    });
    assert.deepEqual(hits, [0, 4], `expected [0, 4] for left-column marquee, got ${JSON.stringify(hits)}`);

    // Drag upward-left across row 1 cols 1..2 selects 5,6.
    const hits2 = computeMarqueeIndices({
      rectX: 120, rectY: 240, rectW: 100, rectH: 80,
      totalItems: 11, columns: 4, rowPitch: 200,
      firstColX: 10, colPitch: 100, itemWidth: 90, itemHeight: 180,
    });
    assert.deepEqual(hits2, [5, 6]);
    assert.deepEqual(computeMarqueeIndices({
      rectX: 0, rectY: 0, rectW: 0, rectH: 0,
      totalItems: 11, columns: 4, rowPitch: 200, firstColX: 10, colPitch: 100, itemWidth: 90, itemHeight: 180,
    }), []);

    // topOffset shifts row 0; row gap between row 0 and row 1 must NOT select either item.
    const hitsGap = computeMarqueeIndices({
      rectX: 12, rectY: 190, rectW: 80, rectH: 20,
      totalItems: 11, columns: 4, rowPitch: 200,
      firstColX: 10, colPitch: 100, itemWidth: 90, itemHeight: 170, topOffset: 10,
    });
    assert.deepEqual(hitsGap, [], "marquee strictly inside 20px row gap selects nothing");

  }

  // 20. Lexical path normalization and '..' relative-path autocomplete.
  {
    const { normalizePathLexical, resolveParentDir, buildAutocompleteQuery, filterSuggestionsForDraft, isSuggestionValidForDraft } = mod;

    assert.equal(normalizePathLexical("C:\\a\\b\\..\\c"), "C:\\a\\c");
    assert.equal(normalizePathLexical("C:\\a\\b\\..\\..\\..\\c"), "C:\\c", "cannot climb above drive root");
    assert.equal(normalizePathLexical("D:/work/./sub/../"), "D:\\work");
    assert.equal(normalizePathLexical("\\\\server\\share\\a\\..\\b"), "\\\\server\\share\\b");
    assert.equal(normalizePathLexical("\\\\server\\share\\..\\b"), "\\\\server\\share\\b", "cannot climb above UNC share");

    assert.equal(resolveParentDir("..\\", "C:\\work\\proj\\src"), "C:\\work\\proj");
    assert.equal(resolveParentDir("sub\\..\\..\\", "C:\\work\\proj"), "C:\\work");

    const q1 = buildAutocompleteQuery("C:\\a\\b\\..\\Al", "C:\\work");
    assert.ok(q1 && !q1.isDriveShorthand);
    assert.equal(q1.parentQuery, "C:\\a");
    assert.equal(q1.prefix, "Al");

    const qRel = buildAutocompleteQuery("..\\Al", "C:\\work\\proj\\sub");
    assert.equal(qRel.parentQuery, "C:\\work\\proj");
    assert.equal(qRel.prefix, "Al");

    // Reviewer boundary case: '..' in draft previously failed parent comparison.
    const alpha = { name: "AlphaDir", path: "C:\\a\\AlphaDir" };
    const alphaInWork = { name: "AlphaWork", path: "C:\\work\\AlphaWork" };
    assert.equal(isSuggestionValidForDraft(alpha, "C:\\a\\b\\..\\Al"), true, "'..' in parent segment must match normalized parent");
    assert.equal(isSuggestionValidForDraft(alpha, "C:\\a\\b\\..\\Be"), false);
    assert.equal(isSuggestionValidForDraft(alphaInWork, "..\\Al", "C:\\work\\proj"), true, "relative '..\\' resolves against baseDir");
    // Same leaf prefix 'Al' from a different parent directory must NEVER be accepted.
    const staleFromOtherParent = { name: "AlphaOld", path: "C:\\old\\AlphaOld" };
    assert.equal(isSuggestionValidForDraft(staleFromOtherParent, "C:\\other\\Al", "C:\\other"), false, "candidate from different parent is invalid even with same prefix");
    assert.deepEqual(filterSuggestionsForDraft([staleFromOtherParent], "C:\\other\\Al", "C:\\other"), []);

    assert.deepEqual(
      filterSuggestionsForDraft([alpha, alphaInWork], "..\\Al", "C:\\work\\proj"),
      [alphaInWork]
    );
  }


    // iconUrl / iconUrlSized with real dirPath carry path= for native SIIGBF_ICONONLY icons.
    const { iconUrl, iconUrlSized, thumbUrl } = mod;
    const iconU = iconUrl({ name: "SC(1).zip", isDir: false, extension: "zip" }, "C:\\test dir");
    assert.ok(iconU.includes("name=zip") && iconU.includes("path=") && iconU.includes(encodeURIComponent("SC(1).zip")), "iconUrl includes real item path");
    const iconS = iconUrlSized({ name: "SC(1).zip", isDir: false, extension: "zip" }, 160, "C:\\test dir");
    assert.ok(iconS.includes("size=160") && iconS.includes("path="));
    assert.ok(thumbUrl("C:\\test dir\\sub", 160).includes("thumb.localhost"));

  assert.ok(previewSrc.includes("computeFileHash({ path, algorithm })"), "PreviewPane must call api.computeFileHash");

  // =========================================================================
  // 21. Sort safety: stale sort result cannot pollute a tab that navigated to B.
  // =========================================================================
  {
    __reset();
    const mkList = (dir, names) => ({
      requestId: 0,
      parentPath: dir,
      entries: names.map((n) => makeEntry(n)),
      totalCount: names.length,
      elapsedMs: 2,
    });
    const listHandlers = [];
    mod.__setListHandler((args) => new Promise((resolve) => {
      listHandlers.push({ args, resolve });
    }));
    const sortQueue = [];
    mod.__setSortHandler((args) => new Promise((resolve) => {
      const arr = args.entries.slice().sort((a, b) => a.name.localeCompare(b.name));
      if (args.sortDir === "desc") arr.reverse();
      sortQueue.push({ args, resolve, result: arr });
    }));

    // Fresh tab in A:\ loaded with unsorted entries ["zeta.txt","shared.txt","alpha.txt"].
    const tid = store().left.activeTabId;
    const pA = store().loadDirectory("left", tid, "A:\\", { pushHistory: false });
    listHandlers[0].resolve({ ...mkList("A:\\", ["zeta.txt", "shared.txt", "alpha.txt"]), requestId: listHandlers[0].args.requestId });
    await pA;
    assert.equal(store().getActiveTab("left").path, "A:\\");

    // Start slow sort in A.
    const slowSort = store().setSort("left", "size", "desc");
    assert.equal(sortQueue.length, 1, "sort_entries dispatched");

    // Navigate to B:\ and let B finish loading BEFORE A's sort returns.
    const pB = store().loadDirectory("left", tid, "B:\\", { pushHistory: true });
    listHandlers[1].resolve({ ...mkList("B:\\", ["b_only.txt", "shared.txt"]), requestId: listHandlers[1].args.requestId });
    await pB;

    // Now release A's late sort result!
    sortQueue[0].resolve(sortQueue[0].result);
    await slowSort;

    let cur = store().getActiveTab("left");
    assert.equal(cur.path, "B:\\", "tab path must stay B:\\");
    assert.deepEqual(cur.entries.map((e) => e.name).sort(), ["b_only.txt", "shared.txt"], "entries must remain B's files, never A's late sorted list");
    // Selecting shared.txt in the list must resolve to B:\shared.txt, never A:\shared.txt.
    const sharedIdx = cur.entries.findIndex((e) => e.name === "shared.txt");
    store().selectSingle("left", sharedIdx);
    const selB = getSelectedEntries("left");
    assert.deepEqual(selB.paths, ["B:\\shared.txt"], "operations on selected shared.txt must target B:\\shared.txt");
    recordedCalls.length = 0;
    await mod.openEntryAction("left", cur.entries.find((e) => e.name === "shared.txt"));
    const openCalls = recordedCalls.filter((c) => c.cmd === "open_item");
    assert.equal(openCalls.length, 1, "openEntryAction invokes open_item exactly once");
    assert.equal(openCalls[0].args.path, "B:\\shared.txt", "openEntryAction after late sort from A opens B:\\shared.txt, never A:\\shared.txt");

    // 22. Same-dir sort reversal restores focus and Shift anchor by identity.
    __reset();
    const listQ2 = [];
    mod.__setListHandler((args) => new Promise((resolve) => { listQ2.push({ args, resolve }); }));
    const sQ = [];
    mod.__setSortHandler((args) => {
      const arr = args.entries.slice().sort((a, b) => a.name.localeCompare(b.name));
      if (args.sortDir === "desc") arr.reverse();
      return Promise.resolve(arr);
    });
    const pInit = store().loadDirectory("left", tid, "C:\\sorttest", { pushHistory: false });
    listQ2[0].resolve({ ...mkList("C:\\sorttest", ["c.txt", "a.txt", "b.txt"]), requestId: listQ2[0].args.requestId });
    await pInit;
    // Position focus on b.txt, anchor on a.txt by name regardless of current tab sort order.
    const cur0 = store().getActiveTab("left");
    const idxA0 = cur0.entries.findIndex((e) => e.name === "a.txt");
    const idxB0 = cur0.entries.findIndex((e) => e.name === "b.txt");
    store().selectSingle("left", idxA0);
    store().selectRange("left", idxB0); // anchor a.txt, focus b.txt

    await store().setSort("left", "name", "desc");
    cur = store().getActiveTab("left");
    // desc order: c.txt (0), b.txt (1), a.txt (2)
    assert.equal(cur.entries.map((e) => e.name).join(","), "c.txt,b.txt,a.txt");
    assert.deepEqual([...cur.selectedNames].sort(), ["a.txt", "b.txt"]);
    assert.equal(cur.focusIndex, 1, "focus stays on b.txt by identity (index 1 in desc)");
    assert.equal(cur.entries[cur.focusIndex].name, "b.txt");
    assert.equal(cur.anchorIndex, 2, "anchor stays on a.txt by identity (index 2 in desc)");
    assert.equal(cur.entries[cur.anchorIndex].name, "a.txt");

    // Enter target after sort reversal must open the selected item, never a different unselected one.
    const visibleNow = mod.getVisibleEntries(cur);
    const enterTarget = mod.resolveEnterTarget(cur.selectedNames, cur.focusIndex, visibleNow);
    assert.equal(enterTarget && enterTarget.name, "b.txt", "Enter opens b.txt after sort, not whichever entry moved into old focusIndex");

    // Also: selected item at focusIndex out-of-range or unselected focus falls back to selectedNames item.
    const onlyB = new Set(["b.txt"]);
    assert.equal(mod.resolveEnterTarget(onlyB, 0, visibleNow)?.name, "b.txt", "Enter prefers selected item over unselected focusIndex");

    // 23. Out-of-order concurrent sorts: only the latest sort request commits.
    const sQ2 = [];
    mod.__setSortHandler((args) => new Promise((resolve) => {
      const arr = args.entries.slice().sort((a, b) => a.name.localeCompare(b.name));
      if (args.sortDir === "desc") arr.reverse();
      sQ2.push({ args, resolve, result: arr });
    }));
    const sort1 = store().setSort("left", "size", "asc");
    const sort2 = store().setSort("left", "name", "asc");
    sQ2[1].resolve(sQ2[1].result);
    await sort2;
    sQ2[0].resolve(sQ2[0].result);
    await sort1;
    cur = store().getActiveTab("left");
    assert.equal(cur.sortDir, "asc");
    assert.equal(cur.sortField, "name");

    // 24. Cross-directory navigateAndHighlight: pending scroll is committed ONLY together with target entries.
    __reset();
    mod.__setSortHandler(null);
    const listQ3 = [];
    mod.__setListHandler((args) => new Promise((resolve) => { listQ3.push({ args, resolve }); }));
    // Initial A:\ has filterQuery "zzz" active to prove cross-dir highlight clears filter so target stays visible.
    const pInitA = store().loadDirectory("left", tid, "A:\\", { pushHistory: false });
    listQ3[0].resolve({ ...mkList("A:\\", ["old_a.txt"]), requestId: listQ3[0].args.requestId });
    await pInitA;
    store().setFilter("left", "zzz");

    const jumpP = store().navigateAndHighlight("left", "D:\\target_dir", "marker_Beta.txt");
    assert.equal(listQ3.length, 2, "navigates to target dir");
    cur = store().getActiveTab("left");
    // While B is loading, pendingScrollToName is NOT exposed to old directory's view (won't be cleared or mis-scrolled).
    assert.equal(cur.pendingScrollToName, null, "pendingScrollToName not exposed while old directory entries still shown");
    assert.equal(cur.path, "A:\\");

    listQ3[1].resolve({ ...mkList("D:\\target_dir", ["marker_Alpha.txt", "other.txt", "marker_Beta.txt"]), requestId: listQ3[1].args.requestId });
    await jumpP;

    cur = store().getActiveTab("left");
    assert.equal(cur.path, "D:\\target_dir");
    assert.equal(cur.filterQuery, "", "filter cleared so highlighted target is visible");
    assert.deepEqual([...cur.selectedNames], ["marker_Beta.txt"]);
    assert.equal(cur.entries[cur.focusIndex]?.name, "marker_Beta.txt");
    assert.equal(cur.entries[cur.anchorIndex]?.name, "marker_Beta.txt");
    assert.equal(cur.pendingScrollToName, "marker_Beta.txt", "pendingScrollToName set atomically when destination entries commit");

    // Missing target in destination: selects nothing (never leaves stale selection on wrong item).
    store().clearPendingScroll("left", tid);
    const pMiss = store().navigateAndHighlight("left", "E:\\other_target", "does_not_exist.txt");
    listQ3[2].resolve({ ...mkList("E:\\other_target", ["marker_Beta.txt"]), requestId: listQ3[2].args.requestId });
    await pMiss;
    cur = store().getActiveTab("left");
    assert.equal(cur.path, "E:\\other_target");
    assert.equal(cur.selectedNames.size, 0);
    assert.equal(cur.pendingScrollToName, null);
  }

  // 25. Marquee matches centered tile rect (never selects tile when marquee only touches right track gap).
  {
    const { computeMarqueeIndices, computeTileTrackRect, gridTileMaxWidth } = mod;
    const trackWidth = 300;
    const tileMaxW = gridTileMaxWidth(136); // 164px
    const tr = computeTileTrackRect({ firstColX: 12, col: 0, colPitch: trackWidth + 14, trackWidth, tileMaxWidth: tileMaxW, top: 12, height: 160 });
    assert.equal(tr.left, 12 + (300 - 164) / 2);
    assert.equal(tr.right, tr.left + 164);

    const gapOnly = computeMarqueeIndices({
      rectX: tr.right + 6, rectY: 20, rectW: 60, rectH: 100,
      totalItems: 8, columns: 4, rowPitch: 174,
      firstColX: 12, colPitch: trackWidth + 14, itemWidth: trackWidth, itemHeight: 160,
      topOffset: 12, tileMaxWidth: tileMaxW,
    });
    assert.deepEqual(gapOnly, [], "marquee over empty space to the right of centered tile selects nothing");

    const hitTile = computeMarqueeIndices({
      rectX: tr.left + 10, rectY: 20, rectW: 30, rectH: 60,
      totalItems: 8, columns: 4, rowPitch: 174,
      firstColX: 12, colPitch: trackWidth + 14, itemWidth: trackWidth, itemHeight: 160,
      topOffset: 12, tileMaxWidth: tileMaxW,
    });
    assert.deepEqual(hitTile, [0], "marquee touching tile body selects it");

    assert.ok(mod.thumbUrl("C:\\p\\c", 256, 42).includes("epoch=42"));
  }

  // 26. Search session binding pure guards + SearchModal source guards.
  {
    const { isBoundSearchCurrent, canJumpToSearchItem, normalizeSearchQuery } = mod;
    const alphaRes = { results: [{ fullPath: "C:\\a\\marker_Alpha.txt" }] };
    const b0 = { reqId: 11, query: "marker_Alpha", scopePath: "C:\\a", data: alphaRes };
    assert.equal(isBoundSearchCurrent(b0, { reqId: 11, query: "  marker_Alpha ", scopePath: "C:\\a" }), true);
    assert.equal(isBoundSearchCurrent(b0, { reqId: 12, query: "marker_Beta", scopePath: "C:\\a" }), false);
    assert.equal(canJumpToSearchItem(b0, { reqId: 12, query: "marker_Beta", scopePath: "C:\\a" }, "C:\\a\\marker_Alpha.txt"), false, "stale Alpha cannot jump under Beta query");
    assert.equal(canJumpToSearchItem(b0, { reqId: 11, query: "marker_Alpha", scopePath: "C:\\a" }, "C:\\a\\marker_Alpha.txt"), true);
    assert.equal(normalizeSearchQuery("  x "), "x");

    const searchModalSrc = fs.readFileSync(path.join(root, "src/components/SearchModal/SearchModal.tsx"), "utf8");
    assert.ok(searchModalSrc.includes("invalidateResultsNow(val, scopePath)"), "SearchModal onChange synchronously invalidates old results");
    assert.ok(searchModalSrc.includes("canJumpToSearchItem("), "SearchModal jumpToItem re-checks binding ref before navigating");
    assert.ok(searchModalSrc.includes("boundRespRef.current = next"), "SearchModal keeps sync ref updated");
  }

  // 27. Address Tab completion decision: partial prefix never commits on Tab, stale candidates never used.
  {
    const { resolveAddressTab } = mod;
    const alphaItems = [{ name: "AlphaDir", path: "C:\\base\\AlphaDir" }];
    const betaItems = [{ name: "BetaDir", path: "C:\\base\\BetaDir" }];

    // Old Alpha candidates while draft is already `..\\Be` -> ignored; no commit on partial prefix.
    const staleTab = resolveAddressTab("..\\Be", alphaItems, "C:\\base\\child");
    assert.equal(staleTab.kind, "noop", "stale Alpha candidate for Be must not complete and partial Be must NOT commit");

    // After Beta items arrive, Tab completes into input (never navigates away).
    const betaTab = resolveAddressTab("..\\Be", betaItems, "C:\\base\\child");
    assert.equal(betaTab.kind, "complete");
    assert.equal(betaTab.nextDraft.toLowerCase(), ["c:", "base", "betadir", ""].join(String.fromCharCode(92)), "Beta Tab completes BetaDir path");

    // Tab NEVER commits/navigates — not even for complete directory paths with trailing backslash.
    assert.equal(resolveAddressTab("C:\\base\\BetaDir\\", [], "C:\\base").kind, "noop", "Tab must never navigate into a directory");
    assert.equal(resolveAddressTab("..", [], "C:\\base\\child").kind, "noop", "Tab on '..' must never navigate");
    // Partial absolute path with no candidates does NOT commit.
    assert.equal(resolveAddressTab("C:\\base\\Al", [], "C:\\base").kind, "noop");
    const abSrc = fs.readFileSync(path.join(root, "src/components/Toolbar/AddressBar.tsx"), "utf8");
    assert.ok(abSrc.includes("const filterBase = baseDir;") && !abSrc.includes('draft.includes("%") || draft.includes("~")'), "AddressBar always validates relative suggestions against current baseDir with unified env-literal rule");
    assert.ok(abSrc.includes("const acReq = q.request ?? buildAddressListRequest(") && !abSrc.includes("expandEnv: true,\n      })"), "AddressBar autocomplete uses shared buildAddressListRequest rather than unconditional expandEnv:true");
    assert.ok(abSrc.includes("handleTabKey()"), "AddressBar Tab routes through handleTabKey (never commits partial path directly)");
  }



  // 28. Sort vs Refresh races: version binding & current sort-condition verification.
  {
    const { __setListHandler, __setSortHandler } = mod;
    const store = () => usePaneStore.getState();
    const tid28Init = store().getActiveTab("left").id;
    const entriesA = [
      { name: "a.txt", extension: "txt", size: 10, modifiedMs: 1, isDir: false, isHidden: false, isSystem: false, isSymlink: false, isReadonly: false },
      { name: "b.txt", extension: "txt", size: 30, modifiedMs: 2, isDir: false, isHidden: false, isSystem: false, isSymlink: false, isReadonly: false },
      { name: "c.txt", extension: "txt", size: 20, modifiedMs: 3, isDir: false, isHidden: false, isSystem: false, isSymlink: false, isReadonly: false },
    ];
    // Initial load resolves with name asc
    const sortBy = (arr, field, dir) => {
      const out = arr.slice().sort((x, y) => field === "size" ? x.size - y.size : x.name.localeCompare(y.name));
      return dir === "desc" ? out.reverse() : out;
    };
    __setListHandler(async (args) => ({ requestId: args.requestId, parentPath: "R:" + BS + "race", entries: entriesA, totalCount: entriesA.length, elapsedMs: 1 }));
    __setSortHandler(async (args) => sortBy(args.entries, args.sortField || "name", args.sortDir || "asc"));
    await store().loadDirectory("left", tid28Init, "R:" + BS + "race", { pushHistory: false });
    const tabId28 = tid28Init;

    // Case A: slow refresh started in name-asc; user sorts size-desc; then late asc refresh arrives.
    let pendingListResolve = null;
    __setListHandler((args) => new Promise((resolve) => { pendingListResolve = () => resolve({ requestId: args.requestId, parentPath: args.path, entries: args.sortDir === "desc" ? sortBy(entriesA, "name", "desc") : sortBy(entriesA, "name", "asc"), totalCount: 3, elapsedMs: 1 }); }));
    const slowRefresh = store().refreshTab("left", tabId28, true, false);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(store().getActiveTab("left").sortField, "name");
    // User changes sort to size desc (immediate sort)
    await store().setSort("left", "size", "desc");
    assert.deepEqual(mod.getVisibleEntries(store().getActiveTab("left")).map((e) => e.name), ["b.txt", "c.txt", "a.txt"]);
    // Now late asc refresh returns: MUST respect current sort condition (size desc) and keep header in sync
    pendingListResolve();
    await slowRefresh;
    const tAfterA = store().getActiveTab("left");
    assert.equal(tAfterA.sortDir, "desc", "header sortDir stays desc");
    assert.deepEqual(mod.getVisibleEntries(tAfterA).map((e) => e.name), ["b.txt", "c.txt", "a.txt"], "late name-asc refresh re-sorted with current size-desc before committing");

    // Case B: two overlapping refreshes + slow sort retry must NEVER resurrect removed entries.
    const curEntriesB = [
      { name: "keep1.txt", extension: "txt", size: 5, modifiedMs: 1, isDir: false, isHidden: false, isSystem: false, isSymlink: false, isReadonly: false },
      { name: "removed.txt", extension: "txt", size: 50, modifiedMs: 2, isDir: false, isHidden: false, isSystem: false, isSymlink: false, isReadonly: false },
      { name: "keep2.txt", extension: "txt", size: 15, modifiedMs: 3, isDir: false, isHidden: false, isSystem: false, isSymlink: false, isReadonly: false },
    ];
    // Set initial entries with B present via loadDirectory
    __setListHandler(async (args) => ({ requestId: args.requestId, parentPath: args.path, entries: curEntriesB, totalCount: 3, elapsedMs: 1 }));
    __setSortHandler(async (args) => sortBy(args.entries, args.sortField || "name", args.sortDir || "asc"));
    await store().loadDirectory("left", tabId28, "R:" + BS + "race", { silent: true });
    assert.ok(store().getActiveTab("left").entries.some((e) => e.name === "removed.txt"));

    // Queue list requests so we can resolve refresh1 AFTER refresh2 (out of order)
    const listQueue = [];
    __setListHandler((args) => new Promise((resolve) => { listQueue.push({ args, resolve }); }));
    const r1 = store().refreshTab("left", tabId28, true, false);
    await new Promise((r) => setTimeout(r, 5));
    // Make refresh1 resolve first with fresh-enough list, then start a slow sort while refresh2 happens
    // Better exact reviewer scenario: start refresh1 (pending), start slow sort, refresh2 commits without removed.txt, then slow sort (or retry) resolves with old list containing removed.txt.
    // To avoid refresh coalescing skipping r1, run them sequentially with explicit state setup:
    listQueue[0].resolve({ requestId: listQueue[0].args.requestId, parentPath: "R:" + BS + "race", entries: curEntriesB, totalCount: 3, elapsedMs: 1 });
    await r1;

    // Now slow sort starts on snapshot containing removed.txt
    const sortQueue = [];
    __setSortHandler((args) => new Promise((resolve) => { sortQueue.push({ args, resolve }); }));
    const slowSortP = store().setSort("left", "size", "asc");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(sortQueue.length, 1, "slow sort dispatched once");
    assert.ok(sortQueue[0].args.entries.some((e) => e.name === "removed.txt"));

    // Meanwhile refresh commits list WITHOUT removed.txt (and with a brand-new file new_file.txt)
    const freshOnly = [
      { name: "keep1.txt", extension: "txt", size: 5, modifiedMs: 1, isDir: false, isHidden: false, isSystem: false, isSymlink: false, isReadonly: false },
      { name: "keep2.txt", extension: "txt", size: 15, modifiedMs: 3, isDir: false, isHidden: false, isSystem: false, isSymlink: false, isReadonly: false },
      { name: "new_file.txt", extension: "txt", size: 8, modifiedMs: 4, isDir: false, isHidden: false, isSystem: false, isSymlink: false, isReadonly: false },
    ];
    __setListHandler(async (args) => ({ requestId: args.requestId, parentPath: args.path, entries: freshOnly, totalCount: freshOnly.length, elapsedMs: 1 }));
    await store().refreshTab("left", tabId28, true, false);
    assert.ok(!store().getActiveTab("left").entries.some((e) => e.name === "removed.txt"));

    // Resolve stale slow sort with its OLD sorted snapshot (containing removed.txt, missing new_file.txt)
    sortQueue[0].resolve(sortBy(sortQueue[0].args.entries, sortQueue[0].args.sortField, sortQueue[0].args.sortDir));
    await new Promise((r) => setTimeout(r, 10));
    // Sort retry should have queued a second sort on the FRESH entries
    assert.equal(sortQueue.length, 2, "stale sort detected entriesVersion mismatch and re-sorted fresh entries");
    assert.ok(!sortQueue[1].args.entries.some((e) => e.name === "removed.txt"), "retry input contains no removed.txt");
    assert.ok(sortQueue[1].args.entries.some((e) => e.name === "new_file.txt"), "retry input includes new_file.txt");
    sortQueue[1].resolve(sortBy(sortQueue[1].args.entries, sortQueue[1].args.sortField, sortQueue[1].args.sortDir));
    await slowSortP;

    const finalNamesB = store().getActiveTab("left").entries.map((e) => e.name);
    assert.ok(!finalNamesB.includes("removed.txt"), "removed.txt NEVER resurrected by late sort");
    assert.ok(finalNamesB.includes("new_file.txt"), "new_file.txt kept after sort");
    assert.deepEqual(finalNamesB, ["keep1.txt", "new_file.txt", "keep2.txt"], "final order sorted by size asc");

    // Restore default sort handlers
    __setListHandler(null);
    __setSortHandler(null);
  }

  // 29. Marquee coordinates stay anchored to canvas & pointer after scrolling 210px mid-drag.
  {
    const { computeMarqueeRect } = mod;
    // Initial canvas top on screen = 300; scrollTop = 0 -> start at clientY=320 => content Y = 20.
    const cRect0Top = 300;
    const startX = 50, startY = 20; // clientX 350 - cRect.left(300)
    // User scrolls 210px down: canvas top on screen becomes 300 - 210 = 90.
    const cRectScrolledTop = cRect0Top - 210;
    // Pointer still at clientY = 420 (i.e. 100px lower on screen):
    const curClientY = 420;
    const curY = curClientY - cRectScrolledTop; // content Y = 330
    const r = computeMarqueeRect(startX, startY, 200, curY);
    assert.equal(r.y, 20);
    assert.equal(r.h, 310);
    // Screen-space edge right above pointer must equal pointer's clientY EXACTLY (offset = 0px, NOT 210px):
    const pointerScreenY = cRectScrolledTop + (r.y + r.h);
    assert.equal(pointerScreenY, curClientY, "marquee bottom edge sits exactly at pointer after 210px scroll");
    // Content-anchored start edge stays at the original content position (scrolled up 210px to screen 110):
    const startScreenY = cRectScrolledTop + r.y;
    assert.equal(startScreenY, 110, "marquee start edge scrolls with content (300 + 20 - 210 = 110)");

    const tgSrc = fs.readFileSync(path.join(root, "src/components/FilePane/ThumbnailGridView.tsx"), "utf8");
    assert.ok(tgSrc.includes("const cRect = canvas.getBoundingClientRect();\n      const curX"), "marquee re-reads fresh canvas rect inside updateMarqueeAt");
    assert.ok(tgSrc.includes('el.addEventListener("scroll", onScroll'), "marquee listens to scroll events during drag");
  }

  // 30. Search scope repeated click & drive-root same-path scope switching.
  {
    const { resolveScopeSelection } = mod;
    const computeScope = (mode) => mode === "current" ? "C:" + BS : mode === "drive" ? "C:" + BS : "";

    const repeatClick = resolveScopeSelection("current", "current", computeScope);
    assert.equal(repeatClick.shouldInvalidate, false, "clicking already-selected 'current' scope must NOT clear results");

    const rootCross = resolveScopeSelection("current", "drive", computeScope);
    assert.equal(rootCross.shouldInvalidate, false, "at C:\\ root, current and drive resolve to same path -> do not clear results");
    assert.equal(rootCross.nextScopeMode, "drive");

    const realSwitch = resolveScopeSelection("current", "drive", (m) => m === "current" ? "C:" + BS + "Users" : "C:" + BS);
    assert.equal(realSwitch.shouldInvalidate, true, "switching to a different scope directory DOES refresh search");
    assert.equal(realSwitch.nextScopePath, "C:" + BS);

    const smSrc = fs.readFileSync(path.join(root, "src/components/SearchModal/SearchModal.tsx"), "utf8");
    assert.ok(smSrc.includes('onClick={() => selectScope("current")}'), "SearchModal current scope button delegates to selectScope");
    assert.ok(smSrc.includes('onClick={() => selectScope("drive")}'), "SearchModal drive scope button delegates to selectScope");
    assert.ok(smSrc.includes("if (decision.shouldInvalidate)"), "SearchModal only invalidates results when scope actually changed");
  }

  // 31. Address Tab never navigates & '..' Enter resolves relative to current tab directory (never CWD).
  {
    const { resolveAddressInputPath, resolveAddressTab } = mod;
    const base = "C:" + BS + "Users" + BS + "Admin" + BS + "Documents";
    const expectedUp = "C:" + BS + "Users" + BS + "Admin";
    assert.equal(resolveAddressInputPath("..", base), expectedUp, "'..' resolves to parent of current tab path, not process.cwd()");
    assert.equal(resolveAddressInputPath(".", base), base);
    assert.equal(resolveAddressInputPath(".." + BS + "Downloads", base), "C:" + BS + "Users" + BS + "Admin" + BS + "Downloads");
    assert.equal(resolveAddressInputPath("sub" + BS + "..", base), base);
    assert.equal(resolveAddressInputPath("..", "C:" + BS), "C:" + BS, "'..' above drive root stays at drive root");
    assert.equal(resolveAddressInputPath("C:" + BS + "Windows" + BS + "..", base), "C:" + BS, "absolute paths normalized lexically");
    assert.equal(resolveAddressInputPath("~", base), "~", "home shorthand left for backend expansion");
    const pctSub = "50% Photos";
    const expectedPct = base + BS + pctSub;
    assert.equal(resolveAddressInputPath(pctSub, base), expectedPct, "relative folder with literal % resolves against baseDir");
    assert.equal(resolveAddressInputPath("50% off% photos", base), base + BS + "50% off% photos", "paired literal % in folder name still joins baseDir");
    assert.equal(resolveAddressInputPath(".." + BS + "50% Photos", base), "C:" + BS + "Users" + BS + "Admin" + BS + "50% Photos", "parent-relative with literal % joins baseDir then normalizes ..");

    // Store-level: navigate('..', expandEnv: true) sends resolved absolute path to list_directory (never raw '..').
    const store = () => usePaneStore.getState();
    const listArgsSeen = [];
    mod.__setListHandler(async (args) => {
      listArgsSeen.push(args);
      return { requestId: args.requestId, parentPath: args.path, entries: [], totalCount: 0, elapsedMs: 1 };
    });
    await store().loadDirectory("left", store().getActiveTab("left").id, base, { pushHistory: false });
    await store().navigate("left", "..", undefined, { expandEnv: true });
    assert.ok(listArgsSeen.length >= 1);
    assert.equal(listArgsSeen[listArgsSeen.length - 1].path, expectedUp, "list_directory receives resolved absolute parent path");
    assert.notEqual(listArgsSeen[listArgsSeen.length - 1].expandEnv, true, "'..' has no env var in this input, so expandEnv is false (never expands literal % inside baseDir)");
    assert.equal(store().getActiveTab("left").path, expectedUp);
    assert.equal(store().getActiveTab("left").path, expectedUp);
    mod.__setListHandler(null);

    const abSrc2 = fs.readFileSync(path.join(root, "src/components/Toolbar/AddressBar.tsx"), "utf8");
    assert.ok(!abSrc2.includes('kind === "commit"'), "AddressBar has NO Tab commit branch");
  }

  // 32. Invalid/unavailable directory (external delete) clears stale entries, blocks file actions, shows clean error state.
  {
    const dir = `${BS}InvalidDir_${Date.now()}`;
    const base = `C:${dir}`;
    const entry = (name) => ({ name, isDir: false, extension: "txt", size: 10, modifiedMs: 1, isHidden: false, isReadonly: false });
    mod.__setListHandler(async (args) => ({
      requestId: args.requestId, parentPath: `C:${BS}`, elapsedMs: 1,
      entries: [entry("stale_a.txt"), entry("stale_b.txt")], totalCount: 2,
    }));
    const tid = store().getActiveTab("left").id;
    await store().loadDirectory("left", tid, base, { pushHistory: false });
    store().selectSingle("left", 0);
    assert.equal(mod.getSelectedEntries("left").entries.length, 1, "normal dir returns selected entry");

    // Simulate background refresh failing with NotFound after folder removed externally
    mod.__setListHandler(async () => {
      throw { code: "NotFound", message: "指定路径不存在" };
    });
    await store().refreshTab("left", tid, true, false);
    const afterErr = store().getActiveTab("left");
    assert.equal(afterErr.entries.length, 0, "failed refresh clears stale entries so old list never shown under error");
    assert.ok(afterErr.error && afterErr.error.includes("指定路径不存在"), "error message retained on tab");
    assert.equal(afterErr.selectedNames.size, 0, "selection cleared on directory error");
    assert.equal(mod.getSelectedEntries("left").entries.length, 0, "getSelectedEntries returns empty when tab.error is set");

    const fpSrc = fs.readFileSync(path.join(root, "src/components/FilePane/FilePane.tsx"), "utf8");
    assert.ok(fpSrc.includes('data-dir-error="true"') && fpSrc.includes("tab.error ? [] : getVisibleEntries(tab)"), "FilePane renders clean error state instead of stale list");
    const sbSrc = fs.readFileSync(path.join(root, "src/components/StatusBar/StatusBar.tsx"), "utf8");
    assert.ok(sbSrc.includes("目录不可用"), "StatusBar shows 目录不可用 instead of stale count on error");

    // PreviewPane folder & image thumb fallbacks carry thumbEpoch so F5 refreshes them too.
    const pvSrc = fs.readFileSync(path.join(root, "src/components/PreviewPane/PreviewPane.tsx"), "utf8");
    assert.ok(pvSrc.includes("thumbUrl(path, 256, thumbEpoch)"), "FolderPreviewContent includes thumbEpoch in thumb URL");
    assert.ok(pvSrc.includes("thumbUrl(path, 512, thumbEpoch)"), "PreviewContent oversized/fallback image thumb includes thumbEpoch");
  }

  // 33. Reviewer repro: navigation in flight -> set size-asc -> before sort returns, switch to size-desc.
  // Final committed entries MUST be size-desc matching header, never asc under desc header.
  {
    const sortCalls = [];
    const sortResolvers = [];
    globalThis.__plumeSortHandler = (args) => {
      const idx = sortCalls.length;
      sortCalls.push({ field: args.sortField, dir: args.sortDir, entries: args.entries.map((e) => e.name) });
      return new Promise((resolve) => {
        sortResolvers.push(() => {
          const arr = (args.entries || []).slice().sort((a, b) => a.size - b.size || a.name.localeCompare(b.name));
          if (args.sortDir === "desc") arr.reverse();
          resolve(arr);
        });
      });
    };

    const file = (name, size) => ({ name, size, isDir: false, extension: "txt", modifiedMs: 1, isHidden: false, isReadonly: false });
    const listB = [file("small.txt", 10), file("mid.txt", 50), file("large.txt", 999)];
    mod.__setListHandler(async (args) => ({
      requestId: args.requestId, parentPath: args.path, entries: listB, totalCount: 3, elapsedMs: 3,
    }));

    // Seed tab on DirA
    await store().loadDirectory("left", store().getActiveTab("left").id, "C:" + BS + "SeedA", { pushHistory: false });

    // Start navigation to DirB (loads entries async)
    const loadP = store().navigate("left", "C:" + BS + "DirB");
    await new Promise((r) => setTimeout(r, 10));
    // While list_directory in flight or right after, user selects size-asc then size-desc rapidly:
    const sortA = store().setSort("left", "size", "asc");
    await new Promise((r) => setTimeout(r, 5));
    const sortB = store().setSort("left", "size", "desc");

    // Wait for loadDirectory to issue its first sort_entries (size-asc)
    for (let i = 0; i < 50 && sortCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(sortCalls.length >= 1, "loadDirectory issued sort_entries for in-flight sort condition");

    // While first sort_entries is still pending, ensure latest header sort is size-desc
    if (store().getActiveTab("left").sortDir !== "desc") {
      store().setSort("left", "size", "desc");
    }

    // Resolve ALL pending sort calls one by one until loadDirectory commits
    for (let round = 0; round < 10; round++) {
      const beforeResolveCount = sortResolvers.length;
      // Resolve all currently queued sort requests (simulating out-of-order network completion)
      while (sortResolvers.length > 0) {
        const fn = sortResolvers.shift();
        fn();
      }
      await Promise.race([loadP, new Promise((r) => setTimeout(r, 30))]);
      const stNow = store().getActiveTab("left");
      if (!stNow.loading && stNow.loadingPath === null && sortResolvers.length === 0 && sortCalls.length === beforeResolveCount) break;
    }
    await loadP;
    await sortA;
    await sortB;

    const finalTab = store().getActiveTab("left");
    const namesOrder = mod.getVisibleEntries(finalTab).map((e) => e.name);
    assert.equal(finalTab.sortField, "size", "header sortField is size");
    assert.equal(finalTab.sortDir, "desc", "header sortDir is desc");
    assert.deepEqual(namesOrder, ["large.txt", "mid.txt", "small.txt"], "list order matches desc header (never asc), got " + JSON.stringify(namesOrder) + " sortCalls=" + JSON.stringify(sortCalls.map(c=>c.dir)));
    assert.equal(finalTab.path, "C:" + BS + "DirB", "committed target directory is DirB");
    globalThis.__plumeSortHandler = null;
  }

  // 34. Failed navigation preserves original list + inline retry target button navigates to failed target (not old tab.path);
  // and literal '50% Photos' relative folder opens via store navigate with expandEnv.
  {
    const baseDir = "C:" + BS + "PercentBase";
    const pctTarget = baseDir + BS + "50% Photos";
    const file = (name) => ({ name, size: 1, isDir: false, extension: "txt", modifiedMs: 1, isHidden: false, isReadonly: false });
    const seenPaths = [];
    let failPct = true;
    mod.__setListHandler(async (args) => {
      seenPaths.push(args);
      if (args.path.toLowerCase() === pctTarget.toLowerCase() && failPct) {
        throw { code: "NotFound", message: "指定路径不存在" };
      }
      return {
        requestId: args.requestId, parentPath: args.path,
        entries: args.path.toLowerCase() === pctTarget.toLowerCase() ? [file("photo_50pct.jpg")] : [file("base_keep.txt")],
        totalCount: 1, elapsedMs: 2,
      };
    });
    await store().loadDirectory("left", store().getActiveTab("left").id, baseDir, { pushHistory: false });
    assert.deepEqual(store().getActiveTab("left").entries.map(e => e.name), ["base_keep.txt"]);

    await store().navigate("left", "50% Photos", undefined, { expandEnv: true });
    let st = store().getActiveTab("left");
    assert.equal(st.path, baseDir, "current path stays baseDir after failed nav");
    assert.equal(st.error, null, "current directory not marked broken");
    assert.ok(st.navigationError && st.navigationError.targetPath === pctTarget, "navigationError.targetPath is resolved pctTarget: " + JSON.stringify(st.navigationError));
    assert.deepEqual(st.entries.map(e => e.name), ["base_keep.txt"], "original list preserved and visible");
    assert.equal(mod.getSelectedEntries("left").entries.length >= 0, true);
    const lastFailArgs = seenPaths[seenPaths.length - 1];
    assert.equal(lastFailArgs.path, pctTarget, "list_directory received absolute resolved pctTarget, not raw relative");
    assert.notEqual(lastFailArgs.expandEnv, true, "literal 50% Photos must never be sent with expandEnv=true (would risk literal % interpretation)");
    assert.equal(lastFailArgs.basePath, undefined, "expandEnv=false literal absolute path needs no basePath");

    // Background refresh of current dir BEFORE retry must NOT wipe the retry target banner!
    await store().refreshTab("left", st.id, true);
    st = store().getActiveTab("left");
    assert.ok(st.navigationError && st.navigationError.targetPath === pctTarget, "background refresh of current dir keeps retry banner intact");

    // User creates the folder externally now; click "重试目标" -> retryNavigationTarget replays exact original request
    failPct = false;
    await store().retryNavigationTarget("left", st.id);
    st = store().getActiveTab("left");
    assert.equal(st.path, pctTarget, "retry navigated to failed target pctTarget");
    assert.equal(st.error, null);
    assert.equal(st.navigationError, null, "navigationError cleared after successful retry");
    assert.deepEqual(st.entries.map(e => e.name), ["photo_50pct.jpg"]);
    const retryArgs = seenPaths[seenPaths.length - 1];
    assert.equal(retryArgs.path, pctTarget, "retry list_directory path matches original target");
    assert.notEqual(retryArgs.expandEnv, true, "retry preserves original expandEnv=false for literal % path");
    assert.equal(retryArgs.basePath, undefined, "retry does not invent basePath");

    // FilePane UI source check: both retry buttons delegate to retryNavigationTarget without forcing options.
    const fpText = fs.readFileSync(path.join(root, "src/components/FilePane/FilePane.tsx"), "utf8");
    assert.ok(fpText.includes('data-nav-error-banner="true"') && fpText.includes('data-retry-target="true"'), "FilePane renders non-destructive nav error banner with retry button");
    const retryOccurrences = fpText.split("onClick={() => void retryNavigationTarget(paneId, tab.id)}").length - 1;
    assert.equal(retryOccurrences, 2, "both nav-error retry buttons call retryNavigationTarget(paneId, tab.id)");
    assert.ok(!fpText.includes("tab.navigationError!.targetPath, { pushHistory: true, expandEnv: true }"), "retry buttons never force pushHistory/expandEnv");
    mod.__setListHandler(null);
  }

  // 35. Navigation failed/cancelled AFTER changing sort during loading -> retained entries always match final header sort.
  {
    const dirA = "C:" + BS + "SortFailA";
    const targetMissing = "Z:" + BS + "DefinitelyMissingTarget";
    const file = (name, size) => ({ name, size, isDir: false, extension: "txt", modifiedMs: 1, isHidden: false, isReadonly: false });
    const filesA = [file("big_a.txt", 900), file("mid_a.txt", 50), file("small_a.txt", 10)];
    const sortImpl = (entries, field, dir) => {
      const arr = (entries || []).slice().sort((a, b) => {
        const cmp = field === "size" ? (a.size - b.size || a.name.localeCompare(b.name)) : a.name.localeCompare(b.name);
        return dir === "desc" ? -cmp : cmp;
      });
      return arr;
    };
    mod.__setSortHandler(async (args) => {
      await new Promise((r) => setTimeout(r, 25)); // delayed sort IPC to expose interleavings
      return sortImpl(args.entries, args.sortField, args.sortDir);
    });
    let failMode = "NotFound";
    mod.__setListHandler(async (args) => {
      if (args.path === targetMissing) {
        await new Promise((r) => setTimeout(r, 40));
        throw { code: failMode, message: failMode === "NotFound" ? "target missing" : "cancelled by user" };
      }
      return { requestId: args.requestId, parentPath: args.path, entries: filesA.map((f) => ({ ...f })), totalCount: filesA.length, elapsedMs: 2 };
    });

    const stInit = store().getActiveTab("left");
    await store().loadDirectory("left", stInit.id, dirA, { pushHistory: false });
    await store().setSort("left", "size", "desc");
    const orderNow = () => mod.getVisibleEntries(store().getActiveTab("left")).map((e) => e.name);
    assert.deepEqual(orderNow(), ["big_a.txt", "mid_a.txt", "small_a.txt"], "seeded list is size-desc");

    // (a) Reviewer exact repro: list size-desc, navigate to missing B, change sort to asc during nav, NotFound arrives
    const histLenBefore = store().getActiveTab("left").history.length;
    const navP1 = store().navigate("left", targetMissing);
    await new Promise((r) => setTimeout(r, 5));
    const sortP1 = store().setSort("left", "size", "asc");
    await Promise.all([navP1, sortP1]);
    await new Promise((r) => setTimeout(r, 80)); // allow any trailing sort to settle too
    let t = store().getActiveTab("left");
    assert.equal(t.path, dirA, "path stays at original DirA after failed target nav");
    assert.equal(t.loading, false);
    assert.equal(t.loadingPath, null);
    assert.equal(t.sortField, "size");
    assert.equal(t.sortDir, "asc", "header sort is size-asc");
    assert.deepEqual(orderNow(), ["small_a.txt", "mid_a.txt", "big_a.txt"], "retained list sorted asc matching header (not stale desc)");
    assert.ok(t.navigationError && t.navigationError.targetPath === targetMissing, "failure banner target retained");
    assert.equal(t.error, null, "current directory not marked broken");
    assert.equal(t.history.length, histLenBefore, "failed navigation did not push history");

    // (b) Cancel branch also syncs retained entries with current header sort (change back to desc during nav then cancel)
    failMode = "Cancelled";
    const navP2 = store().navigate("left", targetMissing);
    await new Promise((r) => setTimeout(r, 5));
    await store().setSort("left", "size", "desc");
    await navP2;
    await new Promise((r) => setTimeout(r, 80));
    t = store().getActiveTab("left");
    assert.equal(t.path, dirA);
    assert.equal(t.sortDir, "desc", "header sort is size-desc after cancelled nav");
    assert.deepEqual(orderNow(), ["big_a.txt", "mid_a.txt", "small_a.txt"], "cancel branch keeps retained entries in desc matching header");
    assert.equal(t.error, null, "Cancelled never sets tab.error");

    // (c) Uncommitted navigation with pushHistory:false (loadDirectory direct) does not push history on failure
    const hBeforeDirect = store().getActiveTab("left").history.length;
    await store().loadDirectory("left", t.id, targetMissing, { pushHistory: false });
    assert.equal(store().getActiveTab("left").history.length, hBeforeDirect);

    mod.__setListHandler(null);
    mod.__setSortHandler(null);
  }

  // 36. Retry replays exact original pushHistory / historyIndex / expandEnv; refresh never wipes navigationError.
  {
    const oneDir = "C:" + BS + "HistOne";
    const twoDir = "C:" + BS + "HistTwo";
    const file = (name) => ({ name, size: 1, isDir: false, extension: "txt", modifiedMs: 1, isHidden: false, isReadonly: false });
    let failOne = true;
    let failPctNoEnv = true;
    const pctNoEnvTarget = "C:" + BS + "plain%folder";
    const calls = [];
    mod.__setListHandler(async (args) => {
      calls.push(args);
      if (args.path.toLowerCase() === oneDir.toLowerCase() && failOne) {
        throw { code: "NotFound", message: "one missing" };
      }
      if (args.path.toLowerCase() === pctNoEnvTarget.toLowerCase() && failPctNoEnv) {
        throw { code: "NotFound", message: "pct literal missing" };
      }
      const contentName = args.path.toLowerCase() === oneDir.toLowerCase() ? "in_one.txt" : "in_two.txt";
      return { requestId: args.requestId, parentPath: args.path, entries: [file(contentName)], totalCount: 1, elapsedMs: 1 };
    });

    const tid = store().getActiveTab("left").id;
    await store().loadDirectory("left", tid, twoDir, { pushHistory: false });
    // Push an extra history entry so historyIndex > 0 for goBack test: load oneDir first then twoDir
    failOne = false;
    await store().loadDirectory("left", tid, oneDir, { pushHistory: true });
    await store().loadDirectory("left", tid, twoDir, { pushHistory: true });
    const histBeforeBack = store().getActiveTab("left").history;
    assert.ok(histBeforeBack.length >= 2, "seeded multi-entry history");

    // (a) goBack to oneDir fails -> options { pushHistory: false, historyIndex: idx } recorded
    failOne = true;
    await store().goBack("left");
    let t = store().getActiveTab("left");
    assert.equal(t.path, twoDir, "still on twoDir after failed Back");
    assert.ok(t.navigationError, "Back failure recorded");
    assert.equal(t.navigationError.options.pushHistory, false, "failed Back options preserve pushHistory=false");
    assert.equal(typeof t.navigationError.options.historyIndex, "number", "failed Back options preserve historyIndex");

    // Background refresh while banner shown -> banner survives
    await store().refreshTab("left", t.id, true);
    assert.ok(store().getActiveTab("left").navigationError, "refresh after failed Back preserves retry target");

    // Retry -> enters oneDir at exact historyIndex without adding a new history entry
    const hLenBeforeRetry = store().getActiveTab("left").history.length;
    const expectedHistIdx = store().getActiveTab("left").navigationError.options.historyIndex;
    failOne = false;
    await store().retryNavigationTarget("left", t.id);
    t = store().getActiveTab("left");
    assert.equal(t.path, oneDir, "retry of failed Back enters oneDir");
    assert.equal(t.history.length, hLenBeforeRetry, "retry does NOT push a duplicate history entry");
    assert.equal(t.historyIndex, expectedHistIdx, "retry restores exact original historyIndex");
    assert.equal(t.navigationError, null);

    // (b) Failed request with expandEnv NOT set (literal % folder via normal navigation) -> retry must NOT force expandEnv=true!
    await store().loadDirectory("left", t.id, pctNoEnvTarget, { pushHistory: true });
    assert.ok(store().getActiveTab("left").navigationError);
    failPctNoEnv = false;
    await store().retryNavigationTarget("left", t.id);
    const lastCall = calls[calls.length - 1];
    assert.equal(lastCall.path, pctNoEnvTarget, "retry literal % target path exact");
    assert.notEqual(lastCall.expandEnv, true, "retry never forces expandEnv=true when original request did not use it");
    assert.equal(lastCall.basePath, undefined, "retry never forces basePath when original didn't pass it");
    assert.equal(store().getActiveTab("left").path, pctNoEnvTarget);

    mod.__setListHandler(null);
  }

  // 37. Env var expansion BEFORE `..` (including ProgramFiles(x86)), literal `%` folder names intact.
  {
    const { resolveAddressInputPath } = mod;
    const base = "C:" + BS + "base" + BS + "sub";
    assert.equal(resolveAddressInputPath("%USERPROFILE%" + BS + "..", base), "%USERPROFILE%" + BS + "..", "%USERPROFILE%\\.. never collapsed before expansion");
    assert.equal(resolveAddressInputPath("%ProgramFiles(x86)%", base), "%ProgramFiles(x86)%", "%ProgramFiles(x86)% kept verbatim for backend expansion");
    assert.equal(resolveAddressInputPath("%ProgramFiles(x86)%" + BS + "..", base), "%ProgramFiles(x86)%" + BS + "..", "parens env segment preserved with ..");
    assert.equal(resolveAddressInputPath("50% Photos", base), base + BS + "50% Photos", "literal 50% Photos still resolves under baseDir");
    assert.equal(resolveAddressInputPath("50% off% photos", base), base + BS + "50% off% photos");

    // Store-level flow: simulate backend expanding env vars then resolving `..`
    const sent = [];
    mod.__setListHandler(async (args) => {
      sent.push(args);
      let expanded = args.path
        .replace(/%USERPROFILE%/gi, "C:" + BS + "Users" + BS + "RealUser")
        .replace(/%ProgramFiles\(x86\)%/gi, "C:" + BS + "Program Files (x86)");
      const resolved = mod.normalizePathLexical(expanded);
      return { requestId: args.requestId, parentPath: resolved, entries: [], totalCount: 0, elapsedMs: 1 };
    });
    const tid = store().getActiveTab("left").id;
    await store().loadDirectory("left", tid, base, { pushHistory: false });
    await store().navigate("left", "%USERPROFILE%" + BS + "..", undefined, { expandEnv: true });
    let st = store().getActiveTab("left");
    assert.equal(sent[sent.length - 1].path, "%USERPROFILE%" + BS + "..", "store sends uncollapsed %USERPROFILE%\\.. to backend expandEnv");
    assert.equal(sent[sent.length - 1].basePath, base, "basePath is current tab path");
    assert.equal(st.path, "C:" + BS + "Users", "committed path is expanded %USERPROFILE% parent (C:\\Users), not current tab dir");

    await store().navigate("left", "%ProgramFiles(x86)%" + BS + "..", undefined, { expandEnv: true });
    st = store().getActiveTab("left");
    assert.equal(st.path, "C:" + BS, "%ProgramFiles(x86)%\\.. expands then resolves to C:\\");
    mod.__setListHandler(null);
  }

  // 38. Reviewer round 9 repro: literal `%VAR%` current directory + relative `child` input never expands baseDir's `%VAR%`;
  // autocomplete shares exact same request rule and works inside `50% Photos`.
  {
    const {
      buildAddressListRequest, buildAutocompleteQuery, inputHasEnvOrHome,
      filterSuggestionsForDraft, resolveLiteralAddressInputPath,
    } = mod;
    assert.equal(inputHasEnvOrHome("child"), false, "plain child input has no env");
    assert.equal(inputHasEnvOrHome("50% Photos"), false, "50% Photos is literal, not an env var");
    assert.equal(inputHasEnvOrHome("100% off%"), false, "100% off% contains space, not a valid env identifier");
    assert.equal(inputHasEnvOrHome("%TEMP%"), true, "%TEMP% typed directly by user IS env shorthand");
    assert.equal(inputHasEnvOrHome("%ProgramFiles(x86)%"), true, "%ProgramFiles(x86)% is valid env shorthand");
    assert.equal(inputHasEnvOrHome("~\\Downloads"), true, "~\\Downloads is home shorthand");

    const literalBase = "C:" + BS + "Fixture" + BS + "%TEMP%";
    // Pure literal child under a literal %TEMP% base: expandEnv MUST be false and path absolute literal.
    const req1 = buildAddressListRequest("child", literalBase);
    assert.equal(req1.expandEnv, false, "child input under %TEMP% folder never sets expandEnv=true");
    assert.equal(req1.path, literalBase + BS + "child", "child path is literal base + child");
    // `..` from inside literal %TEMP% folder pops `%TEMP%` itself (never expands it first).
    const reqUp = buildAddressListRequest("..", literalBase);
    assert.equal(reqUp.expandEnv, false);
    assert.equal(reqUp.path, "C:" + BS + "Fixture", "'..' pops literal %TEMP% folder back to C:\\Fixture");

    // User types a FULL path that happens to start with literal baseDir containing `%TEMP%`: prefix is literal!
    const reqFull = buildAddressListRequest(literalBase + BS + "child", literalBase);
    assert.equal(reqFull.expandEnv, false, "full path containing literal base %TEMP% prefix never sets expandEnv=true");
    assert.equal(reqFull.path, literalBase + BS + "child");

    // Explicit user input `%TEMP%` typed directly: expands ONLY input, not baseDir.
    const reqEnv = buildAddressListRequest("%TEMP%", literalBase);
    assert.equal(reqEnv.expandEnv, true, "user-typed %TEMP% requests expansion");
    assert.equal(reqEnv.path, "%TEMP%", "backend receives raw user input %TEMP%, NOT baseDir\\%TEMP%");

    // Autocomplete inside `50% Photos\Al` under literal base.
    const q1 = buildAutocompleteQuery("50% Photos" + BS + "Al", "C:" + BS + "Fixture");
    assert.ok(q1, "autocomplete query built for 50% Photos\\Al");
    assert.equal(q1.request.expandEnv, false, "50% Photos\\Al autocomplete request has expandEnv=false");
    assert.equal(q1.request.path, "C:" + BS + "Fixture" + BS + "50% Photos", "50% Photos\\Al autocomplete resolves literal parent path");
    const sugg1 = [{ name: "AlphaDir", path: "C:" + BS + "Fixture" + BS + "50% Photos" + BS + "AlphaDir" }];
    assert.equal(filterSuggestionsForDraft(sugg1, "50% Photos" + BS + "Al", "C:" + BS + "Fixture").length, 1, "AlphaDir matches 50% Photos\\Al");

    // Autocomplete inside a literal `%VAR%` current directory (`child\Al` while cwd is C:\Fixture\%VAR%):
    // listReq.path must be `C:\Fixture\%VAR%\child` (literal), NOT expanded env value!
    const litVarBase = "C:" + BS + "Fixture" + BS + "%VAR%";
    const qLitVar = buildAutocompleteQuery("child" + BS + "Al", litVarBase);
    assert.equal(qLitVar.request.expandEnv, false);
    assert.equal(qLitVar.request.path, litVarBase + BS + "child");
    const suggLitVar = [{ name: "AlphaSub", path: litVarBase + BS + "child" + BS + "AlphaSub" }];
    assert.equal(filterSuggestionsForDraft(suggLitVar, "child" + BS + "Al", litVarBase).length, 1, "suggestion inside literal %VAR% folder parent validates against literal base");

    // Store-level full simulation of backend `resolve_user_input_target_path` semantics:
    // ONLY expands `%VAR%` when expand_env is true on the `path` string, never on `basePath`.
    const envMap = { "TEMP": "C:\\RealEnvTemp", "VAR": "C:\\ExpandedVarDir" };
    const backendResolve = (args) => {
      let s = args.path;
      if (args.expandEnv) {
        s = s.replace(/%([A-Za-z_][A-Za-z0-9_()-]*)%/g, (m, k) => envMap[k] || m);
        s = mod.normalizePathLexical(s);
        if (!/^[a-zA-Z]:\\/.test(s) && !s.startsWith(BS + BS) && args.basePath) {
          s = mod.normalizePathLexical(args.basePath + BS + s);
        }
      }
      return s;
    };
    const sentArgs = [];
    mod.__setListHandler(async (args) => {
      sentArgs.push(args);
      const resolved = backendResolve(args);
      const isLitChild = resolved.toLowerCase() === (litVarBase + BS + "child").toLowerCase();
      return {
        requestId: args.requestId,
        parentPath: resolved,
        entries: [{ name: isLitChild ? "IN_LITERAL_CHILD.txt" : "IN_DECOY_CHILD.txt", size: 1, isDir: false, extension: "txt", modifiedMs: 1, isHidden: false, isReadonly: false }],
        totalCount: 1, elapsedMs: 1,
      };
    });
    const tid38 = store().getActiveTab("left").id;
    await store().loadDirectory("left", tid38, litVarBase, { pushHistory: false });
    await store().navigate("left", "child", undefined, { expandEnv: true });
    const lastReq = sentArgs[sentArgs.length - 1];
    assert.equal(lastReq.path, litVarBase + BS + "child", "store sends literal absolute path for 'child' under literal %VAR% folder");
    assert.notEqual(lastReq.expandEnv, true, "store sends expandEnv=false for 'child' under literal %VAR% folder");
    const t38 = store().getActiveTab("left");
    assert.equal(t38.path, litVarBase + BS + "child", "tab committed to literal %VAR% child, not expanded env dir");
    assert.equal(t38.entries[0].name, "IN_LITERAL_CHILD.txt");

    // And user explicitly typing `%VAR%` still expands on backend:
    await store().navigate("left", "%VAR%", undefined, { expandEnv: true });
    assert.equal(store().getActiveTab("left").path, "C:" + BS + "ExpandedVarDir", "explicitly typed %VAR% expands via backend expandEnv");
    mod.__setListHandler(null);
  }


  // 39. Reviewer round 10 repro: Tab-completed `%PLUME_REVIEW_LITERAL%` on disk navigates LITERALLY on Enter,
  // while manually typed `%PLUME_REVIEW_LITERAL%` expands via env.
  {
    const abSrc39 = fs.readFileSync(path.join(root, "src/components/Toolbar/AddressBar.tsx"), "utf8");
    assert.ok(abSrc39.includes("literalDraftRef.current") && abSrc39.includes("{ literalPath: true }"), "AddressBar tracks literal completion text and passes literalPath:true on commit/suggestion Enter");
    assert.ok(!abSrc39.includes('resolveAddressInputPath(typed'), "AddressBar commit does not pre-resolve typed input separately from shared store rule");

    const baseLit = "C:" + BS + "TabLitBase";
    const litVarName = "%PLUME_REVIEW_LITERAL%";
    const envTarget39 = "C:" + BS + "ReviewEnvDecoy39";
    process.env.PLUME_REVIEW_LITERAL = envTarget39;
    const diskChildFull = baseLit + BS + litVarName + BS + "sub";
    const decoyChildFull = envTarget39 + BS + "sub";

    const resolve39 = (args) => {
      // Mirrors backend list_directory: expand_env=true expands ONLY args.path; false never expands `%`.
      if (args.expandEnv) {
        let s = args.path.replace(/%([A-Za-z_][A-Za-z0-9_()-]*)%/g, (m, k) => process.env[k] || m);
        s = mod.normalizePathLexical(s);
        if (!/^[a-zA-Z]:\\/.test(s) && !s.startsWith(BS + BS) && args.basePath) s = mod.normalizePathLexical(args.basePath + BS + s);
        return s;
      }
      const cleaned = mod.normalizePathLexical(args.path);
      if (/^[a-zA-Z]:\\/.test(cleaned) || cleaned.startsWith(BS + BS)) return cleaned;
      return args.basePath ? mod.normalizePathLexical(args.basePath + BS + cleaned) : cleaned;
    };
    const received39 = [];
    mod.__setListHandler(async (args) => {
      received39.push(args);
      const resolved = resolve39(args);
      // Autocomplete listing inside baseLit returns folder named literally `%PLUME_REVIEW_LITERAL%`
      if (args.tabId.endsWith("::ac")) {
        const entries = resolved.toLowerCase() === baseLit.toLowerCase()
          ? [{ name: litVarName, path: baseLit + BS + litVarName, isDir: true, size: 0, extension: "", modifiedMs: 1, isHidden: false, isReadonly: false }]
          : [];
        return { requestId: args.requestId, parentPath: resolved, entries, totalCount: entries.length, elapsedMs: 1 };
      }
      let content = "UNKNOWN";
      if (resolved.toLowerCase() === (baseLit + BS + litVarName).toLowerCase()) content = "MARKER_LITERAL_FOLDER";
      else if (resolved.toLowerCase() === envTarget39.toLowerCase()) content = "MARKER_ENV_DECOY";
      else if (resolved.toLowerCase() === diskChildFull.toLowerCase()) content = "MARKER_LITERAL_SUB";
      else if (resolved.toLowerCase() === decoyChildFull.toLowerCase()) content = "MARKER_DECOY_SUB";
      return {
        requestId: args.requestId,
        parentPath: resolved,
        entries: [{ name: content + ".txt", size: 1, isDir: false, extension: "txt", modifiedMs: 1, isHidden: false, isReadonly: false }],
        totalCount: 1, elapsedMs: 1,
      };
    });

    const tid39 = store().getActiveTab("left").id;
    await store().loadDirectory("left", tid39, baseLit, { pushHistory: false });

    // 1) Simulate Tab completion filling the candidate path returned from disk:
    const candPath = baseLit + BS + litVarName;
    const tabDec = mod.resolveAddressTab("C:" + BS + "TabLitBase" + BS + "%PLUME", [{ name: litVarName, path: candPath }], baseLit);
    assert.equal(tabDec.kind, "complete", "Tab resolves candidate for literal %PLUME prefix");
    assert.equal(tabDec.nextDraft, candPath + BS, "Tab fills exact literal disk path");

    // User now presses Enter on this Tab-completed draft: literalPath:true MUST keep `%PLUME_REVIEW_LITERAL%` literal!
    await store().navigate("left", tabDec.nextDraft, undefined, { literalPath: true });
    const tLit = store().getActiveTab("left");
    assert.equal(tLit.path, candPath, "Tab-completed %PLUME_REVIEW_LITERAL% committed to LITERAL on-disk folder, NOT env decoy");
    assert.equal(tLit.entries[0].name, "MARKER_LITERAL_FOLDER.txt", "list content comes from literal on-disk folder, not env ReviewEnvDecoy");

    // 2) Now inside literal %PLUME_REVIEW_LITERAL% folder, Tab-complete child `sub\`:
    await store().loadDirectory("left", tid39, baseLit, { pushHistory: false });
    // Even if user typed a full path matching literal baseDir + literal %VAR%, literalPath:true never expands it.
    await store().navigate("left", candPath + BS + "sub", undefined, { literalPath: true });
    assert.equal(store().getActiveTab("left").path, diskChildFull, "subpath inside Tab-completed literal %VAR% folder stays literal");
    assert.equal(store().getActiveTab("left").entries[0].name, "MARKER_LITERAL_SUB.txt");

    // 3) Contrast: manually typed `%PLUME_REVIEW_LITERAL%` (expandEnv:true, NOT literalPath) DOES expand env:
    await store().navigate("left", litVarName, undefined, { expandEnv: true });
    assert.equal(store().getActiveTab("left").path, envTarget39, "manually typed %VAR% still expands to env target (decoy)");
    assert.equal(store().getActiveTab("left").entries[0].name, "MARKER_ENV_DECOY.txt");

    // 4) Pure literal resolver used by literalPath:true never expands `%` inside a full disk path:
    assert.equal(mod.resolveLiteralAddressInputPath(candPath, baseLit), candPath, "resolveLiteralAddressInputPath keeps literal %VAR% segment verbatim");
    assert.equal(mod.resolveLiteralAddressInputPath(candPath + BS + "sub", baseLit), diskChildFull, "resolveLiteralAddressInputPath resolves child literally under %VAR% path");
    // And manual user typing the literal leaf `%PLUME_REVIEW_LITERAL%` without literalPath DOES request env expansion:
    assert.equal(mod.buildAddressListRequest(litVarName, baseLit).expandEnv, true, "manual typing %PLUME_REVIEW_LITERAL% without literalPath still expands env");

    delete process.env.PLUME_REVIEW_LITERAL;
    mod.__setListHandler(null);
  }

  // 40. Reviewer round 18 guards: WTS session identity only via login account (never process SIDs);
  //      CDP port contention never kills foreign processes and aborts launch on busy port.
  {
    const hSrc40 = fs.readFileSync(path.join(root, "tests/tools/SessionIsolationHelper.cs"), "utf8");
    assert.ok(!hSrc40.includes("WTSEnumerateProcessesW") && !hSrc40.includes("WTS_PROCESS_INFO") && !hSrc40.includes("QueryOtherProcessUserSidInSession"), "SessionIsolationHelper has no process-SID enumeration inference");
    const mStart40 = hSrc40.indexOf("private static string CollectSessionsJson()");
    const mEnd40 = hSrc40.indexOf("public static string CollectJson()", mStart40);
    const mBody40 = hSrc40.slice(mStart40, mEnd40);
    assert.ok(mBody40.includes("ResolveWtsLoginAccount(user, dom, userOk, domOk, out sid, out source)"), "CollectSessionsJson resolves SID via ResolveWtsLoginAccount(WTS user, WTS domain)");
    assert.ok(!mBody40.includes("GetSelfUserSid"), "CollectSessionsJson never reads current process token SID");

    const iso40 = await import(pathToFileURL(path.join(root, "tests/e2e-native-isolated.mjs")).href);
    const goodToken40 = "0123456789abcdef0123456789abcdef";
    const hostSid40 = "S-1-5-21-999999999-888888888-777777777-1001";
    const childSid40 = "S-1-5-21-123456789-123456789-123456789-43210";
    const manifest40 = {
      isolatedNativeTests: true, mode: "separate-user", token: goodToken40, isolatedVm: false, clipboardRedirectionDisabled: false,
      forbiddenUserSid: hostSid40, forbiddenUserSids: [hostSid40], forbiddenSessionId: 1, forbiddenSessionIds: [1], expectedChildUserSid: childSid40,
    };
    const me40 = { userSid: childSid40, sessionId: 5, computerName: "HOST-PC", windowStation: "WinSta0" };
    const env40 = { PLUME_ISOLATED_CLIPBOARD_SESSION: "1", PLUME_ISOLATED_TOKEN: goodToken40 };
    const baseWts40 = [
      { sessionId: 1, userName: "HOST\\host", userSid: hostSid40, userSidSource: "wts-account-lookup" },
      { sessionId: 5, userName: "ISO\\child", userSid: childSid40, userSidSource: "wts-account-lookup" },
    ];
    const runGate40 = (wts) => iso40.evaluateIsolationGate({ env: env40, manifest: manifest40, me: me40, wtsSessions: wts });
    assert.doesNotThrow(() => runGate40(baseWts40), "valid WTS login account identity is accepted");

    // Reviewer repro: empty WTS login name + SID equal to current process SID -> MUST throw.
    const wtsEmptyLogin = JSON.parse(JSON.stringify(baseWts40));
    wtsEmptyLogin[1] = { sessionId: 5, userName: "", userSid: childSid40, userSidSource: "wts-other-process-sid" };
    assert.throws(() => runGate40(wtsEmptyLogin), /EMPTY WTS login userName/i, "empty WTS login name with matching process SID is rejected");

    // Same session with multiple process SIDs (two entries for session 5, one from process SID) -> MUST throw.
    const wtsMultiProc = JSON.parse(JSON.stringify(baseWts40));
    wtsMultiProc.push({ sessionId: 5, userName: "HOST\\host", userSid: hostSid40, userSidSource: "wts-other-process-sid" });
    assert.throws(() => runGate40(wtsMultiProc), /expected exactly 1 WTS session entry/i, "multiple process SIDs in same session never infer identity and cause fail-closed rejection");

    // Process-inferred source alone -> MUST throw.
    const wtsProcSource = JSON.parse(JSON.stringify(baseWts40));
    wtsProcSource[1].userSidSource = "wts-other-process-sid";
    assert.throws(() => runGate40(wtsProcSource), /userSidSource .* is NOT an exact WTS login account lookup/i, "wts-other-process-sid source rejected");

    // PowerShell side contains Test-WtsAccountIdentity gate.
    const psSrc40 = fs.readFileSync(path.join(root, "scripts/run-isolated-native-tests.ps1"), "utf8");
    assert.ok(psSrc40.includes("function Test-WtsAccountIdentity") && psSrc40.includes("wts-local-account-lookup"), "PowerShell runner also enforces WTS login account identity and rejects local-only fallback for domain-qualified names");

    // CDP port contention behavior: real exported pure async function, external sentinel stays untouched.
    const live40 = await import(pathToFileURL(path.join(root, "tests/e2e-live.mjs")).href);
    let busy = true;
    const pollProbe = async () => busy;
    // Busy forever -> must return ok:false, and external sentinel flag never touched.
    const rBusy = await live40.ensureCdpPortFreeForLaunch(59999, { timeoutMs: 600, pollMs: 60, probe: pollProbe });
    assert.equal(rBusy.ok, false, "ensureCdpPortFreeForLaunch returns ok=false while port is still occupied");
    assert.ok(rBusy.reason.includes("59999"), "busy port reason names the port");
    // External release after ~250ms -> returns ok:true without killing anything.
    let busy2 = true;
    setTimeout(() => { busy2 = false; }, 250);
    const rRelease = await live40.ensureCdpPortFreeForLaunch(59999, { timeoutMs: 4000, pollMs: 40, probe: async () => busy2 });
    assert.equal(rRelease.ok, true, "ensureCdpPortFreeForLaunch waits for external port release without killing it");
    assert.ok(rRelease.waitedMs >= 180, "waited for external release duration");

    const liveSrc40 = fs.readFileSync(path.join(root, "tests/e2e-live.mjs"), "utf8");
    const liveBody40 = liveSrc40.slice(0, liveSrc40.indexOf("async function runPortGuardSelfTest"));
    assert.ok(!liveBody40.includes("Stop-Process") && !liveBody40.includes("plume_wv2_*'"), "e2e-live.mjs has no wildcard WebView2 process-kill logic");
  }


  // 41. Round 20 regressions: domain-qualified WTS lookup never falls back to bare local name; concurrent CDP session ownership.
  {
    const BS41 = String.fromCharCode(92);
    const hSrc41 = fs.readFileSync(path.join(root, "tests/tools/SessionIsolationHelper.cs"), "utf8");
    const rStart = hSrc41.indexOf("private static void ResolveWtsLoginAccount(");
    const rEnd = hSrc41.indexOf("private static string CollectSessionsJson()", rStart);
    assert.ok(rStart !== -1 && rEnd > rStart, "ResolveWtsLoginAccount exists in C# helper");
    const rBody = hSrc41.slice(rStart, rEnd);
    assert.ok(rBody.includes('dom + ' + JSON.stringify(BS41) + ' + user') && rBody.includes("wts-domain-account-lookup"), "domain branch uses DOMAIN\\user lookup and domain tag");
    assert.equal([...rBody.matchAll(/LookupSidForAccount\(user\)/g)].length, 1, "bare-name LookupSidForAccount(user) called in exactly one place");
    assert.ok(/else\s*\{[\s\S]*?resolved\s*=\s*LookupSidForAccount\(user\);[\s\S]*?\}/.test(rBody), "bare-name lookup only happens when dom is empty (else branch)");
    // Direct C# FFI verification on this machine (read-only LookupAccountNameW, zero side effects):
    const csc41 = "C:" + BS41 + "Windows" + BS41 + "Microsoft.NET" + BS41 + "Framework64" + BS41 + "v4.0.30319" + BS41 + "csc.exe";
    if (fs.existsSync(csc41)) {
      const tmpDir41 = path.join(os.tmpdir(), "plume_csc_check_" + process.pid);
      fs.mkdirSync(tmpDir41, { recursive: true });
      try {
        execFileSync(csc41, ["/nologo", "/target:exe", "/out:" + path.join(tmpDir41, "helper.exe"), path.join(root, "tests/tools/SessionIsolationHelper.cs")], { stdio: "pipe", timeout: 30000 });
        const helperExe41 = path.join(tmpDir41, "helper.exe");
        const bareUser41 = String(process.env.USERNAME || "Admin");
        const badDom41 = JSON.parse(execFileSync(helperExe41, ["--resolve-login", "NO_SUCH_DOMAIN_987654321", bareUser41], { encoding: "utf8", timeout: 15000 }).trim());
        assert.equal(badDom41.sid, "", "C# FFI: non-existent domain must return empty SID even when bare user name exists locally");
        assert.equal(badDom41.source, "none", "C# FFI: non-existent domain must report source='none'");
        const locTag41 = JSON.parse(execFileSync(helperExe41, ["--resolve-login", "", bareUser41], { encoding: "utf8", timeout: 15000 }).trim());
        if (locTag41.sid) assert.equal(locTag41.source, "wts-local-account-lookup", "bare lookup when WTS domain empty is tagged wts-local-account-lookup");
        const tok41 = JSON.parse(execFileSync(helperExe41, [], { encoding: "utf8", timeout: 15000 }).trim());
        const realDom41 = String(tok41.userName || "").split(BS41)[0];
        if (realDom41) {
          const good41 = JSON.parse(execFileSync(helperExe41, ["--resolve-login", realDom41, bareUser41], { encoding: "utf8", timeout: 15000 }).trim());
          assert.equal(good41.source, "wts-domain-account-lookup", "exact domain query tagged wts-domain-account-lookup");
        }
      } finally {
        try { fs.rmSync(tmpDir41, { recursive: true, force: true }); } catch {}
      }
    }

    // Pure gate matrix: domain-qualified WTS name + local-account-lookup must be rejected across Node gate
    const iso41 = await import(pathToFileURL(path.join(root, "tests/e2e-native-isolated.mjs")).href);
    const goodToken41 = "0123456789abcdef0123456789abcdef";
    const hostSid41 = "S-1-5-21-999999999-888888888-777777777-1001";
    const childSid41 = "S-1-5-21-123456789-123456789-123456789-43210";
    const manifest41 = { isolatedNativeTests: true, mode: "separate-user", token: goodToken41, forbiddenUserSid: hostSid41, forbiddenUserSids: [hostSid41], forbiddenSessionId: 1, forbiddenSessionIds: [1], expectedChildUserSid: childSid41 };
    const env41 = { PLUME_ISOLATED_CLIPBOARD_SESSION: "1", PLUME_ISOLATED_TOKEN: goodToken41 };
    const me41 = { userSid: childSid41, sessionId: 5, computerName: "HOST-PC", windowStation: "WinSta0" };
    const badSrcWts41 = [
      { sessionId: 1, userName: "HOST" + BS41 + "host", userSid: hostSid41, userSidSource: "wts-domain-account-lookup" },
      { sessionId: 5, userName: "DOMAIN" + BS41 + "child", userSid: childSid41, userSidSource: "wts-local-account-lookup" },
    ];
    assert.throws(() => iso41.evaluateIsolationGate({ env: env41, manifest: manifest41, me: me41, wtsSessions: badSrcWts41 }), /domain-qualified.*wts-local-account-lookup/i, "Node gate rejects domain-qualified userName with local-only source");
    const okSrcWts41 = JSON.parse(JSON.stringify(badSrcWts41));
    okSrcWts41[1].userSidSource = "wts-domain-account-lookup";
    assert.doesNotThrow(() => iso41.evaluateIsolationGate({ env: env41, manifest: manifest41, me: me41, wtsSessions: okSrcWts41 }), "exact domain lookup source is accepted");

    // CDP window ownership pure functions & real createSession concurrent simulation
    const live41 = await import(pathToFileURL(path.join(root, "tests/e2e-live.mjs")).href);
    const pm41 = new Map([[200, 1], [201, 200], [202, 201], [300, 1], [301, 300]]);
    assert.equal(live41.isPidInTree(202, 200, pm41), true, "listener PID grandchild of child 200 is in its tree");
    assert.equal(live41.isPidInTree(301, 200, pm41), false, "listener PID under sibling child 300 is NOT in child 200's tree");
    assert.equal(live41.isPidInTree(202, 999, pm41), false, "nonexistent ancestor PID fails closed");
    const pageA41 = { id: "PAGE_200", type: "page", url: "http://tauri.localhost/", webSocketDebuggerUrl: "ws://127.0.0.1:19484/devtools/page/PAGE_200" };
    assert.equal(live41.isPageTargetOwnedByChild({ page: pageA41, port: 19484, listenerPids: [201], parentMap: pm41, childPid: 200 }), true, "owned page accepted for child 200");
    assert.equal(live41.isPageTargetOwnedByChild({ page: pageA41, port: 19484, listenerPids: [301], parentMap: pm41, childPid: 200 }), false, "page served by child 300 listener rejected for child 200");
    assert.equal(live41.canSendGracefulCloseToOwnedWindow({ graceful: true, childAlive: true, hasSocket: true, verifiedOwnership: { verified: true, childPid: 200 }, currentOwnershipOk: { ok: true, childPid: 300 } }), false, "graceful close rejected when current port owner differs from verified child");

    const st41 = spawnSync(process.execPath, [path.join(root, "tests/e2e-live.mjs")], {
      env: { ...process.env, PLUME_PORT_GUARD_SELFTEST: "1" }, encoding: "utf8", timeout: 90000, windowsHide: true,
    });
    assert.equal(st41.status, 0, "PLUME_PORT_GUARD_SELFTEST subprocess must pass 0 exit code, output tail: " + String(st41.stdout || "").slice(-600) + String(st41.stderr || "").slice(-300));
    assert.ok(String(st41.stdout || "").includes("0 FAILED"), "port guard selftest reports 0 FAILED");
  }


  // 42. Round 23 regressions: WTS domain API failure vs empty domain; shared global port lock & native CDP ownership.
  {
    const BS42 = String.fromCharCode(92);
    const csc42 = "C:" + BS42 + "Windows" + BS42 + "Microsoft.NET" + BS42 + "Framework64" + BS42 + "v4.0.30319" + BS42 + "csc.exe";
    const tmpDir42 = path.join(os.tmpdir(), "plume_wts_status_ffi_" + process.pid);
    fs.mkdirSync(tmpDir42, { recursive: true });
    try {
      execFileSync(csc42, ["/nologo", "/target:exe", "/out:" + path.join(tmpDir42, "helper.exe"), path.join(root, "tests/tools/SessionIsolationHelper.cs")], { stdio: "pipe", timeout: 30000 });
      const helperExe42 = path.join(tmpDir42, "helper.exe");
      const bareUser42 = String(process.env.USERNAME || "Admin");

      // API failed (domainQuerySucceeded=0) but WTS returns empty string -> MUST return sid="" source="none", NEVER bare SID
      const apiFail42 = JSON.parse(execFileSync(helperExe42, ["--simulate-wts-login", "1", "0", "", bareUser42], { encoding: "utf8", timeout: 15000 }).trim());
      assert.equal(apiFail42.domOk, false);
      assert.equal(apiFail42.sid, "", "WTSDomainName API failure must return empty SID even when dom text is empty");
      assert.equal(apiFail42.source, "none", "WTSDomainName API failure must report source='none'");

      // API succeeded (domainQuerySucceeded=1) and domain genuinely empty -> local lookup allowed and tagged local
      const apiOkEmptyDom42 = JSON.parse(execFileSync(helperExe42, ["--simulate-wts-login", "1", "1", "", bareUser42], { encoding: "utf8", timeout: 15000 }).trim());
      assert.equal(apiOkEmptyDom42.domOk, true);
      assert.equal(apiOkEmptyDom42.source, "wts-local-account-lookup", "API-success + genuinely empty domain may resolve local account");

      // user API failed too -> refused
      const userFail42 = JSON.parse(execFileSync(helperExe42, ["--simulate-wts-login", "0", "1", "ADMIN", bareUser42], { encoding: "utf8", timeout: 15000 }).trim());
      assert.equal(userFail42.sid, "");
      assert.equal(userFail42.source, "none");

      // Real machine --sessions output includes wtsUserQueryOk/wtsDomainQueryOk booleans
      const sessionsRaw42 = JSON.parse(execFileSync(helperExe42, ["--sessions"], { encoding: "utf8", timeout: 15000 }).trim());
      assert.ok(Array.isArray(sessionsRaw42) && sessionsRaw42.every((s) => typeof s.wtsDomainQueryOk === "boolean" && typeof s.wtsUserQueryOk === "boolean"), "every WTS session entry reports explicit wtsUserQueryOk / wtsDomainQueryOk booleans");
    } finally {
      try { fs.rmSync(tmpDir42, { recursive: true, force: true }); } catch {}
    }

    // Shared OS kernel Named Pipe port mutex ignores TEMP, TMP, and PLUME_TEST_TMP overrides
    const sharedMod42 = await import(pathToFileURL(path.join(root, "tests/cdpSession.mjs")).href);
    const expectedPipe42 = "\\\\.\\pipe\\PlumeCdpTestPort_19498_Mutex_v2";
    assert.equal(sharedMod42.cdpPortMutexPipeName(19498), expectedPipe42, "CDP port mutex uses fixed Windows kernel Named Pipe");
    const prevTmp42 = process.env.PLUME_TEST_TMP;
    const prevTemp42 = process.env.TEMP;
    const prevTmpEnv42 = process.env.TMP;
    process.env.PLUME_TEST_TMP = path.join(os.tmpdir(), "fake_plume_test_tmp_xyz_42");
    process.env.TEMP = path.join(os.tmpdir(), "fake_temp_xyz_42");
    process.env.TMP = path.join(os.tmpdir(), "fake_tmp_xyz_42");
    try {
      assert.equal(sharedMod42.cdpPortMutexPipeName(19498), expectedPipe42, "setting TEMP/TMP/PLUME_TEST_TMP does not change kernel Named Pipe mutex identifier");
    } finally {
      if (prevTmp42 === undefined) delete process.env.PLUME_TEST_TMP; else process.env.PLUME_TEST_TMP = prevTmp42;
      if (prevTemp42 === undefined) delete process.env.TEMP; else process.env.TEMP = prevTemp42;
      if (prevTmpEnv42 === undefined) delete process.env.TMP; else process.env.TMP = prevTmpEnv42;
    }

    // Run native CDP guard selftest subprocess (covers native launchExe + cross-TEMP/TMP contention + crash-recovery race)
    const nativeSt42 = spawnSync(process.execPath, [path.join(root, "tests/e2e-native-isolated.mjs")], {
      env: { ...process.env, PLUME_ISO_CDP_GUARD_SELFTEST: "1" }, encoding: "utf8", timeout: 90000, windowsHide: true,
    });
    assert.equal(nativeSt42.status, 0, "PLUME_ISO_CDP_GUARD_SELFTEST subprocess must exit 0, got: " + String(nativeSt42.stdout || "").slice(-800) + String(nativeSt42.stderr || "").slice(-300));
    assert.ok(String(nativeSt42.stdout || "").includes("6 PASSED, 0 FAILED"), "native CDP guard selftest reports 6/6 pass");
  }

  console.log("ALL FRONTEND STORE / DRAG REGRESSION TESTS PASSED");
} finally {
  for (const p of [mockCorePath, testEntry, outPath]) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {}
  }
}
