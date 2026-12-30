import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

// 1. Path expansion scope: %VAR% / ~ only expanded in expand_user_input_path (address bar).
const pathUtils = read("src-tauri/src/fs_engine/path_utils.rs");
assert.ok(pathUtils.includes("pub fn expand_user_input_path("), "expand_user_input_path exists");
const cleanBody = pathUtils.slice(
  pathUtils.indexOf("pub fn clean_display_path("),
  pathUtils.indexOf("pub fn ", pathUtils.indexOf("pub fn clean_display_path(") + 10)
);
assert.ok(!cleanBody.includes("expand_user_input_path"), "clean_display_path must not expand %VAR%");
assert.ok(pathUtils.includes("plume://this-pc"), "this-pc virtual path preserved by clean_display_path");

// 2. Enumeration requestId guard (old begin/cancel cannot kill newer request).
const enumerator = read("src-tauri/src/fs_engine/enumerator.rs");
assert.ok(enumerator.includes("request_id"), "enumerator tracks request_id");

// 3. Non-overwrite temp commit + symlink transactional rollback.
const queue = read("src-tauri/src/ops/queue.rs");
assert.ok(queue.includes("commit_temp_file"), "commit_temp_file helper present");
assert.ok(queue.includes("commit_symlink_transaction"), "transactional symlink helper present");

// 4. Watch pending I/O drained before buffer/handle release + monotonic sequence numbers.
const dirWatch = read("src-tauri/src/watcher/dir_watch.rs");
assert.ok(dirWatch.includes("PendingRead"), "PendingRead wraps overlapped read lifetime");
assert.ok(dirWatch.includes("CancelIoEx"), "CancelIoEx cancels pending read");

// 5. Two-phase batch rename rollback via temp names (no swap collision).
const batchRename = read("src-tauri/src/tools/batch_rename.rs");
assert.ok(batchRename.includes("execute_two_phase"), "two-phase batch rename present");

// 6. Clipboard opens clipboard with a real window HWND.
const clipboard = read("src-tauri/src/ops/clipboard.rs");
assert.ok(/window\s*\.\s*hwnd\(\)/.test(clipboard), "clipboard uses WebviewWindow HWND");

// 7. Archive fallback never passes --force-local and never calls tar for zip creation.
const winShell = read("src-tauri/src/shell_bridge/windows_shell.rs");
const winShellCode = winShell.split("\n").filter(l => !l.trim().startsWith("//") && !l.includes(".expect(")).join("\n");
assert.ok(!winShellCode.includes("--force-local"), "tar --force-local is never passed");
assert.ok(winShell.includes("write_zip_archive"), "builtin ZIP writer is wired as fallback");

// 8. Drives use Win32 named constants and isolate network probes from local drives.
const drives = read("src-tauri/src/fs_engine/drives.rs");
assert.ok(drives.includes("DRIVE_REMOTE") && drives.includes("DRIVE_FIXED"), "Win32 DRIVE_* constants used");
assert.ok(!/\bdrive_type\s*==\s*3\b/.test(drives), "no magic number drive_type == 3");

// 9. Media protocol bounded: Range chunks <= 2 MiB and non-Range cap 32 MiB.
const protocol = read("src-tauri/src/media/protocol.rs");
assert.ok(protocol.includes("MAX_MEDIA_FULL_BODY") && protocol.includes("MAX_MEDIA_RANGE_CHUNK"));
assert.ok(protocol.includes("get_icon_png_with_path"), "icon protocol supports real path for native icons");

// 10. Thumbnails bounded LRU and transparent margin trimming.
const thumb = read("src-tauri/src/media/thumbnail.rs");
assert.ok(thumb.includes("THUMB_CACHE_MAX_ENTRIES: usize = 500"));
assert.ok(thumb.includes("THUMB_CACHE_MAX_BYTES: usize = 64 * 1024 * 1024"));
assert.ok(thumb.includes("trim_transparent_bounds"), "folder thumbnails trimmed for tight tile fit");
assert.ok(!thumb.includes("SIIGBF_ICONONLY"), "thumb:// only extracts real content thumbnails");

// 11. Frontend pane navigation safety + background refresh decoupled + preview guards.
const paneStore = read("src/stores/usePaneStore.ts");
assert.ok(paneStore.includes("loadingPath"), "atomic path+entries commit via loadingPath");
assert.ok(paneStore.includes("isRefreshStillValid"), "background refresh validates navigation generation");
assert.ok(!paneStore.includes("filterQuery: query,\n        focusIndex: -1"), "setFilter prunes hidden selection/anchor");

