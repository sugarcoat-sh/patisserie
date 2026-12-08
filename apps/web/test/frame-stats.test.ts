import { describe, expect, it } from 'vitest'

import { estimateRefreshInterval, isColorProperty, median, summarizeFrames } from '../src/lib/frame-stats'

const at60 = 1000 / 60
const at120 = 1000 / 120

describe('estimateRefreshInterval', () => {
  it('snaps jittery frames to the display rate', () => {
    const intervals = Array.from({ length: 30 }, (_, i) => at60 + (i % 2 ? 0.7 : -0.6))
    expect(estimateRefreshInterval(intervals)).toBeCloseTo(at60)
  })

  it('finds a 120Hz display despite some dropped frames', () => {
    const intervals = [...Array.from({ length: 40 }, () => at120), at120 * 3, at120 * 2, 50]
    expect(estimateRefreshInterval(intervals)).toBeCloseTo(at120)
  })

  it('finds the display\'s rate when many frames came late', () => {
    // A stuttering motion at 120Hz: under half the frames on time
    const intervals = [...Array.from({ length: 14 }, () => at120), ...Array.from({ length: 16 }, () => at120 * 2)]
    expect(estimateRefreshInterval(intervals)).toBeCloseTo(at120)
  })

  it('needs enough frames, and ignores a hidden tab\'s gaps', () => {
    expect(estimateRefreshInterval([at60, at60, at60])).toBeNull()
    expect(estimateRefreshInterval(Array.from({ length: 20 }, () => 1000))).toBeNull()
  })
})

describe('summarizeFrames', () => {
  it('counts a perfectly smooth run as such', () => {
    const summary = summarizeFrames(Array.from({ length: 60 }, () => at60), at60)
    expect(summary.frames).toBe(60)
    expect(summary.fps).toBeCloseTo(60)
    expect(summary.dropped).toBe(0)
    expect(summary.hitches).toBe(0)
    expect(summary.smoothness).toBe(1)
  })

  it('counts the frames a long one swallowed', () => {
    // 18 good frames and one of 5 refreshes: 4 dropped, 18+1 drawn of 23 possible
    const intervals = [...Array.from({ length: 18 }, () => at60), at60 * 5]
    const summary = summarizeFrames(intervals, at60)
    expect(summary.dropped).toBe(4)
    expect(summary.hitches).toBe(1)
    expect(summary.smoothness).toBeCloseTo(19 / 23)
    expect(summary.worstMs).toBeCloseTo(at60 * 5)
  })

  it('doesn\'t count rAF jitter as drops', () => {
    const summary = summarizeFrames([at60 * 1.3, at60 * 0.7, at60 * 1.4, at60 * 0.6], at60)
    expect(summary.dropped).toBe(0)
  })

  it('handles no frames', () => {
    expect(summarizeFrames([], at60)).toMatchObject({ frames: 0, fps: 0, smoothness: 1, worstMs: 0, p95Ms: 0 })
  })
})

describe('helpers', () => {
  it('takes medians', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([])).toBe(0)
  })

  it('tells colour transitions from motion', () => {
    for (const property of ['color', 'background-color', 'border-top-color', 'outline-color', 'fill', 'box-shadow']) expect(isColorProperty(property)).toBe(true)
    for (const property of ['width', 'transform', 'opacity', 'gap', 'filter', 'translate']) expect(isColorProperty(property)).toBe(false)
  })
})
