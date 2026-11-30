/*
 * What the desktop app offers the web app it shows (window.patisserieDesktop, from the preload script).
 * web/src/services/desktop.ts keeps a copy of these types: change both together.
 */

export type RuntimeId = 'apple' | 'docker' | 'host'

export type RuntimeStatus = {
  id: RuntimeId
  available: boolean
  reason?: string
  version?: string
}

/** A server on this computer, as the user set it up */
export type LocalServerSpec = {
  id: string
  name: string
  runtime: RuntimeId
  /** Where its threads work by default, and the folder its spawn grant covers */
  workspace: string
  /** Start with the app */
  autoStart: boolean
}

export type LocalServerStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error'

export type LocalServer = LocalServerSpec & {
  status: LocalServerStatus
  pubkey?: string
  fingerprint?: string
  adopted?: boolean
  /** What went wrong, when status is error */
  error?: string
  /** Something slow under way, like building the thread image */
  activity?: string
}

/** Servers advertise to this account, and the app adopts them for it */
export type DesktopAccount = { pubkey: string; relays: string[] }

/** Where updates come from: electron-updater's publish options (provider plus its settings) */
export type UpdateFeed = { provider: string; [option: string]: unknown }

export type UpdateStatus = 'off' | 'idle' | 'checking' | 'downloading' | 'ready' | 'error'

export type UpdateState = {
  status: UpdateStatus
  /** This app's version */
  current: string
  /** The newer version, while downloading and once ready */
  version?: string
  /** Percent downloaded */
  progress?: number
  /** Why updates are off */
  reason?: string
  error?: string
  checkedAt?: number
}

export type DesktopState = {
  account: DesktopAccount | null
  servers: LocalServer[]
  update: UpdateState
  platform: string
  hostname: string
  home: string
}

export type NewLocalServer = Omit<LocalServerSpec, 'id'>

export type DesktopApi = {
  state(): Promise<DesktopState>
  /** Called with the whole state whenever it changes; returns an unsubscribe */
  onState(listener: (state: DesktopState) => void): () => void
  setAccount(account: DesktopAccount | null): Promise<void>
  detectRuntimes(): Promise<RuntimeStatus[]>
  addServer(server: NewLocalServer): Promise<LocalServer>
  updateServer(id: string, patch: Partial<Pick<LocalServerSpec, 'name' | 'autoStart'>>): Promise<void>
  /** Stops it, removes its thread containers and deletes its data */
  removeServer(id: string): Promise<void>
  startServer(id: string): Promise<void>
  stopServer(id: string): Promise<void>
  logs(id: string): Promise<string>
  chooseFolder(start?: string): Promise<string | null>
  showInFolder(path: string): Promise<void>
  checkForUpdates(): Promise<void>
  /** Stops the servers and restarts into the downloaded update */
  installUpdate(): Promise<void>
}

/** IPC channel names */
export const IPC = {
  state: 'patisserie:state',
  call: 'patisserie:call',
} as const
