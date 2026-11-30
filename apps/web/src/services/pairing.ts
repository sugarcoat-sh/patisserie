import { KIND, seal, toHex, unseal, type Pubkey, type Relays } from "@patisserie/core";

import { decodeRequest, encodeInvite, encodeReply, type PairingMessage } from "@/lib/pairing";
import type { Device, Identity } from "./identity";
import type { Mesh } from "./mesh";
import type { Settings } from "./settings";
import type { Vault } from "./vault";

export type PairingDeps = {
  relays: Relays;
  identity: Identity;
  mesh: Mesh;
  vault: Vault;
  settings: Settings;
}

/** What the signed-in device shows for the new one to scan */
export type PairingInvite = {
  qrPayload: string;
  expiresAt: number;
  /** Stop listening for the new device */
  cancel: () => void;
}

const INVITE_TTL_MS = 5 * 60_000;

/**
 * The signed-in side of pairing (see lib/pairing): appoint a new device as an admin and hand it the
 * mesh and vault keys. Appointing admins takes the account key, so this device must hold it.
 */
export class Pairing {
  public readonly relays: Relays;
  public readonly identity: Identity;
  public readonly mesh: Mesh;
  public readonly vault: Vault;
  public readonly settings: Settings;

  public constructor(deps: PairingDeps) {
    this.relays = deps.relays;
    this.identity = deps.identity;
    this.mesh = deps.mesh;
    this.vault = deps.vault;
    this.settings = deps.settings;
  }

  /** A one-time invite. `onAdded` runs when a device has used it */
  public createInvite(onAdded: (device: Device) => void, onFailed: (error: Error) => void): PairingInvite {
    const me = this.requireDevice();
    const secret = toHex(crypto.getRandomValues(new Uint8Array(16)));
    const expiresAt = Date.now() + INVITE_TTL_MS;
    let used = false;

    const stop = this.relays.subscribe({ kinds: [KIND.sealed], '#p': [me.pubkey] }, async (event) => {
      const opened = unseal(event, me);
      const message = opened?.message as PairingMessage | undefined;
      if (!opened || message?.type !== 'pair.request' || message.secret !== secret || used || Date.now() > expiresAt) return;
      used = true;
      stop();
      try {
        const device = await this.admit(opened.from, message.name);
        const reply: PairingMessage = { type: 'pair.accepted', account: this.identity.account.value!.pubkey, relays: this.settings.relays.value };
        await this.relays.publish(seal(reply, me, opened.from));
        onAdded(device);
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Pairing failed.';
        await this.relays.publish(seal({ type: 'pair.refused', reason } satisfies PairingMessage, me, opened.from));
        onFailed(error instanceof Error ? error : new Error(reason));
      }
    });

    const qrPayload = encodeInvite({ inviter: me.pubkey, secret, relays: this.settings.relays.value });
    return { qrPayload, expiresAt, cancel: stop };
  }

  /** Code pairing: add the device whose code was entered, and return the reply for it to enter */
  public async replyToRequest(code: string): Promise<{ reply: string; device: Device }> {
    const device = await this.admit(decodeRequest(code), 'New device');
    const reply = encodeReply({ account: this.identity.account.value!.pubkey, relays: this.settings.relays.value });
    return { reply, device };
  }

  private async admit(device: Pubkey, name: string): Promise<Device> {
    const accountKey = this.identity.accountKey.value;
    if (!accountKey) throw new Error('This device needs your account key to add another.');
    await this.mesh.addDevice(device, name, accountKey);
    await this.vault.shareWith(device);
    return { id: device, name, current: false };
  }

  private requireDevice() {
    const keys = this.identity.keys.value;
    if (!keys) throw new Error('Not signed in');
    return keys.device;
  }
}
