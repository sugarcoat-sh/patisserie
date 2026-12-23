import { route, type Tie } from './routes'

/*
 * The machines, tied together with baker's twine that can be snipped. The twine is a chain of points
 * that fall and pull on each other (Verlet integration); a snip takes one link out. What the phone
 * sends the workstation goes the way that's left, as it would between real ones.
 */

const TIES: Tie[] = [['phone', 'workstation'], ['phone', 'vps'], ['phone', 'mac'], ['workstation', 'vps'], ['workstation', 'mac'], ['vps', 'mac']]
const NAMES: Record<string, string> = { phone: 'phone', workstation: 'workstation', mac: 'Mac mini', vps: 'VPS' }
const [FROM, TO] = ['phone', 'workstation']

const LINKS = 16
/** How much longer the twine is than the gap it spans */
const SLACK = 1.045
const GRAVITY = 0.32
const DRAG = 0.965
/** Below this much movement a frame, the twine has come to rest */
const REST = 0.02
/** A sprinkle's speed along the twine, in pixels a second, and how often one sets off */
const SPEED = 330
const EVERY_MS = 900

type Point = { x: number; y: number; px: number; py: number }
type Rope = { tie: Tie; element: SVGGElement; lines: SVGPathElement[]; points: Point[]; link: number; cut: number | null }

const svg = <K extends keyof SVGElementTagNameMap>(name: K, attributes: Record<string, string> = {}) => {
  const element = document.createElementNS('http://www.w3.org/2000/svg', name)
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value)
  return element
}

