import { spawn } from 'node:child_process'

/** Run a CLI to completion. Resolves with stdout; rejects with the last of stderr */
export function cli(program: string, args: string[], options: { cwd?: string; input?: string; log?: (line: string) => void } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
      if (options.log) for (const line of chunk.split('\n')) if (line.trim()) options.log(line)
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-8_000)
      if (options.log) for (const line of chunk.split('\n')) if (line.trim()) options.log(line)
    })
    child.on('error', (error) => reject(error))
    child.on('close', (code) => {
      if (code === 0) resolve(stdout)
      else reject(new Error(`${program} ${args[0] ?? ''} failed: ${lastLines(stderr) || `exit code ${code}`}`))
    })
    child.stdin.end(options.input ?? '')
  })
}

const lastLines = (text: string) => text.trim().split('\n').slice(-5).join('\n')

/** Does the CLI run at all? */
export async function works(program: string, args: string[]): Promise<boolean> {
  try {
    await cli(program, args)
    return true
  } catch {
    return false
  }
}

/**
 * The image threads run in, built here the first time it's needed (from the folder the desktop app
 * ships, holding its Dockerfile), or else pulled from its registry (the published orchestrator's
 * image names the published thread image). Once per image per process.
 */
export type ImageBuilderDeps = {
  /** Is the image there? */
  has: (image: string) => Promise<boolean>
  /** Build it from a folder with a Dockerfile */
  build: (image: string, context: string) => Promise<void>
  /** Where to build each image from; images not listed are pulled, if there's a pull */
  contexts: Record<string, string>
  /** Pull it from its registry */
  pull?: (image: string) => Promise<void>
}

export class ImageBuilder {
  private readonly deps: ImageBuilderDeps
  private readonly building = new Map<string, Promise<void>>()

  public constructor(deps: ImageBuilderDeps) {
    this.deps = deps
  }

  public ensure(image: string): Promise<void> {
    const pending = this.building.get(image) ?? (async () => {
      if (await this.deps.has(image)) return
      const context = this.deps.contexts[image]
      if (!context && this.deps.pull) {
        console.log(`Pulling ${image} (only the first time)…`)
        await this.deps.pull(image)
        console.log(`Pulled ${image}.`)
        return
      }
      if (!context) throw new Error(`The image ${image} isn’t here, and there’s nothing to build it from`)
      console.log(`Building ${image} from ${context} (only the first time; it takes a few minutes)…`)
      await this.deps.build(image, context)
      console.log(`Built ${image}.`)
    })()
    this.building.set(image, pending)
    pending.catch(() => this.building.delete(image))
    return pending
  }
}
