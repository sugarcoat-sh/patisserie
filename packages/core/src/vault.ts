import type { Pubkey } from './keys'

/*
 * The credential vault: the secrets harnesses run with (API keys, subscription tokens), kept where
 * every admin device can read and edit them, and no node can. It is one record, sealed with the
 * vault key (see sealWithKey); the vault key is wrapped for each admin device (see wrapKeys).
 * Nodes never read the vault: an admin pushes them its contents with `creds.push`.
 */

export type Vault = {
  /** Environment variables, e.g. CLAUDE_CODE_OAUTH_TOKEN */
  env: Record<string, string>
}

export const VAULT_TAG = 'vault'

/** Where the vault key wrapped for one admin device lives */
export const vaultKeysTag = (admin: Pubkey) => `vault-key:${admin}`
