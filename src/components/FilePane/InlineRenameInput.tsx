import React, { useEffect, useRef, useState } from "react";
import { isImeComposing } from "../../utils/ime";
import { getRenameSelectionRange } from "../../utils/path";

interface InlineRenameInputProps {
  initialName: string;
  isDir: boolean;
  onCommit: (newName: string) => void;
  onCancel: () => void;
  className?: string;
}

export const InlineRenameInput: React.FC<InlineRenameInputProps> = ({
  initialName,
  isDir,
  onCommit,
  onCancel,
  className,
}) => {
  const [value, setValue] = useState(initialName);
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const doneRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const [start, end] = getRenameSelectionRange(initialName, isDir);
    el.setSelectionRange(start, end);
  }, [initialName, isDir]);

  const finishCommit = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    onCommit(value);
  };

  const finishCancel = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    onCancel();
  };

  return (
    <input
      ref={inputRef}
      type="text"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (isImeComposing(e, composingRef)) return;
        if (e.key === "Enter") {
          e.preventDefault();
          finishCommit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          finishCancel();
        }
      }}
      onBlur={() => {
        if (!composingRef.current) {
          finishCommit();
        }
      }}
      spellCheck={false}
      className={
        className ??
        "w-full h-[22px] px-1.5 rounded bg-[var(--bg-input)] border border-[var(--accent)] text-[12.5px] text-[var(--text-primary)] outline-none"
      }
    />
  );
};
