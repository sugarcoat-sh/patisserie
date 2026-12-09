/*
 * The commands Settings → Run a server elsewhere gives, to run a server for this account on another
 * computer: the published image with `docker run` or as a Compose service, or the install script
 * (public/install.sh). What's typed goes into them quoted, so it can't become part of the command.
 */
import type { HarnessId } from '@/services/desktop'

export type ServerOptions = {
  /** The account ID (npub) */
  account: string
  relays: string[]
  /** Blank: Docker's server is called docker, the script's that computer's name */
  name: string
  /** Where threads work. Blank: ~/code in Docker, the home folder with the script */
  folder: string
  agents: HarnessId[]
}

const SAFE = /^[\w@%+=:,./-]+$/

const singleQuoted = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`

/** Quoted for sh: a leading ~ stays outside the quotes, so the shell expands it */
export const shellWord = (value: string): string => {
  if (value === '~') return '~'
  if (value.startsWith('~/')) return `~/${singleQuoted(value.slice(2))}`
  return SAFE.test(value) ? value : singleQuoted(value)
}

/** A folder in double quotes for sh: ~ becomes $HOME, which the shell expands; nothing else does */
const shellPath = (value: string) => `"${value.replace(/["\\`$]/g, '\\$&').replace(/^~(?=\/|$)/, '$HOME')}"`

/** A YAML scalar, quoted when it needs to be */
const yaml = (value: string) => (SAFE.test(value) && !/^[\d.]+$/.test(value) ? value : JSON.stringify(value))
/** A Compose value: its $ are its own ($$), not Compose's variables */
const composeValue = (value: string) => yaml(value.replace(/\$/g, '$$$$'))

const agentList = (options: ServerOptions) => options.agents.join(',') || 'claude'
const dockerName = (options: ServerOptions) => options.name.trim() || 'docker'
const dockerFolder = (options: ServerOptions) => options.folder.trim() || '~/code'

export function dockerRunCommand(options: ServerOptions, image: string): string {
  const path = shellPath(dockerFolder(options))
  return [
    'docker run -d --name patisserie --restart unless-stopped',
    '-v /var/run/docker.sock:/var/run/docker.sock',
    '-v patisserie:/var/lib/meshd',
    '-v patisserie-harnesses:/opt/harnesses',
    '-v patisserie-codex:/root/.codex',
    '-v patisserie-antigravity:/root/.gemini',
    // At the same path as on the host, so folders look the same in the app (any path works)
    `-v ${path}:${path}`,
    '--tmpfs /run/meshd:mode=0700',
    `-e MESHD_ACCOUNT=${shellWord(options.account)}`,
    `-e MESHD_RELAYS=${shellWord(options.relays.join(','))}`,
    `-e MESHD_NAME=${shellWord(dockerName(options))}`,
    `-e MESHD_HARNESSES=${agentList(options)}`,
    `-e MESHD_WORKSPACE=${path}`,
    image,
  ].join(' \\\n  ')
}

export function composeService(options: ServerOptions, image: string): string {
  // Compose fills in ${HOME}; a $ of the folder's own is $$
  const folder = dockerFolder(options).replace(/\$/g, '$$$$').replace(/^~(?=\/|$)/, '${HOME}')
  return `services:
  patisserie:
    image: ${image}
    restart: unless-stopped
    environment:
      MESHD_ACCOUNT: ${composeValue(options.account)}
      MESHD_RELAYS: ${composeValue(options.relays.join(','))}
      MESHD_NAME: ${composeValue(dockerName(options))}
      MESHD_HARNESSES: ${agentList(options)}
      MESHD_WORKSPACE: ${yaml(folder)}
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - patisserie:/var/lib/meshd
      - patisserie-harnesses:/opt/harnesses
      - patisserie-codex:/root/.codex
      - patisserie-antigravity:/root/.gemini
      # At the same path as on the host, so folders look the same in the app (any path works)
      - ${yaml(`${folder}:${folder}`)}
    tmpfs:
      - /run/meshd:mode=0700

volumes:
  patisserie:
  # Shared with the thread containers, by these names
  patisserie-harnesses:
    name: patisserie-harnesses
  patisserie-codex:
    name: patisserie-codex
  patisserie-antigravity:
    name: patisserie-antigravity
`
}

export function installCommand(options: ServerOptions, site: string): string {
  const flags = [
    `--account ${shellWord(options.account)}`,
    `--relays ${shellWord(options.relays.join(','))}`,
    ...(options.name.trim() ? [`--name ${shellWord(options.name.trim())}`] : []),
    `--agents ${agentList(options)}`,
    '--runtime host',
    ...(options.folder.trim() ? [`--folder ${shellWord(options.folder.trim())}`] : []),
  ]
  return `curl -fsSL ${site}/install.sh | sh -s -- \\\n  ${flags.join(' \\\n  ')}`
}
