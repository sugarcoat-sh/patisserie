import type { App } from '@/services/app'

/** Nodes to adopt by hand: not the ones on this computer, which the desktop app adopts itself */
export const waitingToAdopt = (app: App) =>
  app.mesh.available.value.filter((advert) => !app.desktop.local.value.has(advert.pubkey))
