import type { App } from '@/services/app'

import { formatBytes } from './format'

/** Settings → Account → Clear old data: on this device, and on every server it's connected to. Says what that did, server by server */
export async function clearOldData({ messages, files, servers, connections }: Pick<App, 'messages' | 'files' | 'servers' | 'connections'>): Promise<string> {
  const [conversations, , ...onServers] = await Promise.all([
    messages.clearOld(),
    files.clearOld(),
    ...servers.workspaces.value.map(async ({ id, name, state, info }) => {
      if (state !== 'connected') return `${name}: not connected.`
      if (!info?.capabilities.includes('clear-data')) return `${name}: needs an update first.`
      try {
        const { freed } = await (await connections.rpc(id)).call('data.clear')
        return `${name}: ${freed > 0 ? `${formatBytes(freed)} freed` : 'nothing to clear'}.`
      } catch (error) {
        return `${name}: ${error instanceof Error ? error.message : error}`
      }
    }),
  ])
  const here = conversations === 0 ? 'nothing to clear' : conversations === 1 ? '1 conversation cleared' : `${conversations} conversations cleared`
  return [`This device: ${here}.`, ...onServers].join(' ')
}
