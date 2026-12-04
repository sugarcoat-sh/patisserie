import { execFile } from 'node:child_process'

/** Run a program to completion and return what it printed. Rejects with its stderr if it fails */
export function run(file: string, args: string[], options: { cwd?: string; env?: Record<string, string | undefined>; uid?: number; gid?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...options, maxBuffer: 64 << 20 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${file} ${args[0] ?? ''} failed: ${stderr.trim() || error.message}`))
      else resolve(stdout)
    })
  })
}
