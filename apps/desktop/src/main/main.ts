import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs'
import { hostname, homedir } from 'node:os'
import { join, normalize, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, protocol, shell, Tray } from 'electron'

import { detectRuntimes } from '../../../orchestrator/src/runtimes/detect'
import { IPC, type DesktopApi, type DesktopState } from '../shared/api'
import { paths } from './paths'
import { LocalServers } from './servers'
import { adoptShellPath } from './shell-path'
import { Updates } from './updates'

/*
 * The desktop app: the web app in a window, served from the app itself, and the orchestrators the
 * user runs on this computer. Closing the window keeps the servers running, behind the tray icon;
 * quitting from there stops them, and their threads with them.
 */

/** The bundled UI's origin. Standard and secure, so storage and WebCrypto work as on https */
/** For automated test runs without a display: no tray, and the window renders offscreen */
const HEADLESS = process.env.PATISSERIE_HEADLESS === '1'

// Still the app's first name: the web app's storage (its account, on this computer) belongs to its
// origin, so a new scheme would sign everyone out
const SCHEME = 'agint'
const ORIGIN = `${SCHEME}://app`

// Chromium's own log (stderr) is mostly WebRTC narrating each attempt: every network interface tried
// against every STUN server, lookups that fail, bindings that time out. Errors only, unless debugging
if (process.env.PATISSERIE_DEBUG !== '1') app.commandLine.appendSwitch('log-level', '3')

moveDataFromOldName()

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
])

let window: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
const servers = new LocalServers()
let updates: Updates

async function main(): Promise<void> {
  adoptShellPath()
  servers.load()

  app.on('second-instance', () => showWindow())
  // macOS: the Dock icon, clicked with no window open
  app.on('activate', () => showWindow())
  // Closing the window doesn't quit: the servers live on in the tray
  app.on('window-all-closed', () => {})
  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    void quit()
  })

  await app.whenReady()
  serveBundledUi()
  handleCalls()
  servers.onchange = () => {
    broadcast()
    updateTray()
  }
  updates = new Updates()
  updates.onchange = servers.onchange
  createTray()
  showWindow()
  servers.startAutomatically()
  updates.start()
}

/** agint://app/… → the staged web build; anything that isn't a file gets index.html (it's a single-page app) */
function serveBundledUi(): void {
  protocol.handle(SCHEME, async (request) => {
    const { pathname } = new URL(request.url)
    const file = normalize(join(paths.web, decodeURIComponent(pathname)))
    if (relative(paths.web, file).startsWith('..')) return new Response('Not found', { status: 404 })
    const response = await net.fetch(pathToFileURL(file).toString()).catch(() => null)
    if (response?.ok) return response
    return net.fetch(pathToFileURL(join(paths.web, 'index.html')).toString())
  })
}

function showWindow(): void {
  if (window) {
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    return
  }
  window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 380,
    minHeight: 500,
    title: 'Patisserie',
    icon: paths.icon,
    backgroundColor: '#0a0a0a',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      offscreen: HEADLESS,
    },
  })
  // Links to elsewhere open in the browser
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https:') || url.startsWith('http:')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(ORIGIN)) return
    event.preventDefault()
    if (url.startsWith('https:') || url.startsWith('http:')) void shell.openExternal(url)
  })
  window.on('closed', () => (window = null))
  void window.loadURL(`${ORIGIN}/`)
}

function createTray(): void {
  if (HEADLESS) return
  const icon = nativeImage.createFromPath(paths.trayIcon)
  if (process.platform === 'darwin') icon.setTemplateImage(true)
  tray = new Tray(icon)
  tray.setToolTip('Patisserie')
  tray.on('click', () => showWindow())
  updateTray()
}

const STATUS_WORDS = { stopped: 'Stopped', starting: 'Starting…', running: 'Running', stopping: 'Stopping…', error: 'Stopped (error)' } as const

