export const MIN_FILE_AREA_SINGLE = 220;
export const MIN_FILE_AREA_DUAL = 360;
/** Reserve a few px for splitter hit targets / borders so children never overflow. */
export const LAYOUT_SPLITTER_ALLOWANCE = 8;

export interface EffectiveLayoutInput {
  windowWidth: number;
  sidebarWidth: number;
  previewWidth: number;
  dualPane: boolean;
  previewOpen: boolean;
}

export interface EffectiveLayout {
  sidebarWidth: number;
  previewWidth: number;
  fileAreaWidth: number;
}

export const COMPACT_TOOLBAR_BREAKPOINT = 1180;

export function isCompactToolbarWidth(windowWidth: number): boolean {
  return (
    Number.isFinite(windowWidth) &&
    windowWidth < COMPACT_TOOLBAR_BREAKPOINT
  );
}

function clampFinite(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

/**
 * Water-filling allocation of `budget` across N items with per-item desired
 * maximums and minimums. Guarantees:
 *  - sum(result) <= budget (exactly budget when sum(min) <= budget <= sum(desired))
 *  - min[i] (scaled down proportionally only if sum(min) > budget) <= result[i] <= desired[i]
 */
export function allocateWithinBudget(
  desired: number[],
  mins: number[],
  budget: number
): number[] {
  const n = desired.length;
  const result = new Array<number>(n).fill(0);
  const b = Math.max(0, Number.isFinite(budget) ? budget : 0);
  if (n === 0 || b <= 0) return result;

  const des = desired.map((d, i) => {
    const dd = Math.max(0, Number.isFinite(d) ? d : 0);
    return Math.max(0, Math.min(dd, mins[i]));
  });

  let minSum = des.reduce((a, v) => a + v, 0);
  if (minSum >= b) {
    if (minSum <= 0) return result;
    // Scale proportionally so sum === b and never exceed any individual floor.
    const ratio = b / minSum;
    let used = 0;
    for (let i = 0; i < n; i++) {
      result[i] = des[i] * ratio;
      used += result[i];
    }
    // Absorb floating point remainder into the last non-zero slot.
    const rem = b - used;
    if (rem !== 0 && n > 0) {
      result[n - 1] = Math.max(0, result[n - 1] + rem);
    }
    return result;
  }

  const caps = desired.map((d) => Math.max(0, Number.isFinite(d) ? d : 0));
  const fixed = new Array<boolean>(n).fill(false);
  for (let i = 0; i < n; i++) {
    result[i] = des[i];
    if (result[i] >= caps[i] - 1e-6) {
      result[i] = caps[i];
      fixed[i] = true;
    }
  }

  let remaining = b - des.reduce((a, v) => a + v, 0);

  // Iteratively distribute remaining budget among unfixed items by weight.
  for (let iter = 0; iter <= n + 1 && remaining > 1e-6; iter++) {
    const active: number[] = [];
    for (let i = 0; i < n; i++) if (!fixed[i]) active.push(i);
    if (active.length === 0) break;

    const weightSum = active.reduce(
      (acc, i) => acc + Math.max(1, caps[i]),
      0
    );
    let distributed = 0;
    let cappedAny = false;
    for (const i of active) {
      const share = remaining * (Math.max(1, caps[i]) / weightSum);
      const room = Math.max(0, caps[i] - result[i]);
      const add = Math.min(room, share);
      result[i] += add;
      distributed += add;
      if (room - share <= 1e-6) {
        result[i] = caps[i];
        fixed[i] = true;
        cappedAny = true;
      }
    }
    remaining -= distributed;
    if (!cappedAny) break;
  }

  // Defensive floating-point cleanup: never exceed budget or desired caps.
  let sum = result.reduce((a, v) => a + v, 0);
  if (sum > b && sum > 0) {
    const scale = b / sum;
    for (let i = 0; i < n; i++) result[i] = result[i] * scale;
  }
  return result.map((v, i) =>
    Math.max(0, Math.min(caps[i], Number.isFinite(v) ? v : 0))
  );
}

/**
 * Computes visual widths for sidebar, preview pane and remaining file area so
 * that file panes ALWAYS keep a usable width on narrow windows (e.g. 900x600),
 * without mutating the user's stored layout preferences.
 */
export function computeEffectiveLayout(
  input: EffectiveLayoutInput
): EffectiveLayout {
  const rawW = Number.isFinite(input.windowWidth) ? input.windowWidth : 1440;
  const W = Math.max(0, rawW);
  const minFileAreaBase = input.dualPane
    ? MIN_FILE_AREA_DUAL
    : MIN_FILE_AREA_SINGLE;
  // On extremely tiny windows scale down proportionally rather than going negative.
  const minFileArea = Math.min(minFileAreaBase, W * 0.45);

  const desSide = clampFinite(input.sidebarWidth, 180, 360);
  const desPrev = input.previewOpen
    ? clampFinite(input.previewWidth, 260, 560)
    : 0;

  if (W <= minFileArea) {
    // Degenerate ultra-narrow window: give everything to file area.
    return { sidebarWidth: 0, previewWidth: 0, fileAreaWidth: W };
  }

  const budget = Math.max(0, W - minFileArea - LAYOUT_SPLITTER_ALLOWANCE);

  if (!input.previewOpen || desPrev <= 0) {
    if (desSide <= budget) {
      return {
        sidebarWidth: desSide,
        previewWidth: 0,
        fileAreaWidth: W - desSide,
      };
    }
    const side = Math.min(desSide, budget);
    return {
      sidebarWidth: side,
      previewWidth: 0,
      fileAreaWidth: Math.max(0, W - side),
    };
  }

  if (desSide + desPrev <= budget) {
    return {
      sidebarWidth: desSide,
      previewWidth: desPrev,
      fileAreaWidth: W - desSide - desPrev,
    };
  }

  const minSideRaw = Math.min(180, Math.max(96, budget * 0.3));
  const minPrevRaw = Math.min(260, Math.max(96, budget * 0.22));
  // Keep sidebar proportionally larger than preview when budget is tight.
  const [side, prev] = allocateWithinBudget(
    [desSide, desPrev],
    [minSideRaw, minPrevRaw],
    budget
  );

  return {
    sidebarWidth: side,
    previewWidth: prev,
    fileAreaWidth: Math.max(0, W - side - prev),
  };
}
