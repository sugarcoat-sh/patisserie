/*
 * What the desktop app offers the web app it shows (window.patisserieDesktop, defined by
 * src-tauri/src/bridge.js), and what the supervisor reports (supervisor/). web/src/services/desktop.ts
 * keeps a copy of these types: change both together.
 */

export type RuntimeId = 'apple' | 'docker' | 'host'

export type RuntimeStatus = {
  id: RuntimeId
  available: boolean
  reason?: string
  version?: string
}

/** The coding agents a server can offer. Each is installed into the local environment when first picked */
export type HarnessId = 'claude' | 'codex' | 'pi' | 'antigravity'

/** A server on this computer, as the user set it up */
export type LocalServerSpec = {
  id: string
  name: string
  runtime: RuntimeId
  /** Where its threads work by default, and the folder its spawn grant covers */
  workspace: string
  /** Start with the app */
  autoStart: boolean
  /** The harnesses it offers. Absent on servers set up before there was a choice: all installed ones */
  harnesses?: HarnessId[]
}

export type LocalServerStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error'

export type LocalServer = LocalServerSpec & {
  /** The ones it offers, of those installed */
  harnesses: HarnessId[]
  status: LocalServerStatus
  pubkey?: string
  fingerprint?: string
  adopted?: boolean
  /** What went wrong, when status is error */
  error?: string
  /** Something slow under way, like building the thread image */
  activity?: string
}

export type NewLocalServer = Omit<LocalServerSpec, 'id' | 'harnesses'> & { harnesses: HarnessId[] }

export type ServerPatch = Partial<Pick<LocalServerSpec, 'name' | 'autoStart' | 'harnesses'>>

/** Servers advertise to this account, and the app adopts them for it */
export type DesktopAccount = { pubkey: string; relays: string[] }

export type UpdateStatus = 'off' | 'idle' | 'checking' | 'downloading' | 'ready' | 'error'

/** The app's own updates (the window, not the environment) */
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

export type EnvironmentStatus = 'missing' | 'installing' | 'ready' | 'error'

/**
 * The local environment: what servers on this computer run on, downloaded and installed by the
 * app rather than shipped with it. Node, meshd and the orchestrator, plus the harnesses picked
 */
export type EnvironmentState = {
  status: EnvironmentStatus
  /** The installed version */
  version?: string
  /** The harnesses installed */
  harnesses: HarnessId[]
  /** What's under way, while installing */
  step?: string
  /** Percent, for the step under way when it can tell */
  progress?: number
  error?: string
  /** A newer version, to install when the user says (servers restart for it) */
  update?: string
  /** Why it can't be installed at all (a build with nowhere to download it from) */
  unavailable?: string
}

export type DesktopState = {
  account: DesktopAccount | null
  servers: LocalServer[]
  environment: EnvironmentState
  update: UpdateState
  platform: string
  hostname: string
  home: string
  /** What this app's API offers: 2 has the environment and the choice of harnesses. Absent before */
  api?: number
}

export type DesktopApi = {
  state(): Promise<DesktopState>
  /** Called with the whole state whenever it changes; returns an unsubscribe */
  onState(listener: (state: DesktopState) => void): () => void
  setAccount(account: DesktopAccount | null): Promise<void>
  detectRuntimes(): Promise<RuntimeStatus[]>
  /** Installs the environment if it isn't yet, plus these harnesses if they aren't. Progress comes in the state */
  installEnvironment(harnesses: HarnessId[]): Promise<void>
  /** Installs the newer version found (environment.update); running servers stop and start again */
  updateEnvironment(): Promise<void>
  /** Installs what it needs that isn't yet (the environment, its harnesses), then adds and starts it */
  addServer(server: NewLocalServer): Promise<LocalServer>
  updateServer(id: string, patch: ServerPatch): Promise<void>
  /** Stops it, removes its thread containers and deletes its data */
  removeServer(id: string): Promise<void>
  startServer(id: string): Promise<void>
  stopServer(id: string): Promise<void>
  logs(id: string): Promise<string>
  chooseFolder(start?: string): Promise<string | null>
  showInFolder(path: string): Promise<void>
  /** The app's updates and the environment's */
  checkForUpdates(): Promise<void>
  /** Stops the servers and restarts into the downloaded update */
  installUpdate(): Promise<void>
}
