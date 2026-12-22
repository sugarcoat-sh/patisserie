import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

import { asThreadUser } from '../thread-user'

const STDERR_LINES = 20
/** One asked to stop that hasn't by now won't: it's ended outright */
const STOP_MS = 5_000

/**
 * A child process that speaks one JSON value per line on stdin and stdout, as Codex's app-server
 * and pi's RPC mode both do. Lines split on `\n` only: JSON strings may hold other line separators.
 */
export class JsonlProcess {
  public onmessage: (message: unknown) => void = () => {}
  /** Resolves when the process exits, with the last lines it wrote to stderr */
  public readonly exited: Promise<string>

  private readonly child: ChildProcessWithoutNullStreams

  public constructor(argv: string[], options: { cwd: string; env: Record<string, string | undefined> }) {
    const [program, ...args] = argv as [string, ...string[]]
    // A harness: as the thread user, when there is one, since what its agent writes is the user's
    this.child = spawn(program, args, { ...asThreadUser(options), stdio: ['pipe', 'pipe', 'pipe'] })

    let buffered = ''
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (buffered + chunk).split('\n')
      buffered = lines.pop()!
      for (const line of lines) {
        const trimmed = line.replace(/\r$/, '')
        if (trimmed) this.receive(trimmed)
      }
    })

    // It can go while something is being written to it, which `exited` tells of: with no listener, Node throws it
    this.child.stdin.on('error', () => {})

    const stderr: string[] = []
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr.push(...chunk.split('\n').filter(Boolean))
      stderr.splice(0, Math.max(0, stderr.length - STDERR_LINES))
    })
    this.exited = new Promise((resolve) => {
      this.child.on('error', (error) => resolve(error.message))
      this.child.on('close', () => resolve(stderr.join('\n')))
    })
  }

  public send(message: unknown): void {
    if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  public kill(): void {
    this.child.stdin.end()
    this.child.kill()
    const timer = setTimeout(() => this.child.kill('SIGKILL'), STOP_MS)
    // meshd doesn't wait for it to stop itself
    timer.unref()
    void this.exited.then(() => clearTimeout(timer))
  }

  private receive(line: string): void {
    try {
      this.onmessage(JSON.parse(line))
    } catch {
      // Not JSON: a stray log line on stdout
    }
  }
}

/** Have `end` called when `signal` says so, or now if it has: a session can be closed while its harness is only starting */
export function endWith(signal: AbortSignal, end: () => void): void {
  if (signal.aborted) end()
  else signal.addEventListener('abort', end, { once: true })
}
