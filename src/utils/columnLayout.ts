import type { ColumnWidths } from "../types/fs";

export interface ResolvedDetailColumns {
  name: number;
  modified: number;
  type: number;
  size: number;
  showModified: boolean;
  showType: boolean;
  showSize: boolean;
  /** Exact outer width of the inner canvas and header; row children sum to exactly this. */
  totalWidth: number;
}

export const DEFAULT_COLUMN_WIDTHS: ColumnWidths = {
  name: 340,
  modified: 150,
  type: 110,
  size: 96,
};

const clamp = (v: number, min: number, max: number) =>
  Math.max(min, Math.min(max, Math.round(Number.isFinite(v) ? v : min)));

/**
 * Win11 Explorer-style adaptive detail columns (zero horizontal overflow at any width):
 * - First column (Name) carries `pl-2` (8px) inside its own width; Size carries `pr-2` (8px) inside its width.
 * - Therefore sum(child widths) === totalWidth === scroll container inner width: pixel-exact, zero 4px residual.
 * - Progressive column disclosure by available pane width:
 *     w >= 560: Name + Modified + Type + Size
 *     360..559: Name + Modified + Size
 *     170..359: Name + Size (dual panes on small windows still show file sizes!)
 *     < 170:    Name only
 */
export function resolveDetailColumns(
  viewportWidth: number,
  preferred: ColumnWidths
): ResolvedDetailColumns {
  const w = Math.max(40, Math.round(Number.isFinite(viewportWidth) ? viewportWidth : 800));

  if (w < 170) {
    return {
      name: w,
      modified: 0,
      type: 0,
      size: 0,
      showModified: false,
      showType: false,
      showSize: false,
      totalWidth: w,
    };
  }

  const showModified = w >= 360;
  const showType = w >= 560;
  const showSize = true;

  let modified = showModified ? clamp(preferred.modified || 150, 120, 320) : 0;
  let type = showType ? clamp(preferred.type || 110, 64, 260) : 0;
  let size = clamp(preferred.size || 96, 72, 200);

  // Ensure Name keeps at least 96px by trimming fixed columns down to compact minimums first.
  const minName = 96;
  let overflow = modified + type + size + minName - w;
  if (overflow > 0) {
    const cutType = Math.min(overflow, Math.max(0, type - 64));
    type -= cutType;
    overflow -= cutType;
  }
  if (overflow > 0) {
    const cutMod = Math.min(overflow, Math.max(0, modified - 120));
    modified -= cutMod;
    overflow -= cutMod;
  }
  if (overflow > 0) {
    const cutSize = Math.min(overflow, Math.max(0, size - 72));
    size -= cutSize;
    overflow -= cutSize;
  }

  const name = Math.max(40, w - modified - type - size);
  return {
    name,
    modified,
    type,
    size,
    showModified,
    showType,
    showSize,
    totalWidth: name + modified + type + size,
  };
}
