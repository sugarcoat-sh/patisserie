import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { isSshKey, secretsFor, type Secret } from '@patisserie/core'

import type { Credentials } from './credentials'
import { giveToThreadUser } from './thread-user'

/*
 * Secrets, as a thread's agent gets them: one file each, in a folder of the thread's own in the run
 * dir (tmpfs in a container), named in $MESHD_SECRETS. Never in the harness's environment, so they
 * don't turn up in `env`, and the agent is told to read them only inside the command that needs
 * them. SSH keys are handed to git as well (GIT_SSH_COMMAND), so a deploy key just works.
 *
 * A thread gets the vault's secrets meant for its folder, and those the user gave it when its agent
 * asked (`meshd request-secret`). Given ones last as long as this meshd does, or (in a container) the
 * container: saving one to the vault is how it's kept.
 *
 * None of this stops an agent that sets out to read a secret: they share a machine. It keeps secrets
 * out of what the agent prints and says, and so out of transcripts, the event log and the provider.
 */

export type SecretsDeps = {
  credentials: Credentials
  runDir: string
  /**
   * Pick the vault's secrets by the thread's folder. Not in a server's container: its server picked
   * them by the folder on the server, and the thread sees it as /workspace
   */
  scoped: boolean
  /** How the agent runs meshd */
  cli: string
}

/** What a harness is started with, for a thread's secrets */
export type Prepared = { env: Record<string, string>; context: string }

/** What the user said to a request: the file's path, or null when they declined */
type Answer = string | null

export class Secrets {
  private readonly deps: SecretsDeps
  /** What users gave each thread's agent, by thread and name */
  private readonly given = new Map<string, Map<string, string>>()
  /** Agents waiting for a secret, by thread and name */
  private readonly waiting = new Map<string, Set<(answer: Answer) => void>>()

  public constructor(deps: SecretsDeps) {
    this.deps = deps
    // Whatever an earlier run left: the harnesses that used it are gone, and each new one gets its files again
    rmSync(this.root, { recursive: true, force: true })
  }

