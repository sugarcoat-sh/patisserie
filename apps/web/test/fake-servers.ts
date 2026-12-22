import { ref } from 'vue'

import type { Server } from '../src/services/servers'

/** One server, connected unless a test says otherwise (`set`), as the Servers service has it */
export function oneServer(id: string, more: Partial<Server> = {}) {
  const servers = ref([{ id, state: 'connected', capabilities: [], info: null, ...more } as unknown as Server])
  return {
    servers,
    get: (of: string) => servers.value.find((server) => server.id === of),
    set: (state: Server['state']) => void (servers.value = servers.value.map((server) => ({ ...server, state }))),
  }
}
