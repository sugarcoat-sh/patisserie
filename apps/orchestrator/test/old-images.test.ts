import type Docker from 'dockerode'
import { expect, test, vi } from 'vitest'

import { DockerRuntime } from '../src/runtimes/docker'
import { oldImages } from '../src/runtimes/old-images'

const NODE = 'ghcr.io/sugarcoat-sh/patisserie-node'

test('the thread images of earlier releases go, but for the last', () => {
  const images = ['0.1.9', '0.1.56', '0.1.54', '0.1.55', '0.1.10', '0.2.0', 'latest', 'edge-abc1234'].map((tag) => `${NODE}:${tag}`)
  expect(oldImages(images, `${NODE}:0.1.56`)).toEqual([`${NODE}:0.1.54`, `${NODE}:0.1.10`, `${NODE}:0.1.9`])
})

test('nothing that isn’t this server’s own, by name', () => {
  const others = ['ghcr.io/someone/patisserie-node:0.1.1', 'ghcr.io/someone/patisserie-node:0.1.2', 'node:0.1.1', 'node:0.1.2', `${NODE}:mine-0.1.1`, `${NODE}:mine-0.1.2`, `${NODE}-extra:0.1.1`]
  expect(oldImages(others, `${NODE}:0.1.56`)).toEqual([])
  // One the user named outright, or a build that isn't a release
  for (const image of ['patisserie/node', `${NODE}:latest`, 'localhost:5000/node', `${NODE}:0.0.0-dev`]) expect(oldImages([`${NODE}:0.1.1`, `${NODE}:0.1.2`, ...others], image)).toEqual([])
  // The desktop app's, named its own way
  expect(oldImages(['patisserie/node:desktop-0.1.1', 'patisserie/node:desktop-0.1.2', 'patisserie/node:0.1.1'], 'patisserie/node:desktop-0.1.3')).toEqual(['patisserie/node:desktop-0.1.1'])
})

test('one a container uses stays, whoever’s it is, and one Docker won’t remove doesn’t stop the rest', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const removals: { name: string; options: unknown }[] = []
  const listed: unknown[] = []
  const docker = {
    listImages: async (options: unknown) => {
      listed.push(options)
      return ['0.1.1', '0.1.2', '0.1.3', '0.1.4', '0.1.5', '0.1.6'].map((version) => ({ Id: `sha256:${version}`, RepoTags: version === '0.1.6' ? null : [`${NODE}:${version}`] }))
    },
    listContainers: async () => [{ Image: `${NODE}:0.1.1`, ImageID: 'sha256:0.1.1' }, { Image: 'sha256:0.1.2', ImageID: 'sha256:0.1.2' }],
    getImage: (name: string) => ({
      remove: async (options: unknown) => {
        removals.push({ name, options })
        if (name.endsWith('0.1.4')) throw new Error('conflict')
      },
    }),
  } as unknown as Docker
  expect(await new DockerRuntime({ docker, image: `${NODE}:0.1.9` }).forgetOldImages()).toEqual([`${NODE}:0.1.3`])
  expect(removals).toEqual([{ name: `${NODE}:0.1.4`, options: undefined }, { name: `${NODE}:0.1.3`, options: undefined }])
  expect(listed).toEqual([{ filters: JSON.stringify({ reference: [NODE] }) }])
})
