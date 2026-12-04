/**
 * The decisions behind a row's swipe actions (SwipeActions.vue), kept apart from the DOM so they
 * can be tested: whether a touch is a swipe at all, how far is far enough, and whether letting go
 * runs the action or springs the row back.
 */

/** Which way the row moves: `start` reveals the action on the left (swiping right), `end` the one on the right */
export type SwipeSide = 'start' | 'end'

/** A touch has to travel this far before it's a swipe or a scroll */
export const SWIPE_SLOP_PX = 8

/** How much more sideways than up or down a touch has to go to be a swipe, not a scroll */
const AXIS_DOMINANCE = 1.15

/**
 * What a touch that has moved (dx, dy) from where it started turns out to be: a swipe toward a side,
 * a scroll (or any movement the row doesn't take), or not yet clear
 */
export const recognizeSwipe = (
  dx: number,
  dy: number,
  sides: { start: boolean; end: boolean },
): SwipeSide | 'other' | 'pending' => {
  if (Math.hypot(dx, dy) < SWIPE_SLOP_PX) return 'pending'
  if (Math.abs(dx) < Math.abs(dy) * AXIS_DOMINANCE) return 'other'
  const side: SwipeSide = dx > 0 ? 'start' : 'end'
  return sides[side] ? side : 'other'
}

/**
 * How far the row has to be dragged before letting go runs the action: about a third of it,
 * within reach of a thumb on a narrow drawer and not a twitch on a wide one
 */
export const swipeThreshold = (width: number): number => Math.min(Math.max(width * 0.35, 80), 140)

/** A quick flick (px/ms) runs the action short of the threshold, once it has gone at least this far */
const FLICK_VELOCITY = 0.6
const FLICK_MIN_PX = 40

/**
 * Whether letting go runs the action. `offset` is how far the row was dragged toward the side
 * (positive), `velocity` how fast it was moving that way. A flick counts only where `flick` allows,
 * so destructive actions have to be dragged all the way
 */
export const swipeCommits = (
  offset: number,
  velocity: number,
  width: number,
  flick: boolean,
): boolean => {
  if (offset >= swipeThreshold(width)) return true
  return flick && offset >= FLICK_MIN_PX && velocity >= FLICK_VELOCITY
}
