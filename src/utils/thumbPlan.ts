/**
 * Quantizes requested thumbnail/icon sizes into discrete tiers so smooth Ctrl+wheel
 * zooming reuses cached Shell thumbnails instead of re-extracting on every 16px step.
 * Tiers: <=96 -> 96, <=160 -> 160, >160 -> 256.
 */
export function quantizeThumbSize(displaySize: number): number {
  const s = Number.isFinite(displaySize) ? displaySize : 136;
  if (s <= 96) return 96;
  if (s <= 160) return 160;
  return 256;
}

/** Max outer width of a grid tile for a given thumbnailSize (shared by tile CSS and marquee hit testing). */
export function gridTileMaxWidth(thumbnailSize: number): number {
  return Math.round(thumbnailSize) + 28;
}

/**
 * Computes layout metrics for Win11 Explorer-style frameless tiles (p2 reference).
 * - Preview slot hugs the real thumbnail aspect ratio so folders do not float in a tall square box.
 * - Label area is fixed to 2 lines (34px) so single-line and two-line names align on the same top baseline.
 */
export function computeGridMetrics(
  thumbnailSize: number,
  containerWidth: number
): {
  columns: number;
  rowHeight: number;
  gap: number;
  padding: number;
  cellWidth: number;
  previewHeight: number;
} {
  const thumb = Math.max(72, Math.min(280, Math.round(thumbnailSize || 136)));
  const previewHeight = Math.round(thumb * 0.82);
  const gap = 14;
  const padding = 12;
  const cellWidth = thumb + 24;
  const usable = Math.max(0, (containerWidth || 800) - padding * 2);
  const columns = Math.max(1, Math.max(1, Math.floor((usable + gap) / (cellWidth + gap))));
  // pt-1.5 (6) + previewHeight + mt-1.5 (6) + 2-line label (34) + pb-1 (4) = previewHeight + 50
  const rowHeight = previewHeight + 50;
  return { columns, rowHeight, gap, padding, cellWidth, previewHeight };
}
