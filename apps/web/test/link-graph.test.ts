import { expect, test } from 'bun:test'

import { GRAPH_HEIGHT, GRAPH_WIDTH, arrowPath, circleLayout, clampToGraph, hit, nodeBox } from '@/lib/link-graph'

test('servers start spread around the graph, inside it', () => {
  const layout = circleLayout(['a', 'b', 'c', 'd'])
  for (const point of Object.values(layout)) {
    expect(point.x).toBeGreaterThan(0)
    expect(point.x).toBeLessThan(GRAPH_WIDTH)
    expect(point.y).toBeGreaterThan(0)
    expect(point.y).toBeLessThan(GRAPH_HEIGHT)
  }
  expect(new Set(Object.values(layout).map((p) => `${Math.round(p.x)},${Math.round(p.y)}`)).size).toBe(4)
})

test('an arrow runs between the pills, not their centres', () => {
  const [a, b] = [nodeBox('alpha', { x: 100, y: 100 }), nodeBox('beta', { x: 400, y: 100 })]
  const { d } = arrowPath(a, b, false)
  const [, x1, , , , , x2] = d.split(' ').map(Number)
  expect(x1).toBeCloseTo(a.x + a.width / 2)
  expect(x2).toBeLessThan(b.x - b.width / 2)
})

test('opposite arrows bow to different sides', () => {
  const [a, b] = [nodeBox('alpha', { x: 100, y: 100 }), nodeBox('beta', { x: 400, y: 100 })]
  expect(arrowPath(a, b, true).mid.y).not.toBeCloseTo(arrowPath(b, a, true).mid.y)
})

test('dragging keeps a pill inside, and hits find the pill under a point', () => {
  const box = nodeBox('alpha', { x: 0, y: 0 })
  expect(clampToGraph({ x: -50, y: 9999 }, box)).toEqual({ x: box.width / 2 + 2, y: GRAPH_HEIGHT - box.height / 2 - 2 })
  const boxes = new Map([['a', nodeBox('alpha', { x: 100, y: 100 })]])
  expect(hit(boxes, { x: 110, y: 105 })).toBe('a')
  expect(hit(boxes, { x: 300, y: 300 })).toBeUndefined()
})
