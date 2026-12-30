import type { FileEntry } from "../types/fs";

/**
 * Normalizes a Windows path (converts forward slashes, strips duplicate slashes
 * except UNC prefix \\server\share, preserves root trailing backslash like C:\).
 */
export const THIS_PC_PATH = "plume://this-pc";

export function isThisPcPath(input: string): boolean {
  return input.trim().toLowerCase() === THIS_PC_PATH;
}

export function normalizeWinPath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (isThisPcPath(trimmed)) return THIS_PC_PATH;
  const isUnc = trimmed.startsWith("\\\\") || trimmed.startsWith("//");
  let normalized = trimmed.replace(/\//g, "\\");
  if (isUnc) {
    normalized = "\\\\" + normalized.replace(/^\\+/, "").replace(/\\{2,}/g, "\\");
  } else {
    normalized = normalized.replace(/\\{2,}/g, "\\");
  }
  // Drive root like "C:" -> "C:\"
  if (/^[a-zA-Z]:$/.test(normalized)) {
    return normalized + "\\";
  }
  // Strip trailing backslash unless it's a drive root "C:\" or UNC root
  if (normalized.length > 3 && normalized.endsWith("\\")) {
    normalized = normalized.replace(/\\+$/, "");
  }
  return normalized;
}

export function joinPath(parent: string, child: string): string {
  if (!parent) return child;
  const cleanChild = child.replace(/^\\+/, "");
  if (parent.endsWith("\\") || parent.endsWith("/")) {
    return `${parent}${cleanChild}`;
  }
  return `${parent}\\${cleanChild}`;
}

export function parentPath(path: string): string | null {
  const norm = normalizeWinPath(path);
  if (!norm || isThisPcPath(norm)) return null;
  // Drive root e.g. C:\
  if (/^[a-zA-Z]:\\$/.test(norm)) {
    return null;
  }
  // UNC path \\server\share
  if (norm.startsWith("\\\\")) {
    const parts = norm.slice(2).split("\\").filter(Boolean);
    if (parts.length <= 2) return null;
    return "\\\\" + parts.slice(0, -1).join("\\");
  }
  const idx = norm.lastIndexOf("\\");
  if (idx < 0) return null;
  if (idx === 2 && norm[1] === ":") {
    return norm.slice(0, 3);
  }
  return norm.slice(0, idx);
}

export function baseName(path: string): string {
  const norm = normalizeWinPath(path);
  if (!norm) return "";
  if (isThisPcPath(norm)) return "此电脑";
  if (/^[a-zA-Z]:\\$/.test(norm)) {
    return norm.slice(0, 2);
  }
  const idx = norm.lastIndexOf("\\");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export interface BreadcrumbSegment {
  label: string;
  path: string;
}

export function splitBreadcrumbs(path: string): BreadcrumbSegment[] {
  const norm = normalizeWinPath(path);
  if (!norm) return [];
  if (isThisPcPath(norm)) return [{ label: "此电脑", path: THIS_PC_PATH }];
  if (norm.startsWith("\\\\")) {
    const parts = norm.slice(2).split("\\").filter(Boolean);
    if (parts.length === 0) return [];
    const segments: BreadcrumbSegment[] = [];
    if (parts.length >= 2) {
      const root = `\\\\${parts[0]}\\${parts[1]}`;
      segments.push({ label: root, path: root });
      let acc = root;
      for (let i = 2; i < parts.length; i++) {
        acc = `${acc}\\${parts[i]}`;
        segments.push({ label: parts[i], path: acc });
      }
    } else {
      segments.push({ label: norm, path: norm });
    }
    return segments;
  }

  const parts = norm.split("\\").filter(Boolean);
  const segments: BreadcrumbSegment[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i === 0 && parts[0].endsWith(":")) {
      segments.push({ label: parts[0], path: `${parts[0]}\\` });
    } else {
      const prev = segments[segments.length - 1]?.path ?? "";
      const nextPath = joinPath(prev, parts[i]);
      segments.push({ label: parts[i], path: nextPath });
    }
  }
  return segments;
}

