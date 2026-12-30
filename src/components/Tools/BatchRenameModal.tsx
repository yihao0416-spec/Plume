import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowRight, CheckCircle2, Loader2, X } from "lucide-react";
import { api, extractErrorMessage } from "../../api/tauri";
import { usePaneStore } from "../../stores/usePaneStore";
import { useUiStore } from "../../stores/useUiStore";
import type {
  BatchRenamePreviewItem,
  BatchRenameResult,
  BatchRenameRule,
  CaseTransform,
} from "../../types/fs";

const INITIAL_RULE: BatchRenameRule = {
  find: "",
  replace: "",
  useRegex: false,
  caseSensitive: false,
  caseTransform: "none",
  template: "",
  startNumber: 1,
  step: 1,
  padWidth: 2,
  includeExtension: false,
};

export const BatchRenameModal: React.FC = () => {
  const paths = useUiStore((s) => s.batchRenamePaths);
  const setPaths = useUiStore((s) => s.setBatchRenamePaths);

  const [rule, setRule] = useState<BatchRenameRule>(INITIAL_RULE);
  const [items, setItems] = useState<BatchRenamePreviewItem[]>([]);
  const [previewLoading, setPreviewLoading] = useState<boolean>(false);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [executing, setExecuting] = useState<boolean>(false);
  const [result, setResult] = useState<BatchRenameResult | null>(null);
  const seqRef = useRef<number>(0);

  useEffect(() => {
    if (paths) {
      setRule({ ...INITIAL_RULE });
      setItems([]);
      setRuleError(null);
      setResult(null);
      setExecuting(false);
    }
  }, [paths]);

  useEffect(() => {
    if (!paths || paths.length === 0) return;
    const mySeq = ++seqRef.current;
    setPreviewLoading(true);
    setRuleError(null);
    const timer = window.setTimeout(() => {
      api
        .previewBatchRename({ paths, rule })
        .then((preview) => {
          if (seqRef.current !== mySeq) return;
          setItems(preview);
          setPreviewLoading(false);
          setRuleError(null);
        })
        .catch((err) => {
          if (seqRef.current !== mySeq) return;
          setItems([]);
          setRuleError(extractErrorMessage(err));
          setPreviewLoading(false);
        });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [rule, paths]);

  const summary = useMemo(() => {
    const changed = items.filter((i) => i.changed && !i.conflict).length;
    const conflicts = items.filter((i) => i.conflict).length;
    return { changed, conflicts };
  }, [items]);

  if (!paths || paths.length === 0) return null;

  const updateRule = <K extends keyof BatchRenameRule>(key: K, value: BatchRenameRule[K]) => {
    setResult(null);
    setRule((prev) => ({ ...prev, [key]: value }));
  };

  const handleExecute = async () => {
    if (executing || summary.changed === 0 || summary.conflicts > 0) return;
    setExecuting(true);
    try {
      const res = await api.executeBatchRename({ items });
      setResult(res);
      usePaneStore.getState().refreshAllVisibleTabs();
      useUiStore
        .getState()
        .addToast(
          res.errors.length === 0 ? "success" : "warning",
          `批量重命名完成：成功 ${res.succeeded} 项${res.errors.length ? `，失败/跳过 ${res.errors.length} 项` : ""}`
        );
      if (res.errors.length === 0) {
        setItems([]);
      }
    } catch (err) {
      setRuleError(extractErrorMessage(err));
    } finally {
      setExecuting(false);
    }
  };

  const close = () => setPaths(null);

  return (
    <div
      className="fixed inset-0 z-[230] flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !executing) close();
      }}
    >
      <div className="plume-popover rounded-xl w-[min(920px,95vw)] h-[min(760px,90vh)] flex flex-col overflow-hidden">
        <div className="flex items-center justify-between h-[44px] px-4 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] shrink-0">
          <div className="text-[14px] font-semibold text-[var(--text-primary)]">
            批量重命名 <span className="text-[12px] font-normal text-[var(--text-muted)] ml-1">已选 {paths.length} 项</span>
          </div>
          <button
            type="button"
            onClick={close}
            className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] space-y-3 shrink-0">
          {/* Find & replace */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <label className="flex items-center gap-2 text-[12px]">
              <span className="w-16 shrink-0 text-[var(--text-secondary)]">查找内容</span>
              <input
                type="text"
                value={rule.find}
                onChange={(e) => updateRule("find", e.target.value)}
                placeholder="留空则不替换"
                className="flex-1 min-w-0 h-[28px] px-2 rounded-md bg-[var(--bg-input)] border border-[var(--border-subtle)] outline-none focus:border-[var(--accent)] text-[var(--text-primary)]"
              />
            </label>
            <label className="flex items-center gap-2 text-[12px]">
              <span className="w-16 shrink-0 text-[var(--text-secondary)]">替换为</span>
              <input
                type="text"
                value={rule.replace}
                onChange={(e) => updateRule("replace", e.target.value)}
                placeholder={rule.useRegex ? "支持 $1 捕获组" : "替换文本"}
                className="flex-1 min-w-0 h-[28px] px-2 rounded-md bg-[var(--bg-input)] border border-[var(--border-subtle)] outline-none focus:border-[var(--accent)] text-[var(--text-primary)]"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-4 text-[12px] text-[var(--text-secondary)]">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={rule.useRegex}
                onChange={(e) => updateRule("useRegex", e.target.checked)}
                className="accent-[var(--accent)]"
              />
              正则表达式
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={rule.caseSensitive}
                onChange={(e) => updateRule("caseSensitive", e.target.checked)}
                className="accent-[var(--accent)]"
              />
              区分大小写
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={rule.includeExtension}
                onChange={(e) => updateRule("includeExtension", e.target.checked)}
                className="accent-[var(--accent)]"
              />
              查找范围含扩展名
            </label>
            <label className="flex items-center gap-2">
              <span>大小写转换</span>
              <select
                value={rule.caseTransform}
                onChange={(e) => updateRule("caseTransform", e.target.value as CaseTransform)}
                className="h-[26px] px-2 rounded-md bg-[var(--bg-input)] border border-[var(--border-subtle)] text-[var(--text-primary)]"
              >
                <option value="none">不变</option>
                <option value="lower">全部小写</option>
                <option value="upper">全部大写</option>
                <option value="title">首字母大写</option>
              </select>
            </label>
          </div>

          {/* Template & numbering */}
          <div className="flex flex-wrap items-center gap-3 text-[12px] text-[var(--text-secondary)] pt-1 border-t border-[var(--border-subtle)]">
            <label className="flex items-center gap-2 flex-1 min-w-[260px]">
              <span className="shrink-0">命名模板</span>
              <input
                type="text"
                value={rule.template}
                onChange={(e) => updateRule("template", e.target.value)}
                placeholder="可选：如 照片_{n}（留空则使用查找替换）"
                className="flex-1 min-w-0 h-[28px] px-2 rounded-md bg-[var(--bg-input)] border border-[var(--border-subtle)] outline-none focus:border-[var(--accent)] text-[var(--text-primary)]"
              />
            </label>
            <label className="flex items-center gap-1.5">
              <span>起始</span>
              <input
                type="number"
                value={rule.startNumber}
                onChange={(e) => updateRule("startNumber", Number(e.target.value) || 0)}
                className="w-16 h-[28px] px-1.5 rounded-md bg-[var(--bg-input)] border border-[var(--border-subtle)] text-[var(--text-primary)]"
              />
            </label>
            <label className="flex items-center gap-1.5">
              <span>步长</span>
              <input
                type="number"
                value={rule.step}
                onChange={(e) => updateRule("step", Number(e.target.value) || 0)}
                className="w-16 h-[28px] px-1.5 rounded-md bg-[var(--bg-input)] border border-[var(--border-subtle)] text-[var(--text-primary)]"
              />
            </label>
            <label className="flex items-center gap-1.5">
              <span>补零位数</span>
              <input
                type="number"
                min={1}
                max={12}
                value={rule.padWidth}
                onChange={(e) => updateRule("padWidth", Math.max(1, Math.min(12, Number(e.target.value) || 1)))}
                className="w-14 h-[28px] px-1.5 rounded-md bg-[var(--bg-input)] border border-[var(--border-subtle)] text-[var(--text-primary)]"
              />
            </label>
          </div>
          <p className="text-[11px] text-[var(--text-muted)]">
            模板变量：<code className="plume-code-font">{"{name}"}</code> 原名称主体、
            <code className="plume-code-font">{"{ext}"}</code> 扩展名（含点）、
            <code className="plume-code-font">{"{n}"}</code> 序号。模板非空时优先使用模板。
          </p>
        </div>

        {ruleError && (
          <div className="flex items-center gap-2 px-4 py-2 bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] shrink-0">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span className="break-all">{ruleError}</span>
          </div>
        )}

        {result && result.errors.length > 0 && (
          <div className="px-4 py-2 bg-[var(--danger-soft)] text-[var(--danger)] text-[11.5px] max-h-24 overflow-y-auto shrink-0 space-y-0.5">
            {result.errors.map((e, idx) => (
              <div key={idx}>{e}</div>
            ))}
          </div>
        )}

        {result && result.errors.length === 0 && result.succeeded > 0 && (
          <div className="flex items-center gap-2 px-4 py-2 bg-[var(--accent-soft)] text-[var(--accent)] text-[12px] shrink-0">
            <CheckCircle2 className="w-4 h-4" />
            已成功重命名 {result.succeeded} 个项目
          </div>
        )}

        {/* Preview Table */}
        <div className="flex-1 min-h-0 flex flex-col bg-[var(--bg-surface)]">
          <div className="flex items-center justify-between px-4 py-1.5 text-[11.5px] text-[var(--text-muted)] bg-[var(--bg-toolbar)] border-b border-[var(--border-subtle)] shrink-0">
            <span>
              将重命名 {summary.changed} 项
              {summary.conflicts > 0 && (
                <span className="text-[var(--danger)] ml-2">{summary.conflicts} 项存在冲突</span>
              )}
            </span>
            {previewLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent)]" />}
          </div>
          <div className="flex-1 overflow-auto min-h-0">
            <table className="w-full text-[12px] border-collapse">
              <thead className="sticky top-0 bg-[var(--bg-toolbar)] text-[var(--text-secondary)] z-10">
                <tr>
                  <th className="text-left font-medium px-4 py-1.5 w-[42%] border-b border-[var(--border-subtle)]">原名称</th>
                  <th className="w-8 border-b border-[var(--border-subtle)]"></th>
                  <th className="text-left font-medium px-4 py-1.5 border-b border-[var(--border-subtle)]">新名称 / 状态</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it, idx) => (
                  <tr key={`${it.originalPath}-${idx}`} className="hover:bg-[var(--bg-hover)]/60">
                    <td className="px-4 py-1.5 text-[var(--text-primary)] truncate max-w-0" title={it.originalPath}>
                      {it.originalName}
                    </td>
                    <td className="text-center text-[var(--text-muted)]">
                      <ArrowRight className="w-3.5 h-3.5 inline" />
                    </td>
                    <td className={`px-4 py-1.5 ${it.conflict ? "text-[var(--danger)]" : it.changed ? "text-[var(--text-primary)] font-medium" : "text-[var(--text-muted)]"}`}>
                      <div className="truncate" title={it.newName}>
                        {it.newName}
                      </div>
                      {it.conflict && <div className="text-[11px] opacity-90">{it.conflict}</div>}
                    </td>
                  </tr>
                ))}
                {items.length === 0 && !previewLoading && !ruleError && (
                  <tr>
                    <td colSpan={3} className="py-10 text-center text-[var(--text-muted)]">
                      输入查找内容或模板以预览新名称
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 h-[48px] px-4 border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] shrink-0">
          <button
            type="button"
            onClick={close}
            className="px-3.5 py-1.5 rounded-md text-[12px] border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)]"
          >
            关闭
          </button>
          <button
            type="button"
            disabled={executing || previewLoading || summary.changed === 0 || summary.conflicts > 0}
            onClick={() => void handleExecute()}
            className="flex items-center gap-1.5 px-4 py-1.5 rounded-md text-[12px] font-medium bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-45 disabled:cursor-not-allowed"
          >
            {executing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            执行重命名（{summary.changed}）
          </button>
        </div>
      </div>
    </div>
  );
};
