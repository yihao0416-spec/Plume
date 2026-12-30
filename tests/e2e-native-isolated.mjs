// Real system-clipboard & NSIS installer tests — ISOLATED WINDOWS SESSION ONLY.
//
// NEVER run this script directly on an interactive desktop session.
// Reproducible launcher (auto-builds helper from source, prepares prebuilt Rust test binary):
//   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\run-isolated-native-tests.ps1 -WindowsSandbox
//   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\run-isolated-native-tests.ps1 -SeparateSession -Credential (Get-Credential)
//
// Hard gates (ANY failure throws and exits non-zero — never silently skips/passes):
//   1. Matching token + manifest + PLUME_ISOLATED_CLIPBOARD_SESSION=1.
//   2. Mode "windows-sandbox": sandbox .wsb disables ClipboardRedirection, and our kernel MachineName
//      differs from the host MachineName AND equals the launcher-chosen VM MachineName.
//   3. Mode "separate-user": our kernel User SID differs from the host interactive User SID
//      (same-account different sessions are REJECTED because they share HKCU and HKEY_USERS\<SID>),
//      matches expectedChildUserSid, runs in a different SessionId from host sessions, and WTS session
//      table proves that SessionId belongs to our User SID.
// explorer.exe presence is NOT checked: a loaded shell desktop is normal inside a Sandbox VM or a
// separate Windows user session and its clipboard is scoped to that session's WinSta0.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createSession } from "./cdpSession.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP_BASE = process.env.PLUME_TEST_TMP || os.tmpdir();
const CDP_PORT = Number(process.env.PLUME_ISO_CDP_PORT || 19490);
const EXE_GREEN = path.join(root, "publish", "Plume.exe");
const EXE_NSIS = path.join(root, "publish", "Plume_0.1.0_x64-setup.exe");
const CLIP_TEST_FULL_NAME = "ops::clipboard::tests::isolated_session_clipboard_roundtrip_uses_real_window_owner_and_sets_drop_effect";
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function record(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " :: " + String(detail).slice(0, 280) : ""}`);
}

function readJsonUtf8StripBom(filePath) {
  const buf = fs.readFileSync(filePath);
  const body = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? buf.subarray(3) : buf;
  return JSON.parse(body.toString("utf8"));
}

function buildHelper() {
  const helperDir = path.join(TMP_BASE, `plume_iso_helper_${process.pid}`);
  fs.mkdirSync(helperDir, { recursive: true });
  const cscCandidates = [
    "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
    "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
  ];
  const csc = cscCandidates.find((p) => fs.existsSync(p));
  if (!csc) throw new Error("csc.exe not found; cannot build SessionIsolationHelper from repo source.");
  const helperExe = path.join(helperDir, "SessionIsolationHelper.exe");
  execFileSync(csc, ["/nologo", "/target:exe", "/platform:x64", `/out:${helperExe}`, path.join(root, "tests", "tools", "SessionIsolationHelper.cs")], { stdio: "pipe", timeout: 30000 });
  return { helperExe, cleanup: () => { try { fs.rmSync(helperDir, { recursive: true, force: true }); } catch {} } };
}

function runHelper(helperExe, args = []) {
  const out = execFileSync(helperExe, args, { encoding: "utf8", timeout: 15000 }).trim();
  return args.length === 0 ? JSON.parse(out.slice(out.indexOf("{"))) : JSON.parse(out.slice(out.indexOf("[")));
}

export function isWellFormedSid(s) {
  return typeof s === "string" && /^S-1-\d+(-\d+)+$/i.test(s.trim());
}

export function normalizeSid(s) {
  return String(s ?? "").trim().toUpperCase();
}

// Pure isolation predicate (ZERO filesystem / Win32 / process calls).
// Throws Error(reason) on ANY doubt — never silently passes on missing identity.
export function evaluateIsolationGate({ env, manifest, me, wtsSessions }) {
  const e = env || {};
  if (e.PLUME_ISOLATED_CLIPBOARD_SESSION !== "1") {
    throw new Error("Refusing to run native clipboard/NSIS tests: PLUME_ISOLATED_CLIPBOARD_SESSION is not 1.");
  }
  const token = String(e.PLUME_ISOLATED_TOKEN || "");
  if (!token || token.length < 16 || !manifest || typeof manifest !== "object") {
    throw new Error("Refusing to run: missing isolation token or launcher manifest.");
  }
  if (manifest.token !== token || manifest.isolatedNativeTests !== true) {
    throw new Error("Refusing to run: isolation token does not match launcher manifest or missing isolatedNativeTests=true.");
  }

  if (!me || typeof me !== "object") {
    throw new Error("Refusing to run: missing real kernel process identity.");
  }
  if (typeof me.sessionId !== "number" || !Number.isInteger(me.sessionId) || me.sessionId <= 0) {
    throw new Error(`Refusing to run: invalid SessionId (${me.sessionId}) — Session 0 or non-integer session is never an interactive user session.`);
  }
  if (!isWellFormedSid(me.userSid)) {
    throw new Error(`Refusing to run: current process user SID is empty or malformed ('${me.userSid}'); cannot confirm identity.`);
  }
  const mySid = normalizeSid(me.userSid);
  if (typeof me.computerName !== "string" || !me.computerName.trim()) {
    throw new Error("Refusing to run: current computerName is empty.");
  }
  if (String(me.windowStation || "").toLowerCase() !== "winsta0") {
    throw new Error(`Refusing to run: process window station is ${me.windowStation}, expected interactive WinSta0.`);
  }

  const mode = String(manifest.mode || "");
  if (mode === "windows-sandbox") {
    if (manifest.isolatedVm !== true || manifest.clipboardRedirectionDisabled !== true) {
      throw new Error("Refusing to run sandbox mode: manifest must assert isolatedVm=true and clipboardRedirectionDisabled=true (.wsb ClipboardRedirection=Disable).");
    }
    const hostComputer = String(manifest.hostComputerName || "").trim().toUpperCase();
    const expectedVmComputer = String(manifest.expectedVmComputerName || "").trim().toUpperCase();
    if (!hostComputer || !expectedVmComputer) {
      throw new Error("Refusing to run sandbox mode: hostComputerName or expectedVmComputerName missing in manifest.");
    }
    if (me.computerName.toUpperCase() === hostComputer) {
      throw new Error(`Refusing to run: machine name ${me.computerName} equals HOST machine name (we are NOT inside the sandbox VM!).`);
    }
    if (me.computerName.toUpperCase() !== expectedVmComputer) {
      throw new Error(`Refusing to run: machine name ${me.computerName} does not match this launch's sandbox machine name ${expectedVmComputer}.`);
    }
  } else if (mode === "separate-user") {
    const forbiddenUserSid = String(manifest.forbiddenUserSid || "").trim();
    const expectedChildUserSid = String(manifest.expectedChildUserSid || "").trim();
    if (!isWellFormedSid(forbiddenUserSid) || !isWellFormedSid(expectedChildUserSid)) {
      throw new Error("Refusing to run separate-user mode: forbiddenUserSid or expectedChildUserSid missing/malformed.");
    }
    const rawForbiddenList = Array.isArray(manifest.forbiddenUserSids) ? manifest.forbiddenUserSids : [];
    for (const rawItem of rawForbiddenList) {
      if (!isWellFormedSid(rawItem)) {
        throw new Error(`Refusing to run: forbiddenUserSids manifest entry is empty or malformed ('${rawItem}') — fail closed.`);
      }
    }
    const allForbiddenSids = [normalizeSid(forbiddenUserSid), ...rawForbiddenList.map(normalizeSid)];
    if (allForbiddenSids.includes(mySid)) {
      throw new Error(`Refusing to run: current user SID ${me.userSid} is in forbidden host user SIDs (${allForbiddenSids.join(",")}). Same account shares HKCU; use a DIFFERENT Windows user account.`);
    }
    if (mySid !== normalizeSid(expectedChildUserSid)) {
      throw new Error(`Refusing to run: current user SID ${me.userSid} does not equal launcher-resolved child account SID ${expectedChildUserSid}.`);
    }
    if (Object.prototype.hasOwnProperty.call(e, "PLUME_ISOLATED_USER_SID")) {
      if (!isWellFormedSid(e.PLUME_ISOLATED_USER_SID) || normalizeSid(e.PLUME_ISOLATED_USER_SID) !== mySid) {
        throw new Error("Refusing to run: PLUME_ISOLATED_USER_SID env mismatch with token user SID.");
      }
    }
    const rawForbiddenSessionIds = Array.isArray(manifest.forbiddenSessionIds) ? manifest.forbiddenSessionIds : [];
    const forbiddenSessionIds = rawForbiddenSessionIds.map((n) => Number(n));
    if (manifest.forbiddenSessionId !== undefined && manifest.forbiddenSessionId !== null) {
      forbiddenSessionIds.push(Number(manifest.forbiddenSessionId));
    }
    // Session 0 is the services session, never an interactive desktop session to protect.
    // Require at least one strictly positive SessionId and no negative/non-integer entries.
    const positiveForbiddenIds = [...new Set(forbiddenSessionIds.filter((n) => Number.isInteger(n) && n > 0))];
    if (positiveForbiddenIds.length === 0 || forbiddenSessionIds.some((n) => !Number.isInteger(n) || n < 0)) {
      throw new Error("Refusing to run: forbiddenSessionIds has no positive interactive SessionId or contains invalid values.");
    }
    if (positiveForbiddenIds.includes(me.sessionId)) {
      throw new Error(`Refusing to run: SessionId ${me.sessionId} is in host forbiddenSessionIds (${positiveForbiddenIds.join(",")}).`);
    }

    // Cross-check with kernel WTS session table: our SessionId MUST exist AND have a NON-EMPTY, well-formed userSid
    // that equals OUR process token User SID. An empty/missing WTS userSid NEVER passes!
    if (!Array.isArray(wtsSessions) || wtsSessions.length === 0) {
      throw new Error("Refusing to run: WTS session table is empty or unavailable — cannot confirm session user identity.");
    }
    const myWtsEntries = wtsSessions.filter((s) => s && Number(s.sessionId) === me.sessionId);
    if (myWtsEntries.length !== 1) {
      throw new Error(`Refusing to run: expected exactly 1 WTS session entry for current SessionId ${me.sessionId}, got ${myWtsEntries.length} (missing or ambiguous session identity — fail closed).`);
    }
    for (const entry of myWtsEntries) {
      // Session login identity MUST be proven by the WTS logged-on account (userName + account SID lookup),
      // NEVER by process token / process-list SIDs (a process-enumeration SID can belong to several accounts in one session).
      const wtsUserRaw = entry.userName;
      if (typeof wtsUserRaw !== "string" || !wtsUserRaw.trim()) {
        throw new Error(`Refusing to run: WTS session entry for SessionId ${me.sessionId} has an EMPTY WTS login userName — cannot verify the session's logged-on account (fail closed).`);
      }
      const srcStr = String(entry.userSidSource || "");
      const allowedSources = ["wts-account-lookup", "wts-domain-account-lookup", "wts-local-account-lookup"];
      if (!allowedSources.includes(srcStr)) {
        throw new Error(`Refusing to run: WTS session userSidSource '${entry.userSidSource}' is NOT an exact WTS login account lookup — process-enumeration / token-inferred or bare-name fallback SIDs never prove session login identity.`);
      }
      // If the userName is domain-qualified ("DOMAIN\user"), the SID must have come from that exact domain-qualified
      // lookup (NEVER from a bare-name fallback after a failed domain lookup).
      const trimmedUser = wtsUserRaw.trim();
      if (trimmedUser.includes("\\") && srcStr === "wts-local-account-lookup") {
        throw new Error(`Refusing to run: WTS login userName '${trimmedUser}' is domain-qualified but SID came from local-only lookup ('wts-local-account-lookup') — domain lookup must not fall back to a same-named local account.`);
      }
      const wtsSidRaw = entry.userSid;
      if (typeof wtsSidRaw !== "string" || !wtsSidRaw.trim()) {
        throw new Error(`Refusing to run: WTS session entry for SessionId ${me.sessionId} has an EMPTY or missing userSid — cannot confirm session user identity (fail closed).`);
      }
      if (!isWellFormedSid(wtsSidRaw)) {
        throw new Error(`Refusing to run: WTS session entry for SessionId ${me.sessionId} has a malformed userSid ('${wtsSidRaw}').`);
      }
      if (normalizeSid(wtsSidRaw) !== mySid) {
        throw new Error(`Refusing to run: WTS SessionId ${me.sessionId} belongs to userSid ${wtsSidRaw}, not our token SID ${me.userSid} (shared-session impersonation risk).`);
      }
    }
    const sameSessionOtherUser = wtsSessions.find((s) =>
      s && Number(s.sessionId) === me.sessionId && typeof s.userSid === "string" && s.userSid.trim() && normalizeSid(s.userSid) !== mySid
    );
    if (sameSessionOtherUser) {
      throw new Error(`Refusing to run: another user (${sameSessionOtherUser.userSid}) also has an active session at SessionId ${me.sessionId} (would share WinSta0 clipboard).`);
    }
  } else {
    throw new Error(`Refusing to run: unsupported isolation mode '${mode}'.`);
  }

  return { me, mode };
}

