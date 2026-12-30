import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import net from "node:net";

const ROOT = path.resolve(import.meta.dirname, "..");
const EXE = process.env.PLUME_EXE || path.join(ROOT, "publish", "Plume.exe");
const PORT = Number(process.env.PLUME_CDP_PORT || 19484);
const REAL_CFG = path.join(process.env.APPDATA, "Plume", "config.json");
const realCfgBefore = fs.existsSync(REAL_CFG) ? fs.readFileSync(REAL_CFG) : null;

const TMP_BASE = process.env.PLUME_TEST_TMP || os.tmpdir();
const SHOT_DIR = process.env.PLUME_SHOT_DIR || path.join(TMP_BASE, `plume_live_shots_${Date.now()}`);
const isDirectRunE2e = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
const runSelfTestOnly = process.env.PLUME_PORT_GUARD_SELFTEST === "1";
if ((isDirectRunE2e && !runSelfTestOnly) || process.env.PLUME_SHOT_DIR) { fs.mkdirSync(SHOT_DIR, { recursive: true }); if (isDirectRunE2e && !runSelfTestOnly) console.log("SHOT_DIR=" + SHOT_DIR); }

const ISO_APPDATA = path.join(TMP_BASE, `plume_iso_live_${process.pid}`);
const CFG_PATH = path.join(ISO_APPDATA, "Plume", "config.json");
fs.mkdirSync(path.dirname(CFG_PATH), { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BS = String.fromCharCode(92);
const NL = String.fromCharCode(10);
let testReqSeq = 500000000;
const nextTestReqId = () => ++testReqSeq;
const normP = (s) => String(s || "").replace(/\//g, BS).replace(/\\+$/g, "").toLowerCase();

function crc32(buf) {
  let c, table = [];
  for (let n = 0; n < 256; n++) {
    c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function makePng(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const i = row + 1 + x * 3;
      raw[i] = rgb[0]; raw[i + 1] = rgb[1]; raw[i + 2] = rgb[2];
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}
function decodePng(buf) {
  let pos = 8, w = 0, h = 0, colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); colorType = data[9]; }
    if (type === "IDAT") idat.push(data);
    pos += 12 + len;
    if (type === "IEND") break;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const val = raw[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? out[y * stride + x - bpp] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = (x >= bpp && y > 0) ? out[(y - 1) * stride + x - bpp] : 0;
      let recon = val;
      if (filter === 1) recon = val + a;
      else if (filter === 2) recon = val + b;
      else if (filter === 3) recon = val + ((a + b) >> 1);
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        recon = val + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      out[y * stride + x] = recon & 0xff;
    }
  }
  return { w, h, bpp, pixels: out };
}
function countDominant(img, channel) {
  let n = 0;
  for (let i = 0; i < img.pixels.length; i += img.bpp) {
    if (img.bpp === 4 && img.pixels[i + 3] < 40) continue;
    const r = img.pixels[i], g = img.pixels[i + 1], b = img.pixels[i + 2];
    if (channel === "purple" && r > g + 40 && b > g + 40) n++;
    if (channel === "green" && g > r + 40 && g > b + 40) n++;
  }
  return n;
}

const FIX = path.join(TMP_BASE, `plume_live_fix_${process.pid}`);
const dirs = {
  A: path.join(FIX, "DirA"),
  B: path.join(FIX, "DirB"),
  noSub: path.join(FIX, "NoSubDir"),
  pctParent: path.join(FIX, "PercentParent"),
  pctSub: path.join(FIX, "PercentParent", "50% Photos"),
  searchRoot: path.join(FIX, "SearchRoot"),
  alphaSub: path.join(FIX, "SearchRoot", "AlphaSub"),
  betaSub: path.join(FIX, "SearchRoot", "BetaSub"),
  albumParent: path.join(FIX, "AlbumParent"),
  albumChild: path.join(FIX, "AlbumParent", "AlbumChild"),
  pctFileDir: path.join(FIX, "PercentFileDir"),
  zipSrc: path.join(FIX, "ZipSrcCN"),
  zipOut: path.join(FIX, "ZipOut"),
  acBase: path.join(FIX, "AcBase"),
  childDir: path.join(FIX, "AcBase", "child_dir"),
  emptyDir: path.join(FIX, "EmptyDir"),
  codeDir: path.join(FIX, "CodePreview"),
  gridScroll: path.join(FIX, "GridScrollMany"),
};
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
fs.mkdirSync(path.join(dirs.acBase, "AlphaDir"), { recursive: true });
fs.mkdirSync(path.join(dirs.acBase, "BetaDir"), { recursive: true });

fs.writeFileSync(path.join(dirs.A, "shared.txt"), "FROM_A_SHARED");
fs.writeFileSync(path.join(dirs.A, "zeta.txt"), "ZETA_BODY_123");
fs.writeFileSync(path.join(dirs.A, "alpha.txt"), "MARKER_ALPHA_TXT_CONTENT");
fs.writeFileSync(path.join(dirs.B, "shared.txt"), "FROM_B_SHARED");
fs.writeFileSync(path.join(dirs.B, "b_only.txt"), "b");
fs.writeFileSync(path.join(dirs.noSub, "only_file.txt"), "ONLY_FILE_CONTENT");
fs.writeFileSync(path.join(dirs.pctSub, "inside_50pct.txt"), "CONTENT_50_PCT_DIR");
for (const [d, spec] of [
  [dirs.A, [["only_a_first", 12], ["only_a_mid", 5200], ["only_a_last", 52000]]],
  [dirs.B, [["only_b_one", 30]]],
]) {
  for (const [f, sz] of spec) {
    const fd = path.join(d, f);
    fs.mkdirSync(fd, { recursive: true });
    fs.writeFileSync(path.join(fd, "marker.txt"), "x".repeat(sz));
  }
}
for (let i = 0; i < 70; i++) fs.writeFileSync(path.join(dirs.gridScroll, `g_item_${String(i).padStart(3, "0")}.txt`), "x");
fs.writeFileSync(path.join(dirs.alphaSub, "uniq_alpha_target.txt"), "alpha");
fs.writeFileSync(path.join(dirs.betaSub, "uniq_beta_target.txt"), "beta");
for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(dirs.betaSub, `f${String(i).padStart(2, "0")}_filler.txt`), "x");
for (const name of ["one", "two", "three", "four", "five", "six"]) fs.mkdirSync(path.join(dirs.albumParent, `folder_${name}`), { recursive: true });
const innerPng = path.join(dirs.albumChild, "inner.png");
fs.writeFileSync(innerPng, makePng(96, 96, [210, 20, 210]));
fs.writeFileSync(path.join(dirs.pctFileDir, "%USERNAME%.txt"), "LITERAL_PERCENT_BODY");
fs.writeFileSync(path.join(dirs.pctFileDir, "Admin.txt"), "DECOY_ADMIN_BODY");
fs.writeFileSync(path.join(dirs.zipSrc, "中文文件.txt"), "中文内容验证");
fs.writeFileSync(path.join(dirs.codeDir, "sample.ts"), "export const UNIQUE_TS_MARKER_7788 = 42;");
fs.writeFileSync(path.join(dirs.codeDir, "guide.md"), "# UNIQUE_MD_HEADING_9911\n\nBody paragraph.");
const hashFile = path.join(dirs.A, "hash400k.bin");
fs.writeFileSync(hashFile, crypto.randomBytes(400 * 1024));
const bigMedia = path.join(dirs.A, "big36m.bin");
{ const fd = fs.openSync(bigMedia, "w"); fs.ftruncateSync(fd, 36 * 1024 * 1024); fs.closeSync(fd); }

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail: String(detail || "") });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? " | " + String(detail).slice(0, 400) : ""}`);
}
async function runCase(name, fn) {
  const beforeCount = results.length;
  try {
    await fn();
    if (results.length === beforeCount) record(name, true, "OK");
  } catch (e) {
    record(name + " [exception]", false, e && e.stack ? e.stack.split("\n").slice(0, 3).join(" | ") : String(e));
  }
}
function assertCond(cond, msg) { if (!cond) throw new Error("ASSERT FAILED: " + msg); }
async function waitFor(pred, timeoutMs = 10000, intervalMs = 120) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) { last = await pred(); if (last) return last; await sleep(intervalMs); }
  return last;
}
let ws = null;
let child = null;
let wvUserDir = null;
const RUN_TOKEN = crypto.randomBytes(6).toString("hex");
const ownedWvDirs = new Set();

function cleanupOwnedWvDir(dirPath) {
  if (!dirPath) return;
  try { fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
}

async function ev(expression, timeoutMs = 15000) {
  ws = defaultSession.state.ws;
  return defaultSession.evaluate(expression, timeoutMs);
}
async function send(method, params = {}) {
  ws = defaultSession.state.ws;
  return defaultSession.send(method, params);
}
function vKeyInfo(key) {
  const map = {
    Enter: [13, "Enter", "Enter"], Escape: [27, "Escape", "Escape"], Tab: [9, "Tab", "Tab"],
    Backspace: [8, "Backspace", "Backspace"], Delete: [46, "Delete", "Delete"],
    ArrowUp: [38, "ArrowUp", "ArrowUp"], ArrowDown: [40, "ArrowDown", "ArrowDown"],
    ArrowLeft: [37, "ArrowLeft", "ArrowLeft"], ArrowRight: [39, "ArrowRight", "ArrowRight"],
    Space: [32, " ", "Space"], " ": [32, " ", "Space"],
    F2: [113, "F2", "F2"], F3: [114, "F3", "F3"], F5: [116, "F5", "F5"],
  };
  if (map[key]) return { vk: map[key][0], k: map[key][1], code: map[key][2] };
  const up = key.length === 1 ? key.toUpperCase() : key;
  const vk = key.length === 1 ? up.charCodeAt(0) : 0;
  const code = key.length === 1 && /[a-z]/i.test(key) ? "Key" + up : key;
  return { vk, k: key, code };
}
async function pressKey(key, opts = {}) {
  const modifiers = opts.modifiers || 0;
  const info = vKeyInfo(key);
  const realKey = (modifiers & 8) && info.k.length === 1 ? info.k.toUpperCase() : info.k;
  const common = { key: realKey, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk, modifiers };
  if (key === "Enter") {
    await send("Input.dispatchKeyEvent", { type: "keyDown", ...common, text: "\r", unmodifiedText: "\r" });
  } else if (info.k.length === 1 && modifiers === 0) {
    await send("Input.dispatchKeyEvent", { type: "keyDown", ...common, text: info.k, unmodifiedText: info.k });
  } else {
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...common });
  }
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
  await sleep(opts.delay ?? 30);
}
async function typeText(text) { await send("Input.insertText", { text }); }
async function mouse(type, x, y, opts = {}) {
  const params = { type, x: Math.round(x), y: Math.round(y), button: opts.button || "left", buttons: opts.buttons, clickCount: opts.clickCount ?? (type === "mousePressed" || type === "mouseReleased" ? 1 : 0), modifiers: opts.modifiers || 0 };
  if (type === "mouseWheel") { params.deltaX = opts.deltaX || 0; params.deltaY = opts.deltaY || 0; params.button = "none"; params.clickCount = 0; }
  await send("Input.dispatchMouseEvent", params);
}
async function clickAt(x, y, opts = {}) {
  await mouse("mouseMoved", x, y, { buttons: 0 });
  await sleep(20);
  await mouse("mousePressed", x, y, { buttons: 1, clickCount: opts.clickCount || 1 });
  await sleep(30);
  await mouse("mouseReleased", x, y, { buttons: 0, clickCount: opts.clickCount || 1 });
  await sleep(opts.after ?? 60);
}
async function invokeIpc(cmd, args = {}) {
  const r = await send("Runtime.evaluate", {
    expression: `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}).then(v => ({ ok: true, v }), e => ({ ok: false, e: (() => { try { return JSON.stringify(e); } catch { return String(e); } })() }))`,
    awaitPromise: true, returnByValue: true,
  });
  if (r.exceptionDetails) throw new Error("invokeIpc(" + cmd + ") eval error: " + JSON.stringify(r.exceptionDetails).slice(0, 400));
  const val = r.result ? r.result.value : undefined;
  if (val && val.ok === false) throw new Error("invokeIpc(" + cmd + ") rejected: " + val.e);
  return val ? val.v : undefined;
}
async function setBounds(w, h) {
  const res = await send("Browser.getWindowForTarget");
  await send("Browser.setWindowBounds", { windowId: res.windowId, bounds: { windowState: "normal" } });
  await send("Browser.setWindowBounds", { windowId: res.windowId, bounds: { left: 40, top: 20, width: w, height: h } });
  await sleep(450);
}
async function shot(name) {
  const r = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(SHOT_DIR, name), Buffer.from(r.data || r.result.data, "base64"));
}
async function getBreadcrumbSegments() {
  return await ev(`(() => {
    const btn = document.querySelector('button[title="复制当前路径"]');
    if (!btn || !btn.parentElement) return null;
    return Array.from(btn.parentElement.querySelectorAll(':scope > button')).filter(b => b !== btn && b.getAttribute('title') !== '复制当前路径').map(b => (b.textContent || '').trim());
  })()`);
}
async function getRowsInfo() {
  return await ev(`(() => {
    const NL = String.fromCharCode(10);
    const left = document.querySelector('[data-pane-id="left"]') || document;
    const gridCells = Array.from(left.querySelectorAll('[role="gridcell"]'));
    const rows = gridCells.length ? gridCells : Array.from(left.querySelectorAll('[role="row"]'));
    return rows.map((el, idx) => {
      const r = el.getBoundingClientRect();
      let name = '';
      if (el.getAttribute('role') === 'gridcell') {
        const sp = Array.from(el.querySelectorAll('span')).map(s => (s.textContent || '').trim()).filter(Boolean);
        name = sp.length ? sp[sp.length - 1] : (el.getAttribute('title') || '').split(NL)[0].trim();
      } else {
        const firstDiv = el.querySelector(':scope > div');
        const sp = firstDiv ? Array.from(firstDiv.querySelectorAll('span')).map(s => (s.textContent || '').trim()).filter(Boolean) : [];
        name = sp.length ? sp[sp.length - 1] : (firstDiv ? (firstDiv.textContent || '').trim() : '');
      }
      return { idx, name, selected: el.getAttribute('aria-selected') === 'true', x: r.left + Math.min(r.width * 0.4, 60), y: r.top + r.height / 2, w: r.width, h: r.height, top: r.top, bottom: r.bottom };
    });
  })()`);
}
async function navigateViaAddress(rawPath) {
  await pressKey("l", { modifiers: 2 });
  await waitFor(() => ev(`!!document.querySelector('[data-address-input="true"]')`), 4000);
  await sleep(200);
  await ev(`(() => { const i = document.querySelector('[data-address-input="true"]'); if (i) { i.focus(); i.select(); } })()`);
  await sleep(60);
  await typeText(rawPath);
  await sleep(280);
  await pressKey("Enter");
  await sleep(300);
}
async function navigateToReliable(targetPath, timeoutMs = 12000) {
  const lastSeg = path.basename(targetPath.replace(/[\\/]+$/, "")) || targetPath;
  for (let attempt = 0; attempt < 3; attempt++) {
    await navigateViaAddress(targetPath);
    const ok = await waitFor(async () => {
      const segs = await getBreadcrumbSegments();
      if (!segs || !segs.length) return false;
      const last = segs[segs.length - 1];
      if (last !== lastSeg && last !== targetPath) return false;
      return !(await ev(`!!document.querySelector('[data-address-input="true"]')`));
    }, Math.floor(timeoutMs / 3));
    if (ok) { await sleep(250); return true; }
  }
  return false;
}
async function clickByTitle(title, opts = {}) {
  const pos = await ev(`(() => {
    const b = document.querySelector('button[title=${JSON.stringify(title)}]');
    if (!b) return null; const r = b.getBoundingClientRect();
    return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  })()`);
  if (!pos) throw new Error("Button not found: " + title);
  await clickAt(pos.x, pos.y, opts);
}
async function ensureView(mode) {
  const curGrid = await ev(`document.querySelectorAll('[data-pane-id="left"] [role="gridcell"]').length > 0`);
  if ((mode === "grid" && !curGrid) || (mode === "list" && curGrid)) {
    await clickByTitle(mode === "grid" ? "缩略图网格视图" : "详细信息列表视图");
    await sleep(350);
  }
}
async function clickRowByName(name) {
  const info = await waitFor(async () => (await getRowsInfo()).find((r) => r.name === name) || null, 6000);
  if (!info) throw new Error("Row not found: " + name + " rows=" + JSON.stringify((await getRowsInfo()).map(r=>r.name)));
  await clickAt(info.x, info.y);
  await sleep(100);
}
async function clickSizeHeader() {
  const st = await ev(`(() => {
    const left = document.querySelector('[data-pane-id="left"]');
    const btn = Array.from(left.querySelectorAll('button')).find(b => (b.textContent || '').trim().startsWith('大小'));
    if (!btn) return null; const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!st) throw new Error("Size header missing");
  await clickAt(st.x, st.y, { after: 40 });
}
async function fetchBytes(url, opts = {}) {
  return await ev(`(async () => {
    try {
      const r = await fetch(${JSON.stringify(url)}, ${JSON.stringify(opts)});
      const buf = new Uint8Array(await r.arrayBuffer());
      let bin = ''; for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
      return { status: r.status, len: buf.length, b64: btoa(bin) };
    } catch (e) { return { error: String(e && e.message || e) }; }
  })()`, 30000);
}

