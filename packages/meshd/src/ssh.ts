import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'

import type { Channel, MeshView, NodeRecord, Pubkey } from '@patisserie/core'

import type { SshKey } from './identity'
import { agentHome, giveToThreadUser, threadUser } from './thread-user'

export type SshBridgeDeps = {
  me: Pubkey
  runDir: string
  key: SshKey
  /** Opens a channel to another node, however it is reached */
  open: (target: Pubkey, label: string) => Promise<Channel>
}

/**
 * SSH between nodes, over the mesh. An agent runs plain `ssh api.mesh 'make test'`: ssh's
 * ProxyCommand connects to a unix socket meshd listens on, meshd carries the bytes over an
 * `ssh:<id>` channel, and the target's meshd runs `sshd -i` for them. sshd listens on no port.
 *
 * The link graph decides who may connect. meshd rewrites authorized_keys (who may log in here) and
 * known_hosts (who the targets really are) whenever the mesh changes; each new connection reads them.
 */
export class SshBridge {
  private readonly deps: SshBridgeDeps
  private readonly sockets = new Map<Pubkey, Server>()
  private targets: { node: NodeRecord; alias: string }[] = []
  /** The sync under way: mesh changes come in bursts, and each sync waits for the one before */
  private syncing: Promise<void> = Promise.resolve()

  public constructor(deps: SshBridgeDeps) {
    this.deps = deps
  }

  private path(name: string): string {
    return join(this.deps.runDir, name)
  }

  public async start(): Promise<void> {
    await mkdir(this.path('peers'), { recursive: true })
    await mkdir(this.path('control'), { recursive: true, mode: 0o700 })
    // The agent's ssh, when it runs as another user, needs the key, and somewhere to keep its connections
    giveToThreadUser(this.deps.key.path, this.path('control'))
    await mkdir('/run/sshd', { recursive: true }).catch(() => {})
    await writeFile(this.path('sshd_config'), [
      `HostKey ${this.deps.key.path}`,
      `AuthorizedKeysFile ${this.path('authorized_keys')}`,
      'PubkeyAuthentication yes',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'PermitRootLogin prohibit-password',
      'StrictModes no',
      'UsePAM no',
      'PrintMotd no',
    ].join('\n') + '\n')
    await includeInUserSshConfig(this.path('ssh_config'))
  }

  /**
   * Bring the SSH files and sockets in line with the mesh. One at a time: two at once would both
   * see a target's socket missing and both listen on it, and the second would fail
   */
  public sync(view: MeshView): Promise<void> {
    const next = this.syncing.then(() => this.apply(view))
    this.syncing = next.catch(() => {})
    return next
  }

  private async apply(view: MeshView): Promise<void> {
    this.targets = withAliases(view.targetsOf(this.deps.me).filter((node) => node.sshKey))
    const sources = view.sourcesOf(this.deps.me).filter((node) => node.sshKey)

    await writeFile(this.path('authorized_keys'), sources.map((node) => `${node.sshKey}\n`).join(''), { mode: 0o600 })
    await writeFile(this.path('known_hosts'), this.targets.map(({ node, alias }) => `${alias}.mesh ${hostKey(node.sshKey!)}\n`).join(''))
    await writeFile(this.path('ssh_config'), this.targets.map(({ alias }) => this.hostBlock(alias)).join('\n'))

    const wanted = new Set(this.targets.map(({ node }) => node.subject))
    for (const [pubkey, server] of this.sockets) {
      if (!wanted.has(pubkey)) {
        server.close()
        this.sockets.delete(pubkey)
      }
    }
    for (const { node, alias } of this.targets) {
      if (this.sockets.has(node.subject)) continue
      try {
        this.sockets.set(node.subject, await this.listen(node.subject, alias))
      } catch (error) {
        // That one node can't be reached over ssh until the next sync; the rest still can
        console.warn(`Couldn’t open the ssh socket for ${alias}.mesh: ${error instanceof Error ? error.message : error}`)
      }
    }
  }

  /** An `ssh:<id>` channel from a node that wants a shell here */
  public accept(channel: Channel): void {
    const sshd = spawn('/usr/sbin/sshd', ['-i', '-e', '-f', this.path('sshd_config')], { stdio: ['pipe', 'pipe', 'inherit'] })
    sshd.on('error', (error) => {
      console.warn(`Couldn’t start sshd: ${error.message}`)
      channel.close()
    })
    pipeStreams(channel, sshd.stdout, sshd.stdin, () => sshd.kill())
  }

  /** A line for the agent's instructions, so it knows what it can reach */
  public context(): string {
    if (this.targets.length === 0) return ''
    const hosts = this.targets.map(({ node, alias }) => `\`${alias}.mesh\`${node.tags.length ? ` (${node.tags.join(', ')})` : ''}`)
    return `You can reach ${hosts.join(', ')} over ssh.`
  }