export function assertIsolatedSession(deps = {}) {
  const manifestPath = process.env.PLUME_ISOLATED_MANIFEST || "";
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    throw new Error("Refusing to run: launcher manifest file does not exist (PLUME_ISOLATED_MANIFEST).");
  }
  const manifest = readJsonUtf8StripBom(manifestPath);
  const buildHelperFn = deps.buildHelper || buildHelper;
  const runHelperFn = deps.runHelper || runHelper;
  const { helperExe, cleanup } = buildHelperFn();
  let me;
  let wtsSessions;
  try {
    me = runHelperFn(helperExe, []);
    wtsSessions = runHelperFn(helperExe, ["--sessions"]);
  } finally {
    cleanup();
  }
  return evaluateIsolationGate({ env: process.env, manifest, me, wtsSessions });
}

// All CDP sessions go through the SHARED createSession (global cross-process port mutex + process-tree
// ownership verification before connecting and before sending ANY command including Runtime.enable / close).
let activeSession = null;
let childPid = null;

async function send(method, params = {}) {
  if (!activeSession) throw new Error("CDP session not launched");
  return activeSession.send(method, params);
}

async function ev(expression) {
  if (!activeSession) throw new Error("CDP session not launched");
  return activeSession.evaluate(expression);
}

async function invokeIpc(cmd, args = {}) {
  const r = await ev(`(async () => {
    try {
      const r = await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)});
      return { ok: true, value: r };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  })()`);
  if (!r || !r.ok) throw new Error(`${cmd} failed: ${r && r.error}`);
  return r.value;
}

async function launchExe(exePath, appdataDir, extraEnv = {}, depsOverride = {}) {
  if (activeSession) await killChild();
  const sess = createSession(depsOverride.port || CDP_PORT, { ...depsOverride, spawnExe: exePath, appdataDir });
  sess.state.startupCmdDelayMs = 300;
  sess.state.lockOpts = { timeoutMs: 60000, pollMs: 200 };
  activeSession = sess;
  try {
    await sess.launch(null, "iso_native", extraEnv);
    childPid = sess.state.child ? sess.state.child.pid : null;
    return sess.state.wvUserDir;
  } catch (err) {
    try { await sess.close(false); } catch {}
    if (activeSession === sess) activeSession = null;
    childPid = null;
    throw err;
  }
}