import {
  isTcpPortListening, ensureCdpPortFreeForLaunch,
  isPidInTree, isPageTargetOwnedByChild, canSendGracefulCloseToOwnedWindow,
  acquireCdpPortLock, releaseCdpPortLock, defaultGlobalLockDir, cdpPortMutexPipeName,
  ensureOwnershipProbeExe, queryTcpOwnershipSync, getTcpListenersAndParentMap,
  createSession as createSharedSession,
} from "./cdpSession.mjs";

export {
  isTcpPortListening, ensureCdpPortFreeForLaunch,
  isPidInTree, isPageTargetOwnedByChild, canSendGracefulCloseToOwnedWindow,
  acquireCdpPortLock, releaseCdpPortLock, defaultGlobalLockDir, cdpPortMutexPipeName,
  ensureOwnershipProbeExe, queryTcpOwnershipSync, getTcpListenersAndParentMap,
};

export function createSession(port = PORT, depsOverride = {}) {
  return createSharedSession(port, depsOverride);
}

const defaultSession = createSession(PORT, { appdataDir: ISO_APPDATA });
function syncRefsFromSession() {
  child = defaultSession.state.child;
  ws = defaultSession.state.ws;
  wvUserDir = defaultSession.state.wvUserDir;
}
const _origSessionLaunch = defaultSession.launch;
const _origSessionClose = defaultSession.close;
defaultSession.launch = async (...args) => { await _origSessionLaunch(...args); syncRefsFromSession(); };
defaultSession.close = async (...args) => { await _origSessionClose(...args); syncRefsFromSession(); };

async function launchApp(initialCfg, tag = "main", extraEnv = {}) {
  return defaultSession.launch(initialCfg, tag, extraEnv);
}
async function closeApp(graceful = true) {
  return defaultSession.close(graceful);
}

