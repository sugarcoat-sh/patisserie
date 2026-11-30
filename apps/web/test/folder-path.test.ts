import { describe, expect, test } from 'vitest'

import { asInput, into, parentOf, splitPath } from '../src/lib/folder-path'

describe('splitPath', () => {
  test('lists the folder before the last slash and filters by the rest', () => {
    expect(splitPath('/code/ag')).toEqual({ parent: '/code', filter: 'ag' })
    expect(splitPath('/code/')).toEqual({ parent: '/code', filter: '' })
  })

  test('the root and home', () => {
    expect(splitPath('/')).toEqual({ parent: '/', filter: '' })
    expect(splitPath('/co')).toEqual({ parent: '/', filter: 'co' })
    expect(splitPath('~')).toEqual({ parent: '~', filter: '' })
    expect(splitPath('~/co')).toEqual({ parent: '~', filter: 'co' })
  })

  test('nothing typed lists nothing', () => {
    expect(splitPath('')).toEqual({ parent: '', filter: '' })
  })
})

test('into and asInput keep one trailing slash', () => {
  expect(into('/code', 'patisserie')).toBe('/code/patisserie/')
  expect(into('/', 'code')).toBe('/code/')
  expect(asInput('/code')).toBe('/code/')
  expect(asInput('/code/')).toBe('/code/')
})

describe('parentOf', () => {
  test('goes up one folder, and stops at the root', () => {
    expect(parentOf('/Users/me/Projects')).toBe('/Users/me')
    expect(parentOf('/Users/me/Projects/')).toBe('/Users/me')
    expect(parentOf('/Users')).toBe('/')
    expect(parentOf('/')).toBe('/')
  })
})
