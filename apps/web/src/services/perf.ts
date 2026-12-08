import { computed, ref, shallowRef, watch, type ComputedRef, type Ref, type ShallowRef } from "vue";
import type { createOriginScene } from "@native-vue-router/core";

import { estimateRefreshInterval, isColorProperty, summarizeFrames, type FrameSummary } from "@/lib/frame-stats";
import { BUILD_ID } from "@/lib/app-update";
import type { Settings } from "./settings";

type Scene = ReturnType<typeof createOriginScene>;

export type PerfDeps = {
  settings: Settings;
  /** Its operations (drawer, page slides) are motions, named by their choreography */
  scene: Scene;
}

/** A browser frame that took over 50ms, as the Long Animation Frames API reports it (Chromium) */
export type LongFrame = {
  /** From when the frame's work began */
  startMs: number;
  durationMs: number;
  /** Running scripts (event handlers, Vue updates, rAF callbacks) */
  scriptMs: number;
  /** Recalculating styles, layout and painting, once the scripts were done */
  renderMs: number;
  /** The script that ran longest in it, where the browser says */
  culprit?: string;
};

/** One animation or gesture, measured from its start to when everything settled */
export type Motion = {
  id: number;
  /** What moved: a scene choreography, CSS transitions by property and element, a drag, a scroll */
  label: string;
  /** performance.now() at its first frame */
  startMs: number;
  /** The display's frame interval it was measured against */
  refreshMs: number;
  summary: FrameSummary;
  /** Each frame's interval, for its graph */
  intervals: number[];
  /** Frames over 50ms in it, where the browser reports them */
  longFrames: LongFrame[];
};

/** The HUD's own element: its transitions and drags aren't the app's */
export const HUD = '[data-perf-hud]';
/** Frames kept for the live graph: a couple of seconds at 120Hz */
const HISTORY = 256;
/** Motions kept, newest first */
const MAX_MOTIONS = 30;
/** Quiet for this long after the last thing moved, a motion has finished */
const SETTLE_MS = 120;
/** A scroll counts as moving until this long after its last event */
const SCROLL_HOLD_MS = 150;
/** A pointer that has moved this far while down is dragging */
const DRAG_PX = 8;
/**
 * Shorter than this, it wasn't an animation (a hover, a nudge of a scroll). Time, not frames: the
 * choppiest motions are the ones with fewest frames
 */
const MIN_DURATION_MS = 50;
/** A motion that runs longer is cut, so something stuck (a transition whose element vanished) can't record forever */
const MAX_MOTION_MS = 10_000;
/**
 * A gap this long means the machine slept, not a dropped frame. A hidden tab is caught by its
 * visibilitychange; a freeze of a second or two is just what the HUD is for, so it's counted
 */
const MAX_INTERVAL_MS = 5_000;

/**
 * Developer mode's performance HUD: how smoothly the app draws. While on it watches every frame
 * (requestAnimationFrame) and, whenever something moves (a scene transition like the mobile
 * drawer, a CSS transition like the desktop sidebar's width, a drag, a scroll), records that
 * motion's frames from start to settle: frame rate, frames dropped against the display's refresh
 * rate, the worst frames, and (in Chromium) what the long ones spent their time on. Each motion is
 * also marked in the browser's Performance panel (`performance.measure`) to dig into further.
 *
 * Nothing runs while it's off. Live numbers update a few times a second, and the list only when a
 * motion ends, so the HUD itself doesn't re-render mid-animation.
 */
export class Perf {
  public readonly settings: Settings;
  public readonly scene: Scene;

  /** On only in developer mode, with the HUD switched on in Settings → Developer */
  public readonly enabled: ComputedRef<boolean>;
  /** Frames per second over the last half second */
  public readonly fps: Ref<number> = ref(0);
  /** The display's frame interval, once measured */
  public readonly refreshMs: Ref<number | null> = ref(null);
  /** Recorded motions, newest first */
  public readonly motions: ShallowRef<Motion[]> = shallowRef([]);
  /** Whether the browser reports long frames' causes (Long Animation Frames API) */
  public readonly longFramesSupported = typeof PerformanceObserver !== 'undefined'
    && PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame');

  /** Recent frame intervals as a ring, for the live graph (read with `recentIntervals`) */
  private readonly history = new Float64Array(HISTORY);
  private historyCount = 0;
  private historyHead = 0;