// 12. PreviewPane text/markdown preview works and oversized images fall back to bounded thumbnail.
const preview = read("src/components/PreviewPane/PreviewPane.tsx");
assert.ok(preview.includes("readTextPreview"), "PreviewPane invokes readTextPreview");
assert.ok(preview.includes("MAX_MEDIA_FULL_BODY"), "PreviewPane bounds full media loading");
assert.ok(preview.includes("FolderPreviewContent"), "PreviewPane previews folders with native thumbnail");

// 13. Config defaults light + showHidden true, configVersion = 2 migration.
const models = read("src-tauri/src/models.rs");
assert.ok(models.includes("config_version"), "config_version field exists");
const indexHtml = read("index.html");
assert.ok(!indexHtml.includes('class="dark"'), "index.html must not hardcode dark class");

// 14. IPC command registration completeness: tauri.ts invokes only registered commands.
const tauriApi = read("src/api/tauri.ts");
const libRs = read("src-tauri/src/lib.rs");
const handlerBlock = libRs.slice(libRs.indexOf("tauri::generate_handler!["));
const invokeRegex = /invoke(?:<[^>]+>)?\(\s*"([a-z_]+)"/g;
let m;
let checked = 0;
while ((m = invokeRegex.exec(tauriApi)) !== null) {
  const cmd = m[1];
  if (cmd.startsWith("plugin:")) continue;
  assert.ok(handlerBlock.includes(cmd), `command ${cmd} must be registered in lib.rs`);
  checked++;
}
assert.ok(checked >= 35, `checked >=35 IPC commands (got ${checked})`);

// 15. Three custom protocols registered in lib.rs.
for (const scheme of ["icon", "thumb", "media"]) {
  assert.ok(libRs.includes(`"${scheme}"`), `custom protocol ${scheme}:// registered`);
}


// 16. Review round fixes: sort binding by navigation + identity, marquee tile bounds, F5 thumb invalidation, search binding, highlight after commit.
const paneStoreSrc = read("src/stores/usePaneStore.ts");
assert.ok(paneStoreSrc.includes("sortEpochByTab") && paneStoreSrc.includes("isSortStillRequested"), "setSort tracks sort epoch and validates nav generation");
assert.ok(paneStoreSrc.includes("t.entriesVersion !== inputVersion") && paneStoreSrc.includes("curAfter.entriesVersion !== inputVersion"), "setSort binds result to exact entriesVersion and retries on concurrent list changes");
assert.ok(paneStoreSrc.includes("fieldNow !== sortFieldAtStart || dirNow !== sortDirAtStart") && paneStoreSrc.includes("curAfter.sortField !== fieldNow || curAfter.sortDir !== dirNow"), "refreshTab re-sorts incoming listing to current sort and rejects stale sort commits");
assert.ok(paneStoreSrc.includes("selectedNames: new Set<string>()") && paneStoreSrc.includes("error: extractErrorMessage(err),") && paneStoreSrc.includes("entries: []"), "refreshTab error clears stale entries to prevent operating on invalid directory items");
assert.ok(paneStoreSrc.includes("navigationError: NavigationErrorState | null") && paneStoreSrc.includes("settleRetainedNavigationEnd") && paneStoreSrc.includes("retryNavigationTarget") && paneStoreSrc.includes("tab.sortField !== fieldNow") && paneStoreSrc.includes("tab.sortDir !== dirNow"), "navigationError separated from current-dir error; loadDirectory commit atomically validates current sort condition");
assert.ok(paneStoreSrc.includes("remapSelectionByIdentity"), "sort/refresh restores focus and anchor by file identity");
assert.ok(paneStoreSrc.includes("inFlightHighlightByTab"), "highlight target held until destination entries commit");
assert.ok(paneStoreSrc.includes('bumpThumbEpoch()') && paneStoreSrc.includes("invalidateThumbnails"), "explicit F5 bumps thumb epoch and invalidates backend cache");

const shortcutsSrc = read("src/hooks/useGlobalShortcuts.ts");
assert.ok(shortcutsSrc.includes("resolveEnterTarget("), "Enter uses selection-aware resolveEnterTarget");
assert.ok(shortcutsSrc.includes("refreshTab(activePane, undefined, true, true)"), "F5 triggers explicit thumbnail refresh");

const gridNavSrc = read("src/utils/gridNav.ts");
assert.ok(gridNavSrc.includes("computeTileTrackRect") && gridNavSrc.includes("tileMaxWidth"), "marquee honors centered tile maxWidth");
const gridViewSrc = read("src/components/FilePane/ThumbnailGridView.tsx");
assert.ok(gridViewSrc.includes("tileMaxWidth: gridTileMaxWidth(thumbnailSize)"), "grid marquee passes tileMaxWidth");
assert.ok(gridViewSrc.includes("addEventListener(\"scroll\", onScroll") && gridViewSrc.includes("updateMarqueeAt("), "grid marquee recomputes on scroll and pointer move using fresh canvas rect");
assert.ok(gridNavSrc.includes("export function computeMarqueeRect"), "computeMarqueeRect pure helper exists");
const searchSessionSrc = read("src/utils/searchSession.ts");
assert.ok(searchSessionSrc.includes("resolveScopeSelection") && read("src/components/SearchModal/SearchModal.tsx").includes("selectScope("), "SearchModal scope clicks go through resolveScopeSelection to preserve same-scope results");
const addrCompleteSrc = read("src/utils/addressComplete.ts");
assert.ok(addrCompleteSrc.includes("resolveAddressInputPath") && !addrCompleteSrc.includes('kind: "commit"'), "address Tab never commits navigation and relative paths resolve lexically against tab path");

const thumbRs = read("src-tauri/src/media/thumbnail.rs");
assert.ok(thumbRs.includes("pub async fn invalidate_thumbnails"), "invalidate_thumbnails command exists");
assert.ok(thumbRs.includes("IEIFLAG_REFRESH") && thumbRs.includes("extract_item_fresh_itract"), "explicit refresh bypasses Windows disk thumbnail cache via IExtractImage");
const protocolSrc = read("src-tauri/src/media/protocol.rs");
assert.ok(protocolSrc.includes('"no-cache"') && protocolSrc.includes("get_thumbnail_inner"), "thumb:// protocol supports epoch/no-cache revalidation");

const searchModalSrc = read("src/components/SearchModal/SearchModal.tsx");
assert.ok(searchModalSrc.includes("isBoundSearchCurrent(") && searchModalSrc.includes("canJumpToSearchItem("), "SearchModal binds results to query+scope+reqId");
assert.ok(handlerBlock.includes("invalidate_thumbnails"), "invalidate_thumbnails registered in lib.rs");
assert.ok(checked >= 38, `expected >=38 tauri.ts IPC commands after adding invalidateThumbnails (got ${checked})`);

const filePaneSrc = read("src/components/FilePane/FilePane.tsx");
assert.equal(filePaneSrc.split("onClick={() => void retryNavigationTarget(paneId, tab.id)}").length - 1, 2, "both retry buttons delegate to retryNavigationTarget");
assert.ok(!filePaneSrc.includes("tab.navigationError!.targetPath, { pushHistory: true, expandEnv: true }"), "no hardcoded retry options in FilePane");
const refreshCommitIdx = paneStoreSrc.indexOf("error: null,\n            };");
assert.ok(refreshCommitIdx !== -1, "refreshTab success commit preserves navigationError (no navigationError: null overwrite)");
const enumSrc = read("src-tauri/src/fs_engine/enumerator.rs");
assert.ok(enumSrc.includes("resolve_list_target_path(&path, expand_env.unwrap_or(false), base_path.as_deref())") && enumSrc.includes("return resolve_user_input_target_path(path, base_path);"), "list_directory expands env before resolving .. only when expand_env=true");
const puSrc = read("src-tauri/src/fs_engine/path_utils.rs");
assert.ok(puSrc.includes("c == '(' || c == ')'"), "env var name allows parentheses (ProgramFiles(x86))");

// 12. Round 9 & 10 guards: default tests NEVER touch system clipboard or NSIS user install registry;
// isolated runner has complete, verified isolation gates (never skips silently as PASS).
const clipRs = read("src-tauri/src/ops/clipboard.rs");
assert.ok(clipRs.includes('#[ignore = "writes to real system clipboard; run only via scripts/run-isolated-native-tests.ps1"]'), "real clipboard Rust test is #[ignore]d by default");
assert.ok(!clipRs.includes("SAFE SKIP"), "real clipboard Rust test never silently skips (must panic on failed isolation)");
assert.ok(clipRs.includes("assert_verified_isolated_session") && clipRs.includes("ISOLATED_CLIPBOARD_SESSION_VERIFIED") && clipRs.includes("ISOLATED_CLIPBOARD_TEST_EXECUTED_OK"), "real clipboard Rust test asserts isolation via panic & prints execution proof markers");
assert.ok(!clipRs.includes("interactive_desktop_sessions()"), "isolated Rust clipboard test does NOT reject normal explorer.exe in a Sandbox VM / separate user session");
assert.ok(clipRs.includes("fn clipboard_payload_build_and_in_memory_roundtrip()"), "default in-memory clipboard payload test exists");
const clipTestMod = clipRs.slice(clipRs.indexOf("#[cfg(test)]"));
const defaultTestPart = clipTestMod.slice(0, clipTestMod.indexOf('#[ignore = "writes to real system clipboard'));
assert.ok(!defaultTestPart.includes("OpenClipboard(") && !defaultTestPart.includes("clipboard_set_files_sync(") && !defaultTestPart.includes("EmptyClipboard("), "default Rust tests never open or write system clipboard");

const e2eLive = read("tests/e2e-live.mjs");
assert.ok(!e2eLive.includes("ClipboardSnapshotTool") && !e2eLive.includes("clipboard_set_files") && !e2eLive.includes("clipboard_get_files"), "default e2e-live.mjs never reads or writes system clipboard");
assert.ok(!e2eLive.includes("testNsisInstallUninstall") && !e2eLive.includes("setup.exe\"") && !e2eLive.includes("setup.exe')"), "default e2e-live.mjs never runs NSIS installer");
assert.ok(!e2eLive.includes("reg.exe"), "default e2e-live.mjs never invokes reg.exe");

const isoScript = read("tests/e2e-native-isolated.mjs");
assert.ok(isoScript.includes("assertIsolatedSession") && isoScript.includes("Refusing to run:"), "isolated E2E script enforces launcher manifest & session gate");
assert.ok(isoScript.includes("readJsonUtf8StripBom") && !/JSON\.parse\(fs\.readFileSync\(manifestPath, "utf8"\)\)/.test(isoScript), "manifest JSON strips UTF-8 BOM before JSON.parse");
assert.ok(!isoScript.includes("explorerSessions.has(me.sessionId)"), "isolated E2E does NOT reject explorer.exe in sandbox VM / separate user session");
assert.ok(isoScript.includes("allForbiddenSids.includes(mySid)") && isoScript.includes("normalizeSid(me.userSid)"), "separate-user mode explicitly checks normalized user SID differs from forbidden host user SIDs");
assert.ok(isoScript.includes("hostComputerName") && isoScript.includes("expectedVmComputerName") && isoScript.includes("clipboardRedirectionDisabled"), "sandbox mode checks machine name != host computer name and clipboardRedirectionDisabled");
assert.ok(isoScript.includes("runPrebuiltRustTests") && isoScript.includes("ISOLATED_CLIPBOARD_TEST_EXECUTED_OK"), "prebuilt Rust test binary is run directly and verifies execution marker (never skip)");

// NSIS: temp copy + `_?=` synchronous uninstall, verify BEFORE rmSync fallback
const verFnIdx = isoScript.indexOf("async function uninstallAndVerifyBeforeCleanup(");
const callUnIdx = isoScript.indexOf("await uninstallAndVerifyBeforeCleanup(");
const rmIdx = isoScript.indexOf("fs.rmSync(installDir", callUnIdx);
assert.ok(verFnIdx !== -1 && callUnIdx !== -1 && rmIdx !== -1 && callUnIdx < rmIdx, "isolated NSIS test uninstalls and verifies BEFORE rmSync fallback cleanup");
const verBody = isoScript.slice(verFnIdx, callUnIdx);
assert.ok(verBody.includes("plume_iso_uninst_copy_") && verBody.includes("fs.copyFileSync(uninstExe, unCopy)") && verBody.includes("`_?=${installDir}`"), "uninstaller is copied to temp and run synchronously with _?=<installDir> (not running in place)");
assert.ok(verBody.includes("regKeyExists(") && verBody.includes("unStatus === 0") && verBody.includes("exeRemoved") && verBody.includes("uninstRemoved"), "uninstall verification checks exit code, exe removal and registry keys before cleanup");

assert.ok(fs.existsSync(path.join(root, "scripts", "run-isolated-native-tests.ps1")), "scripts/run-isolated-native-tests.ps1 reproducible entry point exists");
assert.ok(fs.existsSync(path.join(root, "tests", "tools", "SessionIsolationHelper.cs")), "SessionIsolationHelper.cs source exists in repo (no external %TEMP% binary dependency)");
const runnerPs1 = read("scripts/run-isolated-native-tests.ps1");
assert.ok(runnerPs1.includes("<ClipboardRedirection>Disable</ClipboardRedirection>"), "generated .wsb explicitly disables ClipboardRedirection");
assert.ok(runnerPs1.includes("Write-Utf8NoBom") && runnerPs1.includes("UTF8Encoding]::new($false)"), "manifest JSON written as UTF-8 without BOM");
assert.ok(runnerPs1.includes("New-PrebuiltTestBundle") && runnerPs1.includes("plume_lib_tests.exe"), "launcher compiles Rust tests on host via cargo test --no-run and stages test exe into sandbox");
assert.ok(runnerPs1.includes("me.userSid") && runnerPs1.includes("forbiddenUserSid"), "runner enforces distinct user SID for separate-session mode");

// 12b. Round 14 guards: Rust --skip summary, VM-local sandbox writes, string-only SID & fail-closed identity.
assert.ok(isoScript.includes("evaluateRustDefaultRun") && isoScript.includes("summary.ignored === 0") && isoScript.includes("summary.filteredOut === 1"), "Rust default test run validates 0 ignored / 1 filtered out for --skip");
assert.ok(!isoScript.includes("failed;\\s+0\\s+failed;\\s+1\\s+ignored") && !isoScript.includes("0\\s+failed;\\s+1\\s+ignored"), "Rust default run no longer expects '1 ignored' for --skip runs");
assert.ok(isoScript.includes("evaluateIsolationGate") && isoScript.includes("!wtsSidRaw.trim()"), "empty/missing WTS session userSid is rejected (fail closed) in pure gate");
assert.ok(!/\[uint32\]\$s\.userSid/.test(runnerPs1) && !/\[uint32\].*userSid/.test(runnerPs1), "PowerShell never casts SID strings (S-1-...) to uint32");
assert.ok(runnerPs1.includes("Get-SeparateSessionIsolationInputs") && runnerPs1.includes("ConvertTo-SidText") && runnerPs1.includes("Test-SidString"), "PowerShell separate-session SID check uses pure string SID helpers");
assert.ok(runnerPs1.includes("Get-VmSandboxLocalLayout") && runnerPs1.includes("Initialize-VmSandboxLocalWorkspace"), "Sandbox uses a VM-local writable layout helper");
const inSbIdx = runnerPs1.indexOf("if ($InsideSandbox) {");
const inSbEnd = runnerPs1.indexOf("if ($InsideSeparateSession -or $SeparateSession) {", inSbIdx);
assert.ok(inSbIdx !== -1 && inSbEnd > inSbIdx, "InsideSandbox block exists");
const inSbBlock = runnerPs1.slice(inSbIdx, inSbEnd);
assert.ok(!inSbBlock.includes('-BuildDir "C:\\PlumeIsoWork"') && !inSbBlock.includes('$workDir = "C:\\PlumeIsoWork"') && !inSbBlock.includes('C:\\PlumeIsoWork\\manifest'), "InsideSandbox never compiles helper or writes manifest/work files into read-only C:\\PlumeIsoWork");
assert.ok(inSbBlock.includes('Get-VmSandboxLocalLayout -LocalRoot "C:\\PlumeIsoVmLocal"'), "InsideSandbox stores local writes in VM-local C:\\PlumeIsoVmLocal");
assert.ok(runnerPs1.includes("<SandboxFolder>C:\\PlumeIsoWork</SandboxFolder><ReadOnly>true</ReadOnly>") && runnerPs1.includes("<SandboxFolder>C:\\PlumeSandboxOut</SandboxFolder><ReadOnly>false</ReadOnly>"), ".wsb keeps input read-only and output writable");
assert.ok(runnerPs1.includes("SetSecurityDescriptorSddlForm") && runnerPs1.includes("DeleteSubdirectoriesAndFiles") && runnerPs1.includes("Initialize-VmSandboxLocalWorkspace -SharedWorkDir $simShared"), "SelfTest exercises a real NTFS deny-write (read-allowed) simulation of the read-only Sandbox share");

// 12c. Round 16 guards: host report pure acceptance (no nested $_ shadowing) and independent WTS SID (no token backfill).
const helperCs = read("tests/tools/SessionIsolationHelper.cs");
const wtsMethodStart = helperCs.indexOf("private static string CollectSessionsJson()");
const wtsMethodEnd = helperCs.indexOf("public static string CollectJson()", wtsMethodStart);
assert.ok(wtsMethodStart !== -1 && wtsMethodEnd > wtsMethodStart, "CollectSessionsJson exists");
const wtsMethodBody = helperCs.slice(wtsMethodStart, wtsMethodEnd);
assert.ok(!wtsMethodBody.includes("GetSelfUserSid") && !wtsMethodBody.includes("selfTokenSid"), "WTS session userSid is NEVER backfilled from current process token SID");
assert.ok(wtsMethodBody.includes("ResolveWtsLoginAccount(user, dom, userOk, domOk, out sid, out source)") && wtsMethodBody.includes("userSidSource"), "WTS session userSid comes from ResolveWtsLoginAccount with explicit API success flags and reports userSidSource");
assert.ok(!helperCs.includes("WTSEnumerateProcessesW") && !wtsMethodBody.includes("QueryOtherProcessUserSidInSession") && !wtsMethodBody.includes("wts-other-process-sid"), "Helper NEVER infers session login SID from process SIDs (WTSEnumerateProcessesW pUserSid)");
assert.ok(isoScript.includes("allowedSources.includes(srcStr)") && isoScript.includes("myWtsEntries.length !== 1"), "Node gate requires exact WTS account lookup source and a single WTS session entry");
assert.ok(runnerPs1.includes("function Test-WtsAccountIdentity") && runnerPs1.includes("Test-WtsAccountIdentity") && runnerPs1.includes("wts-local-account-lookup"), "PowerShell gate requires non-empty WTS login name and exact WTS account lookup source");
assert.ok(clipRs.includes("fn wts_login_identity(") && clipRs.includes("fn resolve_wts_login_account(") && clipRs.includes("wts_user.is_empty()"), "Rust isolated clipboard gate also verifies WTS login account userName + account SID directly");

// 12d. Round 18 guards: e2e-live.mjs CDP port contention must NEVER kill foreign processes or continue on occupied port.
const liveSrcNoSelf = e2eLive.slice(0, e2eLive.indexOf("async function runPortGuardSelfTest"));
assert.ok(!liveSrcNoSelf.includes("Stop-Process") && !liveSrcNoSelf.includes("Get-CimInstance"), "e2e-live.mjs never kills WebView2 processes by command-line pattern or CIM queries");
const taskkillCallMatches = [...liveSrcNoSelf.matchAll(/["']taskkill["']/g)].length;
const sharedCdpSrc = read("tests/cdpSession.mjs");
assert.ok(taskkillCallMatches + [...sharedCdpSrc.matchAll(/["']taskkill["']/g)].length === 1 && sharedCdpSrc.includes('spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"]'), "shared cdpSession.mjs only runs taskkill against its own child pid tree");
assert.ok(sharedCdpSrc.includes("if (!gate.ok)") && sharedCdpSrc.includes("Refusing to launch Plume on CDP port") && sharedCdpSrc.includes("export async function ensureCdpPortFreeForLaunch"), "shared cdpSession launch aborts when CDP port remains occupied instead of continuing");
assert.ok(runnerPs1.includes("function Test-IsolatedNativeReport") && !runnerPs1.includes("Where-Object { -not [bool]($rep.results | Where-Object"), "report acceptance uses pure Test-IsolatedNativeReport without nested $_ shadowing");
assert.ok(runnerPs1.includes("New-SampleFullPassReport") && runnerPs1.includes("dropNum in 1..4"), "SelfTest covers all 4 clip records passing and each single missing clip failing");
assert.ok(isoScript.includes("runFullChainWithWtsPatch") && isoScript.includes('e0.userSid = ""') && isoScript.includes("e0.userSid = sepBaseManifest.forbiddenUserSid"), "SelfTest covers WTS session SID empty and mismatched through full assertIsolatedSession chain");


// 12e. Round 20 guards: concurrent CDP session ownership before any command; domain-qualified WTS lookup never falls back to bare local name.
const helperResolveIdx = helperCs.indexOf("private static void ResolveWtsLoginAccount(");
const helperResolveEnd = helperCs.indexOf("private static string ResolveWtsLoginJson(", helperResolveIdx);
assert.ok(helperResolveIdx !== -1 && helperResolveEnd > helperResolveIdx, "C# ResolveWtsLoginAccount helper exists");
const helperResolveBody = helperCs.slice(helperResolveIdx, helperResolveEnd);
assert.ok(helperResolveBody.includes("LookupSidForAccount(dom + \"" + String.fromCharCode(92) + String.fromCharCode(92) + "\" + user)") && helperResolveBody.includes('kind = "wts-domain-account-lookup"'), "C# domain-qualified lookup queries exact DOMAIN+backslash+user and tags wts-domain-account-lookup");
const bareCallsCs = [...helperResolveBody.matchAll(/LookupSidForAccount\(user\)/g)];
assert.equal(bareCallsCs.length, 1, "C# LookupSidForAccount(user) is called in exactly one place");
assert.ok(/else\s*\{[\s\S]*?resolved\s*=\s*LookupSidForAccount\(user\);[\s\S]*?\}/.test(helperResolveBody), "C# bare-name LookupSidForAccount(user) is ONLY inside else branch (dom empty), never fallback");
assert.ok(!helperResolveBody.includes("if (!string.IsNullOrEmpty(resolved))") || helperResolveBody.lastIndexOf("LookupSidForAccount(user)") < helperResolveBody.indexOf("if (!string.IsNullOrEmpty(resolved))"), "C# never retries bare user after domain failure");

const rsResolveIdx = clipRs.indexOf("fn resolve_wts_login_account(");
const rsResolveEnd = clipRs.indexOf("fn wts_login_identity(", rsResolveIdx);
assert.ok(rsResolveIdx !== -1 && rsResolveEnd > rsResolveIdx, "Rust resolve_wts_login_account exists");
const rsResolveBody = clipRs.slice(rsResolveIdx, rsResolveEnd);
assert.ok(rsResolveBody.includes('format!("{dom}' + String.fromCharCode(92) + String.fromCharCode(92) + '{user}")') && rsResolveBody.includes('"wts-domain-account-lookup"'), "Rust domain-qualified lookup builds DOMAIN\\user with tag wts-domain-account-lookup");
const bareCallsRs = [...rsResolveBody.matchAll(/\(user\.to_string\(\), user\.to_string\(\)/g)];
assert.equal(bareCallsRs.length, 1, "Rust bare-name query tuple appears once");
assert.ok(/else\s*\{\s*\(user\.to_string\(\), user\.to_string\(\)/.test(rsResolveBody), "Rust bare-name query ONLY inside else branch (dom empty)");
assert.ok(clipRs.includes("wts_user.contains(") && clipRs.includes('wts_source == "wts-local-account-lookup"'), "Rust gate rejects domain-qualified userName with wts-local-account-lookup");
assert.ok(isoScript.includes('trimmedUser.includes("\\\\") && srcStr === "wts-local-account-lookup"'), "Node gate rejects domain-qualified userName with wts-local-account-lookup");
assert.ok(runnerPs1.includes('$uname.Contains([char]92) -and $src -eq "wts-local-account-lookup"'), "PowerShell gate rejects domain-qualified userName with wts-local-account-lookup");

// e2e-live.mjs CDP ownership before connect and before close + cross-process port mutex + ownership tests
assert.ok(sharedCdpSrc.includes("export function isPidInTree") && sharedCdpSrc.includes("export function isPageTargetOwnedByChild") && sharedCdpSrc.includes("export function canSendGracefulCloseToOwnedWindow"), "e2e-live.mjs exports process-tree and window ownership pure helpers");
assert.ok(sharedCdpSrc.includes("export async function acquireCdpPortLock") && sharedCdpSrc.includes("export function releaseCdpPortLock") && sharedCdpSrc.includes("export function cdpPortMutexPipeName") && sharedCdpSrc.includes("exclusive: true"), "cdpSession.mjs implements OS kernel Named Pipe exclusive cross-process CDP port mutex");
const connFnStart = sharedCdpSrc.indexOf("async function connectOwnedPageWs(");
const connFnEnd = sharedCdpSrc.indexOf("async function releaseLockAfterPortFree(", connFnStart);
assert.ok(connFnStart !== -1 && connFnEnd > connFnStart, "connectOwnedPageWs body located");
const connBody = sharedCdpSrc.slice(connFnStart, connFnEnd);
assert.ok(connBody.indexOf("isPageTargetOwnedByChild(") !== -1 && connBody.indexOf("isPageTargetOwnedByChild(") < connBody.indexOf("await openSocket("), "connectOwnedPageWs verifies listener PID ownership BEFORE openSocket");
assert.ok(connBody.indexOf("refusing to connect to another instance") !== -1 && connBody.indexOf("refusing to connect to another instance") < connBody.indexOf("await openSocket("), "connectOwnedPageWs fails fast when port listener belongs to non-child PIDs before connecting");
const closeFnStart = sharedCdpSrc.indexOf("async function close(graceful = true)");
const closeFnEnd = sharedCdpSrc.indexOf("async function launch(initialCfg", closeFnStart);
const closeBody = sharedCdpSrc.slice(closeFnStart, closeFnEnd);
assert.ok(closeBody.includes("canSendGracefulCloseToOwnedWindow(") && closeBody.indexOf("await checkCurrentOwnership(pid)") < closeBody.indexOf("plugin:window|close"), "close(true) checks current port ownership right before sending plugin:window|close");
assert.ok(e2eLive.includes("Scenario E2B (exact reviewer repro)") && isoScript.includes("wts-domain-account-lookup") && isoScript.includes("NONEXISTENT_DOMAIN_XYZ_999"), "port guard selftest and gate selftest include exact reviewer repro scenarios");


// 12f. Round 23/27 guards: OS kernel Named Pipe port mutex independent of TEMP/TMP/PLUME_TEST_TMP (zero stale-file TOCTOU); native script reuses shared createSession;
// WTS domain query API failure (vs empty domain) never triggers bare username lookup.
const portLockStart = sharedCdpSrc.indexOf("export function cdpPortMutexPipeName(");
const portLockEnd = sharedCdpSrc.indexOf("const OWNERSHIP_PROBE_CACHE_DIR", portLockStart);
assert.ok(portLockStart !== -1 && portLockEnd > portLockStart, "cdpSession port mutex section located");
const portLockBody = sharedCdpSrc.slice(portLockStart, portLockEnd);
assert.ok(portLockBody.includes("PlumeCdpTestPort_${num}_Mutex_v2") && !portLockBody.includes("os.tmpdir()") && !portLockBody.includes("unlinkSync") && !sharedCdpSrc.includes("plume_cdp_port_${port}.lock"), "port mutex uses Windows kernel Named Pipe independent of TEMP/TMP/PLUME_TEST_TMP with zero stale-lock unlink");
assert.ok(isoScript.includes('import { createSession } from "./cdpSession.mjs"') && isoScript.includes("createSession(depsOverride.port || CDP_PORT"), "native script reuses shared createSession");
assert.ok(!isoScript.includes("new WebSocket("), "native script has ZERO direct WebSocket construction (cannot bypass ownership check to send Runtime.enable)");
assert.ok(isoScript.includes("activeSession.evaluate(expression)") && isoScript.includes("return activeSession.send(method, params)"), "native ev/send delegate exclusively to verified shared session");
assert.ok(helperCs.includes("private static bool TryQuerySessionString(uint sessionId, int infoClass, out string value)"), "C# TryQuerySessionString preserves WTSQuerySessionInformationW boolean return status");
const csTryQIdx = helperCs.indexOf("private static bool TryQuerySessionString(");
const csTryQEnd = helperCs.indexOf("private static void ResolveWtsLoginAccount(", csTryQIdx);
const csTryQBody = helperCs.slice(csTryQIdx, csTryQEnd);
assert.ok(csTryQBody.includes("if (!ok) return false;") && csTryQBody.includes("return true;"), "TryQuerySessionString returns false on API failure and true on success (including empty string)");
assert.ok(helperResolveBody.includes("if (!userQuerySucceeded || !domainQuerySucceeded) return;") && helperResolveBody.indexOf("if (!userQuerySucceeded || !domainQuerySucceeded) return;") < helperResolveBody.indexOf("LookupSidForAccount(user)"), "C# refuses any lookup when WTS domain/user API query failed");
assert.ok(helperCs.includes('"--simulate-wts-login"') && helperCs.includes("userOk, domOk"), "C# exposes --simulate-wts-login test CLI to simulate WTS API failure vs empty domain");
assert.ok(clipRs.includes("fn resolve_wts_login_account_with_status(") && clipRs.includes("if !user_query_ok || !domain_query_ok {"), "Rust resolve_wts_login_account_with_status distinguishes API failure from empty domain");
assert.ok(clipRs.includes("match &dom_opt") && clipRs.includes("Some(d) => (d.as_str(), true)") && clipRs.includes("None => (\"\", false)"), "Rust wts_login_identity maps None (API failure) to dom_ok=false rather than empty string");
assert.ok(isoScript.includes("PLUME_ISO_CDP_GUARD_SELFTEST") && isoScript.includes("不同 TEMP/TMP/PLUME_TEST_TMP 的两个真实 Node 进程竞争同一端口锁") && isoScript.includes("持锁进程强杀后双进程并发抢锁"), "Native CDP selftest covers different-TEMP/TMP/PLUME_TEST_TMP contention and crash-recovery concurrency");
assert.ok(runnerPs1.includes("cdpSession.mjs") && runnerPs1.includes("CdpOwnershipProbe.cs") && runnerPs1.includes("PLUME_ISO_CDP_GUARD_SELFTEST"), "PowerShell staging package includes cdpSession.mjs + CdpOwnershipProbe.cs and SelfTest runs native CDP guard selftest");

console.log(`ALL HISTORY INVARIANT GUARD CHECKS PASSED (${checked} IPC commands verified)`);
