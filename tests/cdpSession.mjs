// Shared CDP session, global port mutex and process-tree ownership verification module.
// Imported by BOTH tests/e2e-live.mjs and tests/e2e-native-isolated.mjs so both entry points
// share the exact same global port lock and window-ownership gate. Zero import-time side effects.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(MODULE_DIR, "..");
const TMP_DIR_FOR_SESSION = process.env.PLUME_TEST_TMP || os.tmpdir();
const SESSION_RUN_TOKEN = crypto.randomBytes(6).toString("hex");
const ownedWvDirs = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Real TCP connect probe: detects ANY process listening on the port (HTTP or not).
export function isTcpPortListening(port, host = "127.0.0.1", timeoutMs = 700) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; try { sock.destroy(); } catch {} resolve(v); } };
    const sock = net.createConnection({ host, port });
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

// Waits ONLY by polling until the CDP port is free — NEVER kills processes by name/command-line pattern
// (an unrelated test run's WebView2 using a similar user-data-dir prefix must never be terminated).
// If the port is still occupied when the timeout elapses, returns { ok: false } and callers MUST abort launch.
export async function ensureCdpPortFreeForLaunch(port, { timeoutMs = 15000, pollMs = 250, probe = isTcpPortListening } = {}) {
  const t0 = Date.now();
  while (true) {
    const occupied = await probe(port);
    const waitedMs = Date.now() - t0;
    if (!occupied) return { ok: true, waitedMs };
    if (waitedMs >= timeoutMs) {
      return { ok: false, waitedMs, reason: `TCP port ${port} still has a listener after ${waitedMs}ms` };
    }
    await sleep(Math.min(pollMs, Math.max(20, timeoutMs - waitedMs)));
  }
}

// Pure helper: is `pid` equal to or a descendant of `ancestorPid` according to parentMap (Map<childPid, parentPid>)?
export function isPidInTree(pid, ancestorPid, parentMap) {
  const target = Number(pid);
  const rootPid = Number(ancestorPid);
  if (!Number.isInteger(target) || target <= 0 || !Number.isInteger(rootPid) || rootPid <= 0) return false;
  if (!parentMap || typeof parentMap.get !== "function") return false;
  if (!parentMap.has(rootPid) || !parentMap.has(target)) return false;
  let cur = target;
  const seen = new Set();
  for (let depth = 0; depth < 32; depth++) {
    if (cur === rootPid) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
    const parent = parentMap.get(cur);
    if (!Number.isInteger(parent) || parent <= 0) return false;
    cur = parent;
  }
  return false;
}

// Pure helper: decide whether a /json page target belongs to OUR spawned child PID's process tree.
export function isPageTargetOwnedByChild({ page, port, listenerPids, parentMap, childPid }) {
  if (!page || page.type !== "page" || typeof page.url !== "string" || !page.url.startsWith("http://tauri.localhost")) return false;
  if (typeof page.id !== "string" || !page.id) return false;
  if (typeof page.webSocketDebuggerUrl !== "string") return false;
  try {
    const u = new URL(page.webSocketDebuggerUrl);
    if (Number(u.port) !== Number(port) || (u.hostname !== "127.0.0.1" && u.hostname !== "localhost")) return false;
  } catch { return false; }
  if (!Array.isArray(listenerPids) || listenerPids.length === 0) return false;
  return listenerPids.every((lp) => isPidInTree(lp, childPid, parentMap));
}

// Pure guard for sending a graceful window-close command: refuses unless verified against OUR live child.pid
// AND the port listener currently still belongs to OUR child process tree.
export function canSendGracefulCloseToOwnedWindow({ graceful, childAlive, hasSocket, verifiedOwnership, currentOwnershipOk }) {
  return !!(
    graceful && childAlive && hasSocket &&
    verifiedOwnership && verifiedOwnership.verified === true &&
    currentOwnershipOk && currentOwnershipOk.ok === true &&
    verifiedOwnership.childPid === currentOwnershipOk.childPid
  );
}