  private frame = 0;
  private lastFrameAt: number | null = null;
  private fpsWindow: number[] = [];
  private fpsWindowStart = 0;
  private idleIntervals: number[] = [];

  /** Running CSS transitions and finite animations, per element: what keeps a motion going */
  private readonly running = new Map<Element, Set<string>>();
  /** What has moved during the motion being recorded, by frames: "property on element", drags, scrolls */
  private sources = new Map<string, number>();
  /** Scene operations during the motion being recorded: they lead its label, being what the user did */
  private sceneSources = new Set<string>();
  private sceneOperations: string[] = [];
  private pointer: { id: number; x: number; y: number; dragging: boolean; target: string } | null = null;
  private scrollUntil = 0;
  private scrollTarget = '';

  /** The motion being recorded */
  private current: { startMs: number; intervals: number[]; lastActiveAt: number; frameTimes: number[] } | null = null;
  private longFrames: LongFrame[] = [];
  private observer: PerformanceObserver | null = null;
  private nextId = 1;
  private stopWatchingScene: (() => void) | null = null;

  public constructor(deps: PerfDeps) {
    this.settings = deps.settings;
    this.scene = deps.scene;
    this.enabled = computed(() => this.settings.devMode.value && this.settings.perfHud.value);
    watch(this.enabled, (on) => (on ? this.start() : this.stop()), { immediate: true });
  }

  /** The last `count` frame intervals, oldest first */
  public recentIntervals(count = HISTORY): number[] {
    const n = Math.min(count, this.historyCount);
    const out = new Array<number>(n);
    for (let i = 0; i < n; i++) out[i] = this.history[(this.historyHead - n + i + HISTORY) % HISTORY] ?? 0;
    return out;
  }

  public clear(): void {
    this.motions.value = [];
  }

  /** Everything recorded, as JSON to hand over, with what it was measured on */
  public report(): string {
    return JSON.stringify({
      kind: 'patisserie-frame-report',
      version: 1,
      exportedAt: new Date().toISOString(),
      app: { url: location.origin, userAgent: navigator.userAgent, build: BUILD_ID },
      display: { refreshHz: this.refreshMs.value ? Math.round(1000 / this.refreshMs.value) : null, devicePixelRatio: window.devicePixelRatio, viewport: [window.innerWidth, window.innerHeight] },
      longFramesSupported: this.longFramesSupported,
      motions: this.motions.value.map(({ intervals, ...motion }) => ({ ...motion, intervals: intervals.map((ms) => Math.round(ms * 10) / 10) })),
    }, null, 1);
  }

