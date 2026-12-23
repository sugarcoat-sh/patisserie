import { describe, expect, it } from 'vitest'

import { route, type Tie } from '../src/routes'

const ALL: Tie[] = [['phone', 'workstation'], ['phone', 'vps'], ['phone', 'mac'], ['workstation', 'vps'], ['workstation', 'mac'], ['vps', 'mac']]
const without = (...cut: Tie[]) => ALL.filter((tie) => !cut.some(([a, b]) => tie[0] === a && tie[1] === b))

describe('the way a message goes', () => {
  it('is straight there while it can be', () => {
    expect(route('phone', 'workstation', ALL)).toEqual(['phone', 'workstation'])
  })

  it('goes through one other machine when that line is cut', () => {
    expect(route('phone', 'workstation', without(['phone', 'workstation']))).toEqual(['phone', 'vps', 'workstation'])
  })

  it('goes through as many as it takes, whichever way round a line was tied', () => {
    expect(route('phone', 'workstation', [['vps', 'phone'], ['mac', 'vps'], ['workstation', 'mac']])).toEqual(['phone', 'vps', 'mac', 'workstation'])
  })

  it('is nowhere once the phone is cut off', () => {
    expect(route('phone', 'workstation', without(['phone', 'workstation'], ['phone', 'vps'], ['phone', 'mac']))).toBeUndefined()
  })
})
