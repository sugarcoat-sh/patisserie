import { parsePubkey, type Pubkey } from "@agint/core";

/*
 * Pairing a new device with one that's already signed in. The signed-in device appoints the new one
 * as an admin (with the account key) and hands it the mesh and vault keys; all the new device needs
 * back is which account it now belongs to, and the relays to find it on.
 *
 *  - QR: the signed-in device shows an invite (its key, a one-time secret, its relays). The new device
 *    sends a sealed `pair.request` with the secret; the signed-in device answers `pair.accepted`.
 *  - Codes, for when there's no camera: the new device shows its key; the signed-in device enters it,
 *    adds the device, and shows a reply with the account and relays for the new device to enter.
 */

export type PairingMessage =
  | { type: 'pair.request'; secret: string; name: string }
  | { type: 'pair.accepted'; account: Pubkey; relays: string[] }
  | { type: 'pair.refused'; reason: string };

export type Invite = { inviter: Pubkey; secret: string; relays: string[] };
export type Reply = { account: Pubkey; relays: string[] };

const INVITE_PREFIX = 'agint-pair:v1:';
const REQUEST_PREFIX = 'AGINT-REQ-';
const REPLY_PREFIX = 'AGINT-REPLY-';

const toBase64Url = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64Url = (text: string) => JSON.parse(atob(text.replace(/-/g, '+').replace(/_/g, '/')));

export const encodeInvite = ({ inviter, secret, relays }: Invite): string => `${INVITE_PREFIX}${inviter}:${secret}:${toBase64Url(relays)}`;

export function decodeInvite(payload: string): Invite {
  if (!payload.startsWith(INVITE_PREFIX)) throw new Error('That QR code isn’t an Agint pairing code.');
  const [inviter, secret, relays] = payload.slice(INVITE_PREFIX.length).split(':');
  try {
    return { inviter: parsePubkey(inviter!), secret: secret!, relays: fromBase64Url(relays!) };
  } catch {
    throw new Error('That pairing code is damaged. Make a new one on your other device.');
  }
}

export const encodeRequest = (device: Pubkey): string => `${REQUEST_PREFIX}${device.toUpperCase()}`;

export function decodeRequest(code: string): Pubkey {
  const trimmed = code.trim();
  if (!trimmed.toUpperCase().startsWith(REQUEST_PREFIX)) throw new Error('That doesn’t look like a pairing code. It starts with AGINT-REQ-.');
  try {
    return parsePubkey(trimmed.slice(REQUEST_PREFIX.length).toLowerCase());
  } catch {
    throw new Error('That pairing code is incomplete. Copy all of it.');
  }
}

export const encodeReply = (reply: Reply): string => `${REPLY_PREFIX}${toBase64Url({ a: reply.account, r: reply.relays })}`;

export function decodeReply(code: string): Reply {
  const trimmed = code.trim();
  if (!trimmed.startsWith(REPLY_PREFIX)) throw new Error('That doesn’t look like a reply code. It starts with AGINT-REPLY-.');
  try {
    const { a, r } = fromBase64Url(trimmed.slice(REPLY_PREFIX.length));
    return { account: parsePubkey(a), relays: r };
  } catch {
    throw new Error('That reply code is incomplete. Copy all of it.');
  }
}
