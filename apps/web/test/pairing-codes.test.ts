import { expect, test } from 'vitest'

import { generateKeypair } from '@patisserie/core'

import { decodeInvite, decodeReply, decodeRequest, encodeInvite, encodeReply, encodeRequest } from '@/lib/pairing'

const device = generateKeypair().pubkey
const account = generateKeypair().pubkey
const relays = ['wss://relay.example']

test('codes round-trip', () => {
  expect(encodeRequest(device)).toMatch(/^PATISSERIE-REQ-/)
  expect(decodeRequest(encodeRequest(device))).toBe(device)
  expect(decodeReply(encodeReply({ account, relays }))).toEqual({ account, relays })
  expect(decodeInvite(encodeInvite({ inviter: account, secret: 's3cret', relays }))).toEqual({ inviter: account, secret: 's3cret', relays })
})

test('codes from a device still called Agint are understood', () => {
  const legacy = (code: string, from: string, to: string) => to + code.slice(from.length)
  expect(decodeRequest(legacy(encodeRequest(device), 'PATISSERIE-REQ-', 'AGINT-REQ-'))).toBe(device)
  expect(decodeRequest(legacy(encodeRequest(device), 'PATISSERIE-REQ-', 'agint-req-'))).toBe(device)
  expect(decodeReply(legacy(encodeReply({ account, relays }), 'PATISSERIE-REPLY-', 'AGINT-REPLY-'))).toEqual({ account, relays })
  const invite = encodeInvite({ inviter: account, secret: 's3cret', relays })
  expect(decodeInvite(legacy(invite, 'patisserie-pair:v1:', 'agint-pair:v1:')).inviter).toBe(account)
})

test('anything else is refused', () => {
  expect(() => decodeRequest('HELLO-REQ-abc')).toThrow(/PATISSERIE-REQ-/)
  expect(() => decodeInvite('https://example.com')).toThrow(/pairing code/)
})