function updateTray(): void {
  if (!tray) return
  const list = servers.list()
  const serverItems: Electron.MenuItemConstructorOptions[] = list.length === 0
    ? [{ label: 'No servers on this computer', enabled: false }]
    : list.map((server) => ({
      label: `${server.name} — ${server.activity ?? STATUS_WORDS[server.status]}`,
      submenu: [
        server.status === 'running' || server.status === 'starting'
          ? { label: 'Stop', click: () => void servers.stop(server.id) }
          : { label: 'Start', enabled: server.status !== 'stopping', click: () => void servers.start(server.id).catch(showError) },
        { label: 'Open workspace', click: () => void shell.openPath(server.workspace) },
      ],
    }))
  const update = updates.current
  const updateItems: Electron.MenuItemConstructorOptions[] = update.status === 'ready'
    ? [{ label: `Restart to update to ${update.version}`, click: () => void installUpdate().catch(showError) }, { type: 'separator' }]
    : []
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Patisserie', click: () => showWindow() },
    { type: 'separator' },
    ...updateItems,
    ...serverItems,
    { type: 'separator' },
    { label: servers.running > 0 ? 'Quit (stops servers and their threads)' : 'Quit', click: () => void quit() },
  ]))
  tray.setToolTip(`Patisserie — ${list.filter((server) => server.status === 'running').length} of ${list.length} servers running`)
}

function showError(error: unknown): void {
  dialog.showErrorBox('Patisserie', error instanceof Error ? error.message : String(error))
}

async function quit(): Promise<void> {
  if (quitting) return
  quitting = true
  tray?.setToolTip('Patisserie — stopping servers…')
  await servers.stopAll()
  if (!updates?.installOnQuit()) app.exit(0)
}

/** Like quitting (the servers stop), then the downloaded update installs and the app starts again */
async function installUpdate(): Promise<void> {
  if (updates.current.status !== 'ready') throw new Error('There’s no update ready')
  if (quitting) return
  quitting = true
  tray?.setToolTip('Patisserie — stopping servers to update…')
  await servers.stopAll()
  updates.restartToInstall()
}

function state(): DesktopState {
  return { account: servers.getAccount(), servers: servers.list(), update: updates.current, platform: process.platform, hostname: hostname(), home: homedir() }
}

function broadcast(): void {
  window?.webContents.send(IPC.state, state())
}

/** The calls the web app makes (DesktopApi), by name. Only from the bundled UI */
function handleCalls(): void {
  const calls: { [K in Exclude<keyof DesktopApi, 'onState'>]: (...args: Parameters<DesktopApi[K]>) => ReturnType<DesktopApi[K]> | Awaited<ReturnType<DesktopApi[K]>> } = {
    state: () => state(),
    setAccount: (account) => servers.setAccount(account),
    detectRuntimes: () => detectRuntimes(),
    addServer: (server) => servers.add(server),
    updateServer: (id, patch) => servers.update(id, patch),
    removeServer: (id) => servers.remove(id),
    startServer: (id) => servers.start(id),
    stopServer: (id) => servers.stop(id),
    logs: (id) => servers.logText(id),
    chooseFolder: async (start) => {
      const options: Electron.OpenDialogOptions = { defaultPath: start, properties: ['openDirectory', 'createDirectory'] }
      const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
      return result.canceled ? null : result.filePaths[0] ?? null
    },
    showInFolder: async (path) => void await shell.openPath(path),
    checkForUpdates: () => updates.check(),
    installUpdate: () => installUpdate(),
  }

  ipcMain.handle(IPC.call, async (event, name: string, ...args: unknown[]) => {
    if (!event.senderFrame?.url.startsWith(ORIGIN)) throw new Error('Not allowed')
    const call = (calls as Record<string, (...args: unknown[]) => unknown>)[name]
    if (!call) throw new Error(`No such call: ${name}`)
    return call(...args)
  })
}

// Last, once everything above exists
if (!app.requestSingleInstanceLock()) {
  // Already running: that one shows its window (second-instance below)
  app.quit()
} else {
  void main()
}

/**
 * The app was called Agint, and kept its data (servers, their keys and state, the web app's storage)
 * in a folder of that name. Move whatever's there into this name's folder, before anything opens it
 */
function moveDataFromOldName(): void {
  const old = join(app.getPath('appData'), 'Agint')
  if (old === paths.data || !existsSync(old)) return
  try {
    mkdirSync(paths.data, { recursive: true })
    for (const entry of readdirSync(old)) {
      if (!existsSync(join(paths.data, entry))) renameSync(join(old, entry), join(paths.data, entry))
    }
    if (readdirSync(old).length === 0) rmdirSync(old)
  } catch (error) {
    console.error(`Couldn't move ${old} to ${paths.data}:`, error)
  }
}
