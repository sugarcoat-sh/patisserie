import { describe, expect, test } from 'bun:test'

import { asInput, into, splitPath } from '../src/lib/folder-path'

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
  expect(into('/code', 'agint')).toBe('/code/agint/')
  expect(into('/', 'code')).toBe('/code/')
  expect(asInput('/code')).toBe('/code/')
  expect(asInput('/code/')).toBe('/code/')
})
