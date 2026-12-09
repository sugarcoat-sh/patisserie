import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

import { composeService, dockerRunCommand, installCommand, type ServerOptions } from '../src/lib/server-commands'

const options: ServerOptions = {
  account: 'npub1x4xyx3z0a7ng9cjmgn7lg2vhcdzxzpa9p8pl6m2zs2n5kgpt9ensjqswnv',
  relays: ['wss://relay.damus.io', 'wss://nos.lol'],
  name: `Harvey's "box" $(whoami)`,
  folder: '~/my code/$PWD',
  agents: ['claude', 'codex'],
}

/** The arguments sh passes the command's program (`docker` or `sh`), with HOME=/home/me */
const argv = (command: string, program: string): string[] => {
  const script = `${program}() { for argument in "$@"; do printf '%s\\0' "$argument"; done; }\ncurl() { :; }\n${command}`
  return execFileSync('sh', ['-c', script], { env: { HOME: '/home/me', PATH: process.env.PATH }, encoding: 'utf8' }).split('\0').slice(0, -1)
}

describe('server commands', () => {
  it('docker run: everything typed arrives as it was', () => {
    const args = argv(dockerRunCommand(options, 'ghcr.io/x/orchestrator:latest'), 'docker')
    expect(args).toContain(`MESHD_NAME=Harvey's "box" $(whoami)`)
    expect(args).toContain('/home/me/my code/$PWD:/home/me/my code/$PWD')
    expect(args).toContain('MESHD_WORKSPACE=/home/me/my code/$PWD')
    expect(args).toContain('MESHD_RELAYS=wss://relay.damus.io,wss://nos.lol')
    expect(args).toContain('MESHD_HARNESSES=claude,codex')
    // The harnesses' sign-ins its thread containers share
    expect(args).toContain('patisserie-codex:/root/.codex')
    expect(args).toContain('patisserie-antigravity:/root/.gemini')
    expect(args.at(-1)).toBe('ghcr.io/x/orchestrator:latest')
  })

  it('docker run: defaults', () => {
    const args = argv(dockerRunCommand({ ...options, name: '', folder: '' }, 'image'), 'docker')
    expect(args).toContain('MESHD_NAME=docker')
    expect(args).toContain('MESHD_WORKSPACE=/home/me/code')
  })

  it('install script: everything typed arrives as it was', () => {
    // `curl … | sh -s -- …`: the options are sh's
    const args = argv(installCommand(options, 'https://example.com'), 'sh')
    expect(args).toEqual([
      '-s', '--', '--account', options.account, '--relays', 'wss://relay.damus.io,wss://nos.lol',
      '--name', options.name, '--agents', 'claude,codex', '--runtime', 'host', '--folder', '/home/me/my code/$PWD',
    ])
  })

  it('compose: the folder is HOME-relative, and its own $ is escaped', () => {
    const yaml = composeService(options, 'image')
    expect(yaml).toContain('MESHD_WORKSPACE: "${HOME}/my code/$$PWD"')
    expect(yaml).toContain('- "${HOME}/my code/$$PWD:${HOME}/my code/$$PWD"')
    expect(yaml).toContain(`MESHD_NAME: "Harvey's \\"box\\" $$(whoami)"`)
  })

  // Runs Docker's compose, whose first start can take seconds on a cold CI runner
  it('compose: Compose reads it back as typed', { timeout: 30_000 }, () => {
    let config: string
    try {
      config = execFileSync('docker', ['compose', '-f', '-', 'config', '--format', 'json'], { input: composeService(options, 'image'), env: { ...process.env, HOME: '/home/me' }, encoding: 'utf8' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return // no Docker here
      throw error
    }
    // config writes a literal $ back as $$
    const service = JSON.parse(config.replaceAll('$$', '$')).services.patisserie
    expect(service.environment.MESHD_NAME).toBe(options.name)
    // Compose's own HOME (a snap's Docker has one of its own), then the folder as typed
    const workspace: string = service.environment.MESHD_WORKSPACE
    expect(workspace).toMatch(/^\/.+\/my code\/\$PWD$/)
    expect(service.volumes.some((volume: { source: string, target: string }) => volume.source === workspace && volume.target === workspace)).toBe(true)
  })
})
