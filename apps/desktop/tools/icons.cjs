/*
 * Renders the app and tray icons (assets/*.png) from the SVGs below, with Electron itself:
 *   npx electron tools/icons.cjs
 */
const { app, BrowserWindow } = require('electron')
const { writeFileSync, mkdirSync } = require('node:fs')
const { join } = require('node:path')

// Three nodes of a mesh, linked
const mark = (stroke, fill) => `
  <g stroke="${stroke}" stroke-width="34" stroke-linecap="round" fill="none">
    <path d="M256 150 L150 340 M256 150 L362 340 M150 340 L362 340"/>
  </g>
  <g fill="${fill}">
    <circle cx="256" cy="150" r="58"/><circle cx="150" cy="340" r="58"/><circle cx="362" cy="340" r="58"/>
  </g>`

const appIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8b5cf6"/><stop offset="1" stop-color="#4c1d95"/></linearGradient></defs>
  <rect x="24" y="24" width="464" height="464" rx="104" fill="url(#g)"/>
  ${mark('rgba(255,255,255,0.55)', '#fff')}
</svg>`

// Tray: the mark alone. Black for macOS (a template image it recolours), white for Linux panels
const trayIcon = (colour) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="40 40 432 432">${mark(colour, colour)}</svg>`

const outputs = [
  ['icon.png', appIcon, 512],
  ['tray.png', trayIcon('#ffffff'), 32],
  ['trayTemplate.png', trayIcon('#000000'), 16],
  ['trayTemplate@2x.png', trayIcon('#000000'), 32],
]

app.whenReady().then(async () => {
  const dir = join(__dirname, '..', 'assets')
  mkdirSync(dir, { recursive: true })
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
