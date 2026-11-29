import { app } from 'electron'
import { join } from 'node:path'

/** What the app ships (see tools/stage.mjs): beside the app when packaged, build/resources in development */
export const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'build', 'resources')

export const paths = {
  web: join(resources, 'web'),
  orchestrator: join(resources, 'server', 'orchestrator.mjs'),
  imageContext: join(resources, 'image'),
  /** Where updates come from, baked in by tools/stage.mjs (JSON; null for none): see updates.ts */
  updateFeed: join(resources, 'update-feed.json'),
  /** electron-builder's note of how the app was installed (deb, rpm…), on Linux packages */
  packageType: join(process.resourcesPath, 'package-type'),
  icon: join(app.getAppPath(), 'assets', 'icon.png'),
  trayIcon: join(app.getAppPath(), 'assets', process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'),
  /** Servers' settings, state and logs */
  data: app.getPath('userData'),
}
