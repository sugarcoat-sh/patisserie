import { mkdtemp, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type Docker from 'dockerode'
import { expect, test } from 'vitest'

import { DockerRuntime } from '../src/runtimes/docker'

/*
 * A thread's container runs its agent as the folder's owner, where a user in the container is the
 * same user on the host
 */

function fakeDocker(securityOptions: string[]) {
  const envs: string[][] = []
  const docker = {
    info: async () => ({ SecurityOptions: securityOptions }),
    getImage: () => ({ inspect: async () => ({}) }),
    createContainer: async (options: { Env: string[] }) => {
      envs.push(options.Env)
      return { start: async () => {} }
    },
  } as unknown as Docker
  return { docker, envs }
}

const spawn = async (securityOptions: string[]) => {
  const folder = await mkdtemp(join(tmpdir(), 'run-as-'))
  const { docker, envs } = fakeDocker(securityOptions)
  await new DockerRuntime({ docker, image: 'patisserie/node' }).run({ node: 'a'.repeat(64), threadId: crypto.randomUUID(), folder, env: { MESHD_NAME: 'x' } })
  return { owner: await stat(folder), env: envs[0]! }
}

test.skipIf(process.getuid?.() === 0)('The agent runs as the folder’s owner', async () => {
  const { owner, env } = await spawn(['name=apparmor', 'name=seccomp,profile=builtin'])
  expect(env).toContain(`MESHD_RUN_AS=${owner.uid}:${owner.gid}`)
  expect(env).toContain('MESHD_NAME=x')
})

test('Not under rootless Docker or remapped users, where ids in the container aren’t the host’s', async () => {
  expect((await spawn(['name=seccomp,profile=builtin', 'name=rootless'])).env.some((variable) => variable.startsWith('MESHD_RUN_AS='))).toBe(false)
  expect((await spawn(['name=userns'])).env.some((variable) => variable.startsWith('MESHD_RUN_AS='))).toBe(false)
})
