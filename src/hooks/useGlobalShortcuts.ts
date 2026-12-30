import { useEffect } from "react";
import { getVisibleEntries, usePaneStore } from "../stores/usePaneStore";
import { useTransferStore } from "../stores/useTransferStore";
import { useUiStore } from "../stores/useUiStore";
import { copySelectedToClipboard, cutSelectedToClipboard, getSelectedEntries, openEntryAction, pasteFromClipboard, requestPermanentDelete, trashSelectedAction, resolveEnterTarget } from "../utils/fileActions";
import { isEditableTarget, isImeComposing } from "../utils/ime";
import { computeGridNavTarget, gridColumnState } from "../utils/gridNav";
import { computeGridMetrics } from "../utils/thumbPlan";
import { isThisPcPath, joinPath } from "../utils/path";
import { typeAheadMatcher } from "../utils/typeAhead";

export function useGlobalShortcuts(): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // 100% IME safety: ignore everything while composing
      if (isImeComposing(e)) return;

      const ui = useUiStore.getState();
      const paneStore = usePaneStore.getState();
      const activePane = paneStore.activePaneId;
      const activeTab = paneStore.getActiveTab(activePane);
      const editable = isEditableTarget(e.target);

      const ctrl = e.ctrlKey && !e.metaKey;
      const alt = e.altKey;
      const shift = e.shiftKey;
      const key = e.key;
      const lower = key.toLowerCase();

      // Always-available global modal/focus shortcuts
      if (ctrl && shift && lower === "f") {
        e.preventDefault();
        ui.setSearchModalOpen(true);
        return;
      }

      if (ctrl && !shift && !alt && lower === "l") {
        e.preventDefault();
        ui.triggerAddressBarFocus();
        return;
      }

      if (ctrl && !shift && !alt && lower === "f") {
        e.preventDefault();
        ui.triggerFilterFocus();
        return;
      }

      if (ctrl && !alt && (key === "=" || key === "+")) {
        e.preventDefault();
        ui.applyZoomDirection(1);
        return;
      }
      if (ctrl && !alt && (key === "-" || key === "_")) {
        e.preventDefault();
        ui.applyZoomDirection(-1);
        return;
      }
      if (ctrl && !alt && key === "0") {
        e.preventDefault();
        ui.resetZoom();
        return;
      }

      if (key === "Escape") {
        if (ui.contextMenu) {
          e.preventDefault();
          ui.closeContextMenu();
          return;
        }
        if (ui.quickLookPath) {
          e.preventDefault();
          ui.setQuickLookPath(null);
          return;
        }
        if (ui.searchModalOpen) {
          e.preventDefault();
          ui.setSearchModalOpen(false);
          return;
        }
        if (ui.batchRenamePaths) {
          e.preventDefault();
          ui.setBatchRenamePaths(null);
          return;
        }
        if (ui.folderSizePath) {
          e.preventDefault();
          ui.setFolderSizePath(null);
          return;
        }
        if (ui.confirmDeletePaths) {
          e.preventDefault();
          ui.setConfirmDeletePaths(null);
          return;
        }
        if (ui.newItemDialog) {
          e.preventDefault();
          ui.setNewItemDialog(null);
          return;
        }
        if (ui.compressDialog) {
          e.preventDefault();
          ui.setCompressDialog(null);
          return;
        }
        if (activeTab.renamingName) {
          e.preventDefault();
          paneStore.cancelRename(activePane);
          return;
        }
        if (editable && e.target instanceof HTMLElement) {
          e.target.blur();
          return;
        }
        if (activeTab.selectedNames.size > 0) {
          paneStore.clearSelection(activePane);
        }
        return;
      }

      // If any modal dialog is open, don't execute underlying file-pane hotkeys
      const modalOpen = Boolean(
        ui.searchModalOpen ||
          ui.batchRenamePaths ||
          ui.folderSizePath ||
          ui.confirmDeletePaths ||
          ui.newItemDialog ||
          ui.compressDialog ||
          useTransferStore.getState().activeConflict
      );

      if (ui.contextMenu) {
        if (key === " ") {
          // Let Space toggle QuickLook even from context menu, closing menu first
          ui.closeContextMenu();
        } else {
          return;
        }
      }

      // Space toggles QuickLook closed even when QuickLook is open
      if (key === " " && !ctrl && !alt && !shift && !editable && !modalOpen) {
        if (ui.quickLookPath) {
          e.preventDefault();
          ui.setQuickLookPath(null);
          return;
        }
        const { focusedEntry, dirPath } = getSelectedEntries(activePane);
        if (focusedEntry) {
          e.preventDefault();
          ui.setQuickLookPath(joinPath(dirPath, focusedEntry.name));
        }
        return;
      }

      if (modalOpen || ui.quickLookPath || editable) {
        return;
      }

      // Tab management
      if (ctrl && !alt && !shift && lower === "t") {
        e.preventDefault();
        paneStore.openTab(activePane);
        return;
      }
      if (ctrl && !alt && !shift && lower === "w") {
        e.preventDefault();
        paneStore.closeTab(activePane, activeTab.id);
        return;
      }
      if (ctrl && key === "Tab") {
        e.preventDefault();
        paneStore.cycleTab(activePane, shift ? -1 : 1);
        return;
      }

      // Dual-pane toggle
      if (key === "F3" && !ctrl && !alt && !shift) {
        e.preventDefault();
        ui.toggleDualPane();
        return;
      }

      // History & parent navigation
      if (alt && key === "ArrowLeft") {
        e.preventDefault();
        void paneStore.goBack(activePane);
        return;
      }
      if (alt && key === "ArrowRight") {
        e.preventDefault();
        void paneStore.goForward(activePane);
        return;
      }
      if ((alt && key === "ArrowUp") || (key === "Backspace" && !ctrl && !alt)) {
        e.preventDefault();
        void paneStore.goUp(activePane);
        return;
      }

      // Refresh
      if (key === "F5" && !ctrl && !alt && !shift) {
        e.preventDefault();
        void paneStore.refreshTab(activePane, undefined, true, true);
        return;
      }

      // Rename
      if (key === "F2" && !ctrl && !alt && !shift) {
        e.preventDefault();
        paneStore.startRename(activePane);
        return;
      }

      // Clipboard Copy / Cut / Paste
      if (ctrl && !alt && !shift && lower === "c") {
        e.preventDefault();
        void copySelectedToClipboard(activePane);
        return;
      }
      if (ctrl && !alt && !shift && lower === "x") {
        e.preventDefault();
        void cutSelectedToClipboard(activePane);
        return;
      }
      if (ctrl && !alt && !shift && lower === "v") {
        e.preventDefault();
        void pasteFromClipboard(activePane);
        return;
      }

      // Delete / Shift+Delete
      if (key === "Delete" && !ctrl && !alt) {
        e.preventDefault();
        if (shift) {
          requestPermanentDelete(activePane);
        } else {
          void trashSelectedAction(activePane);
        }
        return;
      }

      // Select all
      if (ctrl && !alt && !shift && lower === "a") {
        e.preventDefault();
        paneStore.selectAll(activePane);
        return;
      }

      // Keyboard list navigation
      const visible = getVisibleEntries(activeTab);
      if (visible.length === 0) return;

      if (key === "Enter" && !ctrl && !alt && !shift) {
        const target = resolveEnterTarget(
          activeTab.selectedNames,
          activeTab.focusIndex,
          visible
        );
        if (target) {
          e.preventDefault();
          void openEntryAction(activePane, target);
        }
        return;
      }

      const arrowDirKey =
        !ctrl && !alt && (key === "ArrowLeft" || key === "ArrowRight");
      const verticalNavKey =
        !ctrl &&
        !alt &&
        ["ArrowDown", "ArrowUp", "Home", "End", "PageDown", "PageUp"].includes(key);
      const isGridNavKey =
        (ui.viewMode === "grid" && (arrowDirKey || verticalNavKey)) ||
        (ui.viewMode !== "grid" && verticalNavKey);

      const moveFocus = (nextIdx: number) => {
        const clamped = Math.max(0, Math.min(visible.length - 1, nextIdx));
        if (shift) {
          paneStore.selectRange(activePane, clamped);
        } else {
          paneStore.selectSingle(activePane, clamped);
        }
      };

      if (isGridNavKey) {
        e.preventDefault();
        if (ui.viewMode === "grid") {
          const cols = gridColumnState[activePane] || 4;
          const paneEl = document.querySelector(`[data-pane-id="${activePane}"]`);
          const scroller =
            paneEl?.querySelector<HTMLElement>("[data-grid-scroll='true']") ??
            paneEl?.querySelector<HTMLElement>(".overflow-auto");
          const gm = computeGridMetrics(ui.thumbnailSize, scroller?.clientWidth || 800);
          const vpRows = scroller
            ? Math.max(1, Math.floor((scroller.clientHeight - gm.padding * 2) / (gm.rowHeight + gm.gap)))
            : 3;
          const next = computeGridNavTarget({
            currentIndex: activeTab.focusIndex,
            totalItems: visible.length,
            columns: cols,
            key,
            viewportRows: vpRows,
          });
          if (next >= 0) moveFocus(next);
        } else {
          if (key === "ArrowLeft" || key === "ArrowRight") return;
          const next = computeGridNavTarget({
            currentIndex: activeTab.focusIndex,
            totalItems: visible.length,
            columns: 1,
            key,
            viewportRows: 15,
          });
          if (next >= 0) moveFocus(next);
        }
        return;
      }

      // Type-ahead quick prefix jump (non-IME, non-editable, non-modal).
      if (
        !ctrl &&
        !alt &&
        !e.metaKey &&
        key.length === 1 &&
        key !== " " &&
        !activeTab.renamingName &&
        !isThisPcPath(activeTab.path)
      ) {
        e.preventDefault();
        const names = visible.map((v) => v.name);
        const matchIdx = typeAheadMatcher.feed(key, names, activeTab.focusIndex);
        if (matchIdx >= 0) {
          paneStore.selectSingle(activePane, matchIdx);
        }
        return;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
