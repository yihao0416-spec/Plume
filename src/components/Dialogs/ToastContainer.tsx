import React from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
} from "lucide-react";
import { useUiStore } from "../../stores/useUiStore";

const KIND_STYLE: Record<
  "info" | "success" | "warning" | "error",
  { icon: React.ReactNode; accent: string }
> = {
  info: {
    icon: <Info className="w-4 h-4 text-[var(--accent)]" />,
    accent: "border-l-[var(--accent)]",
  },
  success: {
    icon: <CheckCircle2 className="w-4 h-4 text-[var(--success)]" />,
    accent: "border-l-[var(--success)]",
  },
  warning: {
    icon: <AlertTriangle className="w-4 h-4 text-[var(--warning)]" />,
    accent: "border-l-[var(--warning)]",
  },
  error: {
    icon: <AlertCircle className="w-4 h-4 text-[var(--danger)]" />,
    accent: "border-l-[var(--danger)]",
  },
};

export const ToastContainer: React.FC = () => {
  const toasts = useUiStore((s) => s.toasts);
  const removeToast = useUiStore((s) => s.removeToast);

  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="fixed bottom-9 right-3 z-[400] flex flex-col gap-2 pointer-events-none max-w-[min(400px,90vw)]"
    >
      {toasts.map((t) => {
        const style = KIND_STYLE[t.kind] ?? KIND_STYLE.info;
        return (
          <div
            key={t.id}
            role="status"
            className={`plume-popover rounded-md border-l-[3px] ${style.accent} px-3 py-2.5 flex items-start gap-2.5 pointer-events-auto shadow-lg`}
          >
            <span className="shrink-0 mt-0.5">{style.icon}</span>
            <div className="flex-1 min-w-0 text-[12.5px] text-[var(--text-primary)] break-words leading-snug select-text">
              {t.message}
            </div>
            <button
              type="button"
              aria-label="关闭通知"
              onClick={() => removeToast(t.id)}
              className="p-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