  public stop(): void {
    for (const server of this.sockets.values()) server.close()
  }

  private hostBlock(alias: string): string {
    return [
      `Host ${alias}.mesh`,
      `  ProxyCommand socat - UNIX-CONNECT:${this.path(`peers/${alias}.sock`)}`,
      `  UserKnownHostsFile ${this.path('known_hosts')}`,
      '  StrictHostKeyChecking yes',
      `  IdentityFile ${this.deps.key.path}`,
      '  IdentitiesOnly yes',
      // As root, as before, when the agent runs as the folder's owner: the other end may not know that user
      ...(threadUser() ? ['  User root'] : []),
      // One SSH session serves the many short commands an agent runs
      '  ControlMaster auto',
      `  ControlPath ${this.path('control/cm-%C')}`,
      '  ControlPersist 10m',
    ].join('\n') + '\n'
  }

  private async listen(target: Pubkey, alias: string): Promise<Server> {
    const socketPath = this.path(`peers/${alias}.sock`)
    await rm(socketPath, { force: true })
    const server = createServer((socket) => {
      // Listen straight away and hold what arrives while the channel opens: ssh's greeting comes
      // first thing, and must not be lost (some runtimes drop data on a paused socket)
      const early: Buffer[] = []
      const hold = (chunk: Buffer) => early.push(chunk)
      socket.on('data', hold)
      // An ssh stopped mid-output resets its socket; its 'close', which follows, is what matters
      socket.on('error', () => {})
      this.deps.open(target, `ssh:${crypto.randomUUID()}`).then((channel) => {
        socket.off('data', hold)
        pipeStreams(channel, socket, socket, () => socket.destroy(), early)
      }, () => socket.destroy())
    })
    // Without a listener, a server's 'error' is thrown, and takes all of meshd down with it
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => {
        giveToThreadUser(socketPath)
        server.off('error', reject).on('error', (error) => console.warn(`ssh socket for ${alias}.mesh: ${error.message}`))
        resolve(server)
      })
    })
  }
}

/**
 * Carry bytes between a channel and a process or socket, with backpressure, until either side ends.
 * `early` is what the readable said before the channel was ready, sent first. Either end can go while it's
 * being written to: that's its end like any other, not an error to throw
 */
function pipeStreams(channel: Channel, readable: Readable, writable: Writable, onClose: () => void, early: Buffer[] = []): void {
  // One send at a time, in order, however the chunks arrive
  let sending = Promise.resolve()
  let queued = 0
  const send = (chunk: Buffer) => {
    queued += 1
    readable.pause()
    sending = sending.then(() => channel.send(new Uint8Array(chunk))).catch(() => {}).then(() => {
      if (--queued === 0) readable.resume()
    })
  }
  readable.on('error', () => {})
  writable.on('error', () => {})
  early.forEach(send)
  readable.on('data', send)
  readable.on('close', () => void sending.then(() => channel.close()))
  channel.onmessage = (data) => writable.write(data)
  void channel.closed.then(() => {
    writable.end()
    onClose()
  })
}

/** A node's ssh host name before `.mesh`, from its name (two nodes with one name get a suffix each) */
export const hostAlias = (node: Pick<NodeRecord, 'name'>): string =>
  node.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'node'

/** Host names from node names, made unique when two nodes share one */
function withAliases(nodes: NodeRecord[]): { node: NodeRecord; alias: string }[] {
  const base = hostAlias
  const counts = new Map<string, number>()
  for (const node of nodes) counts.set(base(node), (counts.get(base(node)) ?? 0) + 1)
  return nodes.map((node) => ({ node, alias: counts.get(base(node))! > 1 ? `${base(node)}-${node.subject.slice(0, 6)}` : base(node) }))
}

/** known_hosts wants "type base64", without the key's comment */
const hostKey = (sshKey: string) => sshKey.split(' ').slice(0, 2).join(' ')

/** In the agent's own ssh config: the thread user's, when it runs as one */
async function includeInUserSshConfig(path: string): Promise<void> {
  const folder = join(agentHome(), '.ssh')
  const config = join(folder, 'config')
  const include = `Include ${path}`
  const current = existsSync(config) ? await readFile(config, 'utf8') : ''
  if (!current.includes(include)) {
    await mkdir(folder, { recursive: true, mode: 0o700 })
    // Include must come before any Host block to apply everywhere
    await writeFile(config, `${include}\n\n${current}`, { mode: 0o600 })
  }
  // ssh refuses a config that isn't its user's
  giveToThreadUser(folder, config)
}
