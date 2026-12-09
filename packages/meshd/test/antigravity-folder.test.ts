import { describe, expect, it } from 'vitest'

import { configFromEnv } from '../src/config'
import { antigravityFolder } from '../src/meshd'
import type { ContainerRuntime } from '../src/spawn'

const config = (env: Record<string, string> = {}) => configFromEnv({ MESHD_ACCOUNT: 'a'.repeat(64), MESHD_RELAYS: 'ws://127.0.0.1:9', ...env })

/** A runtime whose children get these of its folders, by where they have them */
const runtime = (shared: Record<string, string>, isolated = true) =>
  ({ isolated, sharedFolder: async (childPath: string) => shared[childPath] }) as unknown as ContainerRuntime

describe('antigravityFolder', () => {
  it('shares a volume of its own with the containers when there is one', async () => {
    expect(await antigravityFolder(config(), runtime({ '/root/.gemini': '/root/.gemini', '/opt/harnesses': '/opt/harnesses' })))
      .toEqual({ here: '/root/.gemini', there: '/root/.gemini' })
  })

  it('else keeps it in the harness cache, which containers share already, so a server needs no setting up', async () => {
    expect(await antigravityFolder(config(), runtime({ '/opt/harnesses': '/opt/harnesses' })))
      .toEqual({ here: '/opt/harnesses/antigravity', there: '/opt/harnesses/antigravity' })
    // On the host, the cache folder bound into them
    expect(await antigravityFolder(config(), runtime({ '/opt/harnesses': '/srv/patisserie/harnesses' })))
      .toEqual({ here: '/srv/patisserie/harnesses/antigravity', there: '/opt/harnesses/antigravity' })
  })

  it('has none to share when its containers share nothing it can reach, or its threads run on this machine', async () => {
    expect(await antigravityFolder(config(), runtime({}))).toBeUndefined()
    expect(await antigravityFolder(config(), runtime({ '/opt/harnesses': '/opt/harnesses' }, false))).toBeUndefined()
    expect(await antigravityFolder(config(), undefined)).toBeUndefined()
  })

  it('uses, in a container, the folder its server says', async () => {
    expect(await antigravityFolder(config({ MESHD_ISOLATED: '1', MESHD_ANTIGRAVITY_DIR: '/opt/harnesses/antigravity' }), undefined))
      .toEqual({ here: '/opt/harnesses/antigravity', there: '/opt/harnesses/antigravity' })
  })
})
