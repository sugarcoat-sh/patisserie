<!--
 Links: which server may SSH into which, as a graph. A link A → B lets agents on A run `ssh b.mesh`.
  - Servers are pills; drag one to move it (positions are remembered)
  - Drag from a server's handle (the dot on its right) onto another to link them,
    or tap one server, then another (easier on touch)
  - Links are arrows; requests (an agent ran `meshd request-link`) are dashed arrows
  - Tap an arrow for what it is and what you can do: remove a link, allow or deny a request
 Spawned children get their parent's links automatically, so only servers show here.
-->
<template>
  <SettingsSection title="Links" :icon="RiShareForwardLine">
    <p v-if="servers.length < 2" class="px-4 py-3 text-sm text-muted-foreground">
      Links let one server’s agents reach another over SSH. Adopt a second server to link them.
    </p>

    <template v-else>
      <svg
        ref="svg"
        :viewBox="`0 0 ${GRAPH_WIDTH} ${GRAPH_HEIGHT}`"
        class="block w-full touch-pan-y bg-muted/30 outline-none select-none"
        role="group"
        aria-label="Links between servers"
        tabindex="0"
        @pointerdown.self="selected = null"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="drag = null"
        @keydown="onKeydown"
      >
        <defs>
          <marker v-for="tone in ['muted', 'brand', 'attention']" :id="`${id}-${tone}`" :key="tone" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" :class="toneFill[tone as Tone]" />
          </marker>
        </defs>

        <!-- Arrows: links, then requests on top -->
        <g v-for="edge in edges" :key="edge.key" class="cursor-pointer touch-none" @pointerdown.stop="select(edge)">
          <!-- A wide invisible stroke, so thin arrows are easy to hit -->
          <path :d="edge.d" class="fill-none stroke-transparent" stroke-width="16" />
          <path
            :d="edge.d"
            :class="cn('fill-none transition-colors', toneStroke[edgeTone(edge)])"
            :stroke-width="isSelected(edge) ? 2.5 : 1.75"
            :stroke-dasharray="edge.kind === 'request' ? '6 5' : undefined"
            :marker-end="`url(#${id}-${edgeTone(edge)})`"
          />
        </g>

        <!-- The arrow being drawn -->
        <path
          v-if="drag?.mode === 'connect' && drag.moved"
          :d="rubberBand"
          class="pointer-events-none fill-none stroke-brand"
          stroke-width="2"
          stroke-dasharray="4 4"
          :marker-end="`url(#${id}-brand)`"
        />

        <!-- Servers -->
        <g
          v-for="[nodeId, box] in boxes"
          :key="nodeId"
          class="cursor-grab touch-none active:cursor-grabbing"
          @pointerdown.stop="(event) => startDrag(event, nodeId, 'move')"
        >
          <rect
            :x="box.x - box.width / 2"
            :y="box.y - box.height / 2"
            :width="box.width"
            :height="box.height"
            rx="18"
            :class="cn(
              'fill-card transition-colors',
              selectedNode === nodeId || dropTarget === nodeId ? 'stroke-brand' : 'stroke-border',
            )"
            :stroke-width="selectedNode === nodeId || dropTarget === nodeId ? 2 : 1"
          />
          <circle :cx="box.x - box.width / 2 + 16" :cy="box.y" r="4" :class="stateFill[nodeState(nodeId)]" />
          <text :x="box.x + 2" :y="box.y" dominant-baseline="central" text-anchor="middle" class="pointer-events-none fill-foreground text-[13px] font-medium">
            {{ label(nodeId) }}
          </text>
          <!-- Handle: drag from here to link -->
          <g class="cursor-crosshair" @pointerdown.stop="(event) => startDrag(event, nodeId, 'connect')">
            <circle :cx="box.x + box.width / 2" :cy="box.y" r="12" class="fill-transparent" />
            <circle :cx="box.x + box.width / 2" :cy="box.y" r="5" class="fill-background stroke-brand" stroke-width="2" />
          </g>
        </g>
      </svg>

      <!-- What's selected, and what you can do with it -->
      <div class="flex min-h-14 flex-wrap items-center gap-3 px-4 py-3 text-sm">
        <template v-if="selectedEdge?.kind === 'link'">
          <span class="min-w-0 flex-1">
            <span class="font-medium">{{ name(selectedEdge.from) }}</span>
            <span class="text-muted-foreground"> can reach </span>
            <span class="font-medium">{{ name(selectedEdge.to) }}</span>
            <span class="block font-mono text-xs text-muted-foreground">ssh {{ host(selectedEdge.to) }}</span>
          </span>
          <Button variant="ghost" size="sm" @click="selected = null">Cancel</Button>
          <Button variant="destructive" size="sm" @click="remove(selectedEdge)">Remove link</Button>
        </template>
        <template v-else-if="selectedEdge?.kind === 'request'">
          <span class="min-w-0 flex-1">
            <span class="font-medium">{{ name(selectedEdge.from) }}</span>
            <span class="text-muted-foreground"> asks to reach </span>
            <span class="font-medium">{{ name(selectedEdge.to) }}</span>
            <span v-if="selectedEdge.reason" class="block text-xs text-muted-foreground">“{{ selectedEdge.reason }}”</span>
          </span>
          <Button variant="ghost" size="sm" @click="remove(selectedEdge)">Deny</Button>
          <Button size="sm" @click="allow(selectedEdge)">Allow</Button>
        </template>
        <template v-else-if="selectedNode">
          <span class="min-w-0 flex-1 text-muted-foreground">
            Tap the server <span class="font-medium text-foreground">{{ name(selectedNode) }}</span> should reach.
          </span>
          <Button variant="ghost" size="sm" @click="selected = null">Cancel</Button>
        </template>
        <template v-else>
          <span class="min-w-0 flex-1 text-muted-foreground">
            {{ requests.length
              ? `${requests.length} ${requests.length === 1 ? 'request' : 'requests'} waiting: tap a dashed arrow to answer.`
              : 'Drag from a server’s dot to another to link them, or tap one and then the other. Tap an arrow to remove it.' }}
          </span>
          <Button variant="ghost" size="sm" class="text-muted-foreground" @click="resetLayout">Tidy up</Button>
        </template>
      </div>
      <p v-if="error" class="px-4 pb-3 text-sm text-destructive">{{ error }}</p>
    </template>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { RiShareForwardLine } from '@remixicon/vue'