export function pathsEqual(a: string, b: string): boolean {
  return normalizeWinPath(a).toLowerCase() === normalizeWinPath(b).toLowerCase();
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const idx = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1
  );
  const val = bytes / Math.pow(1024, idx);
  if (idx === 0) return `${Math.round(val)} B`;
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0 B/s";
  return `${formatBytes(bytesPerSec)}/s`;
}

const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function formatDate(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  try {
    return dateFormatter.format(new Date(ms));
  } catch {
    return "—";
  }
}

export function iconUrl(
  entry: Pick<FileEntry, "isDir" | "extension"> & { name?: string },
  dirPath?: string
): string {
  const key = entry.isDir
    ? "__dir__"
    : entry.extension
      ? entry.extension.toLowerCase().replace(/^\./, "")
      : "__file__";
  const pathPart =
    dirPath && !isThisPcPath(dirPath)
      ? `&path=${encodeURIComponent(joinPath(dirPath, entry.name || (entry.isDir ? "folder" : `file.${key}`)))}`
      : "";
  return `http://icon.localhost/ext?name=${encodeURIComponent(key)}${pathPart}`;
}

export function iconUrlSized(
  entry: Pick<FileEntry, "isDir" | "extension" | "name">,
  sizePx: number,
  dirPath?: string
): string {
  const key = entry.isDir
    ? "__dir__"
    : entry.extension
      ? entry.extension.toLowerCase().replace(/^\./, "")
      : "__file__";
  const size = Math.max(16, Math.min(256, Math.round(sizePx || 32)));
  const pathPart =
    dirPath && !isThisPcPath(dirPath)
      ? `&path=${encodeURIComponent(joinPath(dirPath, entry.name))}`
      : "";
  return `http://icon.localhost/ext?name=${encodeURIComponent(key)}&size=${size}${pathPart}`;
}

export function iconUrlByExt(isDir: boolean, ext?: string): string {
  const key = isDir
    ? "__dir__"
    : ext
      ? ext.toLowerCase().replace(/^\./, "")
      : "__file__";
  return `http://icon.localhost/ext?name=${encodeURIComponent(key)}`;
}

export function thumbUrl(fullPath: string, size: number, epoch?: number): string {
  const clamped = Math.max(48, Math.min(512, Math.round(size)));
  const base = `http://thumb.localhost/file?path=${encodeURIComponent(fullPath)}&size=${clamped}`;
  return epoch && epoch > 0 ? `${base}&epoch=${Math.round(epoch)}` : base;
}

export function mediaUrl(fullPath: string): string {
  return `http://media.localhost/file?path=${encodeURIComponent(fullPath)}`;
}

const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "svg",
  "avif",
  "tif",
  "tiff",
  "heic",
]);

const VIDEO_EXTS = new Set([
  "mp4",
  "webm",
  "mkv",
  "mov",
  "avi",
  "m4v",
  "ogv",
]);

const AUDIO_EXTS = new Set([
  "mp3",
  "wav",
  "flac",
  "ogg",
  "m4a",
  "aac",
  "opus",
  "wma",
]);

const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);

const ARCHIVE_EXTS = new Set([
  "zip",
  "7z",
  "rar",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
]);

const TEXT_EXTS = new Set([
  "txt",
  "log",
  "ini",
  "cfg",
  "conf",
  "env",
  "gitignore",
  "gitattributes",
  "editorconfig",
  "json",
  "jsonc",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "xml",
  "svg",
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "mts",
  "cts",
  "rs",
  "go",
  "py",
  "rb",
  "php",
  "java",
  "kt",
  "kts",
  "cs",
  "cpp",
  "cc",
  "cxx",
  "c",
  "h",
  "hpp",
  "swift",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "bat",
  "cmd",
  "sql",
  "vue",
  "svelte",
  "lua",
  "r",
  "dart",
  "dockerfile",
  "makefile",
  "cmake",
  "csv",
  "tsv",
  "lock",
]);

