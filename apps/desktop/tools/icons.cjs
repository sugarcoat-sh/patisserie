/*
 * Renders the app and tray icons (assets/*.png) from the SVGs below, with Electron itself:
 *   npx electron tools/icons.cjs   (ICONS_OUT=<dir> to draw them somewhere else, to look at)
 */
const { app, BrowserWindow } = require('electron')
const { writeFileSync, mkdirSync } = require('node:fs')
const { join } = require('node:path')

// Three pastries, linked like the nodes of a mesh: a croissant, a macaron and a slice of tart. Each is
// drawn white on black in a mask, the black cutting the lines between its parts (the croissant's
// ridges, the macaron's filling, the tart's crust), so the mark works in one colour (the tray's)
const croissant = `
  <g transform="translate(256 150)">
    <path d="M-86 62 C-116 4 -66 -52 0 -52 C66 -52 116 4 86 62 C70 26 40 10 0 10 C-40 10 -70 26 -86 62 Z"/>
    <g fill="none" stroke-linecap="round"><path d="M-25 44 Q-73 26 -110 -9"/><path d="M-10 32 Q-37 -12 -44 -62"/><path d="M10 32 Q37 -12 44 -62"/><path d="M25 44 Q73 26 110 -9"/></g>
  </g>`
const macaron = `
  <g transform="translate(146 344)">
    <path d="M-62 -10 C-62 -36 -34 -46 0 -46 C34 -46 62 -36 62 -10 Z"/>
    <rect x="-54" y="-4" width="108" height="8" rx="4"/>
    <path d="M-62 10 L62 10 C62 36 34 46 0 46 C-34 46 -62 36 -62 10 Z"/>
  </g>`
const tart = `
  <g transform="translate(366 348)">
    <path d="M-76 -2 L8 -38 L66 -20 L66 40 L-76 50 Z"/>
    <g fill="none"><path d="M-84 0 L72 -21"/><path d="M-84 28 L72 14"/></g>
    <circle cx="18" cy="-46" r="18"/>
  </g>`
const nodes = [[256, 150], [146, 344], [366, 348]]

/** cut: how wide the cuts between parts are, wider for the tray, as they have to show at 16px */
const mark = (colour, lineOpacity, cut) => `
  <defs>
    <mask id="pastries" maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">
      <g fill="#fff" stroke="#000" stroke-width="${cut}" stroke-linejoin="round">${croissant}${macaron}${tart}</g>
    </mask>
    <mask id="links" maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">
      <rect width="512" height="512" fill="#fff"/>
      ${nodes.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="84" fill="#000"/>`).join('')}
    </mask>
  </defs>
  <path d="M256 150 L146 344 M256 150 L366 348 M146 344 L366 348" stroke="${colour}" stroke-opacity="${lineOpacity}" stroke-width="30" stroke-linecap="round" fill="none" mask="url(#links)"/>
  <rect width="512" height="512" fill="${colour}" mask="url(#pastries)"/>`

const appIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8b5cf6"/><stop offset="1" stop-color="#4c1d95"/></linearGradient></defs>
  <rect x="24" y="24" width="464" height="464" rx="104" fill="url(#g)"/>
  ${mark('#fff', 0.55, 9)}
</svg>`

// Tray: the mark alone. Black for macOS (a template image it recolours), white for Linux panels
const trayIcon = (colour) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="40 40 432 432">${mark(colour, 1, 13)}</svg>`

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