import type { Pubkey } from '@patisserie/core'

import { cn } from '@/lib/utils'
import { GRAPH_HEIGHT, GRAPH_WIDTH, arrowPath, circleLayout, clampToGraph, hit, nodeBox, type Box, type Point } from '@/lib/link-graph'
import { useAppService } from '@/services/app'

import SettingsSection from '@/components/settings/SettingsSection.vue'
import { Button } from '@/components/ui/button'

type Edge = { key: string; kind: 'link' | 'request'; from: Pubkey; to: Pubkey; reason?: string; d: string; mid: Point }
type Tone = 'muted' | 'brand' | 'attention'

const app = useAppService()
const mesh = app.mesh
const layout = app.settings.linkGraphLayout
const id = useId()

/** Top-level nodes: children come and go with their threads */
const servers = computed(() => [...mesh.view.value?.nodes.values() ?? []].filter((node) => !node.parent))
const serverIds = computed(() => new Set(servers.value.map((node) => node.subject)))
const name = (pubkey: string) => mesh.view.value?.nodes.get(pubkey)?.name ?? pubkey.slice(0, 8)
const label = (pubkey: string) => {
  const full = name(pubkey)
  return full.length > 26 ? `${full.slice(0, 25)}…` : full
}
/** As the node's ssh config names it (see meshd's hostAlias) */
const host = (pubkey: string) => `${name(pubkey).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'node'}.mesh`

const nodeState = (pubkey: string) => app.servers.get(pubkey)?.state ?? 'offline'
const stateFill = { connected: 'fill-status-done', connecting: 'fill-status-attention', offline: 'fill-muted-foreground/50' } as const
const toneFill: Record<Tone, string> = { muted: 'fill-muted-foreground', brand: 'fill-brand', attention: 'fill-status-attention' }
const toneStroke: Record<Tone, string> = { muted: 'stroke-muted-foreground', brand: 'stroke-brand', attention: 'stroke-status-attention' }

// Where each server sits: where the user put it, else around a circle; a server being dragged follows the pointer
const dragged = ref<{ id: string; at: Point } | null>(null)
const boxes = computed(() => {
  const defaults = circleLayout(servers.value.map((node) => node.subject))
  return new Map(servers.value.map((node): [string, Box] => {
    const at = dragged.value?.id === node.subject ? dragged.value.at : layout.value[node.subject] ?? defaults[node.subject]!
    return [node.subject, nodeBox(label(node.subject), at)]
  }))
})

const requests = computed(() => mesh.linkRequests.value
  .map(({ record }) => record)
  .filter((record) => serverIds.value.has(record.from) && serverIds.value.has(record.to) && !mesh.view.value?.linked(record.from, record.to)))

const edges = computed((): Edge[] => {
  const links = mesh.links.value
    .filter((link) => serverIds.value.has(link.from.subject) && serverIds.value.has(link.to.subject))
    .map((link) => ({ kind: 'link' as const, from: link.from.subject, to: link.to.subject }))
  const asked = requests.value.map((record) => ({ kind: 'request' as const, from: record.from, to: record.to, reason: record.reason }))
  const all = [...links, ...asked]
  const pairs = new Set(all.map((edge) => `${edge.from}>${edge.to}`))
  return all.flatMap((edge) => {
    const [from, to] = [boxes.value.get(edge.from), boxes.value.get(edge.to)]
    if (!from || !to) return []
    return [{ ...edge, key: `${edge.kind}:${edge.from}>${edge.to}`, ...arrowPath(from, to, pairs.has(`${edge.to}>${edge.from}`)) }]
  })
})

