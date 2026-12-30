import React, { useEffect, useRef, useState } from "react";
import { FilePlus2, FolderPlus, Loader2, X } from "lucide-react";
import { api, extractErrorMessage } from "../../api/tauri";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import { isImeComposing } from "../../utils/ime";
import { getRenameSelectionRange } from "../../utils/path";

function nextAvailableName(existing: Set<string>, base: string, ext = ""): string {
  const lowerSet = new Set(Array.from(existing, (n) => n.toLowerCase()));
  const first = `${base}${ext}`;
  if (!lowerSet.has(first.toLowerCase())) return first;
  for (let i = 2; i < 10000; i++) {
    const candidate = `${base} (${i})${ext}`;
    if (!lowerSet.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} (${Date.now()})${ext}`;
}

export const NewItemDialog: React.FC = () => {
  const dialog = useUiStore((s) => s.newItemDialog);
  const setDialog = useUiStore((s) => s.setNewItemDialog);

  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef<boolean>(false);
  const busyRef = useRef(false);

  useEffect(() => {
    if (dialog) {
      busyRef.current = false;
      setBusy(false);
      setError(null);
      const tab = usePaneStore.getState().getActiveTab(dialog.paneId);
      const existing = new Set(tab.entries.map((e) => e.name));
      const initial =
        dialog.kind === "folder"
          ? nextAvailableName(existing, "新建文件夹")
          : nextAvailableName(existing, "新建文本文档", ".txt");
      setName(initial);
      window.setTimeout(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        if (dialog.kind === "file") {
          const [s, e] = getRenameSelectionRange(initial, false);
          el.setSelectionRange(s, e);
        } else {
          el.select();
        }
      }, 30);
    }
  }, [dialog]);

  if (!dialog) return null;

  const close = () => {
    if (!busyRef.current) setDialog(null);
  };

  const submit = async () => {
    if (busyRef.current) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError("名称不能为空");
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const created =
        dialog.kind === "folder"
          ? await api.createFolder({
              parentPath: dialog.parentPath,
              name: trimmed,
            })
          : await api.createFile({
              parentPath: dialog.parentPath,
              name: trimmed,
            });
      useUiStore.getState().addToast("success", `已创建：${created.name}`);
      setDialog(null);
      await usePaneStore
        .getState()
        .navigateAndHighlight(
          dialog.paneId,
          dialog.parentPath,
          created.name
        );
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const Icon = dialog.kind === "folder" ? FolderPlus : FilePlus2;

  return (
    <div
      className="fixed inset-0 z-[250] flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="plume-popover rounded-xl w-[min(420px,94vw)] overflow-hidden">
        <div className="flex items-center justify-between h-[44px] px-4 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)]">
          <div className="flex items-center gap-2">
            <Icon className="w-4 h-4 text-[var(--accent)]" />
            <span className="text-[13.5px] font-semibold">
              {dialog.kind === "folder" ? "新建文件夹" : "新建文件"}
            </span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={close}
            className="p-1.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (isImeComposing(e, composingRef)) return;
            void submit();
          }}
          className="p-4 space-y-3"
        >
          <div className="text-[11px] text-[var(--text-muted)] truncate" title={dialog.parentPath}>
            位置：{dialog.parentPath}
          </div>
          <input
            ref={inputRef}
            type="text"
            value={name}
            disabled={busy}
            onChange={(e) => {
              setName(e.target.value);
              if (error) setError(null);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && isImeComposing(e, composingRef)) {
                e.preventDefault();
              }
            }}
            placeholder={dialog.kind === "folder" ? "文件夹名称" : "文件名（含扩展名）"}
            className="w-full h-9 px-3 rounded-md bg-[var(--bg-input)] border border-[var(--border-strong)] text-[13px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
          />
          {error && (
            <div className="px-3 py-2 rounded-md bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] break-all">
              {error}
            </div>
          )}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={busy}
              onClick={close}
              className="px-3.5 h-8 rounded-md border border-[var(--border-subtle)] text-[12.5px] hover:bg-[var(--bg-hover)] text-[var(--text-primary)]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={busy}
              className="px-4 h-8 rounded-md bg-[var(--accent)] text-white text-[12.5px] font-medium hover:opacity-90 disabled:opacity-60 flex items-center gap-1.5"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              创建
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