// Fixed machine/user-level cache directory (used for content-hashed CdpOwnershipProbe exe cache).
export function defaultGlobalLockDir() {
  return path.join(os.tmpdir(), "plume_cdp_global_locks");
}

// OS kernel-level Named Pipe identifier for a CDP port mutex.
// Lives in Windows' \Device\NamedPipe\ namespace — completely independent of TEMP, TMP,
// TMPDIR, PLUME_TEST_TMP, or any filesystem directory.
export function cdpPortMutexPipeName(port) {
  const num = Number(port);
  if (!Number.isInteger(num) || num <= 0 || num > 65535) {
    throw new Error(`Invalid CDP port for mutex: ${port}`);
  }
  return `\\\\.\\pipe\\PlumeCdpTestPort_${num}_Mutex_v2`;
}

function tryBindNamedPipeOnce(pipeName) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    let settled = false;
    const onError = (err) => {
      if (settled) return;
      settled = true;
      try { server.close(); } catch {}
      if (err && (err.code === "EADDRINUSE" || err.code === "EACCES")) {
        resolve(null);
      } else {
        reject(err);
      }
    };
    const onListening = () => {
      if (settled) return;
      settled = true;
      server.removeListener("error", onError);
      server.on("error", () => {});
      server.unref();
      resolve(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen({ path: pipeName, exclusive: true });
    } catch (err) {
      onError(err);
    }
  });
}

// Cross-process port mutex backed by an exclusive Windows kernel Named Pipe.
// Immune to differing TEMP/TMP/PLUME_TEST_TMP env vars and free of file-lock stale-unlink TOCTOU races:
// if the holder exits or is forcefully terminated, the OS kernel atomically releases the pipe handle.
export async function acquireCdpPortLock(port, { timeoutMs = 60000, pollMs = 120, pipeName } = {}) {
  const targetPipe = pipeName || cdpPortMutexPipeName(port);
  const t0 = Date.now();
  while (true) {
    const server = await tryBindNamedPipeOnce(targetPipe);
    if (server) {
      return { ok: true, pipeName: targetPipe, lockPath: targetPipe, server, released: false };
    }
    const elapsed = Date.now() - t0;
    if (elapsed >= timeoutMs) {
      return {
        ok: false,
        pipeName: targetPipe,
        lockPath: targetPipe,
        reason: `CDP port kernel mutex ${targetPipe} still held after ${elapsed}ms`,
      };
    }
    await sleep(Math.min(pollMs, Math.max(25, timeoutMs - elapsed)));
  }
}

export function releaseCdpPortLock(handle) {
  if (!handle || handle.released || !handle.server) return;
  handle.released = true;
  try {
    handle.server.close();
  } catch {}
}

// Precompiled once per source hash via system csc.exe (no per-call compilation, ~15ms native run, zero lingering helper processes).
const OWNERSHIP_PROBE_CACHE_DIR = path.join(defaultGlobalLockDir(), "probe_cache");
let _probeExePath = null;

