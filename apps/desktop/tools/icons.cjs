/*
 * Renders the app and tray icons (assets/*.png, and assets/icon.svg) from the SVGs below, with Electron itself:
 *   npx electron tools/icons.cjs   (ICONS_OUT=<dir> to draw them somewhere else, to look at)
 */
const { app, BrowserWindow } = require('electron')
const { writeFileSync, mkdirSync } = require('node:fs')
const { join } = require('node:path')

/*
 * The mark: a swirl, like rolled pastry seen from above, thickening as it goes out. Its centre is solid
 * and its outer layers see-through; just past the end of its tail, a dot, leaving it.
 */
const f = (n) => n.toFixed(1)
const TURNS = 2.1
/** How far along the spiral the line stops, and how thick it is at each end */
const END = 0.88
const W_START = 12
const W_END = 38
/** Where the solid centre gives way to the see-through layers */
const SPLIT = 0.46
const DOT_GAP = 6
const DOT_R = 17

/** A point on the spiral's centre line, u from 0 (centre) outward */
const point = (u) => {
  const t = u * Math.PI * 2 * TURNS
  const r = 12 + 122 * u
  return [r * Math.cos(t + Math.PI), r * Math.sin(t + Math.PI)]
}
const width = (u) => W_START + (W_END - W_START) * (u / END)

/** The line from u0 to u1, thickening outward, as a filled outline with round ends: [path, caps] */
function band(u0, u1) {
  const n = 300
  const left = []
  const right = []
  for (let i = 0; i <= n; i++) {
    const u = u0 + ((u1 - u0) * i) / n
    const [x, y] = point(u)
    const [ax, ay] = point(Math.max(u0, u - 0.001))
    const [bx, by] = point(Math.min(u1, u + 0.001))
    const len = Math.hypot(bx - ax, by - ay)
    const w = width(u) / 2
    left.push([x - ((by - ay) / len) * w, y + ((bx - ax) / len) * w])
    right.push([x + ((by - ay) / len) * w, y - ((bx - ax) / len) * w])
  }
  return { outline: [...left, ...right.reverse()], caps: [[...point(u0), width(u0) / 2], [...point(u1), width(u1) / 2]] }
}

/** The dot: along the spiral, just past the tail, its edge DOT_GAP from the tail's round end */
function dot() {
  const end = point(END)
  const want = W_END / 2 + DOT_GAP + DOT_R
  let u = END
  while (Math.hypot(point(u)[0] - end[0], point(u)[1] - end[1]) < want) u += 0.0002
  return [...point(u), DOT_R]
}

const solid = band(0, SPLIT)
const layers = band(SPLIT, END)
const theDot = dot()

// Fit the whole mark (dot included) into a box this size, centred
const extent = [...solid.outline, ...layers.outline, ...[...solid.caps, ...layers.caps, theDot].flatMap(([x, y, r]) => [[x - r, y - r], [x + r, y + r]])]
const box = {
  x0: Math.min(...extent.map((p) => p[0])), x1: Math.max(...extent.map((p) => p[0])),
  y0: Math.min(...extent.map((p) => p[1])), y1: Math.max(...extent.map((p) => p[1])),
}
const SIZE = 262
const scale = SIZE / Math.max(box.x1 - box.x0, box.y1 - box.y0)
const place = ([x, y]) => [256 + (x - (box.x0 + box.x1) / 2) * scale, 256 + (y - (box.y0 + box.y1) / 2) * scale]

const shape = ({ outline, caps }, fill) =>
  `<path d="M${outline.map((p) => place(p).map(f).join(' ')).join(' L')} Z" fill="${fill}"/>` +
  caps.map(([x, y, r]) => { const [cx, cy] = place([x, y]); return `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(r * scale)}" fill="${fill}"/>` }).join('')
const dotShape = (fill) => { const [cx, cy] = place(theDot); return `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(theDot[2] * scale)}" fill="${fill}"/>` }

/**
 * In colour: the see-through layers (one group, made see-through as a whole, so where their parts
 * overlap isn't twice as opaque), then the solid centre and the dot over them, with a soft shadow
 */
const mark = () => `<g opacity="0.5">${shape(layers, '#fff')}</g><g filter="url(#shadow)">${shape(solid, '#fff')}${dotShape('#fff')}</g>`
/** In one colour (the tray): all of it solid */
const flat = (colour) => `${shape(layers, colour)}${shape(solid, colour)}${dotShape(colour)}`

// macOS's grid: the tile is 80% of the canvas, its corners 22.5% of it round
const appIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffb38a"/><stop offset="1" stop-color="#ef4f78"/></linearGradient>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="6" stdDeviation="8" flood-color="#000" flood-opacity="0.16"/></filter>
  </defs>
  <rect x="51.2" y="51.2" width="409.6" height="409.6" rx="92.2" fill="url(#tile)"/>
  ${mark()}
</svg>`

// Tray: the mark alone, filling the square. Black for macOS (a template image it recolours), white for Linux panels
const pad = 14
const trayIcon = (colour) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${256 - SIZE / 2 - pad} ${256 - SIZE / 2 - pad} ${SIZE + 2 * pad} ${SIZE + 2 * pad}">${flat(colour)}</svg>`

const outputs = [
  ['icon.png', appIcon, 512],
  ['tray.png', trayIcon('#ffffff'), 32],
  ['trayTemplate.png', trayIcon('#000000'), 16],
  ['trayTemplate@2x.png', trayIcon('#000000'), 32],
]

app.whenReady().then(async () => {
  const dir = process.env.ICONS_OUT ?? join(__dirname, '..', 'assets')
  mkdirSync(dir, { recursive: true })
  // The app icon as an SVG too: the web app's logo and favicon (web/src/assets/logo.svg) are a copy
  writeFileSync(join(dir, 'icon.svg'), `${appIcon}\n`)
  console.log('assets/icon.svg')
  // One window, each icon drawn in turn at 512px and scaled down (tiny offscreen windows don't load)
  const window = new BrowserWindow({ width: 512, height: 512, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } })
  await window.loadURL('data:text/html,<html><body style="margin:0;background:transparent"></body></html>')
  for (const [name, svg, size] of outputs) {
    await window.webContents.executeJavaScript(`document.body.innerHTML = ${JSON.stringify(svg.replace('<svg ', '<svg width="512" height="512" '))}`)
    await new Promise((resolve) => setTimeout(resolve, 300))
    const image = await window.webContents.capturePage({ x: 0, y: 0, width: 512, height: 512 })
    writeFileSync(join(dir, name), image.resize({ width: size, height: size, quality: 'best' }).toPNG())
    console.log(`assets/${name}`)
  }
  app.quit()
})