function normExt(ext: string): string {
  return ext.toLowerCase().replace(/^\./, "");
}

export function isImageExt(ext: string): boolean {
  return IMAGE_EXTS.has(normExt(ext));
}

export function isVideoExt(ext: string): boolean {
  return VIDEO_EXTS.has(normExt(ext));
}

export function isAudioExt(ext: string): boolean {
  return AUDIO_EXTS.has(normExt(ext));
}

export function isPdfExt(ext: string): boolean {
  return normExt(ext) === "pdf";
}

export function isMarkdownExt(ext: string): boolean {
  return MARKDOWN_EXTS.has(normExt(ext));
}

export function isArchiveExt(ext: string): boolean {
  return ARCHIVE_EXTS.has(normExt(ext));
}

export function isTextExt(ext: string, fileName?: string): boolean {
  const e = normExt(ext);
  if (TEXT_EXTS.has(e)) return true;
  if (!e && fileName) {
    const lower = fileName.toLowerCase();
    return (
      lower === "dockerfile" ||
      lower === "makefile" ||
      lower === "license" ||
      lower === "readme" ||
      lower.startsWith(".")
    );
  }
  return false;
}

export function getExtensionFromName(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

export function getDisplayName(entry: FileEntry, showExtensions: boolean): string {
  if (entry.isDir || showExtensions) return entry.name;
  const dot = entry.name.lastIndexOf(".");
  if (dot <= 0) return entry.name;
  return entry.name.slice(0, dot);
}

export function getFileTypeLabel(entry: FileEntry): string {
  if (entry.isDir) return entry.isSymlink ? "符号链接文件夹" : "文件夹";
  const ext = normExt(entry.extension);
  if (!ext) return "文件";
  return `${ext.toUpperCase()} 文件`;
}

/**
 * Computes selection [start, end] for F2 inline rename:
 * - Directories & dotfiles (e.g. `.gitignore`): select full name
 * - Files with extension: select filename stem excluding `.ext`
 */
export function getRenameSelectionRange(
  name: string,
  isDir: boolean
): [number, number] {
  if (isDir) return [0, name.length];
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return [0, name.length];
  return [0, dot];
}

export interface HighlightSegment {
  text: string;
  matched: boolean;
}

/**
 * Case-insensitive substring first, then subsequence fuzzy matcher.
 * Returns null if no match, or highlighted segments if matched.
 */
export function matchFilter(
  text: string,
  query: string
): HighlightSegment[] | null {
  const q = query.trim();
  if (!q) return [{ text, matched: false }];

  const lowerText = text.toLowerCase();
  const lowerQ = q.toLowerCase();

  // Direct substring match gets priority for cleanest highlight
  const subIdx = lowerText.indexOf(lowerQ);
  if (subIdx !== -1) {
    const segs: HighlightSegment[] = [];
    if (subIdx > 0) segs.push({ text: text.slice(0, subIdx), matched: false });
    segs.push({ text: text.slice(subIdx, subIdx + q.length), matched: true });
    if (subIdx + q.length < text.length) {
      segs.push({ text: text.slice(subIdx + q.length), matched: false });
    }
    return segs;
  }

  // Subsequence match
  const matchedIndices = new Set<number>();
  let qi = 0;
  for (let ti = 0; ti < lowerText.length && qi < lowerQ.length; ti++) {
    if (lowerText[ti] === lowerQ[qi]) {
      matchedIndices.add(ti);
      qi++;
    }
  }
  if (qi < lowerQ.length) {
    return null;
  }

  const segs: HighlightSegment[] = [];
  let currentText = "";
  let currentMatched = matchedIndices.has(0);
  for (let i = 0; i < text.length; i++) {
    const isM = matchedIndices.has(i);
    if (isM === currentMatched) {
      currentText += text[i];
    } else {
      if (currentText) segs.push({ text: currentText, matched: currentMatched });
      currentText = text[i];
      currentMatched = isM;
    }
  }
  if (currentText) segs.push({ text: currentText, matched: currentMatched });
  return segs;
}