async function killChild() {
  const sess = activeSession;
  activeSession = null;
  childPid = null;
  if (sess) {
    await sess.close(false);
  }
  await sleep(300);
}
export function parseLibtestSummary(out) {
  const m = String(out || "").match(/test result:\s+(ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;\s+(\d+)\s+measured;\s+(\d+)\s+filtered out/);
  if (!m) return null;
  return {
    status: m[1],
    passed: Number(m[2]),
    failed: Number(m[3]),
    ignored: Number(m[4]),
    measured: Number(m[5]),
    filteredOut: Number(m[6]),
  };
}

// Default run passes `--skip <clipboard test name>`: libtest reports the skipped-by-filter test under
// `1 filtered out` with `0 ignored` (NOT `1 ignored`). Bind to exact expected filter count = 1.
export function evaluateRustDefaultRun(runResult) {
  const out = `${(runResult && runResult.stdout) || ""}\n${(runResult && runResult.stderr) || ""}`;
  const summary = parseLibtestSummary(out);
  const ok =
    runResult && runResult.status === 0 &&
    !!summary && summary.status === "ok" &&
    summary.failed === 0 &&
    summary.passed > 60 &&
    summary.ignored === 0 &&
    summary.filteredOut === 1 &&
    !out.includes("ISOLATED_CLIPBOARD_TEST_EXECUTED_OK");
  return { ok, summary };
}

export function evaluateRustIgnoredRun(runResult) {
  const out = `${(runResult && runResult.stdout) || ""}\n${(runResult && runResult.stderr) || ""}`;
  const summary = parseLibtestSummary(out);
  const ok =
    runResult && runResult.status === 0 &&
    !!summary && summary.status === "ok" &&
    summary.passed === 1 &&
    summary.failed === 0 &&
    summary.ignored === 0 &&
    out.includes("ISOLATED_CLIPBOARD_SESSION_VERIFIED") &&
    out.includes("ISOLATED_CLIPBOARD_TEST_EXECUTED_OK") &&
    !out.includes("SAFE SKIP");
  return { ok, summary };
}

function runRustParserSelfTest() {
  const cases = [];
  const assertSt = (name, cond, detail = "") => {
    cases.push({ name, ok: !!cond });
    console.log(`${cond ? "PASS" : "FAIL"} SELFTEST-RUST ${name}${detail ? " :: " + String(detail).slice(0, 220) : ""}`);
  };

  const realStyleOut = "running 77 tests\ntest result: ok. 77 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 4.54s\n";
  const oldBuggyRe = new RegExp("test result:\\s+ok\\.\\s+(\\d+)\\s+passed;\\s+0\\s+failed;\\s+1\\s+ignored");
  assertSt("真实格式 `--skip` 汇总 `0 ignored; 1 filtered out` 判为通过（修复原 1 ignored 误判）",
    evaluateRustDefaultRun({ status: 0, stdout: realStyleOut }).ok === true && !oldBuggyRe.test(realStyleOut));
  assertSt("若被 harness 计为 `1 ignored`（未用 --skip）则默认运行校验拒绝",
    evaluateRustDefaultRun({ status: 0, stdout: "test result: ok. 77 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out;" }).ok === false);
  assertSt("filteredOut=0（--skip 过滤名未匹配到目标测试）时拒绝",
    evaluateRustDefaultRun({ status: 0, stdout: "test result: ok. 78 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;" }).ok === false);
  assertSt("passed<=60（误匹配 0 项测试）时拒绝",
    evaluateRustDefaultRun({ status: 0, stdout: "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 78 filtered out;" }).ok === false);
  assertSt("存在失败测试或进程退出码非 0 时拒绝",
    evaluateRustDefaultRun({ status: 1, stdout: "test result: FAILED. 76 passed; 1 failed; 0 ignored; 0 measured; 1 filtered out;" }).ok === false);

  const goodIgnOut = "running 1 test\ntest ops::clipboard::tests::... ok\nISOLATED_CLIPBOARD_SESSION_VERIFIED sessionId=5 winsta=WinSta0\nISOLATED_CLIPBOARD_TEST_EXECUTED_OK paths_roundtrip_and_drop_effect_verified\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 77 filtered out; finished in 0.12s";
  assertSt("ignored 真实剪贴板测试输出 1 passed + 两个执行标记判为通过",
    evaluateRustIgnoredRun({ status: 0, stdout: goodIgnOut }).ok === true);
  assertSt("ignored 测试 `0 passed`（未匹配执行）时判为失败",
    evaluateRustIgnoredRun({ status: 0, stdout: "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 78 filtered out;" }).ok === false);
  assertSt("ignored 测试缺少 EXECUTED_OK 标记时判为失败",
    evaluateRustIgnoredRun({ status: 0, stdout: goodIgnOut.replace("ISOLATED_CLIPBOARD_TEST_EXECUTED_OK", "") }).ok === false);

  const realBin = process.env.PLUME_ISO_RUST_TEST_BIN || "";
  if (realBin) {
    assertSt("PLUME_ISO_RUST_TEST_BIN 指定的真实预编译测试二进制存在", fs.existsSync(realBin), realBin);
    if (fs.existsSync(realBin)) {
      const realRun = spawnSync(realBin, ["--skip", "isolated_session_clipboard_roundtrip_uses_real_window_owner_and_sets_drop_effect"], {
        encoding: "utf8", timeout: 120000,
      });
      const evRun = evaluateRustDefaultRun(realRun);
      assertSt("对真实编译的 Rust 测试二进制执行 `--skip` 实跑并通过新版汇总解析（真实 0 ignored / 1 filtered out）",
        evRun.ok === true && evRun.summary.ignored === 0 && evRun.summary.filteredOut === 1 && evRun.summary.passed > 60,
        JSON.stringify(evRun.summary) + " exit=" + realRun.status);
    }
  }

  const failedSt = cases.filter((c) => !c.ok);
  console.log(`RUST PARSER SELFTEST SUMMARY: ${cases.length - failedSt.length} PASSED, ${failedSt.length} FAILED`);
  process.exit(failedSt.length === 0 ? 0 : 1);
}

function runPrebuiltRustTests() {
  const binPath = path.join(root, "native-tests", "plume_lib_tests.exe");
  if (!fs.existsSync(binPath)) {
    throw new Error(`Missing prebuilt Rust test binary at ${binPath} — launcher must run 'cargo test --no-run' and stage it into native-tests/`);
  }

  const def = spawnSync(binPath, ["--skip", "isolated_session_clipboard_roundtrip_uses_real_window_owner_and_sets_drop_effect"], {
    encoding: "utf8", timeout: 120000,
  });
  const defEv = evaluateRustDefaultRun(def);
  record("ISO-RUST-DEF: 预编译 Rust 默认测试二进制真实执行全部通过（--skip 精确过滤 1 项真实剪贴板测试：0 ignored / 1 filtered out）",
    defEv.ok, `exit=${def.status} summary=${JSON.stringify(defEv.summary)}`);

  const ign = spawnSync(binPath, ["--ignored", "--exact", CLIP_TEST_FULL_NAME, "--nocapture"], {
    encoding: "utf8", timeout: 60000,
  });
  const ignEv = evaluateRustIgnoredRun(ign);
  const ignOut = `${ign.stdout || ""}\n${ign.stderr || ""}`;
  record("ISO-RUST-IGN: 真实系统剪贴板 Rust 单测在已验证隔离会话中确实执行并通过（非跳过）",
    ignEv.ok, `exit=${ign.status} summary=${JSON.stringify(ignEv.summary)} tail=${ignOut.slice(-240).replace(/\r?\n/g, " | ")}`);
}

function regKeyExists(keyPath) {
  const r = spawnSync("reg.exe", ["query", keyPath, "/reg:64"], { stdio: "ignore", timeout: 10000 });
  return r.status === 0;
}

function psSta(script) {
  const f = path.join(TMP_BASE, `plume_iso_ps_${Date.now()}_${Math.floor(Math.random() * 99999)}.ps1`);
  fs.writeFileSync(f, script, "utf8");
  try {
    return execFileSync("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", f], {
      encoding: "utf8", timeout: 25000,
    }).trim();
  } finally {
    try { fs.rmSync(f, { force: true }); } catch {}
  }
}

