export const gridColumnState: { left: number; right: number } = { left: 4, right: 4 };

/**
 * Exact on-screen rect of the centered tile inside column `col` of a grid row.
 * Shared by marquee hit-testing so empty track space to the right of a centered
 * maxWidth tile never selects it.
 */
export function computeTileTrackRect(params: {
  firstColX: number;
  col: number;
  colPitch: number;
  trackWidth: number;
  tileMaxWidth?: number;
  top: number;
  height: number;
}): { left: number; right: number; top: number; bottom: number } {
  const trackW = Math.max(1, params.trackWidth);
  const effW =
    params.tileMaxWidth !== undefined && params.tileMaxWidth > 0
      ? Math.min(trackW, params.tileMaxWidth)
      : trackW;
  const inset = (trackW - effW) / 2;
  const left = params.firstColX + params.col * params.colPitch + inset;
  return {
    left,
    right: left + effW,
    top: params.top,
    bottom: params.top + params.height,
  };
}

export interface GridNavInput {
  currentIndex: number;
  totalItems: number;
  columns: number;
  key: string;
  viewportRows?: number;
}

/**
 * Pure 2D grid arrow/page navigation matching Windows Explorer grid semantics:
 *  - Left / Right move by 1 within bounds.
 *  - Up / Down move by `columns` across rows.
 *  - PageUp / PageDown move by `viewportRows * columns`.
 *  - Always clamped to [0, totalItems - 1]; returns -1 if empty.
 */
export function computeGridNavTarget(input: GridNavInput): number {
  const total = Math.max(0, Math.floor(input.totalItems || 0));
  if (total === 0) return -1;
  const cols = Math.max(1, Math.floor(input.columns || 1));
  const cur = input.currentIndex;
  const vpRows = Math.max(1, Math.floor(input.viewportRows || 3));
  const pageStep = Math.max(cols, cols * vpRows);

  switch (input.key) {
    case "ArrowRight":
      return cur < 0 ? 0 : Math.min(total - 1, cur + 1);
    case "ArrowLeft":
      return cur < 0 ? Math.min(total - 1, 0) : Math.max(0, cur - 1);
    case "ArrowDown":
      return cur < 0 ? 0 : Math.min(total - 1, cur + cols);
    case "ArrowUp":
      return cur < 0 ? total - 1 : Math.max(0, cur - cols);
    case "PageDown":
      return cur < 0 ? 0 : Math.min(total - 1, cur + pageStep);
    case "PageUp":
      return cur < 0 ? 0 : Math.max(0, cur - pageStep);
    case "Home":
      return 0;
    case "End":
      return total - 1;
    default:
      return cur;
  }
}

/**
 * Computes selected indices inside a marquee rectangle given exact grid geometry.
 * Returns array of indices into `totalItems` (bounded, ascending).
 */
export function computeMarqueeIndices(params: {
  rectX: number;
  rectY: number;
  rectW: number;
  rectH: number;
  totalItems: number;
  columns: number;
  rowPitch: number;
  firstColX: number;
  colPitch: number;
  itemWidth: number;
  itemHeight: number;
  /** Top offset of row 0 inside the coordinate space (e.g. grid canvas padding). */
  topOffset?: number;
  /** Max width of the centered tile inside its grid column track (defaults to full column width). */
  tileMaxWidth?: number;
}): number[] {
  const total = Math.max(0, Math.floor(params.totalItems));
  const cols = Math.max(1, Math.floor(params.columns));
  if (total === 0 || params.rectW <= 0 || params.rectH <= 0) return [];
  if (params.rowPitch <= 0 || params.colPitch <= 0) return [];

  const topOffset = params.topOffset ?? 0;
  const x1 = params.rectX;
  const x2 = params.rectX + params.rectW;
  const y1 = params.rectY;
  const y2 = params.rectY + params.rectH;
  const lastRowIndex = Math.floor((total - 1) / cols);

  const firstRow = Math.max(0, Math.floor((y1 - topOffset) / params.rowPitch));
  const lastRow = Math.min(
    lastRowIndex,
    Math.floor((y2 - topOffset) / params.rowPitch)
  );

  const out: number[] = [];
  for (let r = firstRow; r <= lastRow; r++) {
    const itemTop = topOffset + r * params.rowPitch;
    const itemBottom = itemTop + params.itemHeight;
    if (itemBottom <= y1 || itemTop >= y2) continue;
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (idx >= total) break;
      const tr = computeTileTrackRect({
        firstColX: params.firstColX,
        col: c,
        colPitch: params.colPitch,
        trackWidth: params.itemWidth,
        tileMaxWidth: params.tileMaxWidth,
        top: itemTop,
        height: params.itemHeight,
      });
      if (tr.right > x1 && tr.left < x2) {
        out.push(idx);
      }
    }
  }
  return out;
}

/** Wrap-around ArrowLeft / ArrowRight in Explorer move to adjacent item linearly (already cur±1). */
export function isGridNavKey(key: string): boolean {
  return ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(key);
}


/**
 * Computes a marquee rectangle in CONTENT (canvas-local) coordinates.
 * `start` and `current` MUST be converted to canvas-local coordinates using a FRESH
 * `canvas.getBoundingClientRect()` taken at event time (never a stale rect from mousedown),
 * so scrolling the container mid-drag never offsets the marquee away from the pointer.
 */
export function computeMarqueeRect(
  startX: number,
  startY: number,
  curX: number,
  curY: number
): { x: number; y: number; w: number; h: number } {
  return {
    x: Math.min(startX, curX),
    y: Math.min(startY, curY),
    w: Math.abs(curX - startX),
    h: Math.abs(curY - startY),
  };
}
