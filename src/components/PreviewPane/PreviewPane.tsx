import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileQuestion,
  FileText,
  Hash,
  Link2,
  Loader2,
  Maximize2,
  Minus,
  Plus,
  X,
} from "lucide-react";
import { api, extractErrorMessage } from "../../api/tauri";
import { getVisibleEntries, usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import type { FileEntry, HashAlgorithm, TextPreview } from "../../types/fs";
import {
  formatBytes,
  formatDate,
  getFileTypeLabel,
  isThisPcPath,
  isAudioExt,
  isImageExt,
  isMarkdownExt,
  isPdfExt,
  isTextExt,
  isVideoExt,
  joinPath,
  mediaUrl,
  thumbUrl,
} from "../../utils/path";
import { SafeMarkdownView } from "../../utils/markdownRenderer";
import { detectLanguage, tokenClassName, tokenizeLine } from "../../utils/syntaxHighlight";

const MAX_CODE_LINES = 4000;
/** Must match `MAX_MEDIA_FULL_BODY` in `src-tauri/src/media/protocol.rs` (32 MiB). */
const MAX_MEDIA_FULL_BODY = 32 * 1024 * 1024;

async function probeMediaSize(
  path: string,
  knownSize?: number,
  signal?: AbortSignal
): Promise<number | null> {
  if (typeof knownSize === "number" && Number.isFinite(knownSize) && knownSize >= 0) {
    return knownSize;
  }
  try {
    const res = await fetch(mediaUrl(path), { method: "HEAD", signal });
    if (!res.ok && res.status !== 413) return null;
    const raw =
      res.headers.get("X-Media-Total-Size") ?? res.headers.get("Content-Length");
    const parsed = raw ? Number(raw) : NaN;
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  } catch {
    return null;
  }
}

const HighlightedCode: React.FC<{ content: string; extension: string }> = React.memo(
  ({ content, extension }) => {
    const lang = useMemo(() => detectLanguage(extension), [extension]);
    const lines = useMemo(() => content.replace(/\r\n/g, "\n").split("\n"), [content]);
    const visibleLines = lines.slice(0, MAX_CODE_LINES);

    return (
      <div className="flex min-w-full text-[12px] leading-[1.6] plume-code-font">
        <div className="select-none text-right pr-3 pl-3 py-2 text-[var(--text-muted)] border-r border-[var(--border-subtle)] bg-[var(--bg-toolbar)] sticky left-0 shrink-0">
          {visibleLines.map((_, i) => (
            <div key={i}>{i + 1}</div>
          ))}
        </div>
        <div className="py-2 px-3 min-w-0">
          {visibleLines.map((line, i) => {
            const tokens = tokenizeLine(line, lang);
            return (
              <div key={i} className="whitespace-pre">
                {tokens.length === 0 || (tokens.length === 1 && tokens[0].text === "") ? (
                  <span> </span>
                ) : (
                  tokens.map((tk, j) => (
                    <span key={j} className={tokenClassName(tk.kind)}>
                      {tk.text}
                    </span>
                  ))
                )}
              </div>
            );
          })}
          {lines.length > MAX_CODE_LINES && (
            <div className="mt-2 text-[var(--warning)]">
              … 仅显示前 {MAX_CODE_LINES} 行（共 {lines.length} 行）
            </div>
          )}
        </div>
      </div>
    );
  }
);
HighlightedCode.displayName = "HighlightedCode";

interface PreviewContentProps {
  path: string;
  entry?: FileEntry | null;
}

const MediaErrorFallback: React.FC<{ label: string; onOpen: () => void }> = ({ label, onOpen }) => (
  <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
    <FileQuestion className="w-12 h-12 text-[var(--text-muted)] opacity-50" />
    <p className="text-[12px] text-[var(--text-secondary)]">{label}</p>
    <button
      type="button"
      onClick={onOpen}
      className="mt-1 flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[var(--accent)] text-white text-[12px] hover:bg-[var(--accent-hover)]"
    >
      <ExternalLink className="w-3.5 h-3.5" />
      使用默认程序打开
    </button>
  </div>
);

export const PreviewContent: React.FC<PreviewContentProps> = ({ path, entry }) => {
  const thumbEpoch = useUiStore((s) => s.thumbEpoch);
  const name = useMemo(() => {
    const parts = path.replace(/\\/g, "/").split("/");
    return parts[parts.length - 1] || path;
  }, [path]);
  const ext = entry?.extension ?? (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "");
  const isDir = Boolean(entry?.isDir);

  const isImage = !isDir && isImageExt(ext);
  const isPdf = !isDir && isPdfExt(ext);
  const isVideo = !isDir && isVideoExt(ext);
  const isAudio = !isDir && isAudioExt(ext);
  const isMd = !isDir && isMarkdownExt(ext);
  const knownText = !isDir && isTextExt(ext, name);

  const [zoom, setZoom] = useState<number>(100);
  const [fitMode, setFitMode] = useState<boolean>(true);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [panning, setPanning] = useState<boolean>(false);
  const imageCleanupRef = useRef<(() => void) | null>(null);

  // Native non-passive wheel listener on image viewport (25%..500%) + drag pan.
  const setImageSurfaceRef = useCallback((el: HTMLDivElement | null) => {
    if (imageCleanupRef.current) {
      imageCleanupRef.current();
      imageCleanupRef.current = null;
    }
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.deltaY === 0) return;
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      setFitMode(false);
      setZoom((z) => Math.min(500, Math.max(25, Math.round(z * factor))));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    imageCleanupRef.current = () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, []);
  const [imgFallback, setImgFallback] = useState<boolean>(false);
  const [mdSourceMode, setMdSourceMode] = useState<boolean>(false);

  const [textPreview, setTextPreview] = useState<TextPreview | null>(null);
  const [textLoading, setTextLoading] = useState<boolean>(false);
  const [textError, setTextError] = useState<string | null>(null);

  const [imgSrc, setImgSrc] = useState<string | null>(null);
  const [imgIsThumbPreview, setImgIsThumbPreview] = useState<boolean>(false);
  const [imgTooLargeBytes, setImgTooLargeBytes] = useState<number | null>(null);
  const [pdfSrc, setPdfSrc] = useState<string | null>(null);
  const [pdfTooLarge, setPdfTooLarge] = useState<number | null>(null);
  const [avError, setAvError] = useState<boolean>(false);

  useEffect(() => {
    // Reset all preview states when switching files so no stale content leaks.
    setZoom(100);
    setFitMode(true);
    setPan({ x: 0, y: 0 });
    setPanning(false);
    setImgFallback(false);
    setMdSourceMode(false);
    setTextPreview(null);
    setTextError(null);
    setTextLoading(false);
    setAvError(false);
    setImgSrc(null);
    setImgIsThumbPreview(false);
    setImgTooLargeBytes(null);
    setPdfSrc(null);
    setPdfTooLarge(null);

    const controller = new AbortController();

    if (isDir || isVideo || isAudio) {
      return () => {
        controller.abort();
      };
    }

    if (isImage) {
      const fallbackThumb = thumbUrl(path, 512, thumbEpoch);
      void probeMediaSize(path, entry?.size, controller.signal).then((size) => {
        if (controller.signal.aborted) return;
        if (size !== null && size > MAX_MEDIA_FULL_BODY) {
          // Oversized image: NEVER buffer the full file in renderer memory.
          // Render bounded `thumb://` thumbnail + explicit "open original" entry.
          setImgIsThumbPreview(true);
          setImgTooLargeBytes(size);
          setImgSrc(fallbackThumb);
        } else {
          setImgSrc(mediaUrl(path));
        }
      });
      return () => {
        controller.abort();
      };
    }

    if (isPdf) {
      void probeMediaSize(path, entry?.size, controller.signal).then((size) => {
        if (controller.signal.aborted) return;
        if (size !== null && size > MAX_MEDIA_FULL_BODY) {
          setPdfTooLarge(size);
        } else {
          setPdfSrc(mediaUrl(path));
        }
      });
      return () => {
        controller.abort();
      };
    }

    // Text / code / Markdown preview: bounded IPC read with per-effect cancellation.
    let cancelled = false;
    setTextLoading(true);
    api
      .readTextPreview({ path, maxBytes: 512 * 1024 })
      .then((res) => {
        if (!cancelled) {
          setTextPreview(res);
          setTextLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setTextError(extractErrorMessage(err));
          setTextLoading(false);
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [path, entry?.size, isDir, isImage, isPdf, isVideo, isAudio, thumbEpoch]);

  const openExternally = () => {
    void api.openItem({ path }).catch((err) => {
      useUiStore.getState().addToast("error", `打开失败：${extractErrorMessage(err)}`);
    });
  };

  const resetImageView = () => {
    setFitMode(true);
    setZoom(100);
    setPan({ x: 0, y: 0 });
  };

  const handleImagePanStart = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = fitMode ? 0 : pan.x;
    const origY = fitMode ? 0 : pan.y;
    let switchedFromFit = false;
    setPanning(true);
    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!switchedFromFit) {
        if (Math.abs(dx) + Math.abs(dy) < 4) return;
        switchedFromFit = true;
        setFitMode(false);
        setZoom(100);
      }
      setPan({ x: origX + dx, y: origY + dy });
    };
    const onUp = () => {
      setPanning(false);
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("mouseup", onUp, true);
    };
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("mouseup", onUp, true);
  };

  if (isDir) {
    return (
      <FolderPreviewContent
        path={path}
        name={name}
        onOpen={openExternally}
      />
    );
  }

  if (isImage) {
    const src = imgIsThumbPreview
      ? thumbUrl(path, 512, thumbEpoch)
      : (imgFallback ? thumbUrl(path, 512, thumbEpoch) : (imgSrc ?? mediaUrl(path)));
    return (
      <div className="flex-1 flex flex-col min-h-0">
        <div className="flex items-center justify-between gap-1.5 px-2.5 py-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] shrink-0 overflow-hidden">
          <div className="flex items-center gap-1">
            <button
              type="button"
              title="缩小"
              onClick={() => {
                setFitMode(false);
                setZoom((z) => Math.max(25, z - 25));
              }}
              className="p-1 rounded hover:bg-[var(--bg-hover)]"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <span className="text-[11.5px] w-12 text-center text-[var(--text-secondary)]">
              {fitMode ? "适应" : `${zoom}%`}
            </span>
            <button
              type="button"
              title="放大"
              onClick={() => {
                setFitMode(false);
                setZoom((z) => Math.min(500, z + 25));
              }}
              className="p-1 rounded hover:bg-[var(--bg-hover)]"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              title="100% 原始尺寸"
              onClick={() => {
                setFitMode(false);
                setZoom(100);
              }}
              className="ml-1 px-1.5 py-0.5 rounded text-[11px] hover:bg-[var(--bg-hover)]"
            >
              1:1
            </button>
          </div>
          <button
            type="button"
            title="适应窗口（或双击图片复原）"
            onClick={resetImageView}
            className={`flex items-center gap-1 px-2 py-0.5 rounded text-[11px] ${
              fitMode
                ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                : "hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
            }`}
          >
            <Maximize2 className="w-3 h-3" />
            适应窗口
          </button>
        </div>
        {imgIsThumbPreview && (
          <div className="flex items-center justify-between gap-2 px-3 py-1.5 bg-[var(--bg-hover)] border-b border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)] shrink-0">
            <span className="truncate">
              原图 {imgTooLargeBytes !== null ? formatBytes(imgTooLargeBytes) : "较大"}，超出预览上限，当前为缩略图
            </span>
            <button
              type="button"
              onClick={openExternally}
              className="shrink-0 flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)]"
            >
              <ExternalLink className="w-3 h-3" />
              打开原图
            </button>
          </div>
        )}
        <div
          ref={setImageSurfaceRef}
          data-preview-zoom-surface="true"
          onMouseDown={handleImagePanStart}
          onDoubleClick={resetImageView}
          title="滚轮 / Ctrl+滚轮 缩放 · 拖拽平移 · 双击适应窗口"
          className={`flex-1 overflow-hidden relative flex items-center justify-center p-3 bg-[var(--bg-app)] ${
            fitMode ? "cursor-zoom-in" : panning ? "cursor-grabbing" : "cursor-grab"
          }`}
        >
          <img
            src={src}
            alt={name}
            onError={() => {
              if (!imgFallback && !imgIsThumbPreview) setImgFallback(true);
            }}
            style={
              fitMode
                ? { maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }
                : {
                    width: `${zoom}%`,
                    maxWidth: "none",
                    maxHeight: "none",
                    transform: `translate(${pan.x}px, ${pan.y}px)`,
                  }
            }
            className={`select-none shadow-sm ${fitMode ? "pointer-events-none" : ""}`}
            draggable={false}
          />
          <div className="absolute bottom-2 left-1/2 -translate-x-1/2 px-2.5 py-0.5 rounded-full bg-black/55 text-white text-[10px] pointer-events-none whitespace-nowrap">
            滚轮缩放 · 拖拽平移 · 双击复原
          </div>
        </div>
      </div>
    );
  }

  if (isPdf) {
    if (pdfTooLarge !== null) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
          <FileQuestion className="w-12 h-12 text-[var(--text-muted)] opacity-50" />
          <p className="text-[12.5px] font-medium text-[var(--text-primary)]">PDF 文件较大（{formatBytes(pdfTooLarge)}）</p>
          <p className="text-[11.5px] text-[var(--text-muted)]">
            超出内置单次预览上限（{formatBytes(MAX_MEDIA_FULL_BODY)}），请使用系统 PDF 阅读器打开。
          </p>
          <button
            type="button"
            onClick={openExternally}
            className="mt-1 flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[var(--accent)] text-white text-[12px] hover:bg-[var(--accent-hover)]"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            使用默认程序打开
          </button>
        </div>
      );
    }
    if (!pdfSrc) {
      return (
        <div className="flex-1 flex items-center justify-center gap-2 text-[var(--text-muted)] text-[12px]">
          <Loader2 className="w-4 h-4 animate-spin text-[var(--accent)]" />
          <span>正在准备 PDF 预览…</span>
        </div>
      );
    }
    return (
      <div className="flex-1 min-h-0 bg-white">
        <iframe
          key={path}
          src={pdfSrc}
          title={`PDF: ${name}`}
          className="w-full h-full border-0"
        />
      </div>
    );
  }

  if (isVideo) {
    if (avError) {
      return <MediaErrorFallback label="视频预览加载失败或格式不受支持" onOpen={openExternally} />;
    }
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center bg-black p-2">
        <video
          key={path}
          src={mediaUrl(path)}
          controls
          preload="metadata"
          onError={() => setAvError(true)}
          className="max-w-full max-h-full outline-none"
        />
      </div>
    );
  }

  if (isAudio) {
    if (avError) {
      return <MediaErrorFallback label="音频预览加载失败或格式不受支持" onOpen={openExternally} />;
    }
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-4 p-6">
        <div className="w-20 h-20 rounded-2xl bg-[var(--accent-soft)] flex items-center justify-center text-[var(--accent)] text-[24px] font-semibold uppercase">
          {ext || "♪"}
        </div>
        <div className="text-[13px] text-[var(--text-primary)] font-medium text-center break-all">
          {name}
        </div>
        <audio key={path} src={mediaUrl(path)} controls preload="metadata" onError={() => setAvError(true)} className="w-full max-w-md" />
      </div>
    );
  }

  if (textLoading) {
    return (
      <div className="flex-1 flex items-center justify-center gap-2 text-[var(--text-muted)]">
        <Loader2 className="w-4 h-4 animate-spin text-[var(--accent)]" />
        <span>正在加载预览…</span>
      </div>
    );
  }

  if (textError) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
        <FileQuestion className="w-10 h-10 text-[var(--text-muted)] opacity-60" />
        <p className="text-[12px] text-[var(--danger)] break-all">{textError}</p>
        <button
          type="button"
          onClick={openExternally}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[12px]"
        >
          <ExternalLink className="w-3.5 h-3.5" />
          使用默认程序打开
        </button>
      </div>
    );
  }

  if (textPreview && !textPreview.isBinary) {
    return (
      <div className="flex-1 flex flex-col min-h-0">
        <div className="flex items-center justify-between px-3 py-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[11px] text-[var(--text-secondary)] shrink-0">
          <div className="flex items-center gap-2">
            {isMd ? (
              <div className="flex items-center rounded border border-[var(--border-subtle)] overflow-hidden">
                <button
                  type="button"
                  onClick={() => setMdSourceMode(false)}
                  className={`flex items-center gap-1 px-2 py-0.5 ${
                    !mdSourceMode
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <Eye className="w-3 h-3" />
                  预览
                </button>
                <button
                  type="button"
                  onClick={() => setMdSourceMode(true)}
                  className={`flex items-center gap-1 px-2 py-0.5 ${
                    mdSourceMode
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <Code2 className="w-3 h-3" />
                  源码
                </button>
              </div>
            ) : (
              <span className="flex items-center gap-1">
                <FileText className="w-3.5 h-3.5" />
                {knownText ? ext.toUpperCase() || "文本" : "文本预览"}
              </span>
            )}
            {textPreview.truncated && (
              <span className="text-[var(--warning)]">（内容已截断）</span>
            )}
          </div>
          <span>{formatBytes(textPreview.totalBytes)}</span>
        </div>
        <div className="flex-1 overflow-auto min-h-0">
          {isMd && !mdSourceMode ? (
            <div className="p-4 text-[13px] leading-relaxed text-[var(--text-primary)] select-text">
              <SafeMarkdownView content={textPreview.content} />
            </div>
          ) : (
            <HighlightedCode content={textPreview.content} extension={ext} />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
      <FileQuestion className="w-12 h-12 text-[var(--text-muted)] opacity-50" />
      <div className="text-[13px] font-medium text-[var(--text-primary)] break-all">{name}</div>
      {entry && (
        <div className="text-[11.5px] text-[var(--text-muted)] space-y-0.5">
          <div>类型：{getFileTypeLabel(entry)}</div>
          <div>大小：{formatBytes(entry.size)}</div>
          <div>修改时间：{formatDate(entry.modifiedMs)}</div>
        </div>
      )}
      <p className="text-[12px] text-[var(--text-muted)]">此文件类型暂不支持直接预览</p>
      <button
        type="button"
        onClick={openExternally}
        className="mt-1 flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[var(--accent)] text-white text-[12px] hover:bg-[var(--accent-hover)]"
      >
        <ExternalLink className="w-3.5 h-3.5" />
        使用默认程序打开
      </button>
    </div>
  );
};

export const PreviewPane: React.FC<{ width?: number }> = ({ width }) => {
  const setPreviewOpen = useUiStore((s) => s.setPreviewOpen);
  const storePreviewWidth = useUiStore((s) => s.previewWidth);
  const effectivePreviewWidth = width ?? storePreviewWidth;
  const setQuickLookPath = useUiStore((s) => s.setQuickLookPath);
  const activePaneId = usePaneStore((s) => s.activePaneId);
  const tab = usePaneStore((s) => {
    const pane = s[s.activePaneId];
    return pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0];
  });

  const visible = useMemo(
    () => getVisibleEntries(tab),
    [tab.entries, tab.filterQuery]
  );

  const target = useMemo(() => {
    if (tab.focusIndex >= 0 && tab.focusIndex < visible.length) {
      const focused = visible[tab.focusIndex];
      if (tab.selectedNames.has(focused.name) || tab.selectedNames.size === 0) {
        return focused;
      }
    }
    const selected = visible.find((e) => tab.selectedNames.has(e.name));
    return selected ?? null;
  }, [visible, tab.focusIndex, tab.selectedNames]);

  const previewPath = target ? joinPath(tab.path, target.name) : "";

  return (
    <aside
      data-preview-pane="true"
      style={{ width: effectivePreviewWidth, minWidth: 0 }}
      className="shrink-0 flex flex-col bg-[var(--bg-toolbar)] border-l border-[var(--border-subtle)] h-full overflow-hidden"
    >
      <div className="flex items-center justify-between h-[32px] px-3 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] shrink-0">
        <span className="text-[12px] font-medium text-[var(--text-secondary)] truncate" title={target?.name}>
          {target ? target.name : "预览"}
        </span>
        <div className="flex items-center gap-0.5">
          {target && !target.isDir && (
            <button
              type="button"
              title="快速预览 (Space)"
              onClick={() => setQuickLookPath(joinPath(tab.path, target.name))}
              className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            title="关闭预览窗格"
            onClick={() => setPreviewOpen(false)}
            className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {target && !isThisPcPath(tab.path) ? (
        <>
          <PreviewContent
            key={`${activePaneId}:${tab.path}:${target.name}`}
            path={previewPath}
            entry={target}
          />
          <FileMetaFooter key={`meta:${previewPath}`} path={previewPath} entry={target} />
        </>
      ) : (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 p-6 text-center text-[var(--text-muted)]">
          <Eye className="w-10 h-10 opacity-35" />
          <p className="text-[12px]">选择一个文件以预览内容</p>
          <p className="text-[11px] opacity-75">按 Space 可打开快速预览窗口</p>
        </div>
      )}
    </aside>
  );
};

interface HashState {
  status: "idle" | "loading" | "done" | "error";
  algorithm?: string;
  hex?: string;
  elapsedMs?: number;
  error?: string;
}


/** Folder preview: renders native Shell folder thumbnail (with inner previews) when available,
 *  falling back to a crisp HD folder icon + inner items summary. */
const FolderPreviewContent: React.FC<{ path: string; name: string; onOpen: () => void }> = ({
  path,
  name,
  onOpen,
}) => {
  const thumbEpoch = useUiStore((s) => s.thumbEpoch);
  const [thumbOk, setThumbOk] = useState(false);
  const [imgSrc, setImgSrc] = useState(() => thumbUrl(path, 256, thumbEpoch));

  useEffect(() => {
    setThumbOk(false);
    setImgSrc(thumbUrl(path, 256, thumbEpoch));
  }, [path, thumbEpoch]);

  return (
    <div className="flex-1 flex flex-col items-center justify-start gap-3 p-5 pt-7 text-center text-[var(--text-secondary)] overflow-y-auto">
      <div className="w-[168px] h-[168px] flex items-center justify-center">
        <img
          key={imgSrc}
          src={imgSrc}
          alt={name}
          draggable={false}
          onLoad={() => setThumbOk(true)}
          onError={() => {
            if (imgSrc.startsWith("http://thumb.localhost")) {
              setImgSrc(`http://icon.localhost/ext?name=__dir__&size=256&path=${encodeURIComponent(path)}`);
            }
          }}
          className={`object-contain select-none transition-opacity duration-150 ${
            thumbOk ? "opacity-100 drop-shadow-sm" : "opacity-95"
          }`}
          style={{ maxWidth: 168, maxHeight: 168 }}
        />
      </div>
      <div className="text-[13.5px] font-medium text-[var(--text-primary)] break-all leading-snug">{name}</div>
      <p className="text-[11.5px] text-[var(--text-muted)] break-all leading-relaxed" title={path}>{path}</p>
      <button
        type="button"
        onClick={onOpen}
        className="mt-1 flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-[var(--accent)] text-white text-[12px] font-medium hover:bg-[var(--accent-hover)] shadow-sm"
      >
        <ExternalLink className="w-3.5 h-3.5" />
        打开文件夹
      </button>
    </div>
  );
};

const FileMetaFooter: React.FC<{ path: string; entry: FileEntry }> = ({
  path,
  entry,
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [hashState, setHashState] = useState<HashState>({ status: "idle" });
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const hashSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hashSeqRef.current += 1;
    };
  }, []);

  const copyText = (text: string, key: string, label: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        if (!mountedRef.current) return;
        setCopiedKey(key);
        window.setTimeout(() => {
          if (mountedRef.current) setCopiedKey(null);
        }, 1500);
        useUiStore.getState().addToast("success", `已复制${label}`);
      })
      .catch(() => {
        if (mountedRef.current) {
          useUiStore.getState().addToast("error", "复制失败");
        }
      });
  };

  const runHash = (algorithm: HashAlgorithm) => {
    const mySeq = ++hashSeqRef.current;
    const label = algorithm === "sha256" ? "SHA-256" : "MD5";
    setHashState({ status: "loading", algorithm: label });
    api
      .computeFileHash({ path, algorithm })
      .then((res) => {
        if (!mountedRef.current || hashSeqRef.current !== mySeq) return;
        setHashState({
          status: "done",
          algorithm: res.algorithm.toLowerCase() === "sha256" ? "SHA-256" : "MD5",
          hex: res.hex,
          elapsedMs: res.elapsedMs,
        });
      })
      .catch((err) => {
        if (!mountedRef.current || hashSeqRef.current !== mySeq) return;
        setHashState({
          status: "error",
          error: extractErrorMessage(err),
        });
      });
  };

  const attrTags: { label: string; cls: string }[] = [];
  if (entry.isReadonly) attrTags.push({ label: "只读", cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300" });
  if (entry.isHidden) attrTags.push({ label: "隐藏", cls: "bg-slate-500/15 text-slate-600 dark:text-slate-300" });
  if (entry.isSystem) attrTags.push({ label: "系统", cls: "bg-sky-500/15 text-sky-700 dark:text-sky-300" });
  if (entry.isSymlink) attrTags.push({ label: "链接", cls: "bg-purple-500/15 text-purple-700 dark:text-purple-300" });

  return (
    <div
      data-file-meta-footer="true"
      className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[11.5px]"
    >
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className="w-full flex items-center justify-between px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
      >
        <span>文件摘要与属性</span>
        {collapsed ? (
          <ChevronUp className="w-3.5 h-3.5" />
        ) : (
          <ChevronDown className="w-3.5 h-3.5" />
        )}
      </button>

      {!collapsed && (
        <div className="px-3.5 pb-3 pt-1 space-y-2 max-h-[240px] overflow-y-auto select-text">
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-[var(--text-muted)]">完整路径</span>
              <button
                type="button"
                title="复制完整路径"
                onClick={() => copyText(path, "path", "完整路径")}
                className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] text-[var(--accent)] hover:bg-[var(--accent-soft)]"
              >
                {copiedKey === "path" ? (
                  <>
                    <Check className="w-3 h-3" />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3" />
                    <span>复制</span>
                  </>
                )}
              </button>
            </div>
            <div className="text-[11px] text-[var(--text-primary)] break-all leading-snug plume-code-font bg-[var(--bg-surface)] rounded-md px-2 py-1.5 border border-[var(--border-subtle)]" title={path}>
              {path}
            </div>
          </div>

          <div className="flex items-start justify-between gap-3 text-[11.5px]">
            <span className="text-[var(--text-muted)] shrink-0">大小</span>
            <span className="text-[var(--text-primary)] tabular-nums text-right break-all" title={`${entry.size.toLocaleString()} 字节`}>
              {entry.isDir ? "文件夹" : `${formatBytes(entry.size)}（${entry.size.toLocaleString()} 字节）`}
            </span>
          </div>

          <div className="flex items-center justify-between gap-3 text-[11.5px]">
            <span className="text-[var(--text-muted)] shrink-0">修改时间</span>
            <span className="text-[var(--text-primary)] tabular-nums text-right whitespace-nowrap">
              {formatDate(entry.modifiedMs)}
            </span>
          </div>

          <div className="flex items-center justify-between gap-3 text-[11.5px]">
            <span className="text-[var(--text-muted)] shrink-0">属性</span>
            <div className="flex flex-wrap items-center justify-end gap-1">
              {entry.isSymlink && <Link2 className="w-3 h-3 text-[var(--accent)]" />}
              {attrTags.length > 0 ? (
                attrTags.map((tag) => (
                  <span key={tag.label} className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${tag.cls}`}>
                    {tag.label}
                  </span>
                ))
              ) : (
                <span className="text-[var(--text-secondary)] text-[11px]">常规</span>
              )}
            </div>
          </div>

          {!entry.isDir && (
            <div className="pt-1.5 mt-1 border-t border-[var(--border-subtle)] space-y-1.5">
              <div className="flex items-center gap-1.5">
                <Hash className="w-3 h-3 text-[var(--text-muted)]" />
                <button
                  type="button"
                  disabled={hashState.status === "loading"}
                  onClick={() => runHash("sha256")}
                  className={`flex-1 px-2 py-1 rounded-md text-[11px] font-medium border transition-colors ${
                    hashState.status === "loading" && hashState.algorithm === "sha256"
                      ? "opacity-60 cursor-wait border-[var(--border-subtle)]"
                      : "border-[var(--border-subtle)] text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                  }`}
                >
                  计算 SHA-256
                </button>
                <button
                  type="button"
                  disabled={hashState.status === "loading"}
                  onClick={() => runHash("md5")}
                  className={`px-2 py-1 rounded-md text-[11px] font-medium border transition-colors ${
                    hashState.status === "loading" && hashState.algorithm === "md5"
                      ? "opacity-60 cursor-wait border-[var(--border-subtle)]"
                      : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  MD5
                </button>
              </div>

              {hashState.status === "loading" && (
                <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] py-0.5">
                  <Loader2 className="w-3 h-3 animate-spin text-[var(--accent)]" />
                  <span>正在流式计算 {hashState.algorithm}…</span>
                </div>
              )}

              {hashState.status === "error" && (
                <p className="text-[11px] text-[var(--danger)] break-all">{hashState.error}</p>
              )}

              {hashState.status === "done" && hashState.hex && (
                <div
                  data-hash-result={hashState.algorithm}
                  className="rounded-md bg-[var(--bg-input)] border border-[var(--border-subtle)] p-1.5"
                >
                  <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)] mb-0.5">
                    <span>
                      {hashState.algorithm} · {hashState.elapsedMs} ms
                    </span>
                    <button
                      type="button"
                      title="复制哈希值"
                      onClick={() => copyText(hashState.hex!, "hash", `${hashState.algorithm} 哈希`)}
                      className="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--accent)]"
                    >
                      {copiedKey === "hash" ? (
                        <Check className="w-3 h-3 text-[var(--success)]" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      复制
                    </button>
                  </div>
                  <div className="plume-code-font text-[10.5px] leading-snug text-[var(--text-primary)] break-all">
                    {hashState.hex}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