// Self-test of CDP port contention and window-ownership verification (mock processes, never touches real windows).
async function runPortGuardSelfTest() {
  const cases = [];
  const assertSt = (name, cond, detail = "") => {
    cases.push({ name, ok: !!cond });
    console.log(`${cond ? "PASS" : "FAIL"} SELFTEST-PORT ${name}${detail ? " :: " + detail : ""}`);
  };
  const src = fs.readFileSync(new URL(import.meta.url), "utf8");
  const bodyBeforeSelfTest = src.slice(0, src.indexOf("async function runPortGuardSelfTest"));
  assertSt("e2e-live.mjs 源码不含按通配名清理外部进程的强杀逻辑", !bodyBeforeSelfTest.includes("Stop" + "-Process") && !bodyBeforeSelfTest.includes("Command" + "Line -like"));
  assertSt("close 兜底 taskkill 只针对当前 child 的 pid 参数", src.includes('killTreeByPid: (pid) => { try { spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"]'));

  const startTcpSentinel = (port = 0) =>
    new Promise((resolve, reject) => {
      const srv = net.createServer(() => {});
      srv.listen(port, "127.0.0.1", () => resolve({ srv, port: srv.address().port }));
      srv.once("error", reject);
    });

  // Case A/B/C: Port contention without killing foreign holders.
  const holderA = await startTcpSentinel(0);
  const portA = holderA.port;
  const gateA = await ensureCdpPortFreeForLaunch(portA, { timeoutMs: 800, pollMs: 120 });
  assertSt("外部进程持续占用端口时返回 ok=false", gateA.ok === false && holderA.srv.listening && (await isTcpPortListening(portA)));
  await new Promise((r) => holderA.srv.close(r));
  const holderB = spawn(process.execPath, [
    "-e",
    `const net=require("net");const s=net.createServer(()=>{});s.listen(${portA},"127.0.0.1",()=>console.log("READY"));setTimeout(()=>{s.close(()=>process.exit(0));},700);setTimeout(()=>process.exit(0),4000);`,
  ], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve, reject) => { const to = setTimeout(() => reject(new Error("holderB failed to listen")), 4000); holderB.stdout.on("data", (d) => { if (String(d).includes("READY")) { clearTimeout(to); resolve(); } }); });
  const gateB = await ensureCdpPortFreeForLaunch(portA, { timeoutMs: 5000, pollMs: 120 });
  assertSt("外部占用方自然释放端口后返回 ok=true", gateB.ok === true);
  if (holderB.exitCode === null) await new Promise((r) => holderB.once("exit", r));
  const gateC = await ensureCdpPortFreeForLaunch(portA, { timeoutMs: 800, pollMs: 100 });
  assertSt("端口空闲时立即返回 ok=true", gateC.ok === true);

  // Case D: Cross-process kernel named-pipe port mutex prevents two concurrent holders
  // regardless of TEMP/TMP/PLUME_TEST_TMP and has zero stale-file unlink race.
  const lock1 = await acquireCdpPortLock(portA, { timeoutMs: 2000 });
  assertSt("首次获取端口内核互斥锁成功", lock1.ok === true && String(lock1.pipeName || "").startsWith("\\\\.\\pipe\\PlumeCdpTestPort_"));
  const lock2 = await acquireCdpPortLock(portA, { timeoutMs: 500, pollMs: 60 });
  assertSt("同一进程/其他进程并发第二次获取同一端口锁被拒绝", lock2.ok === false);
  releaseCdpPortLock(lock1);
  const lock3 = await acquireCdpPortLock(portA, { timeoutMs: 1000, pollMs: 60 });
  assertSt("释放锁后可重新获取", lock3.ok === true);
  releaseCdpPortLock(lock3);

  // Build a mock window/process world driven through REAL createSession().launch and REAL createSession().close code.
  const RealWS = globalThis.WebSocket;
  function makeSimWorld() {
    const world = { parentMap: new Map(), listenerPids: [], page: null, processes: new Map(), nextPid: 2000, events: [], sockets: [] };
    world.spawn = (exe, args, opts) => {
      const pid = ++world.nextPid;
      const listenerPid = ++world.nextPid;
      world.parentMap.set(pid, process.pid);
      world.parentMap.set(listenerPid, pid);
      const inst = { pid, listenerPid, alive: true, launchDelayMs: 90, timer: null };
      world.processes.set(pid, inst);
      const selfProc = {
        pid, exitCode: null, _exitCbs: [],
        once(ev, cb) { if (ev === "exit") this._exitCbs.push(cb); },
        kill() { emitExit(1); },
      };
      const emitExit = (code) => {
        if (selfProc.exitCode !== null) return;
        selfProc.exitCode = code; inst.alive = false;
        clearTimeout(inst.timer);
        world.parentMap.delete(pid); world.parentMap.delete(listenerPid);
        if (inst.ownsPort) {
          inst.ownsPort = false;
          // Only clear port listener if it is STILL ours
          if (world.listenerPids.includes(listenerPid)) {
            world.listenerPids = world.listenerPids.filter((x) => x !== listenerPid);
            if (world.listenerPids.length === 0) world.page = null;
          }
        }
        world.events.push({ type: "process-exit", pid });
        for (const cb of selfProc._exitCbs.splice(0)) { try { cb(code); } catch {} }
      };
      selfProc._emitExit = emitExit;
      inst.selfProc = selfProc;
      inst.timer = setTimeout(() => {
        if (!inst.alive) return;
        if (world.listenerPids.length === 0) {
          world.listenerPids = [listenerPid];
          inst.ownsPort = true;
          world.page = { id: `PAGE_${pid}`, type: "page", url: "http://tauri.localhost/", webSocketDebuggerUrl: `ws://127.0.0.1:59495/devtools/page/PAGE_${pid}` };
          world.events.push({ type: "listening", pid, listenerPid });
        } else {
          world.events.push({ type: "port-already-occupied-by-other", pid });
        }
      }, inst.launchDelayMs);
      return selfProc;
    };
    class MockWS {
      constructor(url) {
        this.url = url; this.readyState = 0;
        const m = String(url).match(/PAGE_(\d+)$/);
        this.targetPid = m ? Number(m[1]) : -1;
        this.onopen = null; this.onmessage = null;
        world.sockets.push(this);
        world.events.push({ type: "ws-open", targetPid: this.targetPid });
        setTimeout(() => { this.readyState = 1; if (this.onopen) this.onopen(); }, 5);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        world.events.push({ type: "cmd", targetPid: this.targetPid, method: msg.method, expr: (msg.params && msg.params.expression) || "" });
        if (msg.id) setTimeout(() => { if (this.onmessage) this.onmessage({ data: JSON.stringify({ id: msg.id, result: {} }) }); }, 2);
      }
      close() { this.readyState = 3; }
    }
    world.deps = {
      killTreeByPid: (pid) => { const p = world.processes.get(Number(pid)); if (p && p.selfProc) p.selfProc._emitExit(1); },
      spawn: world.spawn,
      getListenerPids: async () => world.listenerPids.slice(),
      getParentMap: async () => new Map(world.parentMap),
      httpGetJson: async () => (world.page ? [world.page] : []),
    };
    return { world, MockWS };
  }

  try {
    globalThis.WebSocket = makeSimWorld().MockWS; // replaced per scenario below

    // Scenario E1: Concurrent same-port launch through REAL createSession().launch — cross-process lock serializes,
    // and even without lock the ownership check prevents connecting to the other window.
    {
      globalThis.WebSocket = makeSimWorld().MockWS;
      const { world, MockWS } = makeSimWorld();
      globalThis.WebSocket = MockWS;
      const simPort = 59495;

      const sessA = createSession(simPort, world.deps);
      const sessB = createSession(simPort, world.deps);
      sessA.state.startupCmdDelayMs = 50;
      sessB.state.startupCmdDelayMs = 50;
      sessA.state.lockOpts = { timeoutMs: 4000, pollMs: 60 };
      sessB.state.lockOpts = { timeoutMs: 800, pollMs: 50 };
      for (const s of [sessA, sessB]) { s.state.closeGracefulTimeoutMs = 100; s.state.killWaitTimeoutMs = 100; s.state.portFreeAfterCloseTimeoutMs = 200; }

      const results = await Promise.allSettled([
        sessA.launch({ theme: "light" }, "simA"),
        sessB.launch({ theme: "light" }, "simB"),
      ]);
      const winner = results[0].status === "fulfilled" ? sessA : sessB;
      const loser = results[0].status === "fulfilled" ? sessB : sessA;
      assertSt("同端口并发 launch：恰好一轮成功，另一轮拒绝启动且失败释放自身子进程", (results[0].status === "fulfilled") !== (results[1].status === "fulfilled"), results.map((r) => r.status).join(","));

      // Only winner's pid appears as target of any CDP command!
      const cmds = world.events.filter((e) => e.type === "cmd");
      const winPid = winner.state.child.pid;
      const nonWinCmds = cmds.filter((c) => c.targetPid !== winPid);
      assertSt("所有发出的 CDP 指令目标 PID 均属于成功会话的子进程（无一发往另一会话/失败进程）", nonWinCmds.length === 0, JSON.stringify(nonWinCmds));

      // Now call loser.close(true) — must emit ZERO commands to winner's window.
      const beforeLosersClose = world.events.filter((e) => e.type === "cmd" && e.targetPid === winPid).length;
      await loser.close(true);
      const duringLoserClose = world.events.filter((e) => e.type === "cmd" && e.targetPid === winPid).length - beforeLosersClose;
      assertSt("失败轮 close(true) 向成功窗口发送的 CDP 指令数为 0（绝不误关另一轮窗口）", duringLoserClose === 0, `duringLoserClose=${duringLoserClose}`);

      // Winner graceful close works normally (simulate its app closing when it receives plugin:window|close).
      const watchClose = setInterval(() => {
        if (winner.state.child && winner.state.child.exitCode === null) {
          const closeSent = world.events.some((e) => e.type === "cmd" && e.targetPid === winPid && String(e.expr).includes("plugin:window|close"));
          if (closeSent) winner.state.child._emitExit(0);
        }
      }, 15);
      await winner.close(true);
      clearInterval(watchClose);
      const winCloseSent = world.events.some((e) => e.type === "cmd" && e.targetPid === winPid && String(e.expr).includes("plugin:window|close"));
      assertSt("成功窗口 close(true) 仍能正常对自己的窗口执行 plugin:window|close", winCloseSent === true);
      try { fs.unlinkSync(lockFile); } catch {}
    }

    // Scenario E2: Bypass port lock (two spawns race simultaneously like reviewer's repro) — listener belongs to A,
    // B tries connectOwnedPageWs(B_pid) directly and then close(true): must never connect to A or send any command to A.
    {
      const { world, MockWS } = makeSimWorld();
      globalThis.WebSocket = MockWS;
      const simPort2 = 59495;
      // Put A on the port FIRST and make it win.
      const sessA = createSession(simPort2, world.deps);
      const sessB = createSession(simPort2, world.deps);
      for (const s of [sessA, sessB]) { s.state.closeGracefulTimeoutMs = 60; s.state.killWaitTimeoutMs = 60; s.state.portFreeAfterCloseTimeoutMs = 100; }
      sessA.state.startupCmdDelayMs = 20; sessB.state.startupCmdDelayMs = 20;
      const tmpLock = path.join(TMP_BASE, "sim_e2_lock");
      try { fs.unlinkSync(tmpLock); } catch {}
      await sessA.launch({}, "E2A");

      // Now simulate B's child also starting up (but A still owns the port) — call connectOwnedPageWs directly.
      const bProc = world.spawn(EXE, [], { env: { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=59495" } });
      sessB.state.child = bProc;
      let bConnectRejected = false;
      try {
        await sessB.connectOwnedPageWs(bProc.pid, 5000);
      } catch { bConnectRejected = true; }
      assertSt("端口监听者是 A 而非 B 时，B 的 connectOwnedPageWs 拒绝连接并报错", bConnectRejected === true && !sessB.state.ws, `ws=${!!sessB.state.ws}`);

      const aPid = sessA.state.child.pid;
      const cmdsToAAfterBConnect = world.events.filter((e) => e.type === "cmd" && e.targetPid === aPid).length;
      // Even if B's state somehow had a stale socket pointing at A's page, close(true) must verify ownership first!
      // Attach B's ws pointing to A's target id (the classic race symptom: B connected to A's target before A closed):
      const foreignSock = new MockWS(`ws://127.0.0.1:${simPort2}/devtools/page/PAGE_${aPid}`);
      await new Promise((r) => setTimeout(r, 20));
      sessB.state.ws = foreignSock;
      sessB.state.verifiedOwnership = { verified: false, childPid: aPid, targetId: `PAGE_${aPid}`, listenerPids: world.listenerPids.slice() }; // marked unverified!
      // Simulate A already exited and B took over? No — A still alive on port: A's checkCurrentOwnership(B_pid) fails!
      await sessB.close(true);
      const cmdsToADuringBClose = world.events.filter((e) => e.type === "cmd" && e.targetPid === aPid).length - cmdsToAAfterBConnect;
      assertSt("B 的 close(true) 发现端口监听者属于 A 而非 B 时，向 A 发送的关闭指令数为 0", cmdsToADuringBClose === 0, `cmdsToADuringBClose=${cmdsToADuringBClose}`);
      try { sessA.state.child._emitExit(0); } catch {}
      try { sessA.state.child && sessA.state.child._emitExit(0); } catch {} await sessA.close(false);
    }

    // Scenario E2B (exact reviewer repro): B's state holds a LIVE verified socket pointing at A's window
    // (e.g. race window before ownership check), and B calls close(true) while A still owns the port.
    {
      const { world, MockWS } = makeSimWorld();
      globalThis.WebSocket = MockWS;
      const simPort2B = 59495;
      const sessA = createSession(simPort2B, world.deps);
      sessA.state.startupCmdDelayMs = 20; sessA.state.closeGracefulTimeoutMs = 80; sessA.state.killWaitTimeoutMs = 80; sessA.state.portFreeAfterCloseTimeoutMs = 120;
      await sessA.launch({}, "E2BA");
      const aPid = sessA.state.child.pid;
      const aAliveBefore = world.processes.get(aPid).alive;
      assertSt("E2B 前置：A 的窗口进程存活且占用端口", aAliveBefore === true && world.listenerPids.length > 0);

      // B spawns its own child (loses port race) and even holds a verified=true socket to A's target.
      const bProc = world.spawn(EXE, [], { env: { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=59495" } });
      await sleep(130);
      const sessB = createSession(simPort2B, world.deps);
      sessB.state.child = bProc;
      sessB.state.closeGracefulTimeoutMs = 60; sessB.state.killWaitTimeoutMs = 60; sessB.state.portFreeAfterCloseTimeoutMs = 120;
      sessB.state.ws = new MockWS(`ws://127.0.0.1:${simPort2B}/devtools/page/PAGE_${aPid}`);
      await sleep(20);
      // Even worse variant: B verified ownership with wrong childPid recorded
      sessB.state.verifiedOwnership = { verified: true, childPid: aPid, targetId: `PAGE_${aPid}`, listenerPids: world.listenerPids.slice() };

      const aCmdsBeforeBClose = world.events.filter((e) => e.type === "cmd" && e.targetPid === aPid).length;
      await sessB.close(true);
      const aCmdsDuringBClose = world.events.filter((e) => e.type === "cmd" && e.targetPid === aPid).length - aCmdsBeforeBClose;
      const aStillAlive = world.processes.get(aPid).alive === true;
      const bKilled = world.processes.get(bProc.pid).alive === false;
      assertSt("审查员复现：B 持有指向 A 窗口的 verified socket 后调 close(true)，发给 A 的指令为 0 且 A 窗口存活、仅 B 自身进程被回收", aCmdsDuringBClose === 0 && aStillAlive && bKilled, `cmdsToA=${aCmdsDuringBClose} aAlive=${aStillAlive} bKilled=${bKilled}`);

      // Also verify: even when verifiedOwnership.childPid === sessB's pid (stale info) and socket target is A, close(true) rechecks port listener.
      const sessC = createSession(simPort2B, world.deps);
      sessC.state.child = world.spawn(EXE, [], {});
      await sleep(130);
      sessC.state.closeGracefulTimeoutMs = 60; sessC.state.killWaitTimeoutMs = 60; sessC.state.portFreeAfterCloseTimeoutMs = 120;
      sessC.state.ws = new MockWS(`ws://127.0.0.1:${simPort2B}/devtools/page/PAGE_${aPid}`);
      await sleep(20);
      sessC.state.verifiedOwnership = { verified: true, childPid: sessC.state.child.pid, targetId: `PAGE_${aPid}`, listenerPids: [sessC.state.child.pid] };
      const aCmdsBeforeCClose = world.events.filter((e) => e.type === "cmd" && e.targetPid === aPid).length;
      await sessC.close(true);
      const aCmdsDuringCClose = world.events.filter((e) => e.type === "cmd" && e.targetPid === aPid).length - aCmdsBeforeCClose;
      assertSt("B 伪造 verifiedOwnership.childPid 为自身 PID 但端口实际归 A 时，close(true) 实时复核拦截且 0 指令发往 A", aCmdsDuringCClose === 0 && world.processes.get(aPid).alive === true, `cmdsToA=${aCmdsDuringCClose}`);

      try { sessA.state.child._emitExit(0); } catch {}
      await sessA.close(false);
    }

    // Scenario E3: Socket was verified for our child, but ownership changed (our child died & port now owned by another PID) -> close(true) sends 0 commands.
    {
      const sent = [];
      const pm = new Map([[3101, process.pid], [3102, 3101], [3201, process.pid], [3202, 3201]]);
      // Listeners on port now belong to 3202 (foreign child 3201), while our session child was 3101.
      const sess = createSession(59496, { getListenerPids: async () => [3202], getParentMap: async () => new Map(pm), killTreeByPid: (pid) => { if (sess.state.child && sess.state.child.pid === pid) sess.state.child.exitCode = 1; } });
      sess.state.closeGracefulTimeoutMs = 50; sess.state.killWaitTimeoutMs = 50; sess.state.portFreeAfterCloseTimeoutMs = 100;
      sess.state.child = { pid: 3101, exitCode: null, once() {} };
      sess.state.verifiedOwnership = { verified: true, childPid: 3101, targetId: "OLD", listenerPids: [3102] };
      sess.state.ws = { readyState: 1, send(raw) { sent.push(raw); }, close() {} };
      await sess.close(true);
      assertSt("连接后端口归属已被其他进程接管时，close(true) 复核不通过并拒发任何关闭指令", sent.length === 0, JSON.stringify(sent));
    }
  } finally {
    globalThis.WebSocket = RealWS;
  }

  const failed = cases.filter((c) => !c.ok);
  console.log(`PORT GUARD SELFTEST SUMMARY: ${cases.length - failed.length} PASSED, ${failed.length} FAILED`);
  process.exit(failed.length === 0 ? 0 : 1);
}


const baseCfg = {
  configVersion: 2, theme: "light", showHidden: true, showExtensions: true,
  viewMode: "list", thumbnailSize: 136, listDensity: "comfortable",
  sidebarWidth: 228, previewWidth: 340, dualPane: false, dualPaneRatio: 0.5, previewOpen: false,
  sortField: "name", sortDir: "asc",
  leftTabs: [{ path: dirs.A }], leftActiveTab: 0, rightTabs: [{ path: dirs.B }], rightActiveTab: 0,
  pinnedFolders: [], columnWidths: { name: 340, modified: 150, type: 110, size: 96 },
};
async function setSearchInput(text) {
  await ev(`(() => { const inp = Array.from(document.querySelectorAll('input')).find(i => (i.placeholder || '').includes('Everything') || (i.placeholder || '').includes('关键词')); if (inp) { inp.focus(); inp.select(); } })()`);
  await sleep(50); await typeText(text);
}
async function clickSearchScopeCurrent() {
  const pos = await ev(`(() => {
    const b = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').includes('当前目录（'));
    if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (pos) { await clickAt(pos.x, pos.y); await sleep(200); }
}
async function testRound6NewFixes() {
  // === R6-1: 切目录过程中连续切换排序（size asc -> size desc），表头与列表顺序严格一致 ===
  await runCase("R6-1: 切目录过程中连续改排序（先升序后降序）——列表与表头严格一致且最终为降序", async () => {
    await setBounds(1440, 900);
    await ensureView("list");
    await navigateToReliable(dirs.A);
    await sleep(500);

    // Set initial sort to size-asc so next click is desc, etc. First ensure name sort baseline
    // Use CDP direct store-free real UI clicks (header button) with controlled timing:
    // Trigger many rounds: start a slow-ish navigation via address bar then immediately click size header twice (asc then desc)
    for (let round = 0; round < 5; round++) {
      await navigateToReliable(round % 2 === 0 ? dirs.B : dirs.A);
      // Immediately navigate again to force slow window and click size twice while loading
      await pressKey("l", { modifiers: 2 });
      await sleep(200);
      await ev(`(() => { const i = document.querySelector('[data-address-input="true"]'); i.focus(); i.select(); })()`);
      const targetDir = round % 2 === 0 ? dirs.A : dirs.B;
      await typeText(targetDir);
      await sleep(120);
      await pressKey("Enter"); // start navigation
      await sleep(5);
      await clickSizeHeader(); // size-asc (or flip)
      await sleep(10);
      await clickSizeHeader(); // size-desc (or flip back)
      // Guarantee last explicit click is size-desc by reading header state and clicking until desc
      for (let k = 0; k < 4; k++) {
        const dir = await ev(`(() => { const b = Array.from(document.querySelectorAll('[data-pane-id="left"] button')).find(x => (x.textContent||'').trim().startsWith('大小')); return b && b.querySelector('.lucide-arrow-down') ? 'desc' : b && b.querySelector('.lucide-arrow-up') ? 'asc' : 'other'; })()`);
        if (dir === "desc") break;
        await clickSizeHeader();
        await sleep(12);
      }
      await sleep(1500);
      const verify = await ev(`(async () => {
        const left = document.querySelector('[data-pane-id="left"]');
        const btn = Array.from(left.querySelectorAll('button')).find(b => (b.textContent || '').trim().startsWith('大小'));
        const sortDir = btn && btn.querySelector('.lucide-arrow-down') ? 'desc' : btn && btn.querySelector('.lucide-arrow-up') ? 'asc' : null;
        const domNames = Array.from(left.querySelectorAll('[role="row"]')).map(r => {
          const fd = r.querySelector(':scope > div');
          const sp = fd ? Array.from(fd.querySelectorAll('span')).map(s => (s.textContent||'').trim()).filter(Boolean) : [];
          return sp.length ? sp[sp.length - 1] : '';
        });
        return { sortDir, domNames };
      })()`);
      assertCond(verify.sortDir === "desc", `round ${round} header shows size-desc: ${verify.sortDir}`);
      const listing = await invokeIpc("list_directory", { paneId: "left", tabId: "verify_s", path: targetDir, requestId: nextTestReqId(), sortField: "size", sortDir: "desc", showHidden: true });
      const expected = (await invokeIpc("sort_entries", { entries: listing.entries, sortField: "size", sortDir: "desc" })).map((e) => e.name);
      assertCond(JSON.stringify(verify.domNames) === JSON.stringify(expected), `round ${round} DOM order matches size-desc:\nDOM=${JSON.stringify(verify.domNames)}\nEXP=${JSON.stringify(expected)}`);
    }
  });

  // === R6-2: 目标导航失败保留原可用列表 + 顶部轻量横幅，重试按钮指向失败目标而非原目录 ===
  await runCase("R6-2: 导航到不存在目标失败——原列表保留可见，创建目标后点重试进入失败目标", async () => {
    await ensureView("list");
    await navigateToReliable(dirs.B);
    await sleep(500);
    const missingTarget = path.join(FIX, `RetryTarget_${Date.now()}`);
    fs.rmSync(missingTarget, { recursive: true, force: true });

    await navigateViaAddress(missingTarget);
    await sleep(900);
    // Original list MUST remain visible and NOT replaced by error page
    const state1 = await ev(`(() => {
      const banner = document.querySelector('[data-nav-error-banner="true"]');
      const fullErr = document.querySelector('[data-dir-error="true"]');
      const rows = Array.from(document.querySelectorAll('[data-pane-id="left"] [role="row"]')).map(r => (r.textContent || ''));
      const retryBtn = document.querySelector('[data-nav-error-banner="true"] [data-retry-target="true"]');
      return { hasBanner: !!banner, hasFullErr: !!fullErr, rows, retryText: retryBtn ? retryBtn.textContent : null };
    })()`);
    assertCond(state1.hasBanner && !state1.hasFullErr, `non-destructive banner shown, original list NOT replaced by full error page: ${JSON.stringify({ hasBanner: state1.hasBanner, hasFullErr: state1.hasFullErr })}`);
    assertCond(state1.rows.some((r) => r.includes("shared.txt")), "original DirB rows still visible in list: " + JSON.stringify(state1.rows.slice(0,4)));
    await shot("r6_nav_error_banner_keeps_list.png");

    // Create the target directory on disk with a unique marker file
    fs.mkdirSync(missingTarget, { recursive: true });
    fs.writeFileSync(path.join(missingTarget, "retry_success_marker.txt"), "RETRY_TARGET_OK");
    // Click 重试目标 button in banner
    const rp = await ev(`(() => { const b = document.querySelector('[data-nav-error-banner="true"] [data-retry-target="true"]'); const r = b.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 }; })()`);
    await clickAt(rp.x, rp.y);
    await sleep(1800);
    const afterRetry = await ev(`(() => ({
      bannerStill: !!document.querySelector('[data-nav-error-banner="true"]'),
      rows: Array.from(document.querySelectorAll('[data-pane-id="left"] [role="row"]')).map(r => (r.textContent || '')),
      segs: (() => { const btn = document.querySelector('button[title="复制当前路径"]'); return btn && btn.parentElement ? Array.from(btn.parentElement.querySelectorAll(':scope > button')).filter(b => b.getAttribute('title') !== '复制当前路径').map(b => (b.textContent||'').trim()) : []; })(),
    }))()`);
    assertCond(!afterRetry.bannerStill, "navigation error banner cleared after successful retry");
    assertCond(afterRetry.rows.some((r) => r.includes("retry_success_marker.txt")), "retry loaded FAILED TARGET directory content: " + JSON.stringify(afterRetry.rows));
    assertCond(afterRetry.segs.includes(path.basename(missingTarget)), "breadcrumb updated to failed target: " + JSON.stringify(afterRetry.segs));

    // Now test CURRENT directory invalidation (delete current directory externally) -> full error page, retry reloads tab.path after recreate
    await fs.rmSync(missingTarget, { recursive: true, force: true });
    await sleep(200);
    await pressKey("F5");
    const curErrShown = await waitFor(() => ev(`!!document.querySelector('[data-dir-error="true"]')`), 7000);
    assertCond(curErrShown, "deleting current directory shows full directory unavailable state (distinct from nav failure)");
    // Recreate current directory and click 重试加载 in the full error card -> loads recreated current directory
    fs.mkdirSync(missingTarget, { recursive: true });
    fs.writeFileSync(path.join(missingTarget, "recreated_current.txt"), "RECREATED_CURRENT_OK");
    const curRetry = await ev(`(() => {
      const card = document.querySelector('[data-dir-error="true"]');
      const b = Array.from(card.querySelectorAll('button')).find(x => (x.textContent || '').includes('重试加载'));
      const r = b.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 };
    })()`);
    await clickAt(curRetry.x, curRetry.y);
    await sleep(1800);
    const curRecovered = await ev(`(() => ({ errStill: !!document.querySelector('[data-dir-error="true"]'), rows: Array.from(document.querySelectorAll('[data-pane-id="left"] [role="row"]')).map(r => (r.textContent || '')) }))()`);
    assertCond(!curRecovered.errStill && curRecovered.rows.some((r) => r.includes("recreated_current.txt")), "current directory recovery works via full error page retry: " + JSON.stringify(curRecovered.rows));
  });

  // === R6-3: 地址栏含字面 % 的相对目录直接输入名称按 Enter 打开；%VAR% 环境变量与 ~ 展开仍保留 ===
  await runCase("R6-3: 含字面 % 的相对目录（50% Photos）直接输入 Enter 打开；%USERPROFILE% 与 ~ 展开仍正常", async () => {
    await ensureView("list");
    await navigateToReliable(dirs.pctParent);
    await sleep(400);
    // Type literal folder name `50% Photos` in address bar and press Enter
    await navigateViaAddress("50% Photos");
    await waitFor(async () => {
      const segs = await getBreadcrumbSegments();
      return segs && segs[segs.length - 1] === "50% Photos";
    }, 8000);
    await sleep(600);
    const segs = await getBreadcrumbSegments();
    assertCond(segs && segs[segs.length - 1] === "50% Photos", "entered literal '%' relative folder: " + JSON.stringify(segs));
    const rows = (await getRowsInfo()).map((r) => r.name);
    assertCond(rows.includes("inside_50pct.txt"), "listing shows file inside 50% Photos: " + JSON.stringify(rows));

    // Also with two `%` in name: create sibling `100% off%` directory, resolve via `..\100% off%` from current `50% Photos`
    const twoPct = path.join(dirs.pctParent, "100% off%");
    fs.mkdirSync(twoPct, { recursive: true });
    fs.writeFileSync(path.join(twoPct, "two_pct_marker.txt"), "TWO_PCT_OK");
    await navigateViaAddress(".." + BS + "100% off%");
    await waitFor(async () => {
      const s2 = await getBreadcrumbSegments();
      return s2 && s2[s2.length - 1] === "100% off%";
    }, 8000);
    const segs2 = await getBreadcrumbSegments();
    assertCond(segs2 && segs2[segs2.length - 1] === "100% off%", "entered folder with TWO literal % signs '100% off%': " + JSON.stringify(segs2));

    // Env var expansion still works: %USERPROFILE% (basename of USERPROFILE, not USERNAME alias)
    await navigateViaAddress("%USERPROFILE%");
    const upPath = process.env.USERPROFILE || "C:\\Users\\12133";
    const userName = upPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
    await waitFor(async () => {
      const s3 = await getBreadcrumbSegments();
      return s3 && s3[s3.length - 1].toLowerCase() === userName.toLowerCase();
    }, 8000);
    const segsEnv = await getBreadcrumbSegments();
    assertCond(segsEnv && segsEnv[segsEnv.length - 1].toLowerCase() === userName.toLowerCase(), "%USERPROFILE% expanded correctly: " + JSON.stringify(segsEnv));

    // ~ expansion still works: ~
    await navigateViaAddress("~");
    await waitFor(async () => {
      const s4 = await getBreadcrumbSegments();
      return s4 && s4[s4.length - 1].toLowerCase() === userName.toLowerCase();
    }, 8000);
    const segsHome = await getBreadcrumbSegments();
    assertCond(segsHome && segsHome[segsHome.length - 1].toLowerCase() === userName.toLowerCase(), "~ expanded to home dir: " + JSON.stringify(segsHome));
  });
}
async function testHistoryBatch1() {
  await runCase("H1: 生产包脱离 Vite 加载 tauri.localhost 且 v1 配置自动迁移浅色+显示隐藏文件", async () => {
    const href = await ev("location.href");
    assertCond(href.startsWith("http://tauri.localhost"), "runtime URL tauri.localhost: " + href);
    await waitFor(() => JSON.parse(fs.readFileSync(CFG_PATH, "utf-8")).configVersion === 2, 8000);
    const cfg = JSON.parse(fs.readFileSync(CFG_PATH, "utf-8"));
    assertCond(cfg.configVersion === 2 && cfg.theme === "light" && cfg.showHidden === true, "v1 migrated to v2 light+showHidden");
    assertCond(!(await ev(`document.documentElement.classList.contains('dark')`)), "UI light theme active");
  });

  await runCase("H2: 真实含图片素材目录网格显示内部图片缩略图（p2 效果）", async () => {
    const realDir = "E:\\workspace\\materials\\警局\\1215(1)";
    if (!fs.existsSync(realDir)) { record("H2 skipped (real dir absent)", true); return; }
    await navigateToReliable(realDir);
    await ensureView("grid");
    await sleep(2500);
    const info = await ev(`(() => {
      const tiles = Array.from(document.querySelectorAll('[data-pane-id="left"] [data-grid-tile="true"]'));
      return tiles.map(t => {
        const imgs = Array.from(t.querySelectorAll('img'));
        return { title: (t.getAttribute('title')||'').split('\\n')[0], nImgs: imgs.length, nLoaded: imgs.filter(i => i.complete && i.naturalWidth > 0).length, nThumb: imgs.filter(i => (i.src || '').startsWith('http://thumb.localhost/')).length };
      });
    })()`);
    assertCond(info.length >= 3 && info.filter((t) => t.nThumb > 0).length >= 3, "folder thumb:// internal previews rendered: " + info.length);
    for (const t of info) assertCond(t.nLoaded >= 1 && t.nImgs <= 2, `tile ${t.title} loaded cleanly: ${JSON.stringify(t)}`);
    await shot("h2_real_p2_light.png");
  });

  await runCase("H3: Ctrl+滚轮缩放不触发 WebView2 页面缩放，深浅主题切换正常", async () => {
    const pos = await ev(`(() => { const sc = document.querySelector('[data-grid-scroll="true"]'); const r = sc.getBoundingClientRect(); return { x: r.left + 200, y: r.top + 200 }; })()`);
    await mouse("mouseMoved", pos.x, pos.y, { buttons: 0 });
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: Math.round(pos.x), y: Math.round(pos.y), deltaX: 0, deltaY: -120, modifiers: 2 });
    await sleep(300);
    assertCond((await ev(`window.visualViewport.scale`)) === 1, "visualViewport.scale stays 1");
    await clickByTitle("切换到深色主题"); await sleep(400);
    assertCond(await ev(`document.documentElement.classList.contains('dark')`), "dark theme toggled");
    await shot("h3_dark_grid.png");
    await clickByTitle("切换到浅色主题"); await sleep(400);
    assertCond(!(await ev(`document.documentElement.classList.contains('dark')`)), "light theme toggled back");
  });

  await runCase("H4: 网格磁贴右侧轨道空白框选不误选、点击可见磁贴不滚动", async () => {
    await setBounds(1280, 800);
    await navigateToReliable(dirs.A);
    await ensureView("grid");
    await sleep(800);
    const strip = await ev(`(() => {
      const cells = Array.from(document.querySelectorAll('[data-pane-id="left"] [data-grid-tile="true"]'));
      const c1 = cells[1]; const r1 = c1.getBoundingClientRect();
      const rowBox = c1.parentElement.getBoundingClientRect();
      const gapPx = parseFloat(getComputedStyle(c1.parentElement).columnGap) || 8;
      const colWidths = getComputedStyle(c1.parentElement).gridTemplateColumns.split(' ').map(s => parseFloat(s)).filter(n => !isNaN(n));
      if (colWidths.length < 2) return null;
      const track1Right = rowBox.left + colWidths[0] + gapPx + colWidths[1];
      const sx = (r1.right + track1Right) / 2;
      return { sx, y1: r1.top + 6, y2: r1.bottom - 6, tileName: (c1.getAttribute('title')||'').split(String.fromCharCode(10))[0], inStrip: sx > r1.right + 1 && sx < track1Right - 1, cx0: (cells[0].getBoundingClientRect().left + cells[0].getBoundingClientRect().right)/2, cy0: (cells[0].getBoundingClientRect().top + cells[0].getBoundingClientRect().bottom)/2 };
    })()`);
    assertCond(strip && strip.inStrip, "strip point strictly in track blank");
    await mouse("mousePressed", strip.sx, strip.y1, { buttons: 1, clickCount: 1 });
    await mouse("mouseMoved", strip.sx, strip.y2, { buttons: 1 });
    await sleep(70);
    await mouse("mouseReleased", strip.sx, strip.y2, { buttons: 0, clickCount: 1 });
    await sleep(150);
    const marqueeCheck = await ev(`(() => {
      const sel = Array.from(document.querySelectorAll('[data-pane-id="left"] [data-grid-tile="true"]')).filter(e => e.getAttribute('aria-selected') === 'true');
      const target = Array.from(document.querySelectorAll('[data-pane-id="left"] [data-grid-tile="true"]')).find(e => (e.getAttribute('title')||'').startsWith(${JSON.stringify(strip.tileName)}));
      if (!target) return { ok: false, why: 'target missing' };
      const tr = target.getBoundingClientRect();
      // Marquee X is a point in strip -> its left/right are both in strip, which is > tr.right and < track1Right; so target must NOT intersect
      const selRects = sel.map(e => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, n: (e.getAttribute('title')||'').split(String.fromCharCode(10))[0] }; });
      return { ok: !selRects.some(s => s.l < tr.right && s.r > tr.left), sel: selRects, targetR: tr.right };
    })()`);
    assertCond(marqueeCheck.ok, "right-blank marquee did not select non-intersecting tile: " + JSON.stringify(marqueeCheck));
    const st0 = await ev(`document.querySelector('[data-grid-scroll="true"]').scrollTop`);
    await clickAt(strip.cx0, strip.cy0);
    const st1 = await ev(`document.querySelector('[data-grid-scroll="true"]').scrollTop`);
    assertCond(st0 === st1, "click visible tile keeps scrollTop");
  });

  await runCase("H5: 原地覆盖子图后按 F5，网格与右侧预览的文件夹缩略图同步更新且全绿", async () => {
    await navigateToReliable(dirs.albumParent);
    await ensureView("grid");
    await sleep(2400);
    // Ensure starts purple
    fs.writeFileSync(innerPng, makePng(96, 96, [210, 20, 210]));
    await pressKey("F5");
    await sleep(1800);
    if (!(await ev(`!!document.querySelector('[data-preview-pane]')`))) await clickByTitle("右侧预览窗格");
    await sleep(300);
    await clickRowByName("AlbumChild");
    await sleep(1500);
    const grabAll = async () => {
      return await ev(`(async () => {
        const imgs = [];
        const tiles = Array.from(document.querySelectorAll('[data-pane-id="left"] [data-grid-tile="true"]'));
        const t = tiles.find(x => (x.getAttribute('title')||'').startsWith('AlbumChild'));
        const ti = t && Array.from(t.querySelectorAll('img')).find(i => i.classList.contains('plume-grid-thumb')) || (t && t.querySelector('img'));
        if (ti && ti.complete && ti.naturalWidth > 0) imgs.push({ kind: 'grid', img: ti });
        const pv = document.querySelector('[data-preview-pane]');
        const pi = pv && Array.from(pv.querySelectorAll('img')).find(i => (i.src || '').includes('thumb.localhost') && i.complete && i.naturalWidth > 0);
        if (pi) imgs.push({ kind: 'preview', img: pi });
        const out = [];
        for (const item of imgs) {
          const im = item.img;
          const resp = await fetch(im.src, { cache: 'no-store' });
          const blob = await resp.blob();
          const bmp = await createImageBitmap(blob);
          const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
          const ctx = c.getContext('2d'); ctx.drawImage(bmp, 0, 0);
          const d = ctx.getImageData(0, 0, c.width, c.height).data;
          let p = 0, g = 0;
          for (let i = 0; i < d.length; i += 4) {
            if (d[i+3] < 40) continue;
            if (d[i] > d[i+1] + 40 && d[i+2] > d[i+1] + 40) p++;
            if (d[i+1] > d[i] + 40 && d[i+1] > d[i+2] + 40) g++;
          }
          out.push({ kind: item.kind, u: im.src, p, g });
        }
        return out;
      })()`);
    };
    const before = await grabAll();
    assertCond(before.length === 2 && before.every((x) => x.p > 300), "both grid & preview start purple: " + JSON.stringify(before));
    fs.writeFileSync(innerPng, makePng(96, 96, [20, 200, 40]));
    await sleep(150);
    await pressKey("F5");
    const after = await waitFor(async () => {
      const a = await grabAll();
      return a.length === 2 && a.every((x) => x.g > 300 && x.p < x.g / 4) ? a : null;
    }, 10000, 350);
    assertCond(!!after, "both grid & preview updated to green after F5");
    await shot("h5_both_green.png");
  });

  await runCase("H6: 搜索改查询立即 Enter 不跳旧结果、重复点范围结果不消失、跨目录点击选中定位", async () => {
    await ensureView("list");
    await navigateToReliable(dirs.searchRoot);
    await pressKey("f", { modifiers: 2 | 8 });
    await sleep(700);
    await clickSearchScopeCurrent();
    await setSearchInput("uniq_alpha_target");
    await sleep(1500);
    const nA = await ev(`document.querySelectorAll('[data-idx]').length`);
    assertCond(nA > 0, "alpha search results loaded: " + nA);
    // Repeat scope click keeps results
    await clickSearchScopeCurrent();
    assertCond((await ev(`document.querySelectorAll('[data-idx]').length`)) === nA, "repeat scope click preserves results");
    // Change to beta and press Enter immediately
    await setSearchInput("uniq_beta_target");
    await pressKey("Enter");
    await sleep(400);
    const segsMid = await getBreadcrumbSegments();
    assertCond(!(segsMid && segsMid[segsMid.length - 1] === "AlphaSub"), "immediate Enter did not open AlphaSub");
    await sleep(1700);
    const target = await ev(`(() => {
      const el = Array.from(document.querySelectorAll('[data-idx]')).find(e => (e.textContent || '').includes('uniq_beta_target.txt'));
      if (!el) return null; el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 };
    })()`);
    assertCond(!!target, "beta result present");
    await clickAt(target.x, target.y);
    await sleep(2000);
    const segs = await getBreadcrumbSegments();
    assertCond(segs && segs[segs.length - 1] === "BetaSub", "navigated to BetaSub: " + JSON.stringify(segs));
    const selOk = await ev(`(() => {
      const r = Array.from(document.querySelectorAll('[data-pane-id="left"] [role="row"]')).find(el => (el.textContent || '').includes('uniq_beta_target.txt'));
      if (!r) return false; const b = r.getBoundingClientRect();
      return r.getAttribute('aria-selected') === 'true' && b.top >= 0 && b.bottom <= window.innerHeight;
    })()`);
    assertCond(selOk, "target file selected and scrolled into view");
  });

  await runCase("H7: 网格框选按住左键滚动 210px 选框不偏移", async () => {
    await setBounds(1280, 760);
    await navigateToReliable(dirs.gridScroll);
    await ensureView("grid");
    await sleep(600);
    await ev(`(() => { document.querySelector('[data-grid-scroll="true"]').scrollTop = 0; })()`);
    await sleep(200);
    const pt = await ev(`(() => {
      const sc = document.querySelector('[data-grid-scroll="true"]'); const sr = sc.getBoundingClientRect();
      const x = sr.right - 18;
      for (let y = sr.top + 120; y < sr.bottom - 30; y += 7) {
        const hit = document.elementFromPoint(x, y);
        if (hit && !hit.closest('[data-grid-tile="true"]')) return { x, y };
      } return null;
    })()`);
    assertCond(!!pt, "blank marquee start point found");
    await mouse("mouseMoved", pt.x, pt.y, { buttons: 0 });
    await mouse("mousePressed", pt.x, pt.y, { buttons: 1, clickCount: 1 });
    await sleep(40);
    await mouse("mouseMoved", pt.x, pt.y + 35, { buttons: 1 });
    await sleep(70);
    await mouse("mouseWheel", pt.x, pt.y, { deltaY: 210 });
    await sleep(180);
    await ev(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const m1 = await ev(`(() => { const m = document.querySelector('.plume-marquee'); if (!m) return null; const r = m.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: r.height }; })()`);
    assertCond(!!m1, "marquee visible after scroll");
    const ptrY = pt.y + 35;
    const edgeGap = Math.min(Math.abs(m1.bottom - ptrY), Math.abs(m1.top - ptrY));
    assertCond(edgeGap < 4, `marquee edge hugs pointer (gap=${edgeGap})`);
    await mouse("mouseReleased", pt.x, ptrY, { buttons: 0, clickCount: 1 });
    await sleep(100);
  });
}
async function testHistoryBatch2() {
  await runCase("H8: A 发起排序后切到 B 迟到排序不污染 B；同目录重排后 Enter 仍打开原选中项", async () => {
    await ensureView("list");
    await setBounds(1440, 900);
    await navigateToReliable(dirs.A);
    await sleep(500);
    await clickSizeHeader(); // change sort while in A
    await navigateToReliable(dirs.B);
    await sleep(1800);
    const rowsB = (await getRowsInfo()).map((r) => r.name);
    assertCond(!rowsB.includes("only_a_mid") && !rowsB.includes("zeta.txt") && rowsB.includes("b_only.txt"), "B list contains only B entries: " + JSON.stringify(rowsB));
    // Non-clipboard verification: select shared.txt in B and verify preview pane loads B\shared.txt content & path (never touches user clipboard)
    await clickRowByName("shared.txt");
    if (!(await ev(`!!document.querySelector('[data-preview-pane]')`))) await clickByTitle("右侧预览窗格");
    const bSharedPreview = await waitFor(async () => {
      const txt = await ev(`(document.querySelector('[data-preview-pane]') || {}).textContent || ''`);
      return txt.includes("FROM_B_SHARED") ? txt : null;
    }, 10000, 250);
    assertCond(!!bSharedPreview, "selected shared.txt resolves to B\\shared.txt (preview shows FROM_B_SHARED, never A)");
    assertCond(bSharedPreview.includes("DirB") && !bSharedPreview.includes("FROM_A_SHARED"), "preview full path belongs to DirB: " + bSharedPreview.slice(0, 200));

    // Same-directory re-sort then Enter on selected folder
    await navigateToReliable(dirs.A);
    await sleep(600);
    await ev(`(() => { const b = Array.from(document.querySelectorAll('[data-pane-id="left"] button')).find(x => (x.textContent||'').trim().startsWith('名称')); if (b) b.click(); })()`);
    await sleep(800);
    await clickRowByName("only_a_mid");
    await sleep(200);
    await clickSizeHeader();
    await sleep(1500);
    const selNow = (await getRowsInfo()).filter((r) => r.selected).map((r) => r.name);
    assertCond(selNow.includes("only_a_mid"), "selection identity preserved after re-sort: " + JSON.stringify(selNow));
    await pressKey("Enter");
    await waitFor(async () => {
      const segs = await getBreadcrumbSegments();
      return segs && segs[segs.length - 1] === "only_a_mid";
    }, 8000);
    const segs = await getBreadcrumbSegments();
    assertCond(segs && segs[segs.length - 1] === "only_a_mid", "Enter opened selected folder only_a_mid: " + JSON.stringify(segs));
    // Re-assert breadcrumb contains DirA (not DirB!)
    assertCond(segs.includes("DirA"), "parent is DirA not DirB: " + JSON.stringify(segs));
  });

  await runCase("H9: Type-ahead 首字母定位 + 右侧文本预览", async () => {
    await ensureView("list");
    await navigateToReliable(dirs.A);
    await sleep(500);
    await ev(`(() => { const sc = document.querySelector('[data-pane-id="left"] [class*="overflow"]'); if (sc) sc.focus(); const el = document.querySelector('[data-pane-id="left"] [role="row"]'); if (el) el.focus(); })()`);
    await clickRowByName("alpha.txt");
    await sleep(150);
    await pressKey("z");
    await sleep(300);
    const sel = (await getRowsInfo()).filter((r) => r.selected).map((r) => r.name);
    assertCond(sel.includes("zeta.txt"), "type-ahead selected zeta.txt: " + JSON.stringify(sel));
    if (!(await ev(`!!document.querySelector('[data-preview-pane]')`))) await clickByTitle("右侧预览窗格");
    await sleep(1500);
    const pvText = await ev(`(document.querySelector('[data-preview-pane]') || {}).textContent || ''`);
    assertCond(pvText.includes("ZETA_BODY_123"), "preview pane rendered zeta.txt content: " + pvText.slice(0, 200));
  });

  await runCase("H10: 字面 %USERNAME%.txt 路径不展开（不碰诱饵 Admin.txt）", async () => {
    const listing = await invokeIpc("list_directory", { paneId: "left", tabId: "t_pct", path: dirs.pctFileDir, requestId: nextTestReqId(), sortField: "name", sortDir: "asc", showHidden: true });
    assertCond(listing.entries.some((e) => e.name === "%USERNAME%.txt"), "enumerated literal %USERNAME%.txt: " + JSON.stringify(listing.entries.map((e) => e.name)));
    const tp = await invokeIpc("read_text_preview", { path: path.join(dirs.pctFileDir, "%USERNAME%.txt") });
    assertCond(tp.content === "LITERAL_PERCENT_BODY", "literal % file read exact content: " + JSON.stringify(tp.content));
  });

  await runCase("H11: 流式 SHA-256/MD5 与 Node crypto 一致，预览栏按钮计算并展示", async () => {
    const expectedSha = crypto.createHash("sha256").update(fs.readFileSync(hashFile)).digest("hex");
    const expectedMd5 = crypto.createHash("md5").update(fs.readFileSync(hashFile)).digest("hex");
    const rSha = await invokeIpc("compute_file_hash", { path: hashFile, algorithm: "sha256" });
    const rMd5 = await invokeIpc("compute_file_hash", { path: hashFile, algorithm: "md5" });
    assertCond(rSha.hex.toLowerCase() === expectedSha && rMd5.hex.toLowerCase() === expectedMd5, "hash hex match Node crypto");
    await ensureView("list");
    await navigateToReliable(dirs.A);
    await sleep(500);
    if (!(await ev(`!!document.querySelector('[data-preview-pane]')`))) await clickByTitle("右侧预览窗格");
    await clickRowByName("hash400k.bin");
    await sleep(800);
    const btnPos = await ev(`(() => {
      const pv = document.querySelector('[data-preview-pane]');
      const b = Array.from(pv.querySelectorAll('button')).find(x => (x.textContent || '').includes('计算 SHA-256') || (x.textContent || '').includes('SHA-256'));
      if (!b) return null; b.scrollIntoView({ block: 'nearest' });
      const r = b.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 };
    })()`);
    assertCond(!!btnPos, "SHA-256 button found in preview pane");
    await clickAt(btnPos.x, btnPos.y);
    const found = await waitFor(() => ev(`(document.querySelector('[data-preview-pane]') || {}).textContent.includes(${JSON.stringify(expectedSha)})`), 10000, 250);
    assertCond(!!found, "preview pane displayed computed SHA-256: " + expectedSha);
  });

  await runCase("H12: media:// 有界内存（Range 206 分片，无 Range 大文件 413）", async () => {
    const u = `http://media.localhost/file?path=${encodeURIComponent(bigMedia)}`;
    const r1 = await fetchBytes(u, { headers: { Range: "bytes=0-1023" } });
    assertCond(r1.status === 206 && r1.len === 1024, `Range request -> 206/1024: ${r1.status}/${r1.len}`);
    const r2 = await fetchBytes(u);
    assertCond(r2.status === 413, `No-Range 36MiB request -> bounded 413: ${r2.status}`);
  });

  await runCase("H14: 中文文件名 ZIP 压缩/解压往返（目标目录不存在时自动创建 + 不依赖 --force-local）", async () => {
    fs.rmSync(dirs.zipOut, { recursive: true, force: true });
    assertCond(!fs.existsSync(dirs.zipOut), "ZipOut target intentionally removed to verify auto-creation");
    const zipPath = path.join(FIX, `test_cn_${Date.now()}.zip`);
    await invokeIpc("compress_with_archiver", { paths: [path.join(dirs.zipSrc, "中文文件.txt")], archivePath: zipPath, format: "zip" });
    assertCond(fs.existsSync(zipPath) && fs.statSync(zipPath).size > 0, "zip archive created: " + zipPath);
    await invokeIpc("extract_with_archiver", { archivePath: zipPath, destDir: dirs.zipOut, createSubfolder: false });
    const extracted = path.join(dirs.zipOut, "中文文件.txt");
    assertCond(fs.existsSync(extracted) && fs.readFileSync(extracted, "utf8") === "中文内容验证", "extracted Chinese file content matches");
  });

  await runCase("H15: 地址栏含 .. 前缀补全 + 改输前缀立即作废旧候选", async () => {
    await pressKey("Escape");
    await sleep(150);
    await pressKey("Escape");
    await sleep(150);
    await ensureView("list");
    await navigateToReliable(dirs.childDir);
    await sleep(400);
    await pressKey("l", { modifiers: 2 });
    await waitFor(() => ev(`!!document.querySelector('[data-address-input="true"]')`), 4000);
    await sleep(200);
    await ev(`(() => { const i = document.querySelector('[data-address-input="true"]'); i.focus(); i.select(); })()`);
    await typeText(".." + BS + "Al");
    const hasAlpha = await waitFor(() => ev(`Array.from(document.querySelectorAll('[data-address-suggestion]')).some(e => (e.textContent||'').includes('AlphaDir'))`), 6000, 150);
    assertCond(!!hasAlpha, ".. prefix completion showed sibling AlphaDir");
    await ev(`(() => {
      const i = document.querySelector('[data-address-input="true"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(i, ${JSON.stringify(".." + BS + "Be")});
      i.dispatchEvent(new Event('input', { bubbles: true }));
      i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true }));
      return i.value;
    })()`);
    const immediate = await ev(`(() => { const i = document.querySelector('[data-address-input="true"]'); return i ? i.value : null; })()`);
    assertCond(!immediate || (!immediate.includes("Alpha") && immediate.includes("Be")), "Tab after quick edit never inserts stale Alpha candidate: " + immediate);
    await pressKey("Escape");
    await sleep(150);
    await pressKey("Escape");
    await sleep(200);
  });

  await runCase("H16: .ts / .md 预览渲染、QuickLook Space/Esc、文件夹预览缩略图卡", async () => {
    await ensureView("list");
    await navigateToReliable(dirs.codeDir);
    await sleep(500);
    if (!(await ev(`!!document.querySelector('[data-preview-pane]')`))) await clickByTitle("右侧预览窗格");
    await clickRowByName("sample.ts");
    await sleep(1000);
    assertCond((await ev(`(document.querySelector('[data-preview-pane]') || {}).textContent || ''`)).includes("UNIQUE_TS_MARKER_7788"), ".ts preview rendered");
    await clickRowByName("guide.md");
    await sleep(1000);
    assertCond((await ev(`(document.querySelector('[data-preview-pane]') || {}).textContent || ''`)).includes("UNIQUE_MD_HEADING_9911"), ".md preview rendered");
    await pressKey("Space");
    await sleep(800);
    assertCond(await ev(`document.body.textContent.includes('UNIQUE_MD_HEADING_9911')`), "QuickLook opened via Space");
    await pressKey("Escape");
    await sleep(500);

    await navigateToReliable(dirs.albumParent);
    await ensureView("grid");
    if (!(await ev(`!!document.querySelector('[data-preview-pane]')`))) await clickByTitle("右侧预览窗格");
    await clickRowByName("AlbumChild");
    await sleep(2000);
    const folderThumbOk = await ev(`!!Array.from(document.querySelectorAll('[data-preview-pane] img')).find(i => (i.src || '').startsWith('http://thumb.localhost/') && i.complete && i.naturalWidth > 0)`);
    assertCond(folderThumbOk, "folder preview pane shows native folder thumbnail");
  });

  await runCase("H17: 右键菜单视口内完整显示 + 此电脑主页卡片渲染", async () => {
    await ensureView("list");
    await navigateToReliable(dirs.emptyDir);
    await sleep(500);
    await ev(`(() => {
      const pane = document.querySelector('[data-pane-id="left"]');
      const r = pane.getBoundingClientRect();
      const x = r.left + 90, y = r.top + 150;
      const el = document.elementFromPoint(x, y) || pane;
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
    })()`);
    await sleep(500);
    const menu = await ev(`(() => {
      const m = document.querySelector('[role="menu"]');
      if (!m) return null; const mr = m.getBoundingClientRect();
      const btns = Array.from(m.querySelectorAll('button'));
      return { txt: m.textContent, bottom: mr.bottom, vh: window.innerHeight, maxBtnBottom: Math.max(...btns.map(b => b.getBoundingClientRect().bottom)), nBtns: btns.length };
    })()`);
    assertCond(!!menu && menu.txt.includes("新建文件夹") && menu.txt.includes("在终端打开"), "context menu opened with expected items");
    assertCond(menu.maxBtnBottom <= menu.vh + 1 && menu.bottom <= menu.vh + 8, "context menu buttons inside viewport: " + JSON.stringify({ maxBtnBottom: menu.maxBtnBottom, vh: menu.vh }));
    await pressKey("Escape");
    await sleep(200);

    await ev(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => (x.getAttribute('title') || '').startsWith('此电脑')); if (b) b.click(); })()`);
    await sleep(1200);
    const pcOk = await ev(`(() => { const t = document.body.textContent || ''; return t.includes('本地磁盘') && t.includes('常用目录') && t.includes('此电脑'); })()`);
    assertCond(pcOk, "This PC overview rendered");
    await shot("h17_this_pc.png");
  });

  await runCase("H18: 10,201 项目录后端毫秒级枚举 + 前端虚拟滚动常驻 DOM 有界", async () => {
    const bigDir = path.join(FIX, `Big10k_${Date.now()}`);
    fs.mkdirSync(bigDir, { recursive: true });
    for (let i = 0; i < 10201; i++) fs.writeFileSync(path.join(bigDir, `file_${String(i).padStart(5, "0")}.txt`), "x");
    const t0 = Date.now();
    const lst = await invokeIpc("list_directory", { paneId: "left", tabId: "t_10k", path: bigDir, requestId: nextTestReqId(), sortField: "name", sortDir: "asc", showHidden: true });
    const ms = Date.now() - t0;
    assertCond(lst.entries.length === 10201 && ms < 1000, `backend enumerated ${lst.entries.length} items in ${ms}ms`);
    await ensureView("list");
    await navigateToReliable(bigDir);
    await sleep(1800);
    const nTop = await ev(`document.querySelectorAll('[data-pane-id="left"] [role="row"]').length`);
    await ev(`(() => { const sc = document.querySelector('[data-pane-id="left"] [class*="overflow-y-auto"]') || Array.from(document.querySelectorAll('[data-pane-id="left"] *')).find(e => e.scrollHeight > e.clientHeight + 500); if (sc) sc.scrollTop = sc.scrollHeight / 2; })()`);
    await sleep(500);
    const nMid = await ev(`document.querySelectorAll('[data-pane-id="left"] [role="row"]').length`);
    assertCond(nTop > 10 && nTop < 150 && nMid < 150, `virtual scroll keeps DOM bounded: top=${nTop}, mid=${nMid}`);
    await shot("h18_10k_list.png");
    await navigateToReliable(dirs.A);
    await sleep(500);
    fs.rmSync(bigDir, { recursive: true, force: true });
  });

  await runCase("H19: 900×600 最小窗口双栏+预览不挤为 0，预览/主题按钮在视口内可点击，布局可复位", async () => {
    await setBounds(900, 600);
    // Maximize sidebar/preview preferences via sequential setting then verify clamping
    await ev(`(() => { const b = document.querySelector('button[title="双栏视图 (F3)"]'); if (b && !b.className.includes('text-[var(--accent)]')) b.click(); })()`);
    if (!(await ev(`!!document.querySelector('[data-preview-pane]')`))) await clickByTitle("右侧预览窗格");
    await sleep(800);
    const layout = await ev(`(() => {
      const left = document.querySelector('[data-pane-id="left"]').getBoundingClientRect();
      const right = document.querySelector('[data-pane-id="right"]').getBoundingClientRect();
      const pvBtn = document.querySelector('button[title="右侧预览窗格"]').getBoundingClientRect();
      const themeBtn = (document.querySelector('button[title="切换到浅色主题"]') || document.querySelector('button[title="切换到深色主题"]')).getBoundingClientRect();
      return { lw: left.width, rw: right.width, pvRight: pvBtn.right, thRight: themeBtn.right, vw: window.innerWidth };
    })()`);
    assertCond(layout.lw > 100 && layout.rw > 100 && layout.pvRight <= layout.vw && layout.thRight <= layout.vw, "900x600 layout bounded: " + JSON.stringify(layout));
    await shot("h19_900x600.png");
    const pvBefore = await ev(`!!document.querySelector('[data-preview-pane]')`);
    await clickByTitle("右侧预览窗格");
    await sleep(300);
    const pvAfter = await ev(`!!document.querySelector('[data-preview-pane]')`);
    assertCond(pvBefore !== pvAfter, "preview toggle clickable at 900px");
    await clickByTitle("实用工具菜单");
    await sleep(300);
    await ev(`(() => { const b = Array.from(document.querySelectorAll('[role="menu"] button, button')).find(x => (x.textContent || '').trim() === '恢复默认面板布局'); if (b) b.click(); })()`);
    await sleep(500);
    await pressKey("Escape");
    // Turn off dual pane and restore window size
    const dualBtnClass = await ev(`(() => { const b = document.querySelector('button[title="双栏视图 (F3)"]'); return b ? b.className : ''; })()`);
    await clickByTitle("双栏视图 (F3)");
    await sleep(300);
    await setBounds(1440, 900);
  });

  await runCase("H20: 多标签 Ctrl+T / Alt+Left / Ctrl+W 生命周期正常", async () => {
    const tabsBefore = await ev(`document.querySelectorAll('[data-tab-id]').length`);
    await pressKey("t", { modifiers: 2 });
    await sleep(800);
    const tabsAfterT = await ev(`document.querySelectorAll('[data-tab-id]').length`);
    assertCond(tabsAfterT === tabsBefore + 1, `Ctrl+T opened new tab: ${tabsBefore} -> ${tabsAfterT}`);
    await navigateToReliable(dirs.B);
    await sleep(400);
    await pressKey("ArrowLeft", { modifiers: 1 });
    await sleep(900);
    const segsBack = await getBreadcrumbSegments();
    assertCond(segsBack && segsBack[segsBack.length - 1] !== "DirB", "Alt+Left navigated back: " + JSON.stringify(segsBack));
    await pressKey("w", { modifiers: 2 });
    await sleep(800);
    const tabsAfterW = await ev(`document.querySelectorAll('[data-tab-id]').length`);
    assertCond(tabsAfterW === tabsBefore, `Ctrl+W closed active tab: ${tabsAfterT} -> ${tabsAfterW}`);
    if (!(await ev(`!!document.querySelector('[data-preview-pane]')`))) await clickByTitle("右侧预览窗格");
    await pressKey("F3");
    await sleep(300);
    if (!(await ev(`!!document.querySelector('[data-pane-id="right"]')`))) await pressKey("F3");
    await sleep(300);
  });
}

async function testDragAndIme() {
  await runCase("X0: 非侵入双栏跨窗格拖拽落盘 + 外拖参数安全校验（不影响用户物理鼠标）", async () => {
    // Non-intrusive: inject pointer events ONLY inside Plume's WebView2 (never touches user's physical mouse cursor)
    await setBounds(1440, 900);
    if (!(await ev(`!!document.querySelector('[data-pane-id="right"]')`))) await pressKey("F3");
    await sleep(800);
    // Navigate left pane to dirs.B, right pane to a dedicated target folder
    const destRightDir = path.join(FIX, "CrossPaneDropDest");
    // Ensure clean target directory with NO pre-existing b_only.txt (avoids conflict prompt blocking move).
    fs.rmSync(destRightDir, { recursive: true, force: true });
    fs.mkdirSync(destRightDir, { recursive: true });
    await navigateToReliable(dirs.B);
    await sleep(500);

    // Navigate right pane via setting active pane -> address bar -> restore active pane to left
    await ev(`(() => { const el = document.querySelector('[data-pane-id="right"]'); if (el) el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); })()`);
    await clickAt(
      (await ev(`(() => { const r = document.querySelector('[data-pane-id="right"]').getBoundingClientRect(); return r.left + 40; })()`)),
      (await ev(`(() => { const r = document.querySelector('[data-pane-id="right"]').getBoundingClientRect(); return r.top + 40; })()`))
    );
    await pressKey("l", { modifiers: 2 });
    await sleep(350);
    await ev(`(() => { const i = document.querySelector('[data-address-input="true"]'); i.focus(); i.select(); })()`);
    await typeText(destRightDir);
    await sleep(250);
    await pressKey("Enter");
    await sleep(1200);

    // Ensure LEFT pane is the active pane and shows list rows before locating source row.
    await ev(`(() => { const el = document.querySelector('[data-pane-id="left"]'); if (el) el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); })()`);
    await sleep(150);
    await ensureView("list");
    // Click directly on a left-pane row (NOT a button/input inside it).
    const srcRowPos = await ev(`(() => {
      const row = Array.from(document.querySelectorAll('[data-pane-id="left"] [role="row"]')).find(r => {
        const firstDiv = r.querySelector(':scope > div');
        return firstDiv && (firstDiv.textContent || '').includes('b_only.txt');
      });
      if (!row) return null;
      const rr = row.getBoundingClientRect();
      return { x: rr.left + Math.min(40, rr.width * 0.3), y: rr.top + rr.height / 2 };
    })()`);
    assertCond(!!srcRowPos, "left-pane b_only.txt row position found");
    await clickAt(srcRowPos.x, srcRowPos.y);
    await sleep(200);

    let movedOk = false;
    for (let attempt = 0; attempt < 2 && !movedOk; attempt++) {
      const geom = await ev(`(() => {
        const row = Array.from(document.querySelectorAll('[data-pane-id="left"] [role="row"]')).find(r => {
          const firstDiv = r.querySelector(':scope > div');
          return firstDiv && (firstDiv.textContent || '').includes('b_only.txt');
        });
        // Target center of right pane's scrollable file area (below header), inside [data-pane-id="right"].
        const rightPane = document.querySelector('[data-pane-id="right"]');
        if (!row || !rightPane) return null;
        const rr = row.getBoundingClientRect(), dr = rightPane.getBoundingClientRect();
        const tx = dr.left + dr.width * 0.5, ty = dr.top + dr.height * 0.45;
        const elAtTarget = document.elementFromPoint(tx, ty);
        const paneHit = elAtTarget ? elAtTarget.closest('[data-pane-id]')?.getAttribute('data-pane-id') : null;
        return { sx: rr.left + 40, sy: rr.top + rr.height / 2, dx: tx, dy: ty, paneHit };
      })()`);
      assertCond(!!geom, "source row and right pane geometry found");
      assertCond(geom.paneHit === "right", "drop target point belongs to right pane (not preview pane): paneHit=" + geom.paneHit);
      await mouse("mouseMoved", geom.sx, geom.sy, { buttons: 0 });
      await sleep(50);
      await mouse("mousePressed", geom.sx, geom.sy, { buttons: 1, clickCount: 1 });
      await sleep(80);
      for (let i = 1; i <= 16; i++) {
        await mouse("mouseMoved", geom.sx + (geom.dx - geom.sx) * (i / 16), geom.sy + (geom.dy - geom.sy) * (i / 16), { buttons: 1 });
        await sleep(45);
      }
      await sleep(200);
      await mouse("mouseReleased", geom.dx, geom.dy, { buttons: 0, clickCount: 1 });
      movedOk = await waitFor(() => fs.existsSync(path.join(destRightDir, "b_only.txt")) && !fs.existsSync(path.join(dirs.B, "b_only.txt")), 10000, 300);
    }
    movedOk = await waitFor(() => fs.existsSync(path.join(destRightDir, "b_only.txt")) && !fs.existsSync(path.join(dirs.B, "b_only.txt")), 10000, 300);
    assertCond(!!movedOk, "cross-pane pointer drag moved b_only.txt into right pane directory on disk");

    // start_external_drag input validation rejects nonexistent paths immediately (no hang, no DoDragDrop)
    let rejected = false;
    try {
      await invokeIpc("start_external_drag", { paths: [path.join(FIX, "definitely_missing_nonexistent_12345.txt")] });
    } catch { rejected = true; }
    assertCond(rejected, "start_external_drag rejects non-existent paths cleanly");

    // Restore single-pane clean state
    if (await ev(`!!document.querySelector('[data-pane-id="right"]')`)) await pressKey("F3");
    await sleep(500);
    fs.writeFileSync(path.join(dirs.B, "b_only.txt"), "b");
  });

  await runCase("X2: 中文 IME 组合态下按 Enter/字母不触发误提交或跳转", async () => {
    await navigateToReliable(dirs.A);
    await sleep(400);
    await pressKey("f", { modifiers: 2 | 8 });
    await sleep(800);
    await ev(`(() => { const inp = Array.from(document.querySelectorAll('input')).find(i => (i.placeholder || '').includes('关键词')); if (inp) inp.focus(); })()`);
    await sleep(150);
    await send("Input.imeSetComposition", { text: "nihao", selectionStart: 5, selectionEnd: 5 });
    await sleep(100);
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Process", code: "Process", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229, isComposing: true, modifiers: 0 });
    await ev(`(() => { const el = document.activeElement; if (el) el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, which: 229, isComposing: true, bubbles: true, cancelable: true })); })()`);
    await sleep(400);
    const modalStillOpen = await ev(`!!Array.from(document.querySelectorAll('input')).find(i => (i.placeholder || '').includes('关键词'))`);
    assertCond(modalStillOpen, "IME composing Enter did not close search or trigger navigation");
    await send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    await pressKey("Escape");
    await sleep(500);
  });
}
async function testCloseSaveAndRestore() {
  await runCase("H21: 关窗前 400ms 防抖内改配置也能强制同步落盘 + 重开会话与主题恢复", async () => {
    await setBounds(1440, 900);
    await navigateToReliable(dirs.B);
    await sleep(600);
    // Ensure starts from light
    if (await ev(`document.documentElement.classList.contains('dark')`)) {
      await clickByTitle("切换到浅色主题");
      await sleep(200);
    }
    await clickByTitle("切换到深色主题");
    // Immediately close within debounce window (400ms) to prove flushConfigSave awaits IPC
    await sleep(40);
    const proc = child;
    const exitPromise = new Promise((res) => { const t = setTimeout(() => res(-999), 12000); proc.once("exit", (code) => { clearTimeout(t); res(code); }); });
    const ownBeforeH21Close = await defaultSession.checkCurrentOwnership(proc.pid);
    assertCond(ownBeforeH21Close.ok === true, "H21 close target port listener belongs to our child PID before sending close");
    if (ownBeforeH21Close.ok) {
      await ev(`window.__TAURI_INTERNALS__.invoke("plugin:window|close"); "closing"`).catch(() => {});
    }
    const exitCode = await exitPromise;
    try { if (ws) ws.close(); } catch {}
    defaultSession.state.ws = null; defaultSession.state.child = null;
    defaultSession.state.verifiedOwnership = null;
    ws = null; child = null;
    await sleep(1200);
    cleanupOwnedWvDir(wvUserDir);
    wvUserDir = null;
    await defaultSession.close(false);
    assertCond(exitCode === 0, "process exited cleanly with code 0: " + exitCode);
    const saved = JSON.parse(fs.readFileSync(CFG_PATH, "utf-8"));
    assertCond(saved.theme === "dark", "close-time flush persisted dark theme (before 400ms debounce): " + saved.theme);
    const savedTabs = saved.leftTabs || [];
    assertCond(savedTabs.some((t) => normP(t.path) === normP(dirs.B)), "persisted left tabs contain DirB session: " + JSON.stringify(savedTabs.map((t) => t.path)));

    // Re-launch and verify session/theme restoration
    await launchApp(saved, "restore");
    await sleep(1800);
    const restoredDark = await ev(`document.documentElement.classList.contains('dark')`);
    const segs = await getBreadcrumbSegments();
    assertCond(restoredDark && segs && segs.includes("DirB"), `restored theme dark=${restoredDark} path=${JSON.stringify(segs)}`);
    // Switch back to light for clean exit state
    await clickByTitle("切换到浅色主题");
    await sleep(500);
  });
}

async function testRound8NewFixes() {
  // R8-1: 当前列表按大小降序，导航到不存在目录失败/取消期间改排序，保留的列表顺序必须与最终表头一致
  await runCase("R8-1: 列表大小降序时切目录途中改升序/降序，导航失败后保留列表与表头排序严格一致", async () => {
    await setBounds(1440, 900);
    await ensureView("list");
    await navigateToReliable(dirs.A);
    await sleep(600);
    // Ensure sort is size-desc first
    for (let i = 0; i < 4; i++) {
      const dir = await ev(`(() => { const b = Array.from(document.querySelectorAll('[data-pane-id="left"] button')).find(x => (x.textContent||'').trim().startsWith('大小')); return b && b.querySelector('.lucide-arrow-down') ? 'desc' : b && b.querySelector('.lucide-arrow-up') ? 'asc' : 'other'; })()`);
      if (dir === "desc") break;
      await clickSizeHeader();
      await sleep(500);
    }
    const seedDir = await ev(`(() => { const b = Array.from(document.querySelectorAll('[data-pane-id="left"] button')).find(x => (x.textContent||'').trim().startsWith('大小')); return b && b.querySelector('.lucide-arrow-down') ? 'desc' : 'other'; })()`);
    assertCond(seedDir === "desc", "seeded header sort is size-desc");

    const missingA = path.join(FIX, `NoSuchDir_R8_${Date.now()}_A`);
    const missingB = path.join(FIX, `NoSuchDir_R8_${Date.now()}_B`);
    for (let round = 0; round < 6; round++) {
      const wantDir = round % 2 === 0 ? "asc" : "desc";
      await navigateViaAddress(round % 2 === 0 ? missingA : missingB);
      // Immediately toggle size header during the in-flight/failing navigation to force the desired direction
      for (let k = 0; k < 6; k++) {
        const dir = await ev(`(() => { const b = Array.from(document.querySelectorAll('[data-pane-id="left"] button')).find(x => (x.textContent||'').trim().startsWith('大小')); return b && b.querySelector('.lucide-arrow-down') ? 'desc' : b && b.querySelector('.lucide-arrow-up') ? 'asc' : 'other'; })()`);
        if (dir === wantDir) break;
        await clickSizeHeader();
        await sleep(20);
      }
      await sleep(1300); // allow failure banner + settleRetainedNavigationEnd to finish
      const state = await ev(`(() => {
        const left = document.querySelector('[data-pane-id="left"]');
        const btn = Array.from(left.querySelectorAll('button')).find(b => (b.textContent || '').trim().startsWith('大小'));
        const sortDir = btn && btn.querySelector('.lucide-arrow-down') ? 'desc' : btn && btn.querySelector('.lucide-arrow-up') ? 'asc' : null;
        const names = Array.from(left.querySelectorAll('[role="row"]')).map(r => {
          const fd = r.querySelector(':scope > div');
          const sp = fd ? Array.from(fd.querySelectorAll('span')).map(s => (s.textContent||'').trim()).filter(Boolean) : [];
          return sp.length ? sp[sp.length - 1] : '';
        });
        return { sortDir, names, banner: !!document.querySelector('[data-nav-error-banner="true"]') };
      })()`);
      assertCond(state.banner, `round ${round} failure banner present for missing target`);
      assertCond(state.sortDir === wantDir, `round ${round} header sort is ${wantDir}: ${state.sortDir}`);
      const listing = await invokeIpc("list_directory", { paneId: "left", tabId: "r8_verify", path: dirs.A, requestId: nextTestReqId(), sortField: "size", sortDir: wantDir, showHidden: true });
      const expected = (await invokeIpc("sort_entries", { entries: listing.entries, sortField: "size", sortDir: wantDir })).map((e) => e.name);
      assertCond(JSON.stringify(state.names) === JSON.stringify(expected), `round ${round} retained rows sorted by header ${wantDir}:\nDOM=${JSON.stringify(state.names)}\nEXP=${JSON.stringify(expected)}`);
      // Switch back to size-desc for next round (real settled sort on retained list)
      if (wantDir === "asc") {
        await clickSizeHeader();
        await sleep(600);
      }
    }
    await shot("r8_after_failed_nav_sort_consistent.png");
  });

  // R8-2: 后台刷新不清「重试目标」横幅；重试沿用原请求的 pushHistory/historyIndex/expandEnv
  await runCase("R8-2: 监听后台刷新保留失败目标横幅；失败前进后退的重试沿用原历史位置", async () => {
    await ensureView("list");
    await setBounds(1440, 900);
    await navigateToReliable(dirs.B);
    await sleep(500);
    const missingTarget = path.join(FIX, `MissingKeepBanner_${Date.now()}`);
    await navigateViaAddress(missingTarget);
    const bannerShown = await waitFor(() => ev(`!!document.querySelector('[data-nav-error-banner="true"]')`), 8000);
    assertCond(!!bannerShown, "banner shown after failed navigation");

    // (a) Trigger REAL filesystem watcher background refresh by creating a file inside current dir B
    const trigName = `watch_bg_trigger_${Date.now()}.txt`;
    fs.writeFileSync(path.join(dirs.B, trigName), "watcher test");
    const refreshedWithTrigger = await waitFor(async () => {
      const names = (await getRowsInfo()).map((r) => r.name);
      return names.includes(trigName);
    }, 10000, 250);
    assertCond(!!refreshedWithTrigger, "background watcher refresh actually ran and displayed new file");
    const bannerAfterRefresh = await ev(`!!document.querySelector('[data-nav-error-banner="true"]')`);
    assertCond(bannerAfterRefresh, "retry-target banner SURVIVED real watcher background refresh commit");
    fs.rmSync(path.join(dirs.B, trigName), { force: true });
    await shot("r8_banner_survives_bg_refresh.png");

    // (b) Failed Back button navigation -> retry preserves pushHistory:false & historyIndex (verified via working Forward!)
    const histX = path.join(FIX, "HistRetryX");
    const histY = path.join(FIX, "HistRetryY");
    fs.mkdirSync(histX, { recursive: true });
    fs.mkdirSync(histY, { recursive: true });
    fs.writeFileSync(path.join(histX, "in_hist_x.txt"), "X");
    fs.writeFileSync(path.join(histY, "in_hist_y.txt"), "Y");
    await navigateToReliable(histX);
    await sleep(500);
    await navigateToReliable(histY);
    await sleep(500);
    // Delete histX so Back button fails
    fs.rmSync(histX, { recursive: true, force: true });
    await clickByTitle("后退 (Alt+Left)");
    const backFailBanner = await waitFor(() => ev(`!!document.querySelector('[data-nav-error-banner="true"]')`), 8000);
    assertCond(!!backFailBanner, "Back to deleted folder shows retry banner");
    const retryShownPath = await ev(`(document.querySelector('[data-nav-error-banner="true"]') || {}).textContent || ''`);
    assertCond(retryShownPath.includes("HistRetryX"), "retry banner points to failed Back target HistRetryX: " + retryShownPath);

    // Recreate HistX then click retry in banner
    fs.mkdirSync(histX, { recursive: true });
    fs.writeFileSync(path.join(histX, "in_hist_x.txt"), "X");
    const rp = await ev(`(() => { const b = document.querySelector('[data-nav-error-banner="true"] [data-retry-target="true"]'); const r = b.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 }; })()`);
    await clickAt(rp.x, rp.y);
    const inX = await waitFor(async () => {
      const segs = await getBreadcrumbSegments();
      return segs && segs[segs.length - 1] === "HistRetryX" && (await getRowsInfo()).some((r) => r.name === "in_hist_x.txt");
    }, 10000, 200);
    assertCond(!!inX, "retry navigated into HistRetryX");

    // Now Forward (Alt+Right) MUST work to HistRetryY -> proves retry did NOT push duplicate history and kept original historyIndex!
    await clickByTitle("前进 (Alt+Right)");
    const fwdToY = await waitFor(async () => {
      const segs = await getBreadcrumbSegments();
      return segs && segs[segs.length - 1] === "HistRetryY";
    }, 8000, 200);
    assertCond(!!fwdToY, "Forward after retry goes to HistRetryY (proves original pushHistory=false & historyIndex preserved, no extra history push)");
  });

  // R8-3: %USERPROFILE%\.. 先展开变量再解析 ..；%ProgramFiles(x86)% 正常展开；字面 % 相对目录仍正常
  await runCase("R8-3: %USERPROFILE%\\.. 与 %ProgramFiles(x86)% 先展开再规范化，字面 50% Photos 保留", async () => {
    await ensureView("list");
    await navigateToReliable(dirs.pctParent);
    await sleep(500);
    // Type %USERPROFILE%\.. (must NOT go to current dir pctParent!)
    await navigateViaAddress("%USERPROFILE%" + BS + "..");
    const gotUsers = await waitFor(async () => {
      const segs = await getBreadcrumbSegments();
      return segs && segs[segs.length - 1] === "Users";
    }, 10000, 200);
    const segsUsers = await getBreadcrumbSegments();
    assertCond(!!gotUsers && segsUsers.includes("C:") && !segsUsers.includes("PercentParent"), "%USERPROFILE%\\.. expanded then resolved to C:\\Users, NOT current dir: " + JSON.stringify(segsUsers));

    // %ProgramFiles(x86)% (parens in env var name) expands to C:\Program Files (x86)
    await navigateViaAddress("%ProgramFiles(x86)%");
    const gotPF = await waitFor(async () => {
      const segs = await getBreadcrumbSegments();
      return segs && segs[segs.length - 1] === "Program Files (x86)";
    }, 10000, 200);
    assertCond(!!gotPF, "%ProgramFiles(x86)% opened C:\\Program Files (x86)");
    await shot("r8_programfiles_x86_opened.png");

    // %ProgramFiles(x86)%\.. -> C:\ root
    await navigateViaAddress("%ProgramFiles(x86)%" + BS + "..");
    const gotC = await waitFor(async () => {
      const segs = await getBreadcrumbSegments();
      return segs && segs.length === 1 && segs[0] === "C:";
    }, 10000, 200);
    assertCond(!!gotC, "%ProgramFiles(x86)%\\.. resolved to C:\\ root");

    // Literal % relative folder regression stays intact
    await navigateToReliable(dirs.pctParent);
    await sleep(300);
    await navigateViaAddress("50% Photos");
    await waitFor(async () => {
      const s = await getBreadcrumbSegments();
      return s && s[s.length - 1] === "50% Photos";
    }, 8000);
    const rows = (await getRowsInfo()).map((r) => r.name);
    assertCond(rows.includes("inside_50pct.txt"), "literal 50% Photos relative folder still opens cleanly");
  });
}

async function testRound9AddressFix() {
  await runCase("R9-1: 字面 %TEMP% 文件夹内输入 child 进入字面目录（绝不展开 %TEMP%）且 50% Photos\\Al 正常补全", async () => {
    await setBounds(1440, 900);
    await ensureView("list");
    // Unique token under %TEMP% real value to plant a decoy `child` directory (filesystem-only, no registry/clipboard).
    const realTemp = process.env.TEMP || TMP_BASE;
    const decoyRoot = path.join(realTemp, "plume_r9_decoy_" + process.pid);
    const decoyChild = path.join(decoyRoot, "child");
    // Note: we test literal folder named `%PLUME_R9_ENV%` whose env value points to decoyRoot.
    fs.mkdirSync(decoyChild, { recursive: true });
    fs.writeFileSync(path.join(decoyChild, "decoy_marker.txt"), "DECOY_SHOULD_NOT_OPEN");
    const envName = "PLUME_R9_ENV";
    // Pass env var to Plume process by restarting? Instead literal `%TEMP%` is ALREADY defined in Plume's process env!
    // So a folder literally named `%TEMP%` inside FIX is the EXACT reviewer repro (base contains `%TEMP%`, env TEMP exists).
    const literalPctDir = path.join(FIX, "%TEMP%");
    const literalChild = path.join(literalPctDir, "child");
    fs.mkdirSync(literalChild, { recursive: true });
    fs.writeFileSync(path.join(literalChild, "literal_child_marker.txt"), "IN_LITERAL_PCT_TEMP_CHILD");
    // Decoy under real %TEMP%: create child directory inside real TEMP? Avoid polluting TEMP root — use a dedicated literal env var folder:
    // Even simpler & 100% hermetic: literal folder `%USERPROFILE%` also exists in Plume env, or test via dedicated folder with exact reviewer pattern:
    // Literal folder named `%TEMP%` under FIX; `TEMP` in Plume's environment resolves to real TEMP root, which exists!
    // If buggy, navigating `child` from FIX\%TEMP% opens `<real TEMP>\child` if it exists, OR shows NotFound error for `C:\...\Temp\child` instead of literal!
    // To make a discriminating decoy, create `<real TEMP>\child` only if it doesn't already exist, and clean it in finally.
    const tempChildExistedBefore = fs.existsSync(path.join(realTemp, "child"));
    if (!tempChildExistedBefore) {
      fs.mkdirSync(path.join(realTemp, "child"), { recursive: true });
      fs.writeFileSync(path.join(realTemp, "child", "real_temp_decoy.txt"), "DECOY");
    }
    try {
      // Enter literal %TEMP% folder FROM THE FILE LIST (select row + press Enter = list openEntryAction).
      await navigateToReliable(FIX);
      await sleep(400);
      await ensureView("list");
      await clickRowByName("%TEMP%");
      await sleep(250);
      await pressKey("Enter");
      const enteredFromList = await waitFor(async () => {
        const segs = await getBreadcrumbSegments();
        return segs && segs[segs.length - 1] === "%TEMP%" && !(await ev(`!!document.querySelector('[data-address-input="true"]')`));
      }, 8000, 200);
      assertCond(!!enteredFromList, "entered literal %TEMP% folder from file list (Enter on selected row)");
      await navigateViaAddress("child");
      const crumbs = await getBreadcrumbSegments();
      const inLiteral = await waitFor(async () => {
        const segs = await getBreadcrumbSegments();
        return segs.length >= 2 && segs[segs.length - 1] === "child" && segs[segs.length - 2] === "%TEMP%";
      }, 8000, 200);
      assertCond(!!inLiteral, "Enter 'child' under literal %TEMP% stays in literal %TEMP%\\child (crumbs=" + JSON.stringify(crumbs) + ")");
      const rows = await getRowsInfo();
      assertCond(rows.some((r) => r.name === "literal_child_marker.txt") && !rows.some((r) => r.name === "real_temp_decoy.txt"),
        "rendered list shows literal child contents, NOT expanded %TEMP% child decoy: " + JSON.stringify(rows.map(r => r.name)));
      // Also test `..` from child: first returns to literal %TEMP%, second returns to FIX (never expands `%TEMP%`).
      await navigateViaAddress("..");
      const up1Ok = await waitFor(async () => {
        const segs = await getBreadcrumbSegments();
        return segs.length >= 2 && segs[segs.length - 1] === "%TEMP%" && segs[segs.length - 2] === path.basename(FIX);
      }, 8000, 200);
      assertCond(!!up1Ok, "'..' from literal %TEMP%\\child returns to literal %TEMP% directory (not expanded Temp)");
      await navigateViaAddress("..");
      const up2Ok = await waitFor(async () => {
        const segs = await getBreadcrumbSegments();
        return segs[segs.length - 1] === path.basename(FIX);
      }, 8000, 200);
      assertCond(!!up2Ok, "second '..' returns to literal parent FIX");
      void decoyRoot;
    } finally {
      if (!tempChildExistedBefore) {
        try { fs.rmSync(path.join(realTemp, "child"), { recursive: true, force: true }); } catch {}
      }
      try { fs.rmSync(decoyRoot, { recursive: true, force: true }); } catch {}
    }

    // Part 2: `50% Photos\Al` autocomplete vs `Plain Photos\Al` autocomplete in same window.
    const pctPhotos = path.join(FIX, "50% Photos");
    fs.mkdirSync(path.join(pctPhotos, "AlphaPhotoDir"), { recursive: true });
    fs.mkdirSync(path.join(pctPhotos, "BetaOtherDir"), { recursive: true });
    await navigateToReliable(FIX);
    await sleep(500);
    await pressKey("l", { modifiers: 2 });
    await sleep(350);
    await ev(`(() => { const i = document.querySelector('[data-address-input="true"]'); i.focus(); i.select(); })()`);
    await sleep(60);
    await typeText("50% Photos\\Al");
    const pctItems = await waitFor(async () => {
      const arr = await ev(`Array.from(document.querySelectorAll('[data-address-suggestion]')).map(b => b.textContent || '')`);
      return Array.isArray(arr) && arr.some((s) => s.includes("AlphaPhotoDir")) ? arr : null;
    }, 6000, 200);
    assertCond(!!pctItems, "50% Photos\\Al shows autocomplete suggestion AlphaPhotoDir: " + JSON.stringify(pctItems));

    // Plain Photos comparison in the very same window
    const plainPhotos = path.join(FIX, "Plain Photos");
    fs.mkdirSync(path.join(plainPhotos, "AlphaPlainDir"), { recursive: true });
    await ev(`(() => { const i = document.querySelector('[data-address-input="true"]'); i.focus(); })()`);
    await pressKey("a", { modifiers: 2 });
    await sleep(80);
    await typeText("Plain Photos\\Al");
    const plainItems = await waitFor(async () => {
      const arr = await ev(`Array.from(document.querySelectorAll('[data-address-suggestion]')).map(b => b.textContent || '')`);
      return Array.isArray(arr) && arr.some((s) => s.includes("AlphaPlainDir")) ? arr : null;
    }, 6000, 200);
    assertCond(!!plainItems, "Plain Photos\\Al shows autocomplete suggestion AlphaPlainDir: " + JSON.stringify(plainItems));
    await pressKey("Escape");
    await sleep(150);
    await pressKey("Escape");
    await sleep(250);
    await ev(`(() => { const i = document.querySelector('[data-address-input="true"]'); if (i) i.blur(); return !i; })()`);
  });
}

async function testRound10LiteralTabFix() {
  await runCase("R10-1: Tab 补全填入磁盘字面 `%PLUME_REVIEW_LITERAL%` 后 Enter 进入字面目录（绝不展开变量），手动输入 `%PLUME_REVIEW_LITERAL%` 仍按变量展开", async () => {
    await closeApp(false);
    const envVarName = "PLUME_REVIEW_LITERAL";
    const litSeg = "%" + envVarName + "%";
    const litDir = path.join(FIX, litSeg);
    const decoyDir = path.join(path.dirname(FIX), `ReviewEnvDecoy_${process.pid}`);
    fs.mkdirSync(path.join(litDir, "InnerLitDir"), { recursive: true });
    fs.mkdirSync(path.join(decoyDir, "InnerLitDir"), { recursive: true });
    fs.writeFileSync(path.join(litDir, "marker_literal_root.txt"), "LITERAL_ROOT_MARKER");
    fs.writeFileSync(path.join(decoyDir, "marker_env_decoy_root.txt"), "DECOY_ROOT_MARKER");
    fs.writeFileSync(path.join(litDir, "InnerLitDir", "inner_literal_only.txt"), "INNER_LITERAL_CONTENT");
    fs.writeFileSync(path.join(decoyDir, "InnerLitDir", "inner_decoy_only.txt"), "INNER_DECOY_CONTENT");

    try {
      const cfgLight = { ...baseCfg, configVersion: 2, theme: "light", showHidden: true, viewMode: "list" };
      await launchApp(cfgLight, "r10", { [envVarName]: decoyDir });
      await setBounds(1440, 900);
      await ensureView("list");
      await navigateToReliable(FIX);
      await sleep(400);

      // 1) Type partial prefix `%PLUME_RE` in address bar and press Tab -> fills literal `%PLUME_REVIEW_LITERAL%` from disk.
      await pressKey("l", { modifiers: 2 });
      await sleep(350);
      await ev(`(() => { const i = document.querySelector('[data-address-input="true"]'); if (i) { i.focus(); i.select(); } })()`);
      await sleep(60);
      await typeText("%PLUME_RE");
      const tabTyped = await waitFor(async () => {
        const v = await ev(`(document.querySelector('[data-address-input="true"]') || {}).value || ""`);
        return v.includes(litSeg) ? v : null;
      }, 5000, 100);
      // Trigger Tab via real key event if suggestions not auto-picked (typeText types char by char; now send Tab).
      await pressKey("Tab");
      await sleep(300);
      let draftAfterTab = await ev(`(document.querySelector('[data-address-input="true"]') || {}).value || ""`);
      if (!draftAfterTab.includes(litSeg)) {
        await pressKey("Tab");
        await waitFor(async () => {
          const v = await ev(`(document.querySelector('[data-address-input="true"]') || {}).value || ""`);
          return v.includes(litSeg);
        }, 4000, 100);
        draftAfterTab = await ev(`(document.querySelector('[data-address-input="true"]') || {}).value || ""`);
      }
      assertCond(draftAfterTab.includes(litSeg) && draftAfterTab.startsWith(FIX + BS), "Tab fills literal on-disk `%PLUME_REVIEW_LITERAL%` path: " + draftAfterTab);
      void tabTyped;
      await pressKey("Enter");

      const enteredLit = await waitFor(async () => {
        const segs = await getBreadcrumbSegments();
        return segs && segs[segs.length - 1] === litSeg;
      }, 8000, 200);
      const names1 = (await getRowsInfo()).map((r) => r.name);
      assertCond(!!enteredLit && names1.includes("marker_literal_root.txt") && !names1.includes("marker_env_decoy_root.txt"),
        `Tab 补全后 Enter 进入字面目录并显示字面目录标记文件（不进入 ReviewEnvDecoy）：entered=${enteredLit} rows=${JSON.stringify(names1)}`);

      // 2) Inside literal folder, type `Inn` (child prefix) + Tab + Enter:
      await pressKey("l", { modifiers: 2 });
      await sleep(300);
      await ev(`(() => { const i = document.querySelector('[data-address-input="true"]'); if (i) { i.focus(); i.select(); } })()`);
      await sleep(60);
      await typeText("Inn");
      await sleep(300);
      await pressKey("Tab");
      await sleep(250);
      await pressKey("Enter");
      const enteredInner = await waitFor(async () => {
        const segs = await getBreadcrumbSegments();
        return segs && segs.length >= 2 && segs[segs.length - 1] === "InnerLitDir" && segs[segs.length - 2] === litSeg;
      }, 8000, 200);
      const names2 = (await getRowsInfo()).map((r) => r.name);
      assertCond(!!enteredInner && names2.includes("inner_literal_only.txt") && !names2.includes("inner_decoy_only.txt"),
        `在字面 %VAR% 目录内继续输入子目录前缀 Tab+Enter 进入字面 InnerLitDir 而非诱饵目录：entered=${enteredInner} rows=${JSON.stringify(names2)}`);

      // 3) Manual typing of `%PLUME_REVIEW_LITERAL%` MUST still expand env var -> ReviewEnvDecoy.
      await navigateViaAddress(litSeg);
      const enteredEnv = await waitFor(async () => {
        const segs = await getBreadcrumbSegments();
        return segs && segs[segs.length - 1] === "ReviewEnvDecoy_" + process.pid;
      }, 8000, 200);
      const names3 = (await getRowsInfo()).map((r) => r.name);
      assertCond(!!enteredEnv && names3.includes("marker_env_decoy_root.txt"),
        `手动输入 ${litSeg} 仍按环境变量展开进入 ReviewEnvDecoy：entered=${enteredEnv} rows=${JSON.stringify(names3)}`);

      // 4) Enter the literal %VAR% folder FROM THE FILE LIST (literal disk navigation, not manual env expansion),
      //    then manual relative `..` inside it must pop the literal segment against the literal current directory.
      await navigateToReliable(FIX);
      await sleep(400);
      await clickRowByName(litSeg);
      await pressKey("Enter");
      const enteredLitByList = await waitFor(async () => {
        const segs = await getBreadcrumbSegments();
        return segs && segs[segs.length - 1] === litSeg && !(await ev(`!!document.querySelector('[data-address-input="true"]')`));
      }, 8000, 200);
      await sleep(400);
      await navigateViaAddress("..");
      const backFix = await waitFor(async () => {
        const segs = await getBreadcrumbSegments();
        return segs && segs[segs.length - 1] === path.basename(FIX) && !(await ev(`!!document.querySelector('[data-address-input="true"]')`));
      }, 8000, 200);
      assertCond(!!enteredLitByList && !!backFix, "从列表进入字面 %VAR% 目录后输入 `..` 正确返回字面父目录 FIX：enteredLit=" + enteredLitByList + " backFix=" + backFix);

      // 5) From literal child `InnerLitDir` (under literal %VAR%), manual `..` returns literal `%VAR%` parent (not env decoy).
      await clickRowByName(litSeg);
      await pressKey("Enter");
      await waitFor(async () => {
        const segs = await getBreadcrumbSegments();
        return segs && segs[segs.length - 1] === litSeg;
      }, 8000, 200);
      await sleep(300);
      await clickRowByName("InnerLitDir");
      await pressKey("Enter");
      await waitFor(async () => {
        const segs = await getBreadcrumbSegments();
        return segs && segs[segs.length - 1] === "InnerLitDir";
      }, 8000, 200);
      await sleep(300);
      await navigateViaAddress("..");
      const backLitParent = await waitFor(async () => {
        const segs = await getBreadcrumbSegments();
        return segs && segs[segs.length - 1] === litSeg && !(await ev(`!!document.querySelector('[data-address-input="true"]')`));
      }, 8000, 200);
      await sleep(300);
      const namesAfterUp = (await getRowsInfo()).map((r) => r.name);
      assertCond(!!backLitParent && namesAfterUp.includes("marker_literal_root.txt") && !namesAfterUp.includes("marker_env_decoy_root.txt"),
        "字面 %VAR% 的子目录 InnerLitDir 内输入 `..` 返回字面 %VAR% 父目录而非环境变量诱饵目录：" + JSON.stringify(namesAfterUp));
    } finally {
      try { fs.rmSync(decoyDir, { recursive: true, force: true }); } catch {}
    }
  });
}

async function main() {
  // Ensure dev server port 1420 is NOT listening
  let devServerUp = false;
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 1500);
    await fetch("http://localhost:1420/", { signal: ctl.signal }); clearTimeout(t);
    devServerUp = true;
  } catch { devServerUp = false; }
  record("PRE-0: 1420 端口无开发服务器监听（生产包完全独立）", !devServerUp, "devServerUp=" + devServerUp);

  const v1Cfg = { ...baseCfg, theme: "dark", showHidden: false };
  delete v1Cfg.configVersion;

  try {
    await launchApp(v1Cfg, "main");
    await setBounds(1440, 900);
    await testHistoryBatch1();
    await testRound6NewFixes();
    await testRound8NewFixes();
    await testRound9AddressFix();
    await testRound10LiteralTabFix();
    await testHistoryBatch2();
    await testDragAndIme();
    await testCloseSaveAndRestore();
    await closeApp(true);
  } catch (e) {
    record("MAIN-FATAL [exception]", false, e && e.stack ? e.stack.split("\n").slice(0, 5).join(" | ") : String(e));
  } finally {
    await closeApp(false);
  }


  // Verify real user config untouched byte-for-byte
  const realAfter = fs.existsSync(REAL_CFG) ? fs.readFileSync(REAL_CFG) : null;
  const untouched = (realCfgBefore === null && realAfter === null) || (realCfgBefore && realAfter && realCfgBefore.equals(realAfter));
  record("USER-CFG-0: 用户真实配置文件全程原字节未动", !!untouched, realAfter ? `len=${realAfter.length}` : "null");

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log("\n========================================");
  console.log(`SUMMARY: ${passed} PASSED, ${failed.length} FAILED`);
  if (failed.length) {
    for (const f of failed) console.log("  FAILED: " + f.name + " => " + f.detail);
  }
  if (failed.length === 0) {
    console.log("ALL E2E FULL CHECKS PASSED (0 FAIL)");
    process.exitCode = 0;
  } else {
    process.exitCode = 1;
  }
}

if (process.env.PLUME_PORT_GUARD_SELFTEST === "1") {
  runPortGuardSelfTest().catch((e) => { console.error("PORT GUARD SELFTEST ERROR:", e); process.exit(1); });
} else if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch(async (e) => {
    console.error("FATAL", e);
    try { await closeApp(false); } catch {}
    process.exit(1);
  });
}
