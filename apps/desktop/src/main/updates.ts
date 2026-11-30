import { readFileSync } from 'node:fs'

import { app } from 'electron'
import { autoUpdater, type AppUpdater } from 'electron-updater'

import type { UpdateFeed, UpdateState } from '../shared/api'
import { paths } from './paths'

/*
 * Keeping the app up to date, with electron-updater. Where updates come from isn't decided yet, so
 * it's one setting, the feed: electron-updater's publish options as JSON, e.g.
 *
 *   {"provider":"generic","url":"https://downloads.example.com/patisserie"}
 *   {"provider":"github","owner":"…","repo":"…"}
 *   {"provider":"s3","bucket":"…","region":"…"}
 *
 * A build bakes one in (PATISSERIE_UPDATE_FEED when staging: see tools/stage.mjs and tools/dist.mjs, which
 * also makes the matching latest*.yml files to upload beside each release). PATISSERIE_UPDATE_FEED when
 * the app runs overrides it, for trying a feed out; a plain URL means a generic feed. No feed: no
 * updates, and the app says so.
 *
 * Updates download by themselves and install when the user says (restart now) or on their next quit.
 * Installing quits the app, so its servers stop first, like any quit.
 */

const FIRST_CHECK_MS = 15_000
const CHECK_EVERY_MS = 6 * 60 * 60_000

export function readFeed(): UpdateFeed | null {
  const override = process.env.PATISSERIE_UPDATE_FEED?.trim()
  if (override) return parseFeed(override)
  try {
    return parseFeed(readFileSync(paths.updateFeed, 'utf8'))
  } catch {
    return null
  }
}

function parseFeed(text: string): UpdateFeed | null {
  const trimmed = text.trim()
  if (/^https?:\/\//.test(trimmed)) return { provider: 'generic', url: trimmed }
  const feed = JSON.parse(trimmed) as UpdateFeed | null
  if (feed !== null && (typeof feed !== 'object' || typeof feed.provider !== 'string')) throw new Error('An update feed needs a provider')
  return feed
}

export class Updates {
  public onchange: () => void = () => {}
  private state: UpdateState
  private readonly updater: AppUpdater | null = null

  public constructor() {
    const current = app.getVersion()
    let feed: UpdateFeed | null = null
    let reason: string | undefined
    try {
      feed = readFeed()
    } catch (error) {
      reason = `The update feed isn’t valid: ${error instanceof Error ? error.message : String(error)}`
    }
    if (!feed) reason ??= 'This build doesn’t get updates'
    else if (!app.isPackaged && process.env.PATISSERIE_UPDATE_DEV !== '1') reason = 'Updates are for the packaged app'
    else if (process.platform === 'linux' && !process.env.APPIMAGE && !isDeb()) reason = 'Updates need the AppImage or the .deb'

    this.state = reason ? { status: 'off', current, reason } : { status: 'idle', current }
    if (reason || !feed) return

    const updater = autoUpdater
    updater.logger = null
    updater.autoDownload = true
    // Installing on quit is done in installOnQuit, once servers have stopped: the app quits with app.exit
    updater.autoInstallOnAppQuit = false
    updater.forceDevUpdateConfig = !app.isPackaged
    updater.setFeedURL(feed as Parameters<AppUpdater['setFeedURL']>[0])

    updater.on('checking-for-update', () => this.set({ status: 'checking', error: undefined }))
    updater.on('update-not-available', () => this.set({ status: 'idle', version: undefined, checkedAt: Date.now() }))
    updater.on('update-available', (info) => this.set({ status: 'downloading', version: info.version, progress: 0, checkedAt: Date.now() }))
    updater.on('download-progress', (progress) => this.set({ status: 'downloading', progress: Math.round(progress.percent) }))
    updater.on('update-downloaded', (info) => this.set({ status: 'ready', version: info.version, progress: undefined }))
    updater.on('error', (error) => this.set({ status: 'error', error: error.message }))
    this.updater = updater
  }

  public get current(): UpdateState {
    return this.state
  }

  /** Check now, then every few hours */
  public start(): void {
    if (!this.updater) return
    setTimeout(() => void this.check(), FIRST_CHECK_MS)
    setInterval(() => void this.check(), CHECK_EVERY_MS).unref()
  }

  public async check(): Promise<void> {
    if (!this.updater) throw new Error(this.state.reason ?? 'Updates are off')
    if (this.state.status === 'checking' || this.state.status === 'downloading' || this.state.status === 'ready') return
    // Failures arrive as the error event too
    await this.updater.checkForUpdates().catch(() => {})
  }

  /** Restart into the downloaded update. The caller stops the servers first */
  public restartToInstall(): void {
    if (this.state.status !== 'ready') throw new Error('There’s no update ready')
    this.updater!.quitAndInstall(true, true)
  }

  /**
   * Quitting with an update downloaded: install it without starting again. macOS's updater (Squirrel)
   * installs as the app exits, by itself; elsewhere it's this
   */
  public installOnQuit(): boolean {
    if (this.state.status !== 'ready' || process.platform === 'darwin') return false
    this.updater!.quitAndInstall(true, false)
    return true
  }

  private set(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch }
    this.onchange()
  }
}

/** Installed from the .deb: electron-builder leaves a note of the package type in resources */
function isDeb(): boolean {
  try {
    return readFileSync(paths.packageType, 'utf8').trim() === 'deb'
  } catch {
    return false
  }
}
