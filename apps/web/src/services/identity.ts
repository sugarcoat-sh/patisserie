import { BaseStorage } from "@/utils/base-storage";
import { computed, ref, shallowRef, type ComputedRef, type Ref, type ShallowRef } from "vue";
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
  accountKeyFromSeed, fromHex, generateKeypair, KIND, keypairFrom, meshKeysTag, randomKey, seal, sealRecord, toHex, toNpub,
  unseal, unwrapKeys, vaultKeysTag, wrapKeys, wrappedKeysFilter, type Keypair, type Pubkey, type Relays,
} from "@patisserie/core";

import { decodeInvite, decodeReply, encodeRequest, type PairingMessage } from "@/lib/pairing";
import type { Settings } from "./settings";

/*
 * The user's identity on this device.
 *
 * The account key is a random 32-byte seed, shown as 24 words (BIP-39). The account's root Nostr key
 * is derived from it (see @patisserie/core). The account key is only needed to add or remove devices, so
 * by default a device forgets it after setup; the user can choose to keep it on one trusted device.
 * What every device keeps is its own key; the mesh and vault keys are wrapped for it on the relays.
 *
 * A device joins either with the account key, or by pairing with a device that's signed in (see
 * lib/pairing). This service is the joining side; the Pairing service is the signed-in side.
 */

export const BACKUP_FILE_FORMAT = 'patisserie-account-key';
/** Backups made when the app was called Agint: the same, by another name */
const OLD_BACKUP_FILE_FORMAT = 'agint-account-key';
export const BACKUP_FILE_VERSION = 1;

/** The 24-word list, for validating words as they're typed */
export const KEY_WORDLIST: readonly string[] = wordlist;
const WORDLIST_SET = new Set(wordlist);
export const KEY_WORD_COUNT = 24;

export type Account = {
  /** The account's public key as an npub: what nodes are configured with */
  id: string;
  pubkey: Pubkey;
  createdAt: number;
}

export type Device = {
  id: string;
  name: string;
  current: boolean;
}

/** An account key the user has generated or entered, before this device is set up with it */
export type NewAccountKey = {
  words: string[];
  accountId: string;
  /** Contents of the downloadable backup file */
  backupFile: string;
  seed: Uint8Array;
}

/** What this device signs and decrypts with, once it's set up */
export type DeviceKeys = {
  device: Keypair;
  account: Pubkey;
  /** The mesh keys it started with, newest first. Later rotations reach it through the relays */
  meshKeys: Uint8Array[];
}

export type IdentityDeps = {
  storage: BaseStorage;
  relays: Relays;
  settings: Settings;
  /** Relays other than the configured ones, for pairing with a device that uses different relays */
  openRelays: (urls: string[]) => Relays & { close(): void };
}

type StoredKeys = { device: string; meshKeys: string[] };

/** How long to wait for the other device during pairing */
const PAIRING_TIMEOUT_MS = 2 * 60_000;
/** How long the relays may take to show what the other device published */
const KEYS_TIMEOUT_MS = 30_000;

/** Split pasted text into lowercase words */
export const splitKeyWords = (text: string) => text.toLowerCase().split(/[\s,]+/).filter(Boolean);

export const isKeyWord = (word: string) => WORDLIST_SET.has(word);

export class Identity {
  public readonly storage: BaseStorage;
  public readonly relays: Relays;
  public readonly settings: Settings;
  public readonly openRelays: IdentityDeps['openRelays'];

  /** Signed-in account on this device, null until sign-up or login completes */
  public account: Ref<Account | null> = ref(null);
  public keys: ShallowRef<DeviceKeys | null> = shallowRef(null);
  /** The account key, when this device holds it: kept by choice, or unlocked for the session */
  public accountKey: ShallowRef<Keypair | null> = shallowRef(null);

  public signedIn: ComputedRef<boolean> = computed(() => this.account.value !== null);

  /** The device key a code pairing is under way with */
  private pairingDevice: Keypair | null = null;

  public constructor(deps: IdentityDeps) {
    this.storage = deps.storage;
    this.relays = deps.relays;
    this.settings = deps.settings;
    this.openRelays = deps.openRelays;
  }

  static async from(deps: IdentityDeps): Promise<Identity> {
    const identity = new Identity(deps);
    await identity.start();

    return identity;
  }