async function runClipboardTests() {
  const appdata = path.join(TMP_BASE, `plume_iso_appdata_clip_${process.pid}`);
  fs.mkdirSync(path.join(appdata, "Plume"), { recursive: true });
  fs.writeFileSync(path.join(appdata, "Plume", "config.json"), JSON.stringify({
    configVersion: 2, theme: "light", showHidden: true,
  }), "utf8");
  let wvDir = null;
  try {
    wvDir = await launchExe(EXE_GREEN, appdata);
    const fixtureDir = path.join(TMP_BASE, `plume_iso_clip_files_${process.pid}`);
    fs.mkdirSync(fixtureDir, { recursive: true });
    const f1 = path.join(fixtureDir, "isolated_one.txt");
    const f2 = path.join(fixtureDir, "中文 空格.txt");
    fs.writeFileSync(f1, "one");
    fs.writeFileSync(f2, "two");

    await invokeIpc("clipboard_set_files", { paths: [f1, f2], effect: "copy" });
    const g1 = await invokeIpc("clipboard_get_files");
    record("ISO-CLIP-1: 独立会话内真实窗口 HWND CF_HDROP copy 往返", g1.paths.length === 2 && g1.effect === "copy", JSON.stringify(g1));

    await invokeIpc("clipboard_set_files", { paths: [f2], effect: "move" });
    const g2 = await invokeIpc("clipboard_get_files");
    record("ISO-CLIP-2: 独立会话内真实窗口 CF_HDROP move + DropEffect 往返", g2.paths.length === 1 && g2.effect === "move", JSON.stringify(g2));

    const f1q = f1.replace(/'/g, "''");
    const f2q = f2.replace(/'/g, "''");
    psSta(`Add-Type -AssemblyName System.Windows.Forms; $c = New-Object System.Collections.Specialized.StringCollection; $c.Add('${f1q}') | Out-Null; $c.Add('${f2q}') | Out-Null; [System.Windows.Forms.Clipboard]::SetFileDropList($c); Start-Sleep -Milliseconds 300; Write-Output 'OK'`);
    await sleep(300);
    const fromOle = await invokeIpc("clipboard_get_files");
    record("ISO-CLIP-3: 隔离会话内 PowerShell STA → Plume CF_HDROP 读取互通", fromOle.paths.length === 2 && fromOle.paths.some((p) => p.endsWith("isolated_one.txt")), JSON.stringify(fromOle));

    await invokeIpc("clipboard_set_files", { paths: [f1], effect: "copy" });
    await sleep(300);
    const backOle = psSta(`Add-Type -AssemblyName System.Windows.Forms; $l = [System.Windows.Forms.Clipboard]::GetFileDropList(); if ($l -and $l.Count -gt 0) { Write-Output $l[0] }`);
    record("ISO-CLIP-4: 隔离会话内 Plume → PowerShell STA 读取 CF_HDROP 互通", backOle.includes("isolated_one.txt"), backOle);
  } finally {
    await killChild();
    if (wvDir) { try { fs.rmSync(wvDir, { recursive: true, force: true }); } catch {} }
    try { fs.rmSync(appdata, { recursive: true, force: true }); } catch {}
  }
}

// Performs the REAL uninstall (from a temp copy via NSIS `_?=` so uninstaller.exe inside installDir can be
// self-deleted) and verifies exit code + app file removal + registry key removal BEFORE any rmSync fallback.
// Returns { ok, detail } WITHOUT deleting installDir; caller calls this both in normal flow and in finally.
async function uninstallAndVerifyBeforeCleanup(installDir, labelPrefix) {
  const installExe = path.join(installDir, "Plume.exe");
  const uninstExe = path.join(installDir, "uninstall.exe");
  if (!fs.existsSync(uninstExe)) {
    return { ok: false, detail: `uninstall.exe not present at ${uninstExe}` };
  }

  // Per NSIS docs (3.2.2): `$INSTDIR` in an uninstaller is the directory where the uninstaller lies;
  // `_?=<DIR>` BOTH sets `$INSTDIR=<DIR>` AND prevents copying the uninstaller to temp (running in place).
  // Therefore: copy uninstall.exe to a sibling TEMP directory, run THAT copy with `_?=<installDir>`:
  //   - `$INSTDIR` is correctly the install directory, so `$INSTDIR\Plume.exe` and `$INSTDIR\uninstall.exe` are deleted;
  //   - the running binary is the temp copy (outside installDir), so it never locks installDir\uninstall.exe, and
  //     the temp copy itself can be deleted afterwards with rmSync without failing verification.
  const stagingDir = path.join(TMP_BASE, `plume_iso_uninst_copy_${process.pid}_${Date.now()}`);
  fs.mkdirSync(stagingDir, { recursive: true });
  const unCopy = path.join(stagingDir, "uninstall.exe");
  fs.copyFileSync(uninstExe, unCopy);

  let unStatus = null;
  let unSignal = null;
  let unError = "";
  try {
    const un = spawnSync(unCopy, ["/S", "/DELETEAPPDATA", `_?=${installDir}`], {
      cwd: stagingDir,
      timeout: 90000,
      encoding: "utf8",
      windowsHide: true,
    });
    unStatus = un.status;
    unSignal = un.signal;
    unError = un.error ? String(un.error.message || un.error) : "";
  } catch (e) {
    unError = String(e && e.message || e);
  }

  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    if (!fs.existsSync(installExe) && !fs.existsSync(uninstExe)) break;
    await sleep(500);
  }
  const exeRemoved = !fs.existsSync(installExe);
  const uninstRemoved = !fs.existsSync(uninstExe);
  const uninstKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Plume";
  const manuKey = "HKCU\\Software\\plume\\Plume";
  const regUninstGone = !regKeyExists(uninstKey);
  const regManuGone = !regKeyExists(manuKey);
  const ok = unStatus === 0 && !unError && exeRemoved && uninstRemoved && regUninstGone && regManuGone;
  const detail = `exit=${unStatus}, signal=${unSignal || ""}, err=${unError}, exeRemoved=${exeRemoved}, uninstRemoved=${uninstRemoved}, uninstRegGone=${regUninstGone}, manuRegGone=${regManuGone}`;
  record(`${labelPrefix} 卸载在兜底 rmSync 清理前完成真实核验（临时副本+_?= 同步卸载 / 退出码 / 应用与卸载器文件移除 / HKCU 注册表清理）`, ok, detail);

  try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
  return { ok, detail };
}

async function runNsisTests() {
  const uninstKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Plume";
  const manuKey = "HKCU\\Software\\plume\\Plume";
  if (regKeyExists(uninstKey) || regKeyExists(manuKey)) {
    throw new Error("Refusing NSIS test: target isolated user ALREADY has Plume install registry entries. Use a fresh isolated user/sandbox.");
  }
  const installDir = path.join(TMP_BASE, `plume_iso_nsis_${process.pid}`);
  const appdata = path.join(TMP_BASE, `plume_iso_nsis_appdata_${process.pid}`);
  const localAppdata = path.join(TMP_BASE, `plume_iso_nsis_local_${process.pid}`);
  const localLow = path.join(TMP_BASE, `plume_iso_nsis_ll_${process.pid}`);
  fs.mkdirSync(appdata, { recursive: true });
  fs.mkdirSync(localAppdata, { recursive: true });
  fs.mkdirSync(localLow, { recursive: true });
  let installAttempted = false;
  let unverifiedAlready = false;
  let wvDir = null;
  try {
    installAttempted = true;
    const r = spawnSync(EXE_NSIS, ["/S", "/NS", `/D=${installDir}`], { timeout: 120000, encoding: "utf8", windowsHide: true });
    record("ISO-NSIS-1: 独立会话内 NSIS 静默安装到临时目录退出码为 0（/NS 不建快捷方式）",
      r.status === 0 && !r.error && fs.existsSync(path.join(installDir, "Plume.exe")),
      `status=${r.status} err=${r.error || ""}`);

    // App writes config to %APPDATA%\Plume (uppercase) and reg key to HKCU\Software\plume\Plume (lowercase mfr).
    const extraEnv = { LOCALAPPDATA: localAppdata, USERPROFILE: localLow };
    wvDir = await launchExe(path.join(installDir, "Plume.exe"), appdata, extraEnv);
    const pageOk = await ev(`location.href.startsWith("http://tauri.localhost") && document.readyState !== "loading"`);
    record("ISO-NSIS-2: 安装后的 Plume.exe 正常启动加载 tauri.localhost", !!pageOk, "url ok=" + pageOk);
    await killChild();
    wvDir = null;

    const res = await uninstallAndVerifyBeforeCleanup(installDir, "ISO-NSIS-3:");
    unverifiedAlready = true;
    if (!res.ok) throw new Error("Uninstall verification failed before cleanup: " + res.detail);
  } finally {
    await killChild();
    if (!unverifiedAlready) {
      // Always verify uninstall BEFORE rmSync fallback, even if installation or launch threw!
      try {
        await uninstallAndVerifyBeforeCleanup(installDir, "ISO-NSIS-3(finally):");
      } catch (e) {
        record("ISO-NSIS-3(finally): 兜底卸载核验", false, String(e && e.message || e));
      }
    }
    // Fallback cleanup STRICTLY AFTER uninstall verification has been computed & recorded above.
    if (installAttempted) {
      try { fs.rmSync(installDir, { recursive: true, force: true }); } catch {}
    }
    for (const d of [appdata, localAppdata, localLow, wvDir]) {
      if (d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
    }
  }
}

async function runGateSelfTest() {
  const BS_CH = String.fromCharCode(92);
  // Zero-side-effect self-test of the REAL gate logic (pure evaluateIsolationGate + file-reading assertIsolatedSession).
  const { helperExe, cleanup } = buildHelper();
  const me = runHelper(helperExe, []);
  const selfTestDir = path.join(TMP_BASE, `plume_gate_selftest_${process.pid}`);
  fs.mkdirSync(selfTestDir, { recursive: true });
  const manifestPath = path.join(selfTestDir, "manifest.json");
  const goodToken = "0123456789abcdef0123456789abcdef";
  const prevEnv = {
    f: process.env.PLUME_ISOLATED_CLIPBOARD_SESSION,
    t: process.env.PLUME_ISOLATED_TOKEN,
    m: process.env.PLUME_ISOLATED_MANIFEST,
    u: process.env.PLUME_ISOLATED_USER_SID,
  };
  const resultsSt = [];
  const check = (name, expectOk, fn, writeBom = false) => {
    try {
      const text = JSON.stringify(fn());
      const buf = Buffer.from((writeBom ? "\uFEFF" : "") + text, "utf8");
      fs.writeFileSync(manifestPath, buf);
      process.env.PLUME_ISOLATED_TOKEN = goodToken;
      process.env.PLUME_ISOLATED_MANIFEST = manifestPath;
      let err = null;
      try { assertIsolatedSession(); } catch (e) { err = e; }
      const ok = expectOk ? !err : !!err;
      resultsSt.push({ name, ok, detail: err ? err.message : "accepted" });
      console.log(`${ok ? "PASS" : "FAIL"} SELFTEST ${name} :: ${err ? err.message.slice(0, 160) : "accepted"}`);
    } catch (e) {
      resultsSt.push({ name, ok: false, detail: String(e) });
      console.log(`FAIL SELFTEST ${name} :: ${e}`);
    }
  };

  const syntheticEnv = { PLUME_ISOLATED_CLIPBOARD_SESSION: "1", PLUME_ISOLATED_TOKEN: goodToken };
  const sepBaseManifest = {
    isolatedNativeTests: true, mode: "separate-user", isolatedVm: false, clipboardRedirectionDisabled: false,
    token: goodToken, hostComputerName: me.computerName,
    forbiddenSessionIds: [99991], forbiddenSessionId: 99991,
    forbiddenUserSid: "S-1-5-21-999999999-888888888-777777777-55555",
    forbiddenUserSids: ["S-1-5-21-999999999-888888888-777777777-55555"],
    expectedChildUserSid: "S-1-5-21-123456789-123456789-123456789-43210",
  };
  const sepBaseMe = {
    userName: "ISO\\testuser", userSid: "S-1-5-21-123456789-123456789-123456789-43210",
    computerName: "HOST-PC", sessionId: 42, activeConsoleSessionId: 99991, windowStation: "WinSta0",
  };
  const sepBaseWts = [
    { sessionId: 99991, state: 0, userName: "HOST\\hostuser", userSid: sepBaseManifest.forbiddenUserSid, userSidSource: "wts-account-lookup" },
    { sessionId: 42, state: 0, userName: "ISO\\testuser", userSid: sepBaseMe.userSid, userSidSource: "wts-account-lookup" },
  ];
  const checkPure = (name, expectOk, patch = {}) => {
    let err = null;
    try {
      evaluateIsolationGate({
        env: { ...syntheticEnv, ...(patch.env || {}) },
        manifest: { ...sepBaseManifest, ...(patch.manifest || {}) },
        me: { ...sepBaseMe, ...(patch.me || {}) },
        wtsSessions: patch.wtsSessions !== undefined ? patch.wtsSessions : sepBaseWts,
      });
    } catch (e) { err = e; }
    const ok = expectOk ? !err : !!err;
    resultsSt.push({ name, ok, detail: err ? err.message : "accepted" });
    console.log(`${ok ? "PASS" : "FAIL"} SELFTEST-PURE ${name} :: ${err ? err.message.slice(0, 170) : "accepted"}`);
  };

  try {
    process.env.PLUME_ISOLATED_CLIPBOARD_SESSION = "1";
    delete process.env.PLUME_ISOLATED_USER_SID;
    const vmManifest = () => ({
      isolatedNativeTests: true, mode: "windows-sandbox", isolatedVm: true, clipboardRedirectionDisabled: true,
      token: goodToken, hostComputerName: "DEFINITELY_OTHER_HOST_" + me.computerName, expectedVmComputerName: me.computerName,
      forbiddenSessionIds: [], forbiddenSessionId: 0, forbiddenUserSid: "",
    });
    check("带 BOM 的 windows-sandbox manifest 即使当前会话有 explorer.exe 也被正确接受", true, vmManifest, true);
    check("windows-sandbox 模式 machineName == hostComputerName 被拒绝", false, () => ({ ...vmManifest(), hostComputerName: me.computerName }));
    check("windows-sandbox 模式 clipboardRedirectionDisabled=false 被拒绝", false, () => ({ ...vmManifest(), clipboardRedirectionDisabled: false }));

    const sepManifest = () => ({
      ...sepBaseManifest,
      forbiddenSessionIds: [99991], forbiddenSessionId: 99991,
      expectedChildUserSid: me.userSid,
    });
    check("separate-user 不同用户 SID + 不同 SessionId（真实文件+Helper+WTS）被正确接受", true, sepManifest);
    check("separate-user 同一用户 SID 即使不同 SessionId 也严格拒绝（共享 HKCU）", false, () => ({ ...sepManifest(), forbiddenUserSid: me.userSid }));
    check("separate-user forbiddenSessionId == 当前 SessionId 被拒绝", false, () => ({ ...sepManifest(), forbiddenSessionId: me.sessionId, forbiddenSessionIds: [me.sessionId] }));
    check("token 不匹配被拒绝", false, () => ({ ...sepManifest(), token: "ffffffffffffffffffffffffffffffff" }));

    // Full assertIsolatedSession() chain with REAL manifest file + REAL Helper for `me` + REAL WTS array shape,
    // mutating ONLY the independently queried WTS userSid of our session to prove WTS values are NOT self-certifying:
    const runFullChainWithWtsPatch = (mutateWtsList) => {
      return assertIsolatedSession({
        runHelper: (exe, args) => {
          const realResult = runHelper(exe, args);
          if (Array.isArray(args) && args[0] === "--sessions") {
            const cloned = JSON.parse(JSON.stringify(realResult));
            return mutateWtsList(cloned);
          }
          return realResult;
        },
      });
    };
    let wtsIdentityInfo = "";
    // Write a matching separate-user manifest to manifestPath for full-chain checks:
    process.env.PLUME_ISOLATED_TOKEN = goodToken;
    process.env.PLUME_ISOLATED_MANIFEST = manifestPath;
    fs.writeFileSync(manifestPath, JSON.stringify({ ...sepBaseManifest, forbiddenSessionIds: [99991], forbiddenSessionId: 99991, expectedChildUserSid: me.userSid }), "utf8");

    let posErr = null;
    try {
      runFullChainWithWtsPatch((list) => {
        const meEntry = list.find((x) => Number(x.sessionId) === me.sessionId);
        if (!meEntry || !meEntry.userSid || !["wts-account-lookup", "wts-domain-account-lookup", "wts-local-account-lookup"].includes(meEntry.userSidSource) || typeof meEntry.userName !== "string" || !meEntry.userName.trim()) {
          throw new Error("SelfTest precondition failed: real Helper WTS entry lacks non-empty WTS login userName or exact 'wts-account-lookup' userSidSource: " + JSON.stringify(meEntry));
        }
        wtsIdentityInfo = meEntry.userSidSource;
        return list;
      });
    } catch (err) { posErr = err; }
    resultsSt.push({ name: "真实独立 WTS 来源（" + wtsIdentityInfo + "）非空且与令牌 SID 一致时完整链路接受", ok: !posErr });
    console.log(`${!posErr ? "PASS" : "FAIL"} SELFTEST-FULLCHAIN 真实独立 WTS 来源（${wtsIdentityInfo}）非空且与令牌 SID 一致时完整链路接受 :: ${posErr ? posErr.message.slice(0, 160) : "accepted"}`);

    const wtsFailScenarios = [
      {
        name: "完整 assertIsolatedSession 链路：独立 WTS 查询 userSid 为空字符串时立即拒绝",
        mut: (list) => { const e0 = list.find((x) => Number(x.sessionId) === me.sessionId); e0.userSid = ""; e0.userSidSource = "none"; return list; },
      },
      {
        name: "完整 assertIsolatedSession 链路：独立 WTS 查询 userSid 与令牌 SID 不匹配（指向宿主用户）时立即拒绝",
        mut: (list) => { const e0 = list.find((x) => Number(x.sessionId) === me.sessionId); e0.userSid = sepBaseManifest.forbiddenUserSid; e0.userSidSource = "wts-account-lookup"; return list; },
      },
      {
        name: "完整 assertIsolatedSession 链路：空 WTS 登录名但 SID 碰巧等于进程 SID（进程推断来源）立即拒绝",
        mut: (list) => { const e0 = list.find((x) => Number(x.sessionId) === me.sessionId); e0.userName = ""; e0.userSid = me.userSid; e0.userSidSource = "wts-other-process-sid"; return list; },
      },
      {
        name: "完整 assertIsolatedSession 链路：空 WTS 登录名即使伪装成 wts-account-lookup 且 SID 一致也立即拒绝",
        mut: (list) => { const e0 = list.find((x) => Number(x.sessionId) === me.sessionId); e0.userName = "   "; e0.userSid = me.userSid; e0.userSidSource = "wts-account-lookup"; return list; },
      },
      {
        name: "完整 assertIsolatedSession 链路：userSidSource 为进程列表众数来源（wts-other-process-sid）时立即拒绝",
        mut: (list) => { const e0 = list.find((x) => Number(x.sessionId) === me.sessionId); e0.userSid = me.userSid; e0.userSidSource = "wts-other-process-sid"; return list; },
      },
      {
        name: "完整 assertIsolatedSession 链路：同一 SessionId 出现多个冲突进程 SID 条目时立即拒绝",
        mut: (list) => { const e0 = list.find((x) => Number(x.sessionId) === me.sessionId); return [...list, { ...e0, userSid: sepBaseManifest.forbiddenUserSid, userSidSource: "wts-other-process-sid" }]; },
      },
    ];
    for (const fs0 of wtsFailScenarios) {
      let fErr = null;
      try { runFullChainWithWtsPatch(fs0.mut); } catch (err) { fErr = err; }
      resultsSt.push({ name: fs0.name, ok: !!fErr });
      console.log(`${fErr ? "PASS" : "FAIL"} SELFTEST-FULLCHAIN ${fs0.name} :: ${fErr ? fErr.message.slice(0, 170) : "accepted"}`);
    }

    checkPure("纯判据基线：不同用户 SID + WTS userSid 非空且匹配 -> 接受", true);
    checkPure("WTS 当前会话 userSid 为空字符串 '' -> 必须拒绝（原 bug 放行）", false, {
      wtsSessions: [{ sessionId: 99991, userName: "SYNTH\\loginuser", userSidSource: "wts-account-lookup", userSid: sepBaseManifest.forbiddenUserSid }, { sessionId: 42, userName: "ISO\\testuser", userSidSource: "wts-account-lookup", userSid: "" }],
    });
    checkPure("WTS 当前会话 userSid 为纯空格 -> 必须拒绝", false, {
      wtsSessions: [{ sessionId: 99991, userName: "SYNTH\\loginuser", userSidSource: "wts-account-lookup", userSid: sepBaseManifest.forbiddenUserSid }, { sessionId: 42, userName: "ISO\\testuser", userSidSource: "wts-account-lookup", userSid: "   " }],
    });
    checkPure("WTS 当前会话缺少 userSid 字段(undefined) -> 必须拒绝", false, {
      wtsSessions: [{ sessionId: 99991, userName: "SYNTH\\loginuser", userSidSource: "wts-account-lookup", userSid: sepBaseManifest.forbiddenUserSid }, { sessionId: 42, userName: "ISO\\testuser", userSidSource: "wts-account-lookup" }],
    });
    checkPure("WTS 当前会话 userSid 指向另一用户 -> 必须拒绝（跨会话令牌模拟风险）", false, {
      wtsSessions: [{ sessionId: 99991, userName: "SYNTH\\loginuser", userSidSource: "wts-account-lookup", userSid: sepBaseManifest.forbiddenUserSid }, { sessionId: 42, userName: "SYNTH\\loginuser", userSidSource: "wts-account-lookup", userSid: sepBaseManifest.forbiddenUserSid }],
    });
    checkPure("WTS 当前会话 userSid 大小写不同但 SID 相同 -> 接受", true, {
      wtsSessions: [{ sessionId: 99991, userName: "SYNTH\\loginuser", userSidSource: "wts-account-lookup", userSid: sepBaseManifest.forbiddenUserSid }, { sessionId: 42, userName: "SYNTH\\loginuser", userSidSource: "wts-account-lookup", userSid: sepBaseMe.userSid.toLowerCase() }],
    });
    checkPure("WTS 会话表为空数组 -> 必须拒绝", false, { wtsSessions: [] });
    checkPure("WTS 会话表不含当前 SessionId -> 必须拒绝", false, {
      wtsSessions: [{ sessionId: 99991, userName: "SYNTH\\loginuser", userSidSource: "wts-account-lookup", userSid: sepBaseManifest.forbiddenUserSid }],
    });
    checkPure("进程自身 me.userSid 为空 -> 必须拒绝", false, { me: { userSid: "" } });
    checkPure("进程自身 me.userSid 非合法 SID 格式 -> 必须拒绝", false, { me: { userSid: "12345" } });
    checkPure("forbiddenUserSids 含空字符串脏数据 -> 失败关闭拒绝", false, {
      manifest: { forbiddenUserSids: [sepBaseManifest.forbiddenUserSid, ""] },
    });
    checkPure("forbiddenSessionIds 为空数组且无有效 forbiddenSessionId -> 拒绝", false, {
      manifest: { forbiddenSessionIds: [], forbiddenSessionId: 0 },
    });
    checkPure("PLUME_ISOLATED_USER_SID 环境变量存在但为空 -> 拒绝", false, {
      env: { PLUME_ISOLATED_USER_SID: "" },
    });
    checkPure("纯判据：WTS 空登录名 userName='' 但 userSid 碰巧等于进程 SID（审查员原复现）-> 拒绝", false, {
      wtsSessions: [
        { sessionId: 99991, userName: "HOST\\hostuser", userSid: sepBaseManifest.forbiddenUserSid, userSidSource: "wts-account-lookup" },
        { sessionId: 42, userName: "", userSid: sepBaseMe.userSid, userSidSource: "wts-other-process-sid" },
      ],
    });
    checkPure("纯判据：userSidSource 为 wts-other-process-sid（多进程 SID 众数推断）即使 userName 非空 -> 拒绝", false, {
      wtsSessions: [
        { sessionId: 99991, userName: "HOST\\hostuser", userSid: sepBaseManifest.forbiddenUserSid, userSidSource: "wts-account-lookup" },
        { sessionId: 42, userName: "ISO\\testuser", userSid: sepBaseMe.userSid, userSidSource: "wts-other-process-sid" },
      ],
    });
    checkPure("纯判据：userSidSource 字段缺失（undefined）-> 失败关闭拒绝", false, {
      wtsSessions: [
        { sessionId: 99991, userName: "HOST\\hostuser", userSid: sepBaseManifest.forbiddenUserSid, userSidSource: "wts-account-lookup" },
        { sessionId: 42, userName: "ISO\\testuser", userSid: sepBaseMe.userSid },
      ],
    });
    checkPure("纯判据：同一 SessionId 出现多个 WTS 条目（多进程/多用户 SID 混杂）-> 拒绝", false, {
      wtsSessions: [
        { sessionId: 99991, userName: "HOST\\hostuser", userSid: sepBaseManifest.forbiddenUserSid, userSidSource: "wts-account-lookup" },
        { sessionId: 42, userName: "ISO\\testuser", userSid: sepBaseMe.userSid, userSidSource: "wts-account-lookup" },
        { sessionId: 42, userName: "HOST\\hostuser", userSid: sepBaseManifest.forbiddenUserSid, userSidSource: "wts-other-process-sid" },
      ],
    });
    checkPure("纯判据：域限定 userName=DOMAIN" + BS_CH + "user 但 SID 来源为本地查询 wts-local-account-lookup（域查询回退裸名）-> 拒绝", false, {
      wtsSessions: [
        { sessionId: 99991, userName: "HOST" + BS_CH + "hostuser", userSid: sepBaseManifest.forbiddenUserSid, userSidSource: "wts-domain-account-lookup" },
        { sessionId: 42, userName: "SOME_DOMAIN" + BS_CH + "testuser", userSid: sepBaseMe.userSid, userSidSource: "wts-local-account-lookup" },
      ],
    });
    checkPure("纯判据：域限定 userName=DOMAIN" + BS_CH + "user 且来源为精确域查询 wts-domain-account-lookup -> 接受", true, {
      wtsSessions: [
        { sessionId: 99991, userName: "HOST" + BS_CH + "hostuser", userSid: sepBaseManifest.forbiddenUserSid, userSidSource: "wts-domain-account-lookup" },
        { sessionId: 42, userName: "ISO" + BS_CH + "testuser", userSid: sepBaseMe.userSid, userSidSource: "wts-domain-account-lookup" },
      ],
    });
    checkPure("纯判据：当前会话 WTS 登录账号 SID 精确匹配时，附带任何 processUserSids 进程级字段都不会影响登录身份判定 -> 接受", true, {
      wtsSessions: [
        { sessionId: 99991, userName: "HOST" + BS_CH + "hostuser", userSid: sepBaseManifest.forbiddenUserSid, userSidSource: "wts-account-lookup" },
        { sessionId: 42, userName: "ISO" + BS_CH + "testuser", userSid: sepBaseMe.userSid, userSidSource: "wts-account-lookup", processUserSids: [sepBaseMe.userSid, sepBaseManifest.forbiddenUserSid] },
      ],
    });
  } finally {
    // Verify C# Helper domain-qualified lookup never falls back to a same-named local account (real Win32 FFI).
    // Build a fresh isolated helper copy so earlier full-chain tests' cleanup cannot delete it.
    const csFfi = buildHelper();
    try {
      const helperExeLocal = csFfi.helperExe;
      const localUser = String(me.userName || "").split(BS_CH).pop() || "";
      const bareLocalSid = execFileSync(helperExeLocal, ["--lookup-user", localUser], { encoding: "utf8", timeout: 15000 }).trim();
      const nonExDom = JSON.parse(execFileSync(helperExeLocal, ["--resolve-login", "NONEXISTENT_DOMAIN_XYZ_999", localUser], { encoding: "utf8", timeout: 15000 }).trim());
      const r1 = bareLocalSid.length > 0;
      resultsSt.push({ name: "C# FFI：本机裸用户名可解析到本地 SID（确认同名诱饵账号真实存在）", ok: r1 });
      console.log(`${r1 ? "PASS" : "FAIL"} SELFTEST-C# 本机存在可解析的同名裸用户名 :: ${bareLocalSid}`);
      const r2 = nonExDom.sid === "" && nonExDom.source === "none";
      resultsSt.push({ name: "C# FFI：域不存在但本机存在同名账号时，DOMAIN + BS_CH + user 解析返回空且不回退裸用户名", ok: r2 });
      console.log(`${r2 ? "PASS" : "FAIL"} SELFTEST-C# C# Helper 域查询失败不回退本机同名账号 :: ${JSON.stringify(nonExDom)} (bareSid=${bareLocalSid})`);
      const domPart = String(me.userName || "").split(BS_CH)[0] || "";
      const goodDom = JSON.parse(execFileSync(helperExeLocal, ["--resolve-login", domPart, localUser], { encoding: "utf8", timeout: 15000 }).trim());
      const r3 = goodDom.source === "wts-domain-account-lookup" && goodDom.sid.length > 0;
      resultsSt.push({ name: "C# FFI：真实本机域与用户（域限定反斜杠分隔）精确查询解析成功且来源为 wts-domain-account-lookup", ok: r3 });
      console.log(`${r3 ? "PASS" : "FAIL"} SELFTEST-C# C# Helper 域限定正查成功 :: ${JSON.stringify(goodDom)}`);
    } catch (e) {
      resultsSt.push({ name: "C# FFI domain lookup checks threw", ok: false });
      console.log(`FAIL SELFTEST-C# exception: ${e}`);
    } finally {
      csFfi.cleanup();
    }
    if (prevEnv.f === undefined) delete process.env.PLUME_ISOLATED_CLIPBOARD_SESSION; else process.env.PLUME_ISOLATED_CLIPBOARD_SESSION = prevEnv.f;
    if (prevEnv.t === undefined) delete process.env.PLUME_ISOLATED_TOKEN; else process.env.PLUME_ISOLATED_TOKEN = prevEnv.t;
    if (prevEnv.m === undefined) delete process.env.PLUME_ISOLATED_MANIFEST; else process.env.PLUME_ISOLATED_MANIFEST = prevEnv.m;
    if (prevEnv.u === undefined) delete process.env.PLUME_ISOLATED_USER_SID; else process.env.PLUME_ISOLATED_USER_SID = prevEnv.u;
    try { fs.rmSync(selfTestDir, { recursive: true, force: true }); } catch {}
  }
  const failed = resultsSt.filter((r) => !r.ok);
  console.log(`GATE SELFTEST SUMMARY: ${resultsSt.length - failed.length} PASSED, ${failed.length} FAILED`);
  process.exit(failed.length === 0 ? 0 : 1);
}

async function main() {
  const { me, mode } = assertIsolatedSession();
  console.log("Verified isolated session identity:", JSON.stringify({ ...me, mode }));
  record("ISO-GATE: 当前运行通过严格隔离核验（不同用户 SID 或独立沙盒虚拟机）", true,
    `mode=${mode} sid=${me.userSid} session=${me.sessionId} computer=${me.computerName}`);

  if (!fs.existsSync(EXE_GREEN) || !fs.existsSync(EXE_NSIS)) {
    throw new Error("Missing publish/Plume.exe or publish/Plume_0.1.0_x64-setup.exe. Build them first.");
  }

  runPrebuiltRustTests();
  await runClipboardTests();
  await runNsisTests();

  const reportPath = process.env.PLUME_ISOLATED_REPORT || "";
  const summary = {
    identity: { ...me, mode },
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  };
  if (reportPath) {
    fs.writeFileSync(reportPath, JSON.stringify(summary, null, 2), "utf8");
  }
  console.log(`ISOLATED SUMMARY: ${summary.passed} PASSED, ${summary.failed} FAILED`);
  process.exitCode = summary.failed === 0 ? 0 : 1;
}

// Zero-side-effect self-test of the REAL native launchExe/killChild/send path against a simulated foreign window A.
async function runNativeCdpGuardSelfTest() {
  const cases = [];
  const check = (name, ok, detail = "") => {
    cases.push({ name, ok: !!ok });
    console.log(`${ok ? "PASS" : "FAIL"} SELFTEST-NATIVE-CDP ${name}${detail ? " :: " + detail : ""}`);
  };

  const RealWS = globalThis.WebSocket;
  const world = { parentMap: new Map(), listenerPids: [], page: null, processes: new Map(), nextPid: 5000, events: [] };
  const fakeSpawn = (exe, args, opts) => {
    const pid = ++world.nextPid;
    const lpid = ++world.nextPid;
    world.parentMap.set(pid, process.pid);
    world.parentMap.set(lpid, pid);
    const inst = { pid, lpid, alive: true };
    world.processes.set(pid, inst);
    const selfProc = {
      pid, exitCode: null, _cbs: [],
      once(ev, cb) { this._cbs.push(cb); },
      kill() { emitExit(1); },
    };
    const emitExit = (code) => {
      if (selfProc.exitCode !== null) return;
      selfProc.exitCode = code; inst.alive = false;
      world.parentMap.delete(pid); world.parentMap.delete(lpid);
      for (const cb of selfProc._cbs.splice(0)) cb(code);
    };
    selfProc._emitExit = emitExit;
    return selfProc;
  };
  class MockWS {
    constructor(url) {
      this.url = url; this.readyState = 0;
      const m = String(url).match(/PAGE_(\d+)$/);
      this.targetPid = m ? Number(m[1]) : -1;
      world.events.push({ type: "ws-open", targetPid: this.targetPid });
      setTimeout(() => { this.readyState = 1; if (this.onopen) this.onopen(); }, 5);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      world.events.push({ type: "cmd", targetPid: this.targetPid, method: msg.method, expr: (msg.params && msg.params.expression) || "" });
      if (msg.id) setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ id: msg.id, result: {} }) }), 2);
    }
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = MockWS;
  try {
    // Pre-existing foreign window A occupying CDP_PORT (simulated listener owned by A's child tree).
    const aPid = 4100, aLpid = 4101;
    world.parentMap.set(aPid, process.pid);
    world.parentMap.set(aLpid, aPid);
    world.processes.set(aPid, { pid: aPid, alive: true });
    world.listenerPids = [aLpid];
    world.page = { id: `PAGE_${aPid}`, type: "page", url: "http://tauri.localhost/", webSocketDebuggerUrl: `ws://127.0.0.1:${CDP_PORT}/devtools/page/PAGE_${aPid}` };

    const deps = {
      port: 19495,
      spawn: fakeSpawn,
      killTreeByPid: (pid) => { const p = world.processes.get(Number(pid)); if (p && p.selfProcRef) p.selfProcRef._emitExit(1); },
      getListenerPids: async () => world.listenerPids.slice(),
      getParentMap: async () => new Map(world.parentMap),
      httpGetJson: async () => (world.page ? [world.page] : []),
    };
    // Track selfProc ref for killTreeByPid
    const origFakeSpawn = fakeSpawn;
    deps.spawn = (e, a, o) => { const sp = origFakeSpawn(e, a, o); world.processes.get(sp.pid).selfProcRef = sp; return sp; };

    // Test 1: Cross-process kernel named-pipe mutex contention across DIFFERENT TEMP, TMP, and PLUME_TEST_TMP.
    const nodeExe = process.execPath;
    const modUrl = new URL("./cdpSession.mjs", import.meta.url).href;
    const tmpA = path.join(TMP_BASE, `plume_tmpA_${process.pid}`);
    const tmpB = path.join(TMP_BASE, `plume_tmpB_${process.pid}`);
    fs.mkdirSync(tmpA, { recursive: true });
    fs.mkdirSync(tmpB, { recursive: true });
    const envA = { ...process.env, TEMP: tmpA, TMP: tmpA, PLUME_TEST_TMP: tmpA };
    const envB = { ...process.env, TEMP: tmpB, TMP: tmpB, PLUME_TEST_TMP: tmpB };
    const scriptHolder = `import { acquireCdpPortLock, releaseCdpPortLock } from ${JSON.stringify(modUrl)}; const l = await acquireCdpPortLock(19496); if (!l.ok) { console.log("HOLD_FAIL"); process.exit(1); } console.log("LOCKED:" + l.pipeName); setTimeout(() => { releaseCdpPortLock(l); process.exit(0); }, 1800);`;
    const holder = spawn(nodeExe, ["--input-type=module", "-e", scriptHolder], { env: envA, stdio: ["ignore", "pipe", "pipe"] });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("holder timeout")), 10000);
      holder.stdout.on("data", (d) => { if (String(d).includes("LOCKED:")) { clearTimeout(t); resolve(); } });
    });
    const scriptChallenger = `import { acquireCdpPortLock } from ${JSON.stringify(modUrl)}; const l = await acquireCdpPortLock(19496, { timeoutMs: 700, pollMs: 80 }); console.log("CHALLENGER_OK=" + l.ok + " pipe=" + (l.pipeName || "")); process.exit(l.ok ? 9 : 0);`;
    const chal = spawnSync(nodeExe, ["--input-type=module", "-e", scriptChallenger], { env: envB, encoding: "utf8", timeout: 15000 });
    check("不同 TEMP/TMP/PLUME_TEST_TMP 的两个真实 Node 进程竞争同一端口锁：A 持锁时 B 获取失败（内核命名管道互斥）", chal.status === 0 && String(chal.stdout).includes("CHALLENGER_OK=false") && String(chal.stdout).includes("\\\\.\\pipe\\PlumeCdpTestPort_19496_Mutex_v2"), String(chal.stdout || "").trim());
    await new Promise((r) => { if (holder.exitCode !== null) r(); else holder.once("exit", r); });

    // Test 2: Force-kill crash recovery + simultaneous concurrent challengers (proves zero stale-unlink TOCTOU race).
    const scriptCrashHolder = `import { acquireCdpPortLock } from ${JSON.stringify(modUrl)}; const l = await acquireCdpPortLock(19497); if (!l.ok) process.exit(1); console.log("CRASH_LOCKED"); setInterval(() => {}, 10000);`;
    const crashHolder = spawn(nodeExe, ["--input-type=module", "-e", scriptCrashHolder], { env: envA, stdio: ["ignore", "pipe", "pipe"] });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("crashHolder timeout")), 10000);
      crashHolder.stdout.on("data", (d) => { if (String(d).includes("CRASH_LOCKED")) { clearTimeout(t); resolve(); } });
    });
    // Hard-kill holder without graceful release; Windows kernel atomically releases the named pipe.
    try { spawnSync("taskkill", ["/PID", String(crashHolder.pid), "/T", "/F"], { stdio: "ignore", timeout: 8000, windowsHide: true }); } catch {}
    await new Promise((r) => { if (crashHolder.exitCode !== null) r(); else crashHolder.once("exit", r); });

    // Immediately race two challengers with distinct TEMP/TMP; winner holds for 1200ms while loser must fail and NEVER steal/delete winner's lock.
    const scriptRacer = `import { acquireCdpPortLock, releaseCdpPortLock } from ${JSON.stringify(modUrl)}; const l = await acquireCdpPortLock(19497, { timeoutMs: 500, pollMs: 40 }); console.log("RACER_OK=" + l.ok); if (l.ok) { setTimeout(() => { releaseCdpPortLock(l); process.exit(0); }, 1200); } else { process.exit(0); }`;
    const r1 = spawn(nodeExe, ["--input-type=module", "-e", scriptRacer], { env: envA, stdio: ["ignore", "pipe", "pipe"] });
    const r2 = spawn(nodeExe, ["--input-type=module", "-e", scriptRacer], { env: envB, stdio: ["ignore", "pipe", "pipe"] });
    let r1Out = "", r2Out = "";
    r1.stdout.on("data", (d) => { r1Out += String(d); });
    r2.stdout.on("data", (d) => { r2Out += String(d); });
    // Wait until both have reported RACER_OK=...
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("racer timeout")), 10000);
      const iv = setInterval(() => {
        if (r1Out.includes("RACER_OK=") && r2Out.includes("RACER_OK=")) { clearInterval(iv); clearTimeout(t); resolve(); }
      }, 30);
    });
    const r1Won = r1Out.includes("RACER_OK=true");
    const r2Won = r2Out.includes("RACER_OK=true");
    // While winner still holds lock, a 3rd challenger MUST still fail (proving loser never deleted/corrupted winner's lock).
    const thirdProbe = spawnSync(nodeExe, ["--input-type=module", "-e", `import { acquireCdpPortLock } from ${JSON.stringify(modUrl)}; const l = await acquireCdpPortLock(19497, { timeoutMs: 250, pollMs: 40 }); console.log("THIRD_OK=" + l.ok); process.exit(l.ok ? 9 : 0);`], { env: envB, encoding: "utf8", timeout: 10000 });
    check("持锁进程强杀后双进程并发抢锁：恰好 1 个成功、另 1 个失败且未破坏胜者锁（零陈旧锁删锁竞态）", (r1Won !== r2Won) && thirdProbe.status === 0 && String(thirdProbe.stdout).includes("THIRD_OK=false"), `r1=${r1Out.trim()} r2=${r2Out.trim()} third=${String(thirdProbe.stdout || "").trim()}`);
    await Promise.all([
      new Promise((r) => { if (r1.exitCode !== null) r(); else r1.once("exit", r); }),
      new Promise((r) => { if (r2.exitCode !== null) r(); else r2.once("exit", r); }),
    ]);
    try { fs.rmSync(tmpA, { recursive: true, force: true }); fs.rmSync(tmpB, { recursive: true, force: true }); } catch {}

    // Now simulate B launching on 19495 while A's window already serves that port:
    // Disable the pre-launch TCP free check in test by using real-world port state? Better: monkey test connectOwnedPageWs via real launch on free simulated port
    // Use a FREE real port 19495 and make fakeSpawn's B child NEVER bind (A already binds in world.listenerPids).
    // However ensureCdpPortFreeForLaunch checks REAL TCP 19495 which IS free -> launch proceeds to spawn B -> connectOwnedPageWs queries mock httpGetJson (A's page) and must reject!
    let bLaunchErr = null;
    try {
      await launchExe(path.join(root, "publish", "Plume.exe"), path.join(TMP_BASE, `plume_fake_ad_${process.pid}`), {}, deps);
    } catch (e) {
      bLaunchErr = e;
    }
    check("原生 launchExe 在端口返回 A 的页面（监听者属于 A 而非 B）时拒绝启动并抛错", !!bLaunchErr && String(bLaunchErr.message).includes("refusing to connect to another instance"), bLaunchErr ? String(bLaunchErr.message).slice(0, 140) : "NO ERROR");

    const wsOpens = world.events.filter((e) => e.type === "ws-open");
    const cmdsToA = world.events.filter((e) => e.type === "cmd" && e.targetPid === aPid);
    const runtimeEnableAnywhere = world.events.filter((e) => e.type === "cmd" && e.method === "Runtime.enable");
    check("原生脚本全程 0 次 WebSocket 连接到 A 的页面，0 次 Runtime.enable 发往任何目标", wsOpens.length === 0 && cmdsToA.length === 0 && runtimeEnableAnywhere.length === 0, JSON.stringify({ wsOpens: wsOpens.length, cmdsToA: cmdsToA.length, runtimeEnableAnywhere: runtimeEnableAnywhere.length }));

    // After failed launch, subsequent clipboard IPC / CDP calls MUST fail fast (never reuse A's connection).
    let sendRejected = false;
    try { await send("Runtime.enable"); } catch { sendRejected = true; }
    let ipcRejected = false;
    try { await invokeIpc("clipboard_get_files"); } catch { ipcRejected = true; }
    check("原生 launchExe 失败后，后续 send 与剪贴板 IPC 全部立即拒绝（绝不沿用 A 的连接）", sendRejected && ipcRejected, `sendRejected=${sendRejected} ipcRejected=${ipcRejected}`);

    await killChild();
    const aStillAlive = world.processes.get(aPid).alive === true;
    check("原生 killChild 只回收本轮进程且绝不关闭外部 A 窗口", aStillAlive === true, `aAlive=${aStillAlive}`);
  } finally {
    globalThis.WebSocket = RealWS;
    await killChild();
  }
  const failed = cases.filter((c) => !c.ok);
  console.log(`NATIVE CDP GUARD SELFTEST SUMMARY: ${cases.length - failed.length} PASSED, ${failed.length} FAILED`);
  process.exit(failed.length === 0 ? 0 : 1);
}

if (process.env.PLUME_ISO_CDP_GUARD_SELFTEST === "1") {
  runNativeCdpGuardSelfTest().catch((e) => { console.error("NATIVE CDP GUARD SELFTEST ERROR:", e); process.exit(1); });
} else if (process.env.PLUME_ISO_RUST_PARSER_SELFTEST === "1") {
  runRustParserSelfTest();
} else if (process.env.PLUME_ISO_GATE_SELFTEST === "1") {
  runGateSelfTest().catch((e) => { console.error("GATE SELFTEST ERROR:", e); process.exit(1); });
} else if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async (e) => {
    console.error("ISOLATED FATAL (refused or error):", e && e.message ? e.message : e);
    try { await killChild(); } catch {}
    process.exit(2);
  });
}
