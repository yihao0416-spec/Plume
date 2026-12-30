import React, { useRef, useState } from "react";

interface DragSplitterProps {
  title?: string;
  onDragStart?: () => void;
  onDragMove: (deltaX: number) => void;
  onDoubleClick?: () => void;
}

export const DragSplitter: React.FC<DragSplitterProps> = ({
  title,
  onDragStart,
  onDragMove,
  onDoubleClick,
}) => {
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(false);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      title={title ?? "拖动调整宽度（双击恢复默认）"}
      onDoubleClick={onDoubleClick}
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        onDragStart?.();
        const startX = e.clientX;
        let lastX = startX;
        draggingRef.current = true;
        setDragging(true);
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";

        const cleanup = () => {
          draggingRef.current = false;
          setDragging(false);
          document.body.style.cursor = "";
          document.body.style.userSelect = "";
          window.removeEventListener("mousemove", onMove, true);
          window.removeEventListener("mouseup", onUp, true);
          window.removeEventListener("blur", onUp, true);
        };

        const onMove = (ev: MouseEvent) => {
          if ((ev.buttons & 1) === 0) {
            cleanup();
            return;
          }
          // Deliver incremental deltas so parent clamps smoothly at bounds.
          const dx = ev.clientX - lastX;
          lastX = ev.clientX;
          if (dx !== 0) onDragMove(dx);
        };

        const onUp = () => {
          cleanup();
        };

        window.addEventListener("mousemove", onMove, true);
        window.addEventListener("mouseup", onUp, true);
        window.addEventListener("blur", onUp, true);
      }}
      className={`w-[7px] -mx-[3px] shrink-0 cursor-col-resize relative z-20 flex items-center justify-center select-none group ${
        dragging ? "cursor-col-resize" : ""
      }`}
    >
      <div
        className={`h-full transition-colors duration-150 ${
          dragging
            ? "w-[2px] bg-[var(--accent)]"
            : "w-px bg-[var(--border-subtle)] group-hover:w-[2px] group-hover:bg-[var(--accent)]/70"
        }`}
      />
    </div>
  );
};
