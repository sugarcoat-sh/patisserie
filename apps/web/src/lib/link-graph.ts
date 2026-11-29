/*
 * Geometry for the links graph: where servers sit, how big each one is, and the arrows between them.
 * Everything is in the graph's own units (its SVG viewBox), not pixels.
 */

export const GRAPH_WIDTH = 640
export const GRAPH_HEIGHT = 340

export type Point = { x: number; y: number }
/** A server drawn as a pill, centred on (x, y) */
export type Box = Point & { width: number; height: number }

const NODE_HEIGHT = 36
const CHAR_WIDTH = 7.4
const NODE_PADDING = 40
/** Arrows stop this far short of a server, so the arrowhead shows */
const ARROW_GAP = 6
/** How far a pair of opposite arrows bow apart */
const BOW = 22

/** A server's pill, sized to its name */
export function nodeBox(name: string, at: Point): Box {
  return { ...at, width: Math.max(88, Math.min(220, name.length * CHAR_WIDTH + NODE_PADDING)), height: NODE_HEIGHT }
}

/** Default places: around an ellipse, the first at the top */
export function circleLayout(ids: string[]): Record<string, Point> {
  const [cx, cy] = [GRAPH_WIDTH / 2, GRAPH_HEIGHT / 2]
  if (ids.length === 1) return { [ids[0]!]: { x: cx, y: cy } }
  const [rx, ry] = [GRAPH_WIDTH / 2 - 120, GRAPH_HEIGHT / 2 - 44]
  return Object.fromEntries(ids.map((id, i) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / ids.length
    return [id, { x: cx + rx * Math.cos(angle), y: cy + ry * Math.sin(angle) }]
  }))
}

/** Keep a dragged server's pill inside the graph */
export function clampToGraph(point: Point, box: { width: number; height: number }): Point {
  return {
    x: Math.min(Math.max(point.x, box.width / 2 + 2), GRAPH_WIDTH - box.width / 2 - 2),
    y: Math.min(Math.max(point.y, box.height / 2 + 2), GRAPH_HEIGHT - box.height / 2 - 2),
  }
}

/** Where the line from a box's centre towards `toward` leaves the box */
function exitPoint(box: Box, toward: Point, gap = 0): Point {
  const [dx, dy] = [toward.x - box.x, toward.y - box.y]
  if (dx === 0 && dy === 0) return box
  const t = Math.min((box.width / 2 + gap) / Math.abs(dx || Number.EPSILON), (box.height / 2 + gap) / Math.abs(dy || Number.EPSILON))
  return { x: box.x + dx * t, y: box.y + dy * t }
}

/**
 * The arrow from one server to another. With `bowed` (the opposite arrow exists too) it curves to
 * its own right, so the pair don't overlap. `mid` is where to put things that belong to the arrow
 */
export function arrowPath(from: Box, to: Box, bowed: boolean): { d: string; mid: Point } {
  const [dx, dy] = [to.x - from.x, to.y - from.y]
  const length = Math.hypot(dx, dy) || 1
  const normal = { x: -dy / length, y: dx / length }
  const bow = bowed ? BOW : 0
  const control = { x: (from.x + to.x) / 2 + normal.x * bow, y: (from.y + to.y) / 2 + normal.y * bow }
  const start = exitPoint(from, control)
  const end = exitPoint(to, control, ARROW_GAP)
  const mid = { x: 0.25 * start.x + 0.5 * control.x + 0.25 * end.x, y: 0.25 * start.y + 0.5 * control.y + 0.25 * end.y }
  return { d: `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${end.x} ${end.y}`, mid }
}

/** The server whose pill contains a point, if any */
export function hit(boxes: Map<string, Box>, point: Point): string | undefined {
  for (const [id, box] of boxes) {
    if (Math.abs(point.x - box.x) <= box.width / 2 && Math.abs(point.y - box.y) <= box.height / 2) return id
  }
  return undefined
}
