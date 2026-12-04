import { readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, test } from 'vitest'

import { agentHome, asThreadUser, parseRunAs, useThreadUser, userFor } from '../src/thread-user'

/*
 * In a Docker container, the agent runs as the owner of the thread's folder, so what it writes there
 * is theirs and not root's
 */

afterEach(() => useThreadUser(undefined))

test('MESHD_RUN_AS takes a uid and gid, and never root', () => {
  expect(parseRunAs('1000:1000')).toEqual({ uid: 1000, gid: 1000 })
  expect(parseRunAs('501:20')).toEqual({ uid: 501, gid: 20 })
  for (const value of [undefined, '', '0:0', '1000', 'me:me', '1000:1000:1']) expect(parseRunAs(value), value).toBeUndefined()
})

test('The image’s user with that id is used, with the folder’s group; an unknown id gets a user of its own', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'thread-user-'))
  const files = { passwd: join(dir, 'passwd'), group: join(dir, 'group') }
  writeFileSync(files.passwd, 'root:x:0:0:root:/root:/bin/sh\nnode:x:1000:1000::/home/node:/bin/sh\nnobody:x:65534:65534::/nonexistent:/usr/sbin/nologin')
  writeFileSync(files.group, 'root:x:0:\nnode:x:1000:')

  expect(userFor({ uid: 1000, gid: 100 }, files)).toEqual({ uid: 1000, gid: 100, name: 'node', home: '/home/node' })
  expect(userFor({ uid: 65534, gid: 65534 }, files)).toMatchObject({ name: 'nobody', home: '/home/nobody' })

  expect(userFor({ uid: 1234, gid: 1234 }, files)).toEqual({ uid: 1234, gid: 1234, name: 'patisserie', home: '/home/patisserie' })
  expect(readFileSync(files.passwd, 'utf8')).toMatch(/\npatisserie:x:1234:1234:[^:]*:\/home\/patisserie:\/bin\/sh\n$/)
  expect(readFileSync(files.group, 'utf8')).toMatch(/\npatisserie:x:1234:\n$/)
  // Its group was there already: not added twice
  userFor({ uid: 1235, gid: 1000 }, files)
  expect(readFileSync(files.group, 'utf8').match(/:1000:/g)).toHaveLength(1)
})

test('Processes start as the thread user, in its home; without one, as before', () => {
  const options = { cwd: '/workspace', env: { PATH: '/bin', HOME: '/root' } }
  expect(asThreadUser(options)).toBe(options)

  useThreadUser({ uid: 1000, gid: 1000, name: 'node', home: '/home/node' })
  expect(agentHome()).toBe('/home/node')
  expect(asThreadUser({ ...options, env: { ...options.env, CLAUDE_CONFIG_DIR: '/home/node/.claude' } })).toEqual({
    cwd: '/workspace',
    uid: 1000,
    gid: 1000,
    env: { PATH: '/bin', HOME: '/home/node', USER: 'node', LOGNAME: 'node' },
  })
})
