import type { ListDensity, ViewMode } from "../types/fs";

export const THUMBNAIL_MIN = 72;
export const THUMBNAIL_MAX = 280;
export const THUMBNAIL_STEP = 16;
export const THUMBNAIL_DEFAULT = 136;

export const LIST_DENSITIES: ListDensity[] = [
  "compact",
  "comfortable",
  "spacious",
];

export const ROW_HEIGHT_BY_DENSITY: Record<ListDensity, number> = {
  compact: 26,
  comfortable: 32,
  spacious: 38,
};

export const DENSITY_LABEL: Record<ListDensity, string> = {
  compact: "紧凑",
  comfortable: "舒适",
  spacious: "宽敞",
};

export interface ZoomState {
  viewMode: ViewMode;
  thumbnailSize: number;
  listDensity: ListDensity;
}

export function clampThumbnailSize(size: number): number {
  if (!Number.isFinite(size)) return THUMBNAIL_DEFAULT;
  return Math.max(THUMBNAIL_MIN, Math.min(THUMBNAIL_MAX, Math.round(size)));
}

export function normalizeListDensity(d: unknown): ListDensity {
  return d === "compact" || d === "comfortable" || d === "spacious"
    ? d
    : "comfortable";
}

export function getRowHeight(density: ListDensity): number {
  return ROW_HEIGHT_BY_DENSITY[normalizeListDensity(density)];
}

export function zoomHudLabel(state: ZoomState): string {
  if (state.viewMode === "grid") {
    return `缩略图 · ${clampThumbnailSize(state.thumbnailSize)}px`;
  }
  const density = normalizeListDensity(state.listDensity);
  return `列表 · ${DENSITY_LABEL[density]}`;
}

/**
 * Pure view zoom state transition.
 * direction = 1 -> zoom in (wheel up / Ctrl+=), -1 -> zoom out (wheel down / Ctrl+-).
 */
export function computeViewZoom(
  current: ZoomState,
  direction: 1 | -1
): ZoomState {
  const density = normalizeListDensity(current.listDensity);
  const thumb = clampThumbnailSize(current.thumbnailSize);

  if (direction > 0) {
    if (current.viewMode === "grid") {
      return {
        viewMode: "grid",
        thumbnailSize: clampThumbnailSize(thumb + THUMBNAIL_STEP),
        listDensity: density,
      };
    }
    const idx = LIST_DENSITIES.indexOf(density);
    if (idx < LIST_DENSITIES.length - 1) {
      return {
        viewMode: "list",
        thumbnailSize: thumb,
        listDensity: LIST_DENSITIES[idx + 1],
      };
    }
    // Spacious list zoomed in further -> enter thumbnail grid.
    return {
      viewMode: "grid",
      thumbnailSize: thumb,
      listDensity: density,
    };
  }

  if (current.viewMode === "grid") {
    if (thumb > THUMBNAIL_MIN) {
      return {
        viewMode: "grid",
        thumbnailSize: clampThumbnailSize(thumb - THUMBNAIL_STEP),
        listDensity: density,
      };
    }
    // Already at minimum thumbnail size -> drop back to detail list view.
    return {
      viewMode: "list",
      thumbnailSize: THUMBNAIL_MIN,
      listDensity: "comfortable",
    };
  }

  const idx = LIST_DENSITIES.indexOf(density);
  if (idx > 0) {
    return {
      viewMode: "list",
      thumbnailSize: thumb,
      listDensity: LIST_DENSITIES[idx - 1],
    };
  }
  return { viewMode: "list", thumbnailSize: thumb, listDensity: "compact" };
}

export function computeViewZoomReset(current: ZoomState): ZoomState {
  return {
    viewMode: current.viewMode,
    thumbnailSize: THUMBNAIL_DEFAULT,
    listDensity: "comfortable",
  };
}
