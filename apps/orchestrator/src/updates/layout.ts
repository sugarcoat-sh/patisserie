import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/*
 * Where an orchestrator keeps the releases it updated itself to, beside its state (so they outlive
 * the container), shared by the launcher (which runs one) and the updater (which installs them):
 *
 *   <dir>/versions/<version>/   a release's package, unpacked and installed: orchestrator.mjs,
 *                               meshd.mjs, node_modules; `.ready` once it's complete
 *   <dir>/current.json          { version }: the one to run, when it's newer than the image's own
 *   <dir>/bad.json              { versions }: ones that crashed on starting, never run again
 *   <dir>/settings.json         { auto }: install new releases by itself (on unless turned off)
 */

/** The launcher restarts the orchestrator, onto whatever release is current, when it exits with this */
export const RESTART_EXIT_CODE = 75

export const updatesDir = (env = process.env) =>
  env.MESHD_UPDATES_DIR ?? join(env.MESHD_STATE_DIR ?? '/var/lib/meshd', 'updates')

export const versionDir = (dir: string, version: string) => join(dir, 'versions', version)
export const isInstalled = (dir: string, version: string) => existsSync(join(versionDir(dir, version), '.ready'))

export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return fallback
  }
}

export const currentVersion = (dir: string) => readJson<{ version?: string }>(join(dir, 'current.json'), {}).version
export const badVersions = (dir: string) => readJson<{ versions?: string[] }>(join(dir, 'bad.json'), {}).versions ?? []

/** A release's number as numbers (0.1.16 → [0, 1, 16]); null for anything else (a dev or edge build) */
export function releaseNumber(version: string): number[] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim())
  return match ? match.slice(1).map(Number) : null
}

/** Is `a` a later release than `b`? A build that isn't a release counts as older than any release */
export function isNewer(a: string, b: string): boolean {
  const [x, y] = [releaseNumber(a), releaseNumber(b)]
  if (!x) return false
  if (!y) return true
  for (let index = 0; index < 3; index++) if (x[index] !== y[index]) return x[index]! > y[index]!
  return false
}