  private start(): void {
    this.lastFrameAt = null;
    this.frame = requestAnimationFrame(this.tick);

    const options = { capture: true, passive: true } as const;
    document.addEventListener('transitionrun', this.onAnimationStart, options);
    document.addEventListener('animationstart', this.onAnimationStart, options);
    for (const type of ['transitionend', 'transitioncancel', 'animationend', 'animationcancel']) document.addEventListener(type, this.onAnimationEnd, options);
    document.addEventListener('pointerdown', this.onPointerDown, options);
    document.addEventListener('pointermove', this.onPointerMove, options);
    document.addEventListener('pointerup', this.onPointerUp, options);
    document.addEventListener('pointercancel', this.onPointerUp, options);
    document.addEventListener('scroll', this.onScroll, options);
    document.addEventListener('visibilitychange', this.onVisibility);

    this.stopWatchingScene = watch(
      // By name only: a swipe shows as its own "drag on …" beside it
      () => this.scene.operations.value.map((operation) => operation.choreography.name ?? 'scene transition'),
      (operations) => {
        this.sceneOperations = operations;
        for (const name of operations) this.sceneSources.add(name);
      },
    );

    if (this.longFramesSupported) {
      this.observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) this.longFrames.push(toLongFrame(entry as LongAnimationFrameTiming));
        // Only those during the last few seconds can belong to a motion
        const since = performance.now() - MAX_MOTION_MS;
        this.longFrames = this.longFrames.filter((frame) => frame.startMs + frame.durationMs > since);
      });
      this.observer.observe({ type: 'long-animation-frame', buffered: false });
    }
  }

  private stop(): void {
    cancelAnimationFrame(this.frame);
    document.removeEventListener('transitionrun', this.onAnimationStart, true);
    document.removeEventListener('animationstart', this.onAnimationStart, true);
    for (const type of ['transitionend', 'transitioncancel', 'animationend', 'animationcancel']) document.removeEventListener(type, this.onAnimationEnd, true);
    document.removeEventListener('pointerdown', this.onPointerDown, true);
    document.removeEventListener('pointermove', this.onPointerMove, true);
    document.removeEventListener('pointerup', this.onPointerUp, true);
    document.removeEventListener('pointercancel', this.onPointerUp, true);
    document.removeEventListener('scroll', this.onScroll, true);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.stopWatchingScene?.();
    this.observer?.disconnect();
    this.observer = null;
    this.running.clear();
    this.current = null;
    this.sources.clear();
    this.sceneSources.clear();
    this.pointer = null;
    this.historyCount = 0;
    this.fpsWindow = [];
    this.idleIntervals = [];
  }

  private readonly tick = (now: number): void => {
    this.frame = requestAnimationFrame(this.tick);
    const last = this.lastFrameAt;
    this.lastFrameAt = now;
    if (last === null) return;
    const interval = now - last;
    if (interval > MAX_INTERVAL_MS) {
      this.current = null;
      return;
    }

    this.history[this.historyHead] = interval;
    this.historyHead = (this.historyHead + 1) % HISTORY;
    this.historyCount = Math.min(this.historyCount + 1, HISTORY);

    // Live frame rate, twice a second
    if (this.fpsWindow.length === 0) this.fpsWindowStart = last;
    this.fpsWindow.push(interval);
    if (now - this.fpsWindowStart >= 500) {
      this.fps.value = Math.round((this.fpsWindow.length * 1000) / (now - this.fpsWindowStart));
      this.fpsWindow = [];
    }

    // A transition whose element left the page never ends: stop waiting for it
    for (const element of this.running.keys()) if (!element.isConnected) this.running.delete(element);

    const active = this.isActive(now);
    if (active) this.noteSources();

    if (!this.current) {
      if (!active) {
        // Still frames tell the display's rate
        this.idleIntervals.push(interval);
        if (this.idleIntervals.length >= 60) {
          this.refreshMs.value = estimateRefreshInterval(this.idleIntervals) ?? this.refreshMs.value;
          this.idleIntervals = [];
        }
        return;
      }
      // This frame's interval includes whatever started the motion (the click's handler, the re-render)
      this.current = { startMs: last, intervals: [], lastActiveAt: now, frameTimes: [] };
    }

    this.current.intervals.push(interval);
    this.current.frameTimes.push(now);
    if (active) this.current.lastActiveAt = now;
    if ((!active && now - this.current.lastActiveAt >= SETTLE_MS) || now - this.current.startMs > MAX_MOTION_MS) this.finish();
  };

  private isActive(now: number): boolean {
    return this.running.size > 0 || this.sceneOperations.length > 0 || !!this.pointer?.dragging || now < this.scrollUntil;
  }

  /** Counts what is moving this frame towards the motion's label */
  private noteSources(): void {
    for (const [element, properties] of this.running) for (const property of properties) this.moved(`${property} on ${describe(element)}`);
    if (this.pointer?.dragging) this.moved(`drag on ${this.pointer.target}`);
    if (performance.now() < this.scrollUntil) this.moved(`scroll on ${this.scrollTarget}`);
  }

  private moved(source: string): void {
    this.sources.set(source, (this.sources.get(source) ?? 0) + 1);
  }

  private finish(): void {
    const current = this.current;
    this.current = null;
    const sources = this.sources;
    const sceneSources = this.sceneSources;
    this.sources = new Map();
    this.sceneSources = new Set();
    if (!current) return;

    // Drop the settling frames after the last one that moved
    const keep = current.frameTimes.filter((time) => time <= current.lastActiveAt).length;
    const intervals = current.intervals.slice(0, Math.max(keep, 1));
    const endMs = current.frameTimes[intervals.length - 1] ?? current.lastActiveAt;
    if (endMs - current.startMs < MIN_DURATION_MS || sources.size + sceneSources.size === 0) return;

    const refreshMs = this.refreshMs.value ?? 1000 / 60;
    const label = labelFor(sceneSources, sources);
    const motion: Motion = {
      id: this.nextId++,
      label,
      startMs: current.startMs,
      refreshMs,
      summary: summarizeFrames(intervals, refreshMs),
      intervals,
      longFrames: this.longFrames.filter((frame) => frame.startMs < endMs && frame.startMs + frame.durationMs > current.startMs),
    };
    try {
      performance.measure(`motion: ${label}`, { start: current.startMs, end: endMs });
    } catch {
      // Older browsers take no options: the HUD has it anyway
    }
    this.motions.value = [motion, ...this.motions.value].slice(0, MAX_MOTIONS);
  }

  private readonly onAnimationStart = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof Element) || target.closest(HUD)) return;
    let key: string;
    if (event instanceof TransitionEvent) {
      if (isColorProperty(event.propertyName)) return;
      key = event.propertyName;
    } else if (event instanceof AnimationEvent) {
      // A spinner or pulsing dot runs forever: it isn't a motion with an end to measure
      if (getComputedStyle(target).animationIterationCount.split(',').some((count) => count.trim() === 'infinite')) return;
      key = `animation ${event.animationName}`;
    } else return;
    const keys = this.running.get(target) ?? new Set();
    keys.add(key);
    this.running.set(target, keys);
  };

  private readonly onAnimationEnd = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const keys = this.running.get(target);
    if (!keys) return;
    keys.delete(event instanceof TransitionEvent ? event.propertyName : event instanceof AnimationEvent ? `animation ${event.animationName}` : '');
    if (keys.size === 0) this.running.delete(target);
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (!event.isPrimary || (event.target instanceof Element && event.target.closest(HUD))) return;
    this.pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false, target: event.target instanceof Element ? describe(event.target) : 'page' };
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const pointer = this.pointer;
    if (!pointer || pointer.dragging || event.pointerId !== pointer.id) return;
    if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) >= DRAG_PX) pointer.dragging = true;
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (this.pointer?.id === event.pointerId) this.pointer = null;
  };

  private readonly onScroll = (event: Event): void => {
    this.scrollUntil = performance.now() + SCROLL_HOLD_MS;
    this.scrollTarget = event.target instanceof Element ? describe(event.target) : 'page';
  };

  private readonly onVisibility = (): void => {
    // Coming back, the gap since the last frame isn't a dropped frame
    this.lastFrameAt = null;
    this.fpsWindow = [];
    this.current = null;
    this.sources.clear();
    this.sceneSources.clear();
  };
}