  public async start(): Promise<void> {
    const account: Account | null = await this.storage.get('account');
    const keys: StoredKeys | null = await this.storage.get('keys');
    const accountKey: string | null = await this.storage.get('accountKey');
    if (!account || !keys) return;

    this.account.value = account;
    this.keys.value = { device: keypairFrom(keys.device), account: account.pubkey, meshKeys: (keys.meshKeys ?? []).map(fromHex) };
    if (accountKey) this.accountKey.value = keypairFrom(accountKey);
  }

  // Sign-up

  /** Generate a new account key. Nothing is published until finishSetup() */
  public async generateKey(): Promise<NewAccountKey> {
    return this.keyFromSeed(crypto.getRandomValues(new Uint8Array(32)));
  }

  // Login with the key

  /** Check 24 words: right count, all known, and the checksum matches */
  public validateWords(words: string[]): boolean {
    return words.length === KEY_WORD_COUNT && validateMnemonic(words.join(' '), wordlist);
  }

  /** Restore an account from its 24 words. Throws if they're not a valid key */
  public async restoreFromWords(words: string[]): Promise<NewAccountKey> {
    if (!this.validateWords(words)) throw new Error('Those words aren’t a valid account key.');
    return this.keyFromSeed(mnemonicToEntropy(words.join(' '), wordlist));
  }