export function tieMachines(section: HTMLElement): void {
  const mesh = section.querySelector<HTMLElement>('.mesh')!
  const canvas = section.querySelector<SVGSVGElement>('.ropes')!
  const told = section.querySelector<HTMLElement>('[data-route]')!
  const hint = section.querySelector<HTMLElement>('[data-hint]')!
  const tieButton = section.querySelector<HTMLButtonElement>('[data-tie]')!
  const nodes = new Map([...mesh.querySelectorAll<HTMLElement>('[data-node]')].map((node) => [node.dataset.node!, node]))
  const still = matchMedia('(prefers-reduced-motion: reduce)')

  const at = new Map<string, { x: number; y: number }>()
  const measure = () => {
    const height = mesh.clientHeight
    // Across, where the style keeps it: a narrow screen's edge comes before its --x does
    for (const [name, node] of nodes) at.set(name, { x: node.offsetLeft + node.offsetWidth / 2, y: Number(node.style.getPropertyValue('--y')) / 100 * height })
  }
  measure()

  /** Taut from one end to the other, to fall into place */
  const string = (rope: Rope) => {
    const [a, b] = rope.tie.map((name) => at.get(name)!) as [{ x: number; y: number }, { x: number; y: number }]
    rope.link = Math.hypot(b.x - a.x, b.y - a.y) * SLACK / LINKS
    rope.points = Array.from({ length: LINKS + 1 }, (_, index) => {
      const [x, y] = [a.x + (b.x - a.x) * index / LINKS, a.y + (b.y - a.y) * index / LINKS]
      return { x, y, px: x, py: y }
    })
  }

  const ropes = TIES.map((tie): Rope => {
    const label = `Snip the line between ${NAMES[tie[0]]} and ${NAMES[tie[1]]}`
    const element = svg('g', { class: 'rope', role: 'button', tabindex: '0', 'aria-label': label })
    const lines = ['white', 'red', 'grab'].map((name) => svg('path', { class: name }))
    element.append(...lines)
    canvas.append(element)
    const rope: Rope = { tie, element, lines, points: [], link: 0, cut: null }
    string(rope)
    element.addEventListener('click', (event) => snip(rope, event))
    element.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      snip(rope)
    })
    return rope
  })
  const sprinkles = svg('g', { 'aria-hidden': 'true' })
  canvas.append(sprinkles)

  let way = route(FROM!, TO!, TIES)

  /** Where the phone's messages go now, and which lines they take */
  const tell = () => {
    way = route(FROM!, TO!, ropes.filter(({ cut }) => cut === null).map(({ tie }) => tie))
    const used = new Set(way?.slice(1).map((name, index) => [way![index]!, name].sort().join()))
    for (const { tie, element } of ropes) element.classList.toggle('idle', !used.has([...tie].sort().join()))
    const through = way?.slice(1, -1).map((name) => `the ${NAMES[name]}`).join(' and ')
    told.textContent = !way ? 'can’t get through. Messages wait on the phone until it can.'
      : through ? `through ${through}, which can’t read what it passes on.`
        : 'directly, over WebRTC.'
    if (way && way.length > 3) told.textContent = `through ${through}. Neither can read what it passes on.`
    const any = ropes.some(({ cut }) => cut !== null)
    tieButton.hidden = !any
    hint.hidden = any
  }

  const snip = (rope: Rope, event?: MouseEvent) => {
    if (rope.cut !== null) return
    const box = canvas.getBoundingClientRect()
    const spot = event?.detail ? { x: event.clientX - box.left, y: event.clientY - box.top } : undefined
    let cut = LINKS >> 1
    if (spot) cut = rope.points.reduce((best, point, index) => (Math.hypot(point.x - spot.x, point.y - spot.y) < Math.hypot(rope.points[best]!.x - spot.x, rope.points[best]!.y - spot.y) ? index : best), 0)
    rope.cut = Math.min(Math.max(cut, 1), LINKS - 2)
    // The ends spring apart
    for (const [index, push] of [[rope.cut, -1], [rope.cut + 1, 1]] as const) {
      rope.points[index]!.px -= push * 5
      rope.points[index]!.py += 5
    }
    rope.element.classList.add('cut')
    rope.element.setAttribute('tabindex', '-1')
    rope.element.setAttribute('aria-hidden', 'true')
    sent = []
    tell()
    if (document.activeElement === rope.element) tieButton.focus()
    wake()
  }

  tieButton.addEventListener('click', () => {
    for (const rope of ropes) {
      if (rope.cut === null) continue
      rope.cut = null
      string(rope)
      rope.element.classList.remove('cut')
      rope.element.setAttribute('tabindex', '0')
      rope.element.removeAttribute('aria-hidden')
    }
    tell()
    wake()
  })

  /** One step of the twine. How far its liveliest point moved */
  const step = (rope: Rope): number => {
    const { points, link, cut } = rope
    let moved = 0
    for (const point of points) {
      const [x, y] = [point.x, point.y]
      point.x += (x - point.px) * DRAG
      point.y += (y - point.py) * DRAG + GRAVITY
      point.px = x
      point.py = y
    }
    const ends = [[points[0]!, at.get(rope.tie[0])!], [points[LINKS]!, at.get(rope.tie[1])!]] as const
    for (let round = 0; round < 24; round++) {
      for (let index = 0; index < LINKS; index++) {
        if (index === cut) continue
        const [a, b] = [points[index]!, points[index + 1]!]
        const length = Math.hypot(b.x - a.x, b.y - a.y) || 1
        // Twine pulls, but doesn't push
        if (length <= link) continue
        const share = (length - link) / length / 2
        const [x, y] = [(b.x - a.x) * share, (b.y - a.y) * share]
        a.x += x
        a.y += y
        b.x -= x
        b.y -= y
      }
      for (const [point, end] of ends) Object.assign(point, end)
    }
    for (const point of points) moved = Math.max(moved, Math.abs(point.x - point.px), Math.abs(point.y - point.py))
    return moved
  }

  const draw = ({ points, cut, lines }: Rope) => {
    const strand = (some: Point[]) => {
      if (some.length < 2) return ''
      const curves = some.slice(1, -1).map((point, index) => {
        const next = some[index + 2]!
        return `Q${point.x.toFixed(1)} ${point.y.toFixed(1)} ${((point.x + next.x) / 2).toFixed(1)} ${((point.y + next.y) / 2).toFixed(1)}`
      })
      const last = some.at(-1)!
      return `M${some[0]!.x.toFixed(1)} ${some[0]!.y.toFixed(1)}${curves.join('')}L${last.x.toFixed(1)} ${last.y.toFixed(1)}`
    }
    const path = cut === null ? strand(points) : strand(points.slice(0, cut + 1)) + strand(points.slice(cut + 1))
    for (const line of lines) line.setAttribute('d', path)
  }

  /** Messages on their way: how far each has gone */
  let sent: number[] = []
  let sentAt = 0
  /** The points of the twine along the way messages take */
  const track = (): Point[] => (way ?? []).slice(1).flatMap((name, index) => {
    const from = way![index]!
    const rope = ropes.find(({ tie }) => tie.includes(from) && tie.includes(name))!
    return rope.tie[0] === from ? rope.points : [...rope.points].reverse()
  })
  const send = (now: number, elapsed: number) => {
    if (way && now - sentAt > EVERY_MS) {
      sent.push(0)
      sentAt = now
    }
    const points = track()
    const lengths = points.slice(1).map((point, index) => Math.hypot(point.x - points[index]!.x, point.y - points[index]!.y))
    const whole = lengths.reduce((sum, length) => sum + length, 0)
    sent = sent.map((distance) => distance + SPEED * elapsed / 1_000).filter((distance) => distance < whole)
    sprinkles.replaceChildren(...sent.map((distance) => {
      let index = 0
      while (index < lengths.length - 1 && distance > lengths[index]!) distance -= lengths[index++]!
      const [a, b] = [points[index]!, points[index + 1]!]
      const share = distance / (lengths[index]! || 1)
      const angle = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI
      return svg('rect', { class: 'sprinkle', x: '-13', y: '-6', width: '26', height: '12', rx: '6', transform: `translate(${a.x + (b.x - a.x) * share} ${a.y + (b.y - a.y) * share}) rotate(${angle})` })
    }))
  }

  /** The twine moves until it's at rest; messages go for as long as they can be seen */
  let frame = 0
  let visible = false
  let settled = false
  let last = 0
  let owed = 0
  const tick = (now: number) => {
    frame = 0
    const elapsed = Math.min(now - (last || now), 50)
    last = now
    if (!settled) {
      // Steps of a sixtieth of a second, however fast the screen is
      let moved = 0
      for (owed += elapsed; owed >= 1_000 / 60; owed -= 1_000 / 60) moved = Math.max(moved, ...ropes.map(step))
      ropes.forEach(draw)
      if (moved > 0 && moved < REST) settled = true
    }
    send(now, elapsed)
    if (visible) frame = requestAnimationFrame(tick)
  }
  const wake = () => {
    settled = false
    if (still.matches) return settle()
    if (visible && !frame) {
      last = 0
      frame = requestAnimationFrame(tick)
    }
  }
  /** Straight to where it ends up, for whoever would rather nothing moved */
  const settle = () => {
    for (let round = 0; round < 240; round++) ropes.forEach(step)
    ropes.forEach(draw)
  }

  for (const [name, node] of nodes) {
    let grip: { x: number; y: number } | null = null
    node.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return
      grip = { x: event.clientX - at.get(name)!.x, y: event.clientY - at.get(name)!.y }
      node.setPointerCapture(event.pointerId)
    })
    node.addEventListener('pointermove', (event) => {
      if (!grip) return
      const { width, height } = mesh.getBoundingClientRect()
      const clamp = (value: number, most: number) => Math.min(Math.max(value, 6), most)
      node.style.setProperty('--x', String(clamp((event.clientX - grip.x) / width * 100, 94)))
      node.style.setProperty('--y', String(clamp((event.clientY - grip.y) / height * 100, 90)))
      measure()
      // Longer twine for a wider gap, and never shorter than it was
      for (const rope of ropes) {
        const [a, b] = rope.tie.map((end) => at.get(end)!) as [{ x: number; y: number }, { x: number; y: number }]
        if (rope.cut === null) rope.link = Math.hypot(b.x - a.x, b.y - a.y) * SLACK / LINKS
      }
      wake()
    })
    for (const done of ['pointerup', 'pointercancel'] as const) node.addEventListener(done, () => (grip = null))
  }

  let width = mesh.clientWidth
  new ResizeObserver(() => {
    if (mesh.clientWidth === width) return
    width = mesh.clientWidth
    measure()
    ropes.forEach(string)
    wake()
  }).observe(mesh)
  new IntersectionObserver(([entry]) => {
    visible = entry!.isIntersecting
    if (visible && !still.matches) wake()
  }).observe(mesh)

  tell()
  // Hanging already when it's first seen
  settle()
}
