import { describe, expect, test } from 'vitest'

import { recognizeSwipe, swipeCommits, swipeThreshold } from '../src/lib/swipe'

const both = { start: true, end: true }

describe('recognizeSwipe', () => {
  test('waits until the touch has gone a little way', () => {
    expect(recognizeSwipe(4, 3, both)).toBe('pending')
  })

  test('a mostly sideways touch is a swipe toward that side', () => {
    expect(recognizeSwipe(12, 3, both)).toBe('start')
    expect(recognizeSwipe(-12, -3, both)).toBe('end')
  })

  test('a mostly vertical touch is a scroll', () => {
    expect(recognizeSwipe(6, 12, both)).toBe('other')
  })

  test('a swipe toward a side without an action is left to the scene (the drawer closing)', () => {
    expect(recognizeSwipe(-12, 0, { start: true, end: false })).toBe('other')
  })
})

describe('swipeCommits', () => {
  const width = 300

  test('about a third of the row runs it, within a thumb’s reach', () => {
    expect(swipeThreshold(300)).toBe(105)
    expect(swipeThreshold(150)).toBe(80)
    expect(swipeThreshold(800)).toBe(140)
    expect(swipeCommits(110, 0, width, false)).toBe(true)
    expect(swipeCommits(90, 0, width, false)).toBe(false)
  })

  test('a flick runs it short of the threshold, where flicks are allowed', () => {
    expect(swipeCommits(60, 1, width, true)).toBe(true)
    expect(swipeCommits(60, 1, width, false)).toBe(false)
  })

  test('a twitch is not a flick', () => {
    expect(swipeCommits(20, 2, width, true)).toBe(false)
    expect(swipeCommits(60, 0.2, width, true)).toBe(false)
  })
})