  /** Restore from a downloaded backup file. Throws if it isn't one */
  public async restoreFromFile(file: File): Promise<NewAccountKey> {
    let parsed: { format?: string, version?: number, words?: string }
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      throw new Error('That file isn’t a Patisserie key backup.');
    }
    if ((parsed.format !== BACKUP_FILE_FORMAT && parsed.format !== OLD_BACKUP_FILE_FORMAT) || typeof parsed.words !== 'string') {
      throw new Error('That file isn’t a Patisserie key backup.');
    }
    if (parsed.version !== BACKUP_FILE_VERSION) {
      throw new Error('This backup was made by a newer version of Patisserie.');
    }
    return this.restoreFromWords(splitKeyWords(parsed.words));
  }

  /**
   * Set this device up for the account: make a device key, have the account key appoint it as an
   * admin, and give it the mesh key (new for a new account, recovered from the relays otherwise).
   */
  public async finishSetup(key: NewAccountKey, newAccount: boolean, onStep: (step: SetupStep) => void): Promise<void> {
    onStep('device');
    const device = generateKeypair();
    const account = accountKeyFromSeed(key.seed);

    onStep('mesh-key');
    const meshKeys = newAccount ? [randomKey()] : await this.recoverKeys(meshKeysTag(account.pubkey), account);
    if (meshKeys.length === 0) throw new Error('Couldn’t find this account on your relays. Check the relays in Settings match the ones it was created with.');
    const vaultKeys = newAccount ? [] : await this.recoverKeys(vaultKeysTag(account.pubkey), account);

    onStep('publish');
    const delegation = { type: 'delegation', subject: device.pubkey, role: 'admin', name: thisDeviceName() } as const;
    await this.relays.publish(sealRecord(delegation, account, account.pubkey, meshKeys));
    await this.relays.publish(wrapKeys(meshKeysTag(device.pubkey), meshKeys, device, device.pubkey, account.pubkey));
    if (vaultKeys.length > 0) await this.relays.publish(wrapKeys(vaultKeysTag(device.pubkey), vaultKeys, device, device.pubkey, account.pubkey));
    // The account keeps a copy too, so its 24 words can set up a device even when no other is left
    if (newAccount) await this.relays.publish(wrapKeys(meshKeysTag(account.pubkey), meshKeys, device, account.pubkey, account.pubkey));

    await this.signIn(device, account.pubkey, meshKeys);
  }

  // Pairing, the new device's side

  /** Pair by scanning the invite shown on a signed-in device. Resolves once this device is signed in */
  public async pairFromInvite(qrPayload: string): Promise<void> {
    const invite = decodeInvite(qrPayload);
    const device = generateKeypair();
    const relays = this.openRelays(invite.relays);
    try {
      const reply = new Promise<PairingMessage>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Your other device didn’t answer. Keep it open on the pairing code and try again.')), PAIRING_TIMEOUT_MS);
        const stop = relays.subscribe({ kinds: [KIND.sealed], '#p': [device.pubkey] }, (event) => {
          const opened = unseal(event, device);
          if (opened?.from !== invite.inviter) return;
          clearTimeout(timeout);
          stop();
          resolve(opened.message as PairingMessage);
        });
      });
      const request: PairingMessage = { type: 'pair.request', secret: invite.secret, name: thisDeviceName() };
      await relays.publish(seal(request, device, invite.inviter));

      const answer = await reply;
      if (answer.type === 'pair.refused') throw new Error(answer.reason);
      if (answer.type !== 'pair.accepted') throw new Error('Your other device sent something unexpected.');
      await this.join(device, answer.account, answer.relays, relays);
    } finally {
      relays.close();
    }
  }

  /** Pair by swapping codes: first, the code to enter on the signed-in device */
  public async createPairingRequest(): Promise<string> {
    this.pairingDevice = generateKeypair();
    return encodeRequest(this.pairingDevice.pubkey);
  }

  /** …then the reply it gave. Resolves once this device is signed in */
  public async completePairing(replyCode: string): Promise<void> {
    if (!this.pairingDevice) throw new Error('Start again: this page lost its pairing code.');
    const reply = decodeReply(replyCode);
    const relays = this.openRelays(reply.relays);
    try {
      await this.join(this.pairingDevice, reply.account, reply.relays, relays);
      this.pairingDevice = null;
    } finally {
      relays.close();
    }
  }

  // The account key on a signed-in device

  /** Prove the account key with its words, to add or remove a device. `remember` keeps it on this device */
  public async unlockAccount(words: string[], remember: boolean): Promise<Keypair> {
    const accountKey = accountKeyFromSeed((await this.restoreFromWords(words)).seed);
    if (accountKey.pubkey !== this.account.value?.pubkey) throw new Error('That’s the key to a different account.');
    this.accountKey.value = accountKey;
    if (remember) await this.storage.set('accountKey', toHex(accountKey.secret));
    return accountKey;
  }

  public async forgetAccountKey(): Promise<void> {
    this.accountKey.value = null;
    await this.storage.delete('accountKey');
  }

  /** Forget the account on this device (the account itself is untouched) */
  public async signOut(): Promise<void> {
    this.account.value = null;
    this.keys.value = null;
    this.accountKey.value = null;
    await this.storage.delete('account');
    await this.storage.delete('keys');
    await this.storage.delete('accountKey');
  }

  /** The other device has appointed this one: pick up the mesh key it left, and move to its relays */
  private async join(device: Keypair, account: Pubkey, relayUrls: string[], relays: Relays): Promise<void> {
    const deadline = Date.now() + KEYS_TIMEOUT_MS;
    let meshKeys: Uint8Array[] = [];
    while (meshKeys.length === 0) {
      if (Date.now() > deadline) throw new Error('Paired, but the mesh key didn’t arrive. Check both devices use the same relays, then try again.');
      meshKeys = await this.recoverKeys(meshKeysTag(device.pubkey), device, account, relays);
      if (meshKeys.length === 0) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    this.settings.relays.value = relayUrls;
    await this.signIn(device, account, meshKeys);
  }

  private async signIn(device: Keypair, account: Pubkey, meshKeys: Uint8Array[]): Promise<void> {
    this.account.value = { id: toNpub(account), pubkey: account, createdAt: Date.now() };
    this.keys.value = { device, account, meshKeys };
    await this.storage.set('keys', { device: toHex(device.secret), meshKeys: meshKeys.map(toHex) } satisfies StoredKeys);
    await this.storage.set('account', this.account.value);
  }

  /** Keys wrapped for `me` under a tag, newest wrap first. Who wrapped them is checked once the mesh is read */
  private async recoverKeys(tag: string, me: Keypair, account = me.pubkey, relays = this.relays): Promise<Uint8Array[]> {
    const wraps = await relays.query(wrappedKeysFilter(account, tag));
    for (const wrap of wraps.sort((a, b) => b.created_at - a.created_at)) {
      const unwrapped = unwrapKeys(wrap, me);
      if (unwrapped) return unwrapped.keys;
    }
    return [];
  }

  private keyFromSeed(seed: Uint8Array): NewAccountKey {
    const mnemonic = entropyToMnemonic(seed, wordlist);
    const backupFile = JSON.stringify({ format: BACKUP_FILE_FORMAT, version: BACKUP_FILE_VERSION, words: mnemonic }, null, 2);
    return { words: mnemonic.split(' '), accountId: toNpub(accountKeyFromSeed(seed).pubkey), backupFile, seed };
  }
}

export type SetupStep = 'device' | 'mesh-key' | 'publish';
export const SETUP_STEPS: SetupStep[] = ['device', 'mesh-key', 'publish'];

/** A friendly default name for this device, e.g. "Chrome on Linux" */
export const thisDeviceName = () => {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'this device';
  return `${browser} on ${os}`;
};
