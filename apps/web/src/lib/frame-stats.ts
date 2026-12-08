/*
 * Frame timing maths for the developer-mode performance HUD (services/perf.ts). Pure, so it can be
 * tested without a browser: everything works on the intervals between consecutive animation
 * frames, in milliseconds.
 */

/** Display refresh rates seen in the wild; a measured interval snaps to the nearest */
const REFRESH_RATES = [30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 240];

/**
 * The display's frame interval, from frames measured: a low percentile of them (frames can come
 * late, dropping some, but never sooner than the display refreshes, so the quick end is the
 * display's rate even with some motion stuttering), snapped to a common refresh rate so the
 * jitter of rAF timestamps doesn't count as a drop. Null with too few frames to tell.
 */
export function estimateRefreshInterval(intervals: readonly number[]): number | null {
  const usable = intervals.filter((interval) => interval > 2 && interval < 100);
  if (usable.length < 10) return null;
  const rate = 1000 / percentile([...usable].sort((a, b) => a - b), 0.25);
  const nearest = REFRESH_RATES.reduce((best, candidate) => (Math.abs(candidate - rate) < Math.abs(best - rate) ? candidate : best));
  return 1000 / nearest;
}

/** How a stretch of frames went */
export type FrameSummary = {
  /** Frames drawn */
  frames: number;
  /** From the first frame to the last */
  durationMs: number;
  /** Frames drawn per second */
  fps: number;
  /** Frames the display could have shown in that time but didn't get */
  dropped: number;
  /** Frames drawn out of frames the display could have shown (1 = perfectly smooth) */
  smoothness: number;
  /** Frames that took longer than two refreshes: the hitches you see */
  hitches: number;
  /** The longest frame */
  worstMs: number;
  /** 95th percentile frame time */
  p95Ms: number;
};

/**
 * Summarises frame intervals against the display's refresh interval. A frame of 2.4 refreshes
 * counts as 1 dropped (rounded, so rAF's jitter isn't counted), one of 5 as 4.
 */
export function summarizeFrames(intervals: readonly number[], refreshMs: number): FrameSummary {
  const frames = intervals.length;
  const durationMs = intervals.reduce((total, interval) => total + interval, 0);
  let dropped = 0;
  let hitches = 0;
  for (const interval of intervals) {
    const missed = Math.max(0, Math.round(interval / refreshMs) - 1);
    dropped += missed;
    if (interval > refreshMs * 2.5) hitches++;
  }
  const sorted = [...intervals].sort((a, b) => a - b);
  return {
    frames,
    durationMs,
    fps: durationMs > 0 ? (frames * 1000) / durationMs : 0,
    dropped,
    smoothness: frames + dropped > 0 ? frames / (frames + dropped) : 1,
    hitches,
    worstMs: sorted.at(-1) ?? 0,
    p95Ms: percentile(sorted, 0.95),
  };
}

/** The median of some numbers (0 for none) */
export function median(values: readonly number[]): number {
  return percentile([...values].sort((a, b) => a - b), 0.5);
}

/** A percentile (0-1) of already sorted numbers, nearest-rank */
function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] ?? 0;
}

/**
 * CSS properties whose transitions are colour changes (hover states), not motion: the HUD doesn't
 * record a measurement for these alone, or every hover would add one.
 */
export function isColorProperty(property: string): boolean {
  return /(^|-)(color|fill|stroke)$/.test(property) || property === 'box-shadow' || property === 'text-decoration-color';
}