/** An element, briefly and recognisably: its tag and the best name it has */
function describe(element: Element): string {
  const tag = element.tagName.toLowerCase();
  const name = element.getAttribute('aria-label') ?? element.getAttribute('data-slot') ?? (element.id ? `#${element.id}` : null);
  return name ? `${tag} "${name}"` : tag;
}

/** The motion's main movers: scene operations, then what moved for the most frames; the rest as a count */
function labelFor(scene: Set<string>, sources: Map<string, number>): string {
  const ranked = [...scene, ...[...sources.entries()].sort((a, b) => b[1] - a[1]).map(([source]) => source)];
  const shown = ranked.slice(0, 2).join(', ');
  return ranked.length > 2 ? `${shown} +${ranked.length - 2}` : shown;
}

/** The Long Animation Frames entry (not yet in TypeScript's DOM types) */
type LongAnimationFrameTiming = PerformanceEntry & {
  renderStart: number;
  styleAndLayoutStart: number;
  scripts?: { duration: number; invoker?: string; sourceFunctionName?: string; sourceURL?: string; sourceCharPosition?: number }[];
};

function toLongFrame(entry: LongAnimationFrameTiming): LongFrame {
  const scripts = entry.scripts ?? [];
  const scriptMs = scripts.reduce((total, script) => total + script.duration, 0);
  const renderFrom = entry.renderStart || entry.styleAndLayoutStart;
  const renderMs = renderFrom ? Math.max(0, entry.startTime + entry.duration - renderFrom) : 0;
  const top = [...scripts].sort((a, b) => b.duration - a.duration)[0];
  const file = top?.sourceURL ? top.sourceURL.split('/').pop()?.split('?')[0] : undefined;
  const culprit = top ? [top.sourceFunctionName || top.invoker, file].filter(Boolean).join(' · ') || undefined : undefined;
  return { startMs: entry.startTime, durationMs: entry.duration, scriptMs, renderMs, culprit };
}