export function ensureOwnershipProbeExe() {
  if (_probeExePath && fs.existsSync(_probeExePath)) return _probeExePath;
  const srcPath = path.join(MODULE_ROOT, "tests", "tools", "CdpOwnershipProbe.cs");
  const srcText = fs.readFileSync(srcPath, "utf8");
  const hash = crypto.createHash("sha256").update(srcText).digest("hex").slice(0, 12);
  fs.mkdirSync(OWNERSHIP_PROBE_CACHE_DIR, { recursive: true });
  const targetExe = path.join(OWNERSHIP_PROBE_CACHE_DIR, `CdpOwnershipProbe_${hash}.exe`);
  if (fs.existsSync(targetExe)) { _probeExePath = targetExe; return targetExe; }
  const lockPath = path.join(OWNERSHIP_PROBE_CACHE_DIR, `build_${hash}.lock`);
  const cscCandidates = [
    process.env.WINDIR + String.fromCharCode(92) + "Microsoft.NET" + String.fromCharCode(92) + "Framework64" + String.fromCharCode(92) + "v4.0.30319" + String.fromCharCode(92) + "csc.exe",
    process.env.WINDIR + String.fromCharCode(92) + "Microsoft.NET" + String.fromCharCode(92) + "Framework" + String.fromCharCode(92) + "v4.0.30319" + String.fromCharCode(92) + "csc.exe",
  ];
  const csc = cscCandidates.find((p) => fs.existsSync(p)) || "csc.exe";
  let haveLock = false;
  for (let i = 0; i < 40; i++) {
    try { fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" }); haveLock = true; break; } catch {}
    if (fs.existsSync(targetExe)) break;
    spawnSync("cmd", ["/c", "timeout", "/t", "1", "/nobreak", ">nul"], { stdio: "ignore" });
  }
  try {
    if (!fs.existsSync(targetExe)) {
      const tmpOut = path.join(OWNERSHIP_PROBE_CACHE_DIR, `CdpOwnershipProbe_${hash}_${process.pid}.tmp.exe`);
      execFileSync(csc, ["/nologo", "/target:exe", "/platform:x64", `/out:${tmpOut}`, srcPath], { stdio: "pipe", timeout: 30000, windowsHide: true });
      fs.renameSync(tmpOut, targetExe);
    }
  } finally {
    if (haveLock) { try { fs.unlinkSync(lockPath); } catch {} }
  }
  _probeExePath = targetExe;
  return targetExe;
}

export function queryTcpOwnershipSync(port) {
  const exe = ensureOwnershipProbeExe();
  const out = execFileSync(exe, [String(port)], { encoding: "utf8", timeout: 8000, windowsHide: true }).trim();
  const parsed = JSON.parse(out);
  const listenerPids = Array.isArray(parsed.pids) ? parsed.pids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  const map = new Map();
  for (const tok of String(parsed.pairs || "").split(",")) {
    const parts = tok.split(":");
    if (parts.length !== 2) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0) map.set(pid, ppid);
  }
  return { listenerPids, parentMap: map };
}

export async function getTcpListenersAndParentMap(port) {
  return queryTcpOwnershipSync(port);
}

const defaultDeps = {
  spawn: (exe, args, opts) => spawn(exe, args, opts),
  killTreeByPid: (pid) => { try { spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 10000, windowsHide: true }); } catch {} },
  getListenerPids: async (port) => (await getTcpListenersAndParentMap(port)).listenerPids,
  getParentMap: async () => (await getTcpListenersAndParentMap(1)).parentMap,
  getTcpOwnershipSnapshot: async (port) => getTcpListenersAndParentMap(port),
  httpGetJson: async (url, timeoutMs = 1200) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { signal: ctl.signal });
      if (!r.ok) return null;
      return await r.json();
    } finally { clearTimeout(timer); }
  },
};