// Selection: a server (waiting for the one it should reach), or an arrow
type Selection = { kind: 'node'; id: string } | { kind: 'edge'; key: string }
const selected = ref<Selection | null>(null)
const selectedNode = computed(() => (selected.value?.kind === 'node' ? selected.value.id : null))
const selectedEdge = computed(() => {
  const current = selected.value
  return current?.kind === 'edge' ? edges.value.find((edge) => edge.key === current.key) ?? null : null
})
const isSelected = (edge: Edge) => selectedEdge.value?.key === edge.key
const edgeTone = (edge: Edge): Tone => (isSelected(edge) ? 'brand' : edge.kind === 'request' ? 'attention' : 'muted')
const select = (edge: Edge) => (selected.value = { kind: 'edge', key: edge.key })

const error = ref('')
const act = async (action: () => Promise<void>) => {
  error.value = ''
  try {
    await action()
    selected.value = null
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : 'That didn’t work. Try again.'
  }
}
const link = (from: Pubkey, to: Pubkey) => {
  const existing = edges.value.find((edge) => edge.kind === 'link' && edge.from === from && edge.to === to)
  if (existing) return void select(existing)
  void act(() => mesh.link(from, to))
}
const allow = (edge: Edge) => act(() => mesh.link(edge.from, edge.to))
const remove = (edge: Edge) => act(() => mesh.unlink(edge.from, edge.to))

/** A tap on a server: the first picks it, the second links the two */
const tap = (nodeId: string) => {
  const first = selectedNode.value
  if (first && first !== nodeId) {
    selected.value = null
    link(first, nodeId)
  } else {
    selected.value = first === nodeId ? null : { kind: 'node', id: nodeId }
  }
}

// Dragging: a server's body moves it; its handle draws an arrow to another server
const DRAG_THRESHOLD = 4
const svg = ref<SVGSVGElement | null>(null)
const drag = ref<{ id: string; mode: 'move' | 'connect'; start: Point; offset: Point; pointer: Point; moved: boolean } | null>(null)

const toGraph = (event: PointerEvent): Point => {
  const matrix = svg.value?.getScreenCTM()?.inverse()
  if (!matrix) return { x: 0, y: 0 }
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix)
  return { x: point.x, y: point.y }
}

const startDrag = (event: PointerEvent, nodeId: string, mode: 'move' | 'connect') => {
  if (event.button !== 0) return
  const box = boxes.value.get(nodeId)!
  const pointer = toGraph(event)
  svg.value?.setPointerCapture(event.pointerId)
  drag.value = { id: nodeId, mode, start: pointer, offset: { x: box.x - pointer.x, y: box.y - pointer.y }, pointer, moved: false }
}

const onPointerMove = (event: PointerEvent) => {
  const current = drag.value
  if (!current) return
  const pointer = toGraph(event)
  current.pointer = pointer
  if (!current.moved && Math.hypot(pointer.x - current.start.x, pointer.y - current.start.y) < DRAG_THRESHOLD) return
  current.moved = true
  if (current.mode === 'move') {
    const box = boxes.value.get(current.id)!
    dragged.value = { id: current.id, at: clampToGraph({ x: pointer.x + current.offset.x, y: pointer.y + current.offset.y }, box) }
  }
}

const dropTarget = computed(() => {
  const current = drag.value
  if (current?.mode !== 'connect' || !current.moved) return undefined
  const target = hit(boxes.value, current.pointer)
  return target !== current.id ? target : undefined
})

const rubberBand = computed(() => {
  const current = drag.value
  const from = current && boxes.value.get(current.id)
  if (!current || !from) return ''
  const target = dropTarget.value && boxes.value.get(dropTarget.value)
  if (target) return arrowPath(from, target, false).d
  return `M ${from.x + from.width / 2} ${from.y} L ${current.pointer.x} ${current.pointer.y}`
})

const onPointerUp = () => {
  const current = drag.value
  if (!current) return
  if (current.mode === 'move' && current.moved && dragged.value) {
    layout.value = { ...layout.value, [current.id]: dragged.value.at }
  } else if (current.mode === 'connect' && current.moved) {
    if (dropTarget.value) link(current.id, dropTarget.value)
  } else {
    tap(current.id)
  }
  dragged.value = null
  drag.value = null
}

const onKeydown = (event: KeyboardEvent) => {
  if (event.key === 'Escape') selected.value = null
  if ((event.key === 'Delete' || event.key === 'Backspace') && selectedEdge.value) void remove(selectedEdge.value)
}

/** Back to the default circle */
const resetLayout = () => {
  layout.value = {}
}
</script>
