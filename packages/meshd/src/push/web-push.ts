import { createCipheriv, createECDH, createHmac, createPrivateKey, randomBytes, sign, type ECDH } from 'node:crypto'

import type { PushTarget } from '@patisserie/core'

/*
 * Web Push: a message to a device through its browser's push service (Apple's, Google's, Mozilla's),
 * which wakes the app's service worker with it. The message is encrypted for the device (RFC 8291,
 * aes128gcm), so the service that carries it sees where it goes, when and how big it is, and not what
 * it says. It takes messages only from whoever holds the key pair the device subscribed with (VAPID,
 * RFC 8292), which the device made and gave this server along with where to send them.
 */

/** Who's sending, which push services ask for (Apple's insists): the app's address, the same for everyone */
const CONTACT = 'https://patisserie.sugarcoat.sh'
/** How long a push service keeps a message for a device it can't reach (seconds) */
const KEEP_SECONDS = 24 * 60 * 60
/** How long a signature lasts (seconds). A day at most, or it's refused */
const SIGNATURE_SECONDS = 12 * 60 * 60
const TIMEOUT_MS = 15_000
const RECORD_SIZE = 4096

const decode = (text: string) => Buffer.from(text, 'base64url')
const hmac = (key: Buffer, ...parts: (Buffer | string)[]) => parts.reduce((mac, part) => mac.update(part), createHmac('sha256', key)).digest()
/** HKDF (SHA-256) for up to 32 bytes, which is one round of it */
const derive = (salt: Buffer, secret: Buffer, info: Buffer | string, length: number) => hmac(hmac(salt, secret), info, Buffer.from([1])).subarray(0, length)

/** The body of a push message: `text`, encrypted for the device. `sender` and `salt` are fresh for each, except in tests */
export function encrypt(text: string, target: Pick<PushTarget, 'p256dh' | 'auth'>, sender: ECDH = freshKey(), salt: Buffer = randomBytes(16)): Buffer {
  const device = decode(target.p256dh)
  const publicKey = sender.getPublicKey()
  const secret = derive(decode(target.auth), sender.computeSecret(device), Buffer.concat([Buffer.from('WebPush: info\0'), device, publicKey]), 32)
  const cipher = createCipheriv('aes-128-gcm', derive(salt, secret, 'Content-Encoding: aes128gcm\0', 16), derive(salt, secret, 'Content-Encoding: nonce\0', 12))
  const size = Buffer.alloc(4)
  size.writeUInt32BE(RECORD_SIZE)
  // The one record there is, ending in a 2 to say so
  return Buffer.concat([salt, size, Buffer.from([publicKey.length]), publicKey, cipher.update(text, 'utf8'), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()])
}

function freshKey(): ECDH {
  const key = createECDH('prime256v1')
  key.generateKeys()
  return key
}

/** The header that shows a message is from whoever the device subscribed with */
export function authorization({ endpoint, vapid }: Pick<PushTarget, 'endpoint' | 'vapid'>, now = Date.now()): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const claims = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + SIGNATURE_SECONDS, sub: CONTACT })}`
  const point = decode(vapid.publicKey)
  const key = createPrivateKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', d: vapid.privateKey, x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33, 65).toString('base64url') },
  })
  return `vapid t=${claims}.${sign('sha256', Buffer.from(claims), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}, k=${vapid.publicKey}`
}

/** `gone`: the device no longer takes messages there (it turned notifications off, or was reset). `retry`: worth another go in a while */
export class PushError extends Error {
  public readonly gone: boolean
  public readonly retry: boolean

  public constructor(message: string, { gone = false, retry = false } = {}) {
    super(message)
    this.gone = gone
    this.retry = retry
  }
}

/** Send a device a message. `topic`: a later one with the same replaces it, if it hasn't been delivered by then */
export async function sendPush(target: PushTarget, text: string, topic: string, fetch: typeof globalThis.fetch = globalThis.fetch): Promise<void> {
  const service = new URL(target.endpoint).host
  const response = await fetch(target.endpoint, {
    method: 'POST',
    headers: {
      Authorization: authorization(target),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(KEEP_SECONDS),
      Topic: topic,
      Urgency: 'high',
    },
    body: new Uint8Array(encrypt(text, target)),
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((error: Error) => {
    throw new PushError(`Couldn’t reach ${service}: ${error.message}`, { retry: true })
  })
  if (response.ok) return void await response.body?.cancel()
  const why = (await response.text().catch(() => '')).trim().slice(0, 200)
  throw new PushError(`${service} answered ${response.status}${why ? `: ${why}` : ''}`, {
    gone: response.status === 404 || response.status === 410,
    retry: response.status === 429 || response.status >= 500,
  })
}
