import React, { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Feather, File, Folder } from "lucide-react";
import { ContextMenu } from "./components/ContextMenu/ContextMenu";
import { CompressDialog } from "./components/ContextMenu/CompressDialog";
import { ConfirmDeleteDialog } from "./components/Dialogs/ConfirmDeleteDialog";
import { NewItemDialog } from "./components/Dialogs/NewItemDialog";
import { ToastContainer } from "./components/Dialogs/ToastContainer";
import { FilePane } from "./components/FilePane/FilePane";
import { DragSplitter } from "./components/Layout/DragSplitter";
import { computeEffectiveLayout } from "./utils/layout";
import { baseName } from "./utils/path";
import { PreviewPane } from "./components/PreviewPane/PreviewPane";
import { QuickLookModal } from "./components/PreviewPane/QuickLookModal";
import { SearchModal } from "./components/SearchModal/SearchModal";
import { Sidebar } from "./components/Sidebar/Sidebar";
import { StatusBar } from "./components/StatusBar/StatusBar";
import { TitleBar } from "./components/TitleBar/TitleBar";
import { Toolbar } from "./components/Toolbar/Toolbar";
import { BatchRenameModal } from "./components/Tools/BatchRenameModal";
import { FolderSizeModal } from "./components/Tools/FolderSizeModal";
import { ConflictModal } from "./components/TransferPanel/ConflictModal";
import { TransferPanel } from "./components/TransferPanel/TransferPanel";
import { useGlobalShortcuts } from "./hooks/useGlobalShortcuts";
import { useTauriEvents } from "./hooks/useTauriEvents";
import { useViewZoom } from "./hooks/useViewZoom";
import { useWindowWidth } from "./hooks/useWindowWidth";
import { bootstrapApp, flushConfigSave } from "./stores/configSync";
import { useTransferStore } from "./stores/useTransferStore";
import { useUiStore } from "./stores/useUiStore";

