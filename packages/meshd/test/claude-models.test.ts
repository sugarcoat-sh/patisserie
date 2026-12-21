import { describe, expect, it } from 'vitest'

import { claudeModels } from '../src/harness/claude'

const levels = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const row = (value: string, resolvedModel: string | undefined, displayName: string, extra: object = {}) => ({
  value, displayName, description: '', supportsEffort: true, supportedEffortLevels: [...levels], supportsThinkingOff: false,
  ...(resolvedModel ? { resolvedModel } : {}), ...extra,
})

describe('claudeModels', () => {
  it('offers the model each alias stands for, once, with its efforts and a label from its id', () => {
    const models = claudeModels([
      row('default', 'claude-opus-5-6', 'Default (recommended)'),
      row('opus', 'claude-opus-5-6', 'Opus'),
      row('sonnet', 'claude-sonnet-5-6', 'Sonnet'),
      row('haiku', 'claude-haiku-5-5', 'Haiku'),
    ])
    expect(models.map((model) => [model.id, model.label, model.defaultEffort])).toEqual([
      ['claude-opus-5-6', 'Opus 5.6', 'high'],
      ['claude-sonnet-5-6', 'Sonnet 5.6', 'medium'],
      ['claude-haiku-5-5', 'Haiku 5.5', 'low'],
    ])
    expect(models[0]!.efforts.map((effort) => effort.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('offers turning thinking off only where Claude Code says it can be', () => {
    const [model] = claudeModels([row('sonnet', 'claude-sonnet-5-6', 'Sonnet', { supportsThinkingOff: true })])
    expect(model!.efforts[0]!.id).toBe('off')
  })

  it('keeps a default model Claude Code has no other alias for, and an id it can’t label by its name', () => {
    const models = claudeModels([row('default', 'claude-opus-5-6', 'Default (recommended)'), row('custom', undefined, 'My model', { supportsEffort: false })])
    expect(models.map((model) => [model.id, model.label, model.efforts.length, model.defaultEffort])).toEqual([
      ['custom', 'My model', 0, ''],
      ['claude-opus-5-6', 'Opus 5.6', 5, 'high'],
    ])
  })
})