// Factory for an independent CDP test session. Verifies ownership of every window BEFORE connecting or sending
// any CDP command (Page.enable / Runtime.enable / close), and closes ONLY our own child PID's process tree otherwise.
export function createSession(port = 19484, depsOverride = {}) {
  const deps = { ...defaultDeps, ...depsOverride };
  const ownPending = new Map();
  const state = {
    child: null, ws: null, wvUserDir: null, port: Number(port),
    portLock: null, verifiedOwnership: null, nextId: 1, pending: ownPending,
    startupCmdDelayMs: 1500, lockOpts: undefined, closeGracefulTimeoutMs: 8000, killWaitTimeoutMs: 5000, portFreeAfterCloseTimeoutMs: 8000,
  };
  const getPending = () => ownPending;

  function openSocket(url) {
    return new Promise((resolve, reject) => {
      const sock = new WebSocket(url);
      sock.onopen = () => {
        const oldWs = state.ws;
        state.ws = sock;
        if (oldWs && oldWs !== sock) { try { oldWs.close(); } catch {} }
        sock.onmessage = (m) => {
          let msg; try { msg = JSON.parse(m.data); } catch { return; }
          const pmap = getPending();
          if (msg.id && pmap.has(msg.id)) {
            const p = pmap.get(msg.id);
            pmap.delete(msg.id);
            if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
            else if (p.isEval) {
              if (msg.result && msg.result.exceptionDetails) p.reject(new Error("Eval exception: " + JSON.stringify(msg.result.exceptionDetails).slice(0, 300)));
              else p.resolve(msg.result ? msg.result.result.value : undefined);
            } else p.resolve(msg.result);
          }
        };
        resolve();
      };
      sock.onerror = () => reject(new Error("WebSocket connect error on CDP port " + port));
    });
  }

  function sendCmd(method, params = {}) {
    if (!state.ws || state.ws.readyState !== 1) return Promise.reject(new Error("CDP socket not open"));
    const pmap = getPending();
    return new Promise((resolve, reject) => {
      const id = state.nextId++;
      const timer = setTimeout(() => { pmap.delete(id); reject(new Error("CDP cmd timeout " + method)); }, 20000);
      pmap.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      state.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function getOwnershipSnapshot() {
    const callerOverrodeBasic = !!(depsOverride && (depsOverride.getListenerPids || depsOverride.getParentMap));
    if (!callerOverrodeBasic && deps.getTcpOwnershipSnapshot) return await deps.getTcpOwnershipSnapshot(port);
    const [listenerPids, parentMap] = await Promise.all([deps.getListenerPids(port), deps.getParentMap()]);
    return { listenerPids, parentMap };
  }

  async function checkCurrentOwnership(childPid) {
    try {
      const { listenerPids, parentMap } = await getOwnershipSnapshot();
      const ok = Array.isArray(listenerPids) && listenerPids.length > 0 && listenerPids.every((lp) => isPidInTree(lp, childPid, parentMap));
      return { ok, childPid, listenerPids };
    } catch (e) {
      return { ok: false, childPid, error: String(e && e.message || e) };
    }
  }

  async function connectOwnedPageWs(childPid, timeoutMs = 35000) {
    const t0 = Date.now();
    let lastReason = "no page target";
    while (Date.now() - t0 < timeoutMs) {
      try {
        const list = await deps.httpGetJson(`http://127.0.0.1:${port}/json`, 1200);
        if (Array.isArray(list)) {
          // Fail fast: if something is ALREADY serving HTTP CDP on our debug port but its listener PID(s)
          // do not belong to OUR child process tree, then another instance grabbed the port before us and
          // our WebView2 can never bind that port. Never connect — abort our own child immediately.
          const snapNow = await getOwnershipSnapshot();
          const listenerPidsNow = snapNow.listenerPids;
          const parentMapNow = snapNow.parentMap;
          if (listenerPidsNow.length > 0 && !listenerPidsNow.every((lp) => isPidInTree(lp, childPid, parentMapNow))) {
            throw new Error(`CDP port ${port} is already owned by non-child process PID(s) ${JSON.stringify(listenerPidsNow)} (our child PID is ${childPid}) — refusing to connect to another instance and aborting our launch`);
          }
          const pages = list.filter((p) => p && p.type === "page" && typeof p.url === "string" && p.url.startsWith("http://tauri.localhost"));
          for (const page of pages) {
            const snapOne = await getOwnershipSnapshot();
            const listenerPids = snapOne.listenerPids;
            const parentMap = snapOne.parentMap;
            if (isPageTargetOwnedByChild({ page, port, listenerPids, parentMap, childPid })) {
              const recheck = await checkCurrentOwnership(childPid);
              if (!recheck.ok) { lastReason = "listener PID changed before connect (foreign listener on port)"; break; }
              await openSocket(page.webSocketDebuggerUrl);
              const postCheck = await checkCurrentOwnership(childPid);
              if (!postCheck.ok) {
                try { state.ws.close(); } catch {}
                state.ws = null; state.verifiedOwnership = null;
                throw new Error(`Post-connect CDP ownership check failed for child PID ${childPid} on port ${port} — refusing to send any CDP command`);
              }
              state.verifiedOwnership = { verified: true, childPid, targetId: page.id, listenerPids: postCheck.listenerPids };
              return page.url;
            } else {
              lastReason = `page target ${page.id} NOT owned by child PID ${childPid} (listenerPids=${JSON.stringify(listenerPids)}) — refusing to connect or send CDP commands`;
            }
          }
        } else {
          lastReason = "CDP /json not ready";
        }
      } catch (e) {
        lastReason = String(e && e.message || e);
        if (e && String(e.message || e).includes("refusing to connect to another instance")) throw e;
      }
      await sleep(300);
    }
    throw new Error(`Timed out waiting for OWNED tauri.localhost CDP page on port ${port} for child PID ${childPid}: ${lastReason}`);
  }

  async function releaseLockAfterPortFree() {
    const handle = state.portLock;
    state.portLock = null;
    if (!handle) return;
    try { await ensureCdpPortFreeForLaunch(port, { timeoutMs: state.portFreeAfterCloseTimeoutMs, pollMs: 100 }); } catch {}
    releaseCdpPortLock(handle);
  }

  async function close(graceful = true) {
    const proc = state.child;
    if (!proc) {
      try { if (state.ws) state.ws.close(); } catch {}
      state.ws = null; state.verifiedOwnership = null;
      if (state.wvUserDir) {
        const d = state.wvUserDir; state.wvUserDir = null;
        if (ownedWvDirs.has(d)) {
          try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
          ownedWvDirs.delete(d);
        }
      }
      await releaseLockAfterPortFree();
      return;
    }
    const pid = proc.pid;
    let exited = proc.exitCode !== null && proc.exitCode !== undefined;
    if (!exited) proc.once("exit", () => { exited = true; });

    let currentOwnership = { ok: false, childPid: pid };
    if (graceful && state.ws && !exited && state.verifiedOwnership) {
      currentOwnership = await checkCurrentOwnership(pid);
    }
    const allowCloseCmd = canSendGracefulCloseToOwnedWindow({
      graceful, childAlive: !exited, hasSocket: !!(state.ws && state.ws.readyState === 1),
      verifiedOwnership: state.verifiedOwnership, currentOwnershipOk: currentOwnership,
    });
    if (allowCloseCmd) {
      try {
        const sock = state.ws;
        await Promise.race([
          new Promise((res) => {
            const pmap = getPending();
            const id = state.nextId++;
            const timer = setTimeout(() => { pmap.delete(id); res(null); }, 4000);
            pmap.set(id, { resolve: (v) => { clearTimeout(timer); res(v); }, reject: () => { clearTimeout(timer); res(null); } });
            sock.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression: `window.__TAURI_INTERNALS__.invoke("plugin:window|close")`, awaitPromise: false } }));
          }), sleep(4000)
        ]);
      } catch {}
    }
    if (!graceful) {
      try { if (state.ws) state.ws.close(); } catch {}
    }
    const deadline = Date.now() + (graceful ? state.closeGracefulTimeoutMs : Math.min(1000, state.closeGracefulTimeoutMs));
    while (!exited && Date.now() < deadline) await sleep(100);
    if (!exited && Number.isInteger(pid) && pid > 0) {
      deps.killTreeByPid(pid);
      const killDeadline = Date.now() + state.killWaitTimeoutMs;
      while (!exited && Date.now() < killDeadline) await sleep(100);
    }
    try { if (state.ws) state.ws.close(); } catch {}
    state.ws = null; state.child = null; state.verifiedOwnership = null;
    if (state.wvUserDir) {
      const d = state.wvUserDir; state.wvUserDir = null;
      if (ownedWvDirs.has(d)) {
        try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
        ownedWvDirs.delete(d);
      }
    }
    await releaseLockAfterPortFree();
    await sleep(200);
  }

  async function launch(initialCfg, tag = "main", extraEnv = {}, launchOverrides = {}) {
    const spawnExe = launchOverrides.spawnExe || depsOverride.spawnExe || process.env.PLUME_EXE || path.join(MODULE_ROOT, "publish", "Plume.exe");
    const sessionAppdata = launchOverrides.appdataDir || depsOverride.appdataDir || path.join(TMP_DIR_FOR_SESSION, `plume_iso_session_${process.pid}_${Number(port)}`);
    const cfgFilePath = path.join(sessionAppdata, "Plume", "config.json");
    const wvBaseDir = launchOverrides.wvBaseDir || depsOverride.wvBaseDir || TMP_DIR_FOR_SESSION;
    if (state.child || state.ws) {
      await close(state.child ? state.child.exitCode === null : false);
    }
    const lock = await acquireCdpPortLock(port, { timeoutMs: 60000, ...(state.lockOpts || {}) });
    if (!lock.ok) throw new Error(`Refusing to launch Plume on CDP port ${port}: ${lock.reason}`);
    state.portLock = lock;

    try {
      const gate = await ensureCdpPortFreeForLaunch(port, { timeoutMs: state.portFreeBeforeLaunchTimeoutMs || 15000 });
      if (!gate.ok) throw new Error(`Refusing to launch Plume on CDP port ${port}: ${gate.reason}. Aborting launch without killing foreign processes.`);
      const nextWvDir = path.join(wvBaseDir, `plume_wv2_${SESSION_RUN_TOKEN}_${tag}_${Date.now()}`);
      ownedWvDirs.add(nextWvDir);
      state.wvUserDir = nextWvDir;
      fs.mkdirSync(path.dirname(cfgFilePath), { recursive: true });
      if (initialCfg) fs.writeFileSync(cfgFilePath, JSON.stringify(initialCfg, null, 2), "utf-8");
      const env = { ...process.env, ...extraEnv, APPDATA: sessionAppdata };
      env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${port} --user-data-dir=${nextWvDir}`;
      const proc = deps.spawn(spawnExe, [], { env, stdio: "ignore", windowsHide: false });
      state.child = proc;
      await connectOwnedPageWs(proc.pid, state.connectTimeoutMs || 35000);
      await sendCmd("Page.enable"); await sendCmd("Runtime.enable"); await sendCmd("Browser.enable").catch(() => {});
      await sleep(state.startupCmdDelayMs);
    } catch (err) {
      await close(false).catch(() => {});
      throw err;
    }
  }

  async function evaluate(expression, timeoutMs = 20000) {
    if (!state.ws || state.ws.readyState !== 1 || !state.verifiedOwnership || !state.verifiedOwnership.verified) {
      throw new Error("Refusing to send Runtime.evaluate: CDP socket is not connected to a verified owned window.");
    }
    const pmap = getPending();
    return new Promise((resolve, reject) => {
      const id = state.nextId++;
      const timer = setTimeout(() => { pmap.delete(id); reject(new Error("CDP evaluate timeout")); }, timeoutMs);
      pmap.set(id, { isEval: true, resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      try { state.ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } })); }
      catch (e) { clearTimeout(timer); pmap.delete(id); reject(e); }
    });
  }

  async function send(method, params = {}) {
    if (!state.ws || state.ws.readyState !== 1 || !state.verifiedOwnership || !state.verifiedOwnership.verified) {
      throw new Error("Refusing to send CDP command " + method + ": CDP socket is not connected to a verified owned window.");
    }
    return sendCmd(method, params);
  }

  return { state, launch, close, checkCurrentOwnership, connectOwnedPageWs, send, sendCmd: send, sendRaw: sendCmd, evaluate };
}


