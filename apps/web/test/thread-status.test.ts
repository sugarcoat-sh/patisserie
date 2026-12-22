import { describe, expect, test } from 'vitest'
import type { BackgroundTask, ThreadMeta } from '@patisserie/core'

import { threadStatus } from '@/lib/thread-projection'
import { inTurn, threadDisplayStatus, threadStatusLabel, threadStatusPulses } from '@/lib/thread-status'
import type { Server } from '@/services/servers'
import type { Thread } from '@/services/threads'

const task = (kind: string): BackgroundTask => ({ id: kind, kind, description: kind })

describe('a thread’s status', () => {
  test('is running while a turn runs, whatever it left in the background', () => {
    expect(threadStatus({ activity: 'thinking' })).toBe('running')
    expect(threadStatus({ activity: 'awaiting_approval', background: [task('monitor')] })).toBe('attention')
  })

  test('is still running once its turn is over while a monitor or subagent it left will wake it, even after a failed turn', () => {
    expect(threadStatus({ activity: 'idle', lastTurn: 'completed', background: [task('monitor')] })).toBe('running')
    expect(threadStatus({ activity: 'idle', lastTurn: 'completed', background: [task('local_agent')] })).toBe('running')
    expect(threadStatus({ activity: 'idle', lastTurn: 'failed', background: [task('local_workflow')] })).toBe('running')
  })

  test('is still running while a background command it left runs', () => {
    expect(threadStatus({ activity: 'idle', lastTurn: 'completed', background: [task('local_bash')] })).toBe('running')
  })

  test('is done or failed as before with nothing in the background, or from a node that doesn’t say', () => {
    expect(threadStatus({ activity: 'idle', lastTurn: 'completed', background: [] })).toBe('done')
    expect(threadStatus({ activity: 'idle', lastTurn: 'failed' })).toBe('error')
    expect(threadStatus({ activity: 'idle' })).toBe('idle')
  })
})

describe('how a thread’s status shows', () => {
  const thread = (meta: Partial<ThreadMeta>): Thread => {
    const full = { activity: 'idle', lastTurn: 'completed', ...meta } as ThreadMeta
    return { id: 't', name: 't', description: '', status: threadStatus(full), serverId: 's', nodeId: 's', folder: '', updatedAt: 2, seenAt: 1, archivedAt: null, meta: full }
  }
  const offline = { state: 'offline' } as Server

  test('says a thread whose turn is over is running in the background, and doesn’t call it unseen', () => {
    const monitoring = thread({ background: [task('monitor')] })
    expect(threadDisplayStatus(monitoring)).toBe('running')
    expect(threadStatusLabel(monitoring)).toBe('Running in the background')
    expect(threadStatusPulses(monitoring)).toBe(false)
    expect(threadStatusLabel(thread({ activity: 'thinking' }))).toBe('Running')
  })

  test('one with only something in the background has no turn to stop', () => {
    expect(inTurn(thread({ background: [task('local_bash')] }))).toBe(false)
    expect(inTurn(thread({ activity: 'running_tool', background: [task('local_bash')] }))).toBe(true)
    expect(inTurn(thread({}))).toBe(false)
  })

  test('shows a finished thread running while a thread it started runs, and waiting when one waits', () => {
    const finished = thread({})
    expect(threadDisplayStatus(finished, undefined, 'running')).toBe('running')
    expect(threadStatusLabel(finished, undefined, 'running')).toBe('A thread it started is running')
    expect(threadStatusPulses(finished, undefined, 'running')).toBe(false)
    expect(threadDisplayStatus(finished, undefined, 'attention')).toBe('attention')
    expect(threadStatusLabel(finished, undefined, 'attention')).toBe('A thread it started needs attention')
  })

  test('a thread waiting for the user, or a server out of reach, comes before what runs below', () => {
    const asking = thread({ activity: 'awaiting_approval' })
    expect(threadDisplayStatus(asking, undefined, 'running')).toBe('attention')
    expect(threadStatusLabel(asking, undefined, 'running')).toBe('Needs attention')
    expect(threadDisplayStatus(thread({}), offline, 'running')).toBe('offline')
    expect(threadStatusLabel(thread({ background: [task('monitor')] }), offline)).toBe("Can't reach server")
  })
})