export const App: React.FC = () => {
  const dualPane = useUiStore((s) => s.dualPane);
  const dualPaneRatio = useUiStore((s) => s.dualPaneRatio);
  const previewOpen = useUiStore((s) => s.previewOpen);
  const [ready, setReady] = useState(false);
  const panesRowRef = useRef<HTMLDivElement>(null);

  useGlobalShortcuts();
  useTauriEvents();
  useViewZoom();

  useEffect(() => {
    let disposed = false;
    void bootstrapApp().finally(() => {
      if (!disposed) {
        setReady(true);
        void useTransferStore.getState().syncTasks();
      }
    });

    const onBeforeUnload = () => {
      void flushConfigSave();
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    // Intercept window close (Alt+F4, TitleBar close button, taskbar close, CloseMainWindow):
    // MUST call `event.preventDefault()` synchronously BEFORE any `await`, then await
    // config persistence IPC (bounded by a 1.5s safety timeout), then force destroy.
    let unlistenClose: (() => void) | undefined;
    let closing = false;
    try {
      void getCurrentWindow()
        .onCloseRequested(async (event) => {
          if (closing) return;
          // Tauri emits `tauri://close-requested` via emitTo (Rust future checks
          // `is_prevent_default` AFTER the JS promise settles). `preventDefault()`
          // is synchronous and MUST be called before any `await` so the flag is
          // set immediately on the event object; `onCloseRequested` only calls
          // `destroy()` after `await handler(evt)` completes when not prevented.
          event.preventDefault();
          closing = true;
          try {
            await Promise.race([
              flushConfigSave(),
              new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
            ]);
          } finally {
            try {
              await getCurrentWindow().destroy();
            } catch {
              // Fallback if destroy permission is unavailable
              closing = false;
              await getCurrentWindow().close();
            }
          }
        })
        .then((fn) => {
          if (disposed) fn();
          else unlistenClose = fn;
        })
        .catch(() => {});
    } catch {
      // Outside Tauri runtime
    }

    return () => {
      disposed = true;
      window.removeEventListener("beforeunload", onBeforeUnload);
      if (unlistenClose) unlistenClose();
    };
  }, []);

  const windowWidth = useWindowWidth();
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const previewWidth = useUiStore((s) => s.previewWidth);
  const effLayout = computeEffectiveLayout({
    windowWidth,
    sidebarWidth,
    previewWidth,
    dualPane,
    previewOpen,
  });

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-[var(--bg-app)] text-[var(--text-primary)] select-none">
      <TitleBar />
      <div className="flex flex-1 min-h-0 min-w-0 overflow-hidden">
        <Sidebar width={effLayout.sidebarWidth} />
        <DragSplitter
          title="拖动调整侧边栏宽度（180~360px，双击恢复默认）"
          onDragMove={(dx) => {
            const s = useUiStore.getState();
            s.setSidebarWidth(s.sidebarWidth + dx);
          }}
          onDoubleClick={() => useUiStore.getState().setSidebarWidth(228)}
        />
        <div className="flex flex-col flex-1 min-w-0 overflow-hidden">
          <Toolbar />
          <div
            ref={panesRowRef}
            className="flex flex-1 min-h-0 min-w-0 overflow-hidden relative"
          >
            <FilePane
              paneId="left"
              style={
                dualPane
                  ? {
                      flexGrow: dualPaneRatio,
                      flexShrink: 1,
                      flexBasis: 0,
                      minWidth: 64,
                    }
                  : { flex: "1 1 0%", minWidth: 80 }
              }
            />
            {dualPane && (
              <>
                <DragSplitter
                  title="拖动调整双栏比例（25%~75%，双击均分）"
                  onDragMove={(dx) => {
                    const rowW = panesRowRef.current?.clientWidth || 1200;
                    const s = useUiStore.getState();
                    s.setDualPaneRatio(s.dualPaneRatio + dx / Math.max(1, rowW));
                  }}
                  onDoubleClick={() => useUiStore.getState().setDualPaneRatio(0.5)}
                />
                <FilePane
                  paneId="right"
                  style={{
                    flexGrow: 1 - dualPaneRatio,
                    flexShrink: 1,
                    flexBasis: 0,
                    minWidth: 64,
                  }}
                />
              </>
            )}
            {previewOpen && effLayout.previewWidth > 0 && (
              <>
                <DragSplitter
                  title="拖动调整预览窗格宽度（260~560px，双击恢复默认）"
                  onDragMove={(dx) => {
                    const s = useUiStore.getState();
                    s.setPreviewWidth(s.previewWidth - dx);
                  }}
                  onDoubleClick={() => useUiStore.getState().setPreviewWidth(340)}
                />
                <PreviewPane width={effLayout.previewWidth} />
              </>
            )}
          </div>
        </div>
      </div>
      <StatusBar />

      <ContextMenu />
      <QuickLookModal />
      <SearchModal />
      <BatchRenameModal />
      <FolderSizeModal />
      <ConfirmDeleteDialog />
      <NewItemDialog />
      <CompressDialog />
      <ConflictModal />
      <TransferPanel />
      <ToastContainer />
      <InternalDragGhost />

      {!ready && (
        <div className="fixed inset-0 z-[500] flex flex-col items-center justify-center gap-3 bg-[var(--bg-app)]">
          <Feather className="w-10 h-10 text-[var(--accent)] animate-pulse" />
          <div className="text-[16px] font-semibold tracking-wide">Plume</div>
          <div className="text-[12px] text-[var(--text-muted)]">正在恢复工作区…</div>
        </div>
      )}
    </div>
  );
};


const InternalDragGhost: React.FC = () => {
  const drag = useUiStore((s) => s.internalDrag);
  if (!drag || !drag.active || !drag.cursor) return null;
  const { x, y } = drag.cursor;
  const first = drag.paths[0] ? baseName(drag.paths[0]) : "";
  const target = drag.overDir;
  return (
    <div
      className="fixed z-[450] pointer-events-none select-none"
      style={{
        left: x + 14,
        top: y + 14,
        transform: "translateZ(0)",
      }}
    >
      <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-md bg-[var(--bg-surface)]/95 border border-[var(--accent)] shadow-lg text-[12px] text-[var(--text-primary)] max-w-[320px]">
        {target ? (
          <Folder className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
        ) : (
          <File className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
        )}
        <span className="truncate">
          {drag.paths.length > 1 ? `${drag.paths.length} 个项目` : first}
        </span>
      </div>
      {target && (
        <div className="mt-1 px-2 py-0.5 rounded bg-[var(--bg-toolbar)]/95 border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-muted)] truncate max-w-[320px]">
          拖放到：{target}
        </div>
      )}
    </div>
  );
};
