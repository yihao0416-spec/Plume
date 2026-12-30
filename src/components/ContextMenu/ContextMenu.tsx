import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Archive,
  Code2,
  Copy,
  FileSignature,
  Eye,
  ExternalLink,
  FileArchive,
  FilePlus2,
  FolderOutput,
  FolderPlus,
  FolderSearch,
  Info,
  Link2,
  ClipboardPaste,
  Pencil,
  PieChart,
  Pin,
  PinOff,
  Scissors,
  SquareTerminal,
  CheckSquare,
  TextCursorInput,
  Trash2,
} from "lucide-react";
import { api, extractErrorMessage } from "../../api/tauri";
import { useDriveStore } from "../../stores/useDriveStore";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import {
  copyPathsAsText,
  cutSelectedToClipboard,
  copySelectedToClipboard,
  openEntryAction,
  pasteFromClipboard,
  requestPermanentDelete,
  trashSelectedAction,
} from "../../utils/fileActions";
import { isArchiveExt, joinPath } from "../../utils/path";

interface MenuItemProps {
  icon: React.ReactNode;
  label: string;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

const MenuItem: React.FC<MenuItemProps> = ({
  icon,
  label,
  shortcut,
  danger,
  disabled,
  onClick,
}) => (
  <button
    type="button"
    disabled={disabled}
    onClick={() => {
      if (!disabled) onClick();
    }}
    className={`w-full flex items-center gap-2.5 px-3 h-[30px] plume-menu-item text-left text-[12.5px] transition-colors ${
      disabled
        ? "opacity-40 cursor-default text-[var(--text-muted)]"
        : danger
          ? "text-[var(--danger)] hover:bg-[var(--danger-soft)] focus:bg-[var(--danger-soft)] focus:outline-none"
          : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)] focus:outline-none"
    }`}
  >
    <span className="w-4 h-4 flex items-center justify-center shrink-0 opacity-85">
      {icon}
    </span>
    <span className="flex-1 truncate">{label}</span>
    {shortcut && (
      <span className="text-[11px] text-[var(--text-muted)] ml-3 shrink-0">
        {shortcut}
      </span>
    )}
  </button>
);

const Separator: React.FC = () => (
  <div className="my-1 mx-2 h-px bg-[var(--border-subtle)]" />
);

export const ContextMenu: React.FC = () => {
  const menu = useUiStore((s) => s.contextMenu);
  const closeContextMenu = useUiStore((s) => s.closeContextMenu);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; compactRows: boolean }>({
    left: 0,
    top: 0,
    compactRows: false,
  });

  useLayoutEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    const rect = el?.getBoundingClientRect();
    const w = rect?.width || 248;
    const h = rect?.height || 400;
    const left = Math.max(
      8,
      Math.min(menu.x, window.innerWidth - w - 8)
    );
    const top = Math.max(
      8,
      Math.min(menu.y, window.innerHeight - h - 8)
    );
    const compactRows = (rect?.height || 400) > window.innerHeight - 20;
    setPos({ left, top, compactRows });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    window.requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    });
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (menuRef.current && target && !menuRef.current.contains(target)) {
        closeContextMenu();
      }
    };
    const onBlur = () => closeContextMenu();
    const onResize = () => closeContextMenu();

    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onResize);
    };
  }, [menu, closeContextMenu]);

  if (!menu) return null;

  const { paneId, targetDir, targetEntry } = menu;
  const targetPaths = (() => {
    if (!targetEntry) return [] as string[];
    const targetFull = joinPath(targetDir, targetEntry.name);
    const inSelection = menu.selectedEntries.some(
      (e) => e.name === targetEntry.name
    );
    if (inSelection && menu.selectedEntries.length > 0) {
      return menu.selectedEntries.map((e) => joinPath(targetDir, e.name));
    }
    return [targetFull];
  })();

  const fullPath = targetEntry ? joinPath(targetDir, targetEntry.name) : null;
  const singleTarget = targetPaths.length === 1 ? targetPaths[0] : null;
  const pasteDest =
    targetEntry?.isDir && fullPath ? fullPath : targetDir;

  const run = (fn: () => void | Promise<void>) => () => {
    closeContextMenu();
    try {
      void Promise.resolve(fn()).catch((err) => {
        useUiStore
          .getState()
          .addToast("error", extractErrorMessage(err));
      });
    } catch (err) {
      useUiStore.getState().addToast("error", extractErrorMessage(err));
    }
  };

  const handleExtract = (createSubfolder: boolean) =>
    run(async () => {
      if (!fullPath) return;
      const ui = useUiStore.getState();
      ui.addToast("info", "正在解压文件…");
      try {
        await api.extractWithArchiver({
          archivePath: fullPath,
          destDir: targetDir,
          createSubfolder,
        });
        useUiStore.getState().addToast("success", "解压完成");
        usePaneStore.getState().refreshAllVisibleTabs();
      } catch (err) {
        useUiStore
          .getState()
          .addToast("error", `解压失败：${extractErrorMessage(err)}`);
      }
    });

  const openNewTab = (dirPath: string) =>
    run(() => {
      usePaneStore.getState().openTab(paneId, dirPath);
    });

  const startInlineRename = (name: string) =>
    run(() => {
      const ps = usePaneStore.getState();
      ps.setActivePane(paneId);
      ps.startRename(paneId, name);
    });

  const isPinned =
    targetEntry?.isDir && fullPath
      ? useDriveStore.getState().isPinned(fullPath)
      : false;

  return (
    <div
      ref={menuRef}
      tabIndex={-1}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        const el = menuRef.current;
        if (!el) return;
        const items = Array.from(el.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        if (items.length === 0) return;
        const cur = items.indexOf(document.activeElement as HTMLButtonElement);
        if (
          e.key === "ArrowDown" ||
          e.key === "ArrowUp" ||
          e.key === "Home" ||
          e.key === "End"
        ) {
          e.preventDefault();
          e.stopPropagation();
          const next =
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? items.length - 1
                : e.key === "ArrowDown"
                  ? (cur + 1) % items.length
                  : cur <= 0
                    ? items.length - 1
                    : cur - 1;
          const target = items[next];
          if (target) {
            target.focus();
            target.scrollIntoView({ block: "nearest" });
          }
        }
      }}
      className={`fixed z-[300] w-[248px] max-h-[calc(100vh-16px)] overflow-y-auto plume-popover rounded-lg py-1 outline-none ${pos.compactRows ? "plume-menu-compact" : ""}`}
      role="menu"
    >
      {targetEntry && (
        <>
          <MenuItem
            icon={<ExternalLink className="w-3.5 h-3.5" />}
            label="打开"
            shortcut="Enter"
            onClick={run(() =>
              openEntryAction(paneId, targetEntry)
            )}
          />
          {targetEntry.isDir && singleTarget && (
            <MenuItem
              icon={<FolderPlus className="w-3.5 h-3.5" />}
              label="在新标签页打开"
              onClick={openNewTab(singleTarget)}
            />
          )}
          {!targetEntry.isDir && targetPaths.length === 1 && fullPath && (
            <MenuItem
              icon={<Eye className="w-3.5 h-3.5" />}
              label="快速预览"
              shortcut="Space"
              onClick={run(() =>
                useUiStore.getState().setQuickLookPath(fullPath)
              )}
            />
          )}
          <Separator />
        </>
      )}

      {targetPaths.length > 0 && (
        <>
          <MenuItem
            icon={<Scissors className="w-3.5 h-3.5" />}
            label={`剪切${targetPaths.length > 1 ? ` (${targetPaths.length})` : ""}`}
            shortcut="Ctrl+X"
            onClick={run(() =>
              cutSelectedToClipboard(paneId, targetPaths)
            )}
          />
          <MenuItem
            icon={<Copy className="w-3.5 h-3.5" />}
            label={`复制${targetPaths.length > 1 ? ` (${targetPaths.length})` : ""}`}
            shortcut="Ctrl+C"
            onClick={run(() =>
              copySelectedToClipboard(paneId, targetPaths)
            )}
          />
        </>
      )}
      <MenuItem
        icon={<ClipboardPaste className="w-3.5 h-3.5" />}
        label="粘贴"
        shortcut="Ctrl+V"
        onClick={run(() => pasteFromClipboard(paneId, pasteDest))}
      />
      <Separator />

      {targetPaths.length === 1 && targetEntry && (
        <MenuItem
          icon={<Pencil className="w-3.5 h-3.5" />}
          label="重命名"
          shortcut="F2"
          onClick={startInlineRename(targetEntry.name)}
        />
      )}
      {targetPaths.length > 0 && (
        <MenuItem
          icon={<TextCursorInput className="w-3.5 h-3.5" />}
          label={`批量重命名${targetPaths.length > 1 ? ` (${targetPaths.length})` : ""}`}
          onClick={run(() =>
            useUiStore.getState().setBatchRenamePaths(targetPaths)
          )}
        />
      )}
      {targetPaths.length > 0 && <Separator />}
      {targetPaths.length > 0 && (
        <>
          <MenuItem
            icon={<Trash2 className="w-3.5 h-3.5" />}
            label="移入回收站"
            shortcut="Del"
            onClick={run(() =>
              trashSelectedAction(paneId, targetPaths)
            )}
          />
          <MenuItem
            icon={<Trash2 className="w-3.5 h-3.5" />}
            label="彻底删除"
            shortcut="Shift+Del"
            danger
            onClick={run(() =>
              requestPermanentDelete(paneId, targetPaths)
            )}
          />
          <Separator />
          {targetEntry && (
            <MenuItem
              icon={<FileSignature className="w-3.5 h-3.5" />}
              label="复制文件名"
              onClick={run(async () => {
                const names = (
                  targetPaths.length > 1
                    ? menu.selectedEntries.map((e) => e.name)
                    : [targetEntry.name]
                ).join("\r\n");
                try {
                  await navigator.clipboard.writeText(names);
                  useUiStore.getState().addToast("success", "已复制文件名");
                } catch {
                  useUiStore.getState().addToast("error", "复制文件名失败");
                }
              })}
            />
          )}
          <MenuItem
            icon={<Link2 className="w-3.5 h-3.5" />}
            label="复制完整路径"
            onClick={run(() => copyPathsAsText(targetPaths))}
          />
        </>
      )}

      <MenuItem
        icon={<FolderPlus className="w-3.5 h-3.5" />}
        label="新建文件夹"
        onClick={run(() =>
          useUiStore.getState().setNewItemDialog({
            kind: "folder",
            parentPath: targetDir,
            paneId,
          })
        )}
      />
      <MenuItem
        icon={<FilePlus2 className="w-3.5 h-3.5" />}
        label="新建文本文档"
        onClick={run(() =>
          useUiStore.getState().setNewItemDialog({
            kind: "file",
            parentPath: targetDir,
            paneId,
          })
        )}
      />
      {!targetEntry && (
        <>
          <Separator />
          <MenuItem
            icon={<CheckSquare className="w-3.5 h-3.5" />}
            label="全选"
            shortcut="Ctrl+A"
            onClick={run(() => usePaneStore.getState().selectAll(paneId))}
          />
        </>
      )}
      <Separator />

      {targetPaths.length > 0 && (
        <MenuItem
          icon={<Archive className="w-3.5 h-3.5" />}
          label="压缩为 ZIP / 7z…"
          onClick={run(() =>
            useUiStore.getState().setCompressDialog({
              paths: targetPaths,
              destDir: targetDir,
            })
          )}
        />
      )}

      {targetEntry && !targetEntry.isDir && isArchiveExt(targetEntry.extension) && fullPath && (
        <>
          <MenuItem
            icon={<FileArchive className="w-3.5 h-3.5" />}
            label="解压到当前目录"
            onClick={handleExtract(false)}
          />
          <MenuItem
            icon={<FolderOutput className="w-3.5 h-3.5" />}
            label="解压到子文件夹"
            onClick={handleExtract(true)}
          />
        </>
      )}

      {targetEntry?.isDir && fullPath && (
        <>
          <Separator />
          <MenuItem
            icon={
              isPinned ? (
                <PinOff className="w-3.5 h-3.5" />
              ) : (
                <Pin className="w-3.5 h-3.5" />
              )
            }
            label={isPinned ? "从侧栏取消固定" : "固定到侧栏"}
            onClick={run(() => {
              const ds = useDriveStore.getState();
              if (ds.isPinned(fullPath)) ds.unpinFolder(fullPath);
              else ds.pinFolder(fullPath);
            })}
          />
        </>
      )}

      <Separator />
      <MenuItem
        icon={<PieChart className="w-3.5 h-3.5" />}
        label="分析体积"
        onClick={run(() =>
          useUiStore
            .getState()
            .setFolderSizePath(
              targetEntry?.isDir && fullPath ? fullPath : targetDir
            )
        )}
      />
      <MenuItem
        icon={<SquareTerminal className="w-3.5 h-3.5" />}
        label="在终端打开"
        onClick={run(() =>
          api.openInTerminal({
            dirPath: targetEntry?.isDir && fullPath ? fullPath : targetDir,
          })
        )}
      />
      <MenuItem
        icon={<Code2 className="w-3.5 h-3.5" />}
        label="在 VS Code 中打开"
        onClick={run(() =>
          api.openInVscode({ path: fullPath ?? targetDir })
        )}
      />
      {fullPath && (
        <MenuItem
          icon={<FolderSearch className="w-3.5 h-3.5" />}
          label="在资源管理器中显示"
          onClick={run(() => api.revealInExplorer({ path: fullPath }))}
        />
      )}
      {fullPath && (
        <MenuItem
          icon={<Info className="w-3.5 h-3.5" />}
          label="属性"
          onClick={run(() => api.showProperties({ path: fullPath }))}
        />
      )}
    </div>
  );
};
