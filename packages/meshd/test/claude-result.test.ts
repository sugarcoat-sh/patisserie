import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'

import { turnEnded } from '../src/harness/claude'

const result = (fields: Record<string, unknown>) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Hello!',
  usage: { input_tokens: 10, output_tokens: 5 },
  total_cost_usd: 0.01,
  ...fields,
}) as unknown as SDKResultMessage

describe('turnEnded', () => {
  it('completes on a successful result', () => {
    const ended = turnEnded(result({}), false)
    expect(ended.status).toBe('completed')
    expect(ended.error).toBeUndefined()
  })

  it('fails when Claude reports an error as a "success" result (not signed in, say)', () => {
    const ended = turnEnded(result({ is_error: true, result: 'Not logged in · Please run /login' }), false)
    expect(ended).toMatchObject({ status: 'failed', error: 'Not logged in · Please run /login' })
  })

  it('fails on an error result, with its errors or else why it stopped', () => {
    expect(turnEnded(result({ subtype: 'error_during_execution', errors: ['boom'] }), false)).toMatchObject({ status: 'failed', error: 'boom' })
    expect(turnEnded(result({ subtype: 'error_max_turns', errors: [] }), false)).toMatchObject({ status: 'failed', error: 'max turns' })
  })

  it('is interrupted when we asked it to stop, whatever the result says', () => {
    expect(turnEnded(result({ is_error: true, result: 'aborted' }), true)).toMatchObject({ status: 'interrupted' })
  })
})
