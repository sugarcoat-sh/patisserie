import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { generateKeypair, keypairFrom, toHex, type Keypair } from '@patisserie/core'

import type { MeshdConfig } from './config'
import { run } from './exec'

/** The node's key: handed over by its spawner, or generated once and kept in the state dir */
export async function loadNodeKey(config: MeshdConfig): Promise<Keypair> {
  if (config.nodeKey) return keypairFrom(config.nodeKey)

  const file = join(config.stateDir, 'node.key')
  if (existsSync(file)) return keypairFrom((await readFile(file, 'utf8')).trim())

  const keys = generateKeypair()
  await writeFile(file, toHex(keys.secret), { mode: 0o600 })
  return keys
}

export type SshKey = { path: string; publicKey: string }

/** The node's OpenSSH key. It is both how the node logs in to others and its own host key */
export async function loadSshKey(config: MeshdConfig): Promise<SshKey> {
  const path = join(config.stateDir, 'ssh_key')
  if (!existsSync(path)) {
    if (config.sshKey) await writeFile(path, config.sshKey, { mode: 0o600 })
    else await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', config.name, '-f', path])
  }
  return { path, publicKey: (await run('ssh-keygen', ['-y', '-f', path])).trim() }
}

/** A key for a child container, made by its spawner so the child's record can carry the public half */
export async function generateSshKey(comment: string): Promise<{ privateKey: string; publicKey: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'meshd-key-'))
  try {
    const path = join(dir, 'key')
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', path])
    return { privateKey: await readFile(path, 'utf8'), publicKey: (await readFile(`${path}.pub`, 'utf8')).trim() }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
