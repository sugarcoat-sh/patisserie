import { execFile } from 'node:child_process'

/** Run a program to completion and return what it printed. Rejects with its stderr if it fails. `input`: what it's given to read */
export function run(file: string, args: string[], { input, ...options }: { cwd?: string; env?: Record<string, string | undefined>; uid?: number; gid?: number; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { ...options, maxBuffer: 64 << 20 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${file} ${args[0] ?? ''} failed: ${stderr.trim() || error.message}`))
      else resolve(stdout)
    })
    if (input === undefined) return
    // One that exits before reading it all has said why by its exit
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}
