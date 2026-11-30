import { contextBridge, ipcRenderer } from 'electron'

import { IPC, type DesktopApi, type DesktopState } from '../shared/api'

/*
 * The bridge the web app sees as window.patisserieDesktop: the DesktopApi, each method a call to the
 * main process. Errors come back as plain messages, without Electron's "Error invoking remote
 * method" wrapping.
 */

const call = async (name: string, ...args: unknown[]) => {
  try {
    return await ipcRenderer.invoke(IPC.call, name, ...args)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
  }
}

const api: DesktopApi = {
  state: () => call('state'),
  onState: (listener) => {
    const handler = (_event: unknown, state: DesktopState) => listener(state)
    ipcRenderer.on(IPC.state, handler)
    return () => void ipcRenderer.off(IPC.state, handler)
  },
  setAccount: (account) => call('setAccount', account),
  detectRuntimes: () => call('detectRuntimes'),
  addServer: (server) => call('addServer', server),
  updateServer: (id, patch) => call('updateServer', id, patch),
  removeServer: (id) => call('removeServer', id),
  startServer: (id) => call('startServer', id),
  stopServer: (id) => call('stopServer', id),
  logs: (id) => call('logs', id),
  chooseFolder: (start) => call('chooseFolder', start),
  showInFolder: (path) => call('showInFolder', path),
  checkForUpdates: () => call('checkForUpdates'),
  installUpdate: () => call('installUpdate'),
}

contextBridge.exposeInMainWorld('patisserieDesktop', api)