  /** Write a thread's secrets out, for a harness about to start: the environment and context it starts with */
  public prepare(threadId: string, folder: string | undefined): Prepared {
    const dir = this.dir(threadId)
    rmSync(dir, { recursive: true, force: true })
    const secrets = this.available(threadId, folder)
    for (const secret of secrets) this.write(threadId, secret.name, secret.value)

    const env: Record<string, string> = { MESHD_SECRETS: dir }
    const keys = secrets.filter((secret) => isSshKey(secret.value))
    // The user's own GIT_SSH_COMMAND, if they set one, stays theirs
    if (keys.length > 0 && !process.env.GIT_SSH_COMMAND && !this.deps.credentials.env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = sshCommand(keys.map((key) => join(dir, key.name)))
    return { env, context: this.context(secrets, keys) }
  }

  /** The file a thread's secret is in, if the thread has it */
  public pathOf(threadId: string, folder: string | undefined, name: string): string | undefined {
    const secret = this.available(threadId, folder).find((candidate) => candidate.name === name)
    return secret && this.write(threadId, secret.name, secret.value)
  }

  /** A thread's secret itself, for what meshd starts on its behalf (an MCP server's token), if the thread has it */
  public valueOf(threadId: string, folder: string | undefined, name: string): string | undefined {
    return this.available(threadId, folder).find((secret) => secret.name === name)?.value
  }

  /** Do something as meshd with git given the vault's SSH keys, those not limited to some folders: `env` is what it runs with */
  public async withKeys<T>(use: (env: Record<string, string>) => Promise<T>): Promise<T> {
    const keys = secretsFor(this.deps.credentials.secrets, undefined).filter((secret) => isSshKey(secret.value))
    if (keys.length === 0) return use({})
    // Not a thread's folder: meshd's own, for as long as this takes
    const dir = mkdtempSync(join(this.deps.runDir, 'keys-'))
    try {
      const paths = keys.map((key, index) => {
        const path = join(dir, String(index))
        writeFileSync(path, keyFile(key.value), { mode: 0o600 })
        return path
      })
      return await use({ GIT_SSH_COMMAND: sshCommand(paths) })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  /** Keep what the user gave a thread's agent, and hand it to whoever's waiting for it. Returns its file */
  public give(threadId: string, name: string, value: string): string {
    const given = this.given.get(threadId) ?? new Map<string, string>()
    given.set(name, value)
    this.given.set(threadId, given)
    const path = this.write(threadId, name, value)
    this.answer(threadId, name, path)
    return path
  }

  /** The user declined: whoever's waiting is told */
  public decline(threadId: string, name: string): void {
    this.answer(threadId, name, null)
  }

  /** Wait for the user's answer, for `ms` at most: the file's path, null if declined, undefined if still waiting */
  public wait(threadId: string, name: string, ms: number): Promise<Answer | undefined> {
    const key = `${threadId}:${name}`
    return new Promise((resolve) => {
      const waiters = this.waiting.get(key) ?? new Set()
      const done = (answer: Answer | undefined) => {
        clearTimeout(timer)
        waiters.delete(done)
        if (waiters.size === 0) this.waiting.delete(key)
        resolve(answer)
      }
      const timer = setTimeout(() => done(undefined), ms)
      waiters.add(done)
      this.waiting.set(key, waiters)
    })
  }

  /** A thread gone: its files, and what it was given */
  public forget(threadId: string): void {
    this.given.delete(threadId)
    rmSync(this.dir(threadId), { recursive: true, force: true })
  }

  /**
   * The vault's secrets for the thread's folder, with what it was given on top. No folder (a thread
   * in a folder of its own, `scratch`): only the secrets for every thread
   */
  private available(threadId: string, folder: string | undefined): Secret[] {
    const { credentials, scoped } = this.deps
    const fromVault = scoped ? secretsFor(credentials.secrets, folder) : credentials.secrets
    const given = [...this.given.get(threadId) ?? []].map(([name, value]): Secret => ({ name, value, description: 'Given by the user when you asked' }))
    return [...fromVault.filter((secret) => !given.some((other) => other.name === secret.name)), ...given]
  }

  private answer(threadId: string, name: string, answer: Answer): void {
    for (const waiter of [...this.waiting.get(`${threadId}:${name}`) ?? []]) waiter(answer)
  }

  /** One secret's file, readable by this user only */
  private write(threadId: string, name: string, value: string): string {
    const dir = this.dir(threadId)
    // Each thread's folder is its own; the one they're in only lets the agent through to it
    mkdirSync(this.root, { recursive: true, mode: 0o711 })
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, name)
    writeFileSync(path, isSshKey(value) ? keyFile(value) : value, { mode: 0o600 })
    // The agent's, when it runs as another user (ssh won't take a key that isn't)
    giveToThreadUser(dir, path)
    return path
  }

  private dir(threadId: string): string {
    return join(this.root, threadId.replace(/[^\w.-]/g, '_'))
  }

  private get root(): string {
    return join(this.deps.runDir, 'secrets')
  }

  /** What the agent is told: what it has, how to use it without showing it, and how to ask for more */
  private context(secrets: Secret[], keys: Secret[]): string {
    const { cli } = this.deps
    const line = (secret: Secret) => {
      const what = keys.includes(secret) ? 'an SSH key, which git already uses for ssh remotes' : ''
      return `- ${secret.name}${[what, secret.description].filter(Boolean).map((text) => `: ${text}`).join('; ')}`
    }
    return [
      secrets.length > 0
        ? [
            'Secrets the user gave you are files in $MESHD_SECRETS, one per secret:',
            ...secrets.map(line),
            'Use one only inside the command that needs it, as in `curl -H "Authorization: Bearer $(cat "$MESHD_SECRETS/NAME")" …` or `GH_TOKEN="$(cat "$MESHD_SECRETS/NAME")" gh …`,',
            'so its value never appears in your output. Never print, echo or cat a secret by itself, write it into files, or repeat it in your replies.',
          ].join('\n')
        : '',
      `If you need a secret you don't have (a token, a password, a key), never ask for it in chat: run \`${cli} request-secret <NAME> "<what it's for>"\`.`
      + ' The user gets a private prompt; the command waits for their answer and prints the file the secret is in. If it says it is still waiting, run it again.',
    ].filter(Boolean).join('\n')
  }
}

/** An SSH key as its file: ssh refuses one without its final newline, or with Windows line endings (a paste) */
const keyFile = (value: string) => `${value.replace(/\r\n/g, '\n').trimEnd()}\n`

/** ssh with these keys, taking a host it hasn't seen yet (a fresh container knows none) */
const sshCommand = (keys: string[]) =>
  ['ssh', ...keys.flatMap((key) => ['-i', quote(key)]), '-o', 'StrictHostKeyChecking=accept-new'].join(' ')

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
