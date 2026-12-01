<!--
 Connections: the mesh as it is right now. This device and every server, with a line for each live
 connection: the servers' own (from what each one says it's connected to) and this device's.
 A server this device can't reach directly is reached through others: that route is highlighted.
 Bridges, servers that only carry connections, are drawn dashed.
 The desktop app's own servers are drawn as part of this device, which is how people think of them;
 their connections are still their own (a server in a container may reach what the app can't),
 which is why a route can run through one. Read-only; Links (below) is where SSH access is drawn.
-->
<template>
  <SettingsSection title="Connections" :icon="RiNodeTree">
    <p v-if="servers.length === 0" class="px-4 py-3 text-sm text-muted-foreground">
      Adopt a server to see how this device and your servers connect.
    </p>

    <template v-else>
      <svg :viewBox="`0 0 ${GRAPH_WIDTH} ${GRAPH_HEIGHT}`" class="block w-full bg-muted/30 select-none" role="img" :aria-label="summary">
        <path
          v-for="edge in edges"
          :key="edge.key"
          :d="edge.d"
          :class="cn('fill-none', edge.routed ? 'stroke-brand' : 'stroke-muted-foreground/60')"
          :stroke-width="edge.routed ? 2.5 : 1.5"
        />
        <g v-for="[nodeId, box] in boxes" :key="nodeId">
          <title v-if="nodeId === DEVICE && localServers.length">This device, and the servers it runs: {{ localServers.map((server) => server.name).join(', ') }}</title>
          <rect
            :x="box.x - box.width / 2"
            :y="box.y - box.height / 2"
            :width="box.width"
            :height="box.height"
            rx="18"
            :class="cn('fill-card', nodeId === DEVICE ? 'stroke-brand' : 'stroke-border')"
            :stroke-width="nodeId === DEVICE ? 1.5 : 1"
            :stroke-dasharray="bridges.has(nodeId) ? '4 3' : undefined"
          />
          <title v-if="bridges.has(nodeId)">{{ label(nodeId) }}: a bridge, carrying connections between the others</title>
          <text :x="box.x" :y="box.y" dominant-baseline="central" text-anchor="middle" class="fill-foreground text-[13px] font-medium">
            {{ label(nodeId) }}
          </text>
          <text
            v-if="nodeId === DEVICE && localServers.length"
            :x="box.x"
            :y="box.y + box.height / 2 + 14"
            dominant-baseline="central"
            text-anchor="middle"
            class="fill-muted-foreground stroke-card text-[11px]"
            stroke-width="4"
            paint-order="stroke"
          >
            {{ localCaption }}
          </text>
        </g>
      </svg>

      <ul class="flex flex-col gap-1 px-4 py-3 text-sm">
        <li v-for="server in servers" :key="server.id" class="flex min-w-0 items-baseline gap-2">
          <span class="truncate font-medium">{{ server.name }}</span>
          <span class="text-muted-foreground">{{ reach(server) }}</span>
        </li>
      </ul>
    </template>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { RiNodeTree } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { GRAPH_HEIGHT, GRAPH_WIDTH, arrowPath, circleLayout, nodeBox, type Box } from '@/lib/link-graph'
import { useAppService } from '@/services/app'
import type { Server } from '@/services/servers'

import SettingsSection from './SettingsSection.vue'

/** This device's place in the graph */
const DEVICE = 'this-device'

const app = useAppService()
/** This device's own servers first: they're listed as part of it */
const servers = computed(() => [...app.servers.servers.value].sort((a, b) => Number(!isLocal(a.id)) - Number(!isLocal(b.id))))
const isLocal = (id: string) => app.desktop.local.value.has(id)
/** Drawn dashed: they carry connections, and run nothing */
const bridges = computed(() => new Set(servers.value.filter((server) => server.bridge).map((server) => server.id)))
const localServers = computed(() => servers.value.filter((server) => isLocal(server.id)))
const localCaption = computed(() => {
  const [only] = localServers.value
  return localServers.value.length === 1 && only ? `with ${label(only.id)}` : `with ${localServers.value.length} servers`
})
/** Where a node is drawn: this device's own servers are drawn as part of it */
const place = (id: string) => (isLocal(id) ? DEVICE : id)
const names = computed(() => new Map<string, string>([[DEVICE, 'This device'], ...servers.value.map((server) => [server.id, server.name] as const)]))
const label = (nodeId: string) => {
  const name = names.value.get(nodeId) ?? nodeId.slice(0, 8)
  return name.length > 24 ? `${name.slice(0, 23)}…` : name
}

const boxes = computed(() => {
  const places = circleLayout([DEVICE, ...servers.value.filter((server) => !isLocal(server.id)).map((server) => server.id)])
  return new Map<string, Box>(Object.entries(places).map(([nodeId, at]) => [nodeId, nodeBox(label(nodeId), at)]))
})

/** Every live connection, once each way round; `routed` when it carries this device's route to a server */
const edges = computed(() => {
  const known = new Set(servers.value.map((server) => server.id))
  const pairs = new Map<string, { a: string; b: string; routed: boolean }>()
  const add = (from: string, to: string, routed = false) => {
    const [a, b] = [place(from), place(to)]
    // Between this device and its own servers is inside this device
    if (a === b || ![a, b].every((nodeId) => nodeId === DEVICE || known.has(nodeId))) return
    const key = [a, b].sort().join('|')
    const pair = pairs.get(key)
    pairs.set(key, { a, b, routed: routed || (pair?.routed ?? false) })
  }

  for (const [node, connected] of app.mesh.view.value?.neighbors ?? []) for (const other of connected) add(node, other)
  for (const server of servers.value) {
    if (server.state !== 'connected') continue
    if (!server.relayedVia) add(DEVICE, server.id)
    else [DEVICE, ...server.relayedVia.map((relay) => relay.id), server.id].reduce((from, to) => (add(from, to, true), to))
  }

  return [...pairs].flatMap(([key, { a, b, routed }]) => {
    const [from, to] = [boxes.value.get(a), boxes.value.get(b)]
    return from && to ? [{ key, routed, d: arrowPath(from, to, false).d }] : []
  })
})

const reach = (server: Server) => {
  if (server.state !== 'connected') return server.state === 'connecting' ? 'connecting…' : 'not reachable now'
  const role = server.bridge ? 'bridge, ' : ''
  if (isLocal(server.id)) return `${role}on this device`
  if (!server.relayedVia) return `${role}direct`
  return `${role}through ${server.relayedVia.map((relay) => relay.name).join(' → ')}`
}

const summary = computed(() => servers.value.map((server) => `${server.name}: ${reach(server)}`).join('; '))
</script>
