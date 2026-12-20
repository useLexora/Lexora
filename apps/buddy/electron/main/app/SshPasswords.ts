import type { SshPasswordAccess } from '../../../platform/ssh/sshHosts'
import type { RuntimeRpcPeerContract } from '../../../shared/runtime/rpcPeer'
import type { SshManagementError, SshProtection } from '../../../shared/spaces/sshPassword'
import type { BrowserPasswords } from '../browser/BrowserPasswords'
import type { CredentialVault } from '../secrets/CredentialVault'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { sshPasswordSchema, sshSecretAvailable, sshSecretIdSchema, sshSecretRequest } from '../../../shared/spaces/sshPassword'
import { credentialFileName } from '../secrets/credentialFile'

export class SshPasswords implements SshPasswordAccess {
  readonly helper: string
  readonly #vault: Pick<CredentialVault, 'read' | 'write' | 'delete' | 'safeStorageAvailable'>
  readonly #manager: BrowserPasswords | undefined
  readonly #root: string
  readonly #sessions = new Map<string, string>()
  readonly #blocked = new Set<string>()
  readonly #revisions = new Map<string, symbol>()

  constructor(home: string, helper: string, vault: Pick<CredentialVault, 'read' | 'write' | 'delete' | 'safeStorageAvailable'>, manager?: BrowserPasswords) {
    this.#root = join(home, 'secrets', 'ssh')
    this.#vault = vault
    this.#manager = manager
    this.helper = helper
  }

  register(peer: RuntimeRpcPeerContract) {
    const request = z.object({ id: sshSecretIdSchema }).strict()
    const read = peer.onRequest(sshSecretRequest, async (input) => {
      const { id } = request.parse(input)
      return this.read(id).catch(() => null)
    })
    const status = peer.onRequest(sshSecretAvailable, async (input) => {
      const { id } = request.parse(input)
      return this.available(id)
    })
    return () => {
      read()
      status()
    }
  }

  async configured() {
    const state = await this.#manager?.manage({ action: 'settings' })
    if (!state || typeof state !== 'object' || !('configured' in state))
      throw new Error('SSH_VAULT_UNAVAILABLE')
    return state.configured
  }

  async authorize(protection: SshProtection, allowCreate: boolean): Promise<SshManagementError | undefined> {
    const result = await this.#manager?.authorizeSsh(protection.passphrase, allowCreate && protection.create).catch(() => 'unavailable')
    if (result === 'ok')
      return
    return result === 'locked' || result === 'invalid' ? result : 'unavailable'
  }

  async has(id: string) {
    return lstat(join(this.#root, credentialFileName(id))).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT')
        return false
      throw new Error('SSH_VAULT_UNAVAILABLE')
    })
  }

  async available(id: string) {
    if (this.#blocked.has(id))
      throw new Error('SSH_HOST_DISABLED')
    if (this.#sessions.has(id))
      return true
    if (!await this.has(id))
      return false
    if (this.#vault.safeStorageAvailable?.() === false)
      throw new Error('SSH_VAULT_UNAVAILABLE')
    return true
  }

  async suspend<T>(id: string, operation: () => Promise<T>) {
    if (this.#blocked.has(id))
      throw new Error('SSH_HOST_DISABLED')
    this.#blocked.add(id)
    this.#revisions.delete(id)
    try {
      return await operation()
    }
    finally {
      this.#blocked.delete(id)
    }
  }

  async read(id: string) {
    const revision = this.#revisions.get(id) ?? Symbol('ssh-password-read')
    this.#revisions.set(id, revision)
    if (this.#blocked.has(id))
      throw new Error('SSH_HOST_DISABLED')
    const secret = this.#sessions.get(id) ?? await this.#vault.read('ssh', id).catch(() => {
      throw new Error('SSH_VAULT_UNAVAILABLE')
    })
    if (revision !== this.#revisions.get(id) || !sshPasswordSchema.safeParse(secret).success || typeof secret !== 'string')
      throw new Error('SSH_PASSWORD_REQUIRED')
    return secret
  }

  async save(id: string, password: string, remember: boolean) {
    if (!sshPasswordSchema.safeParse(password).success)
      throw new Error('SSH_AUTHENTICATION_FAILED')
    if (remember) {
      await this.#vault.write('ssh', id, password)
      this.forget(id)
    }
    else {
      this.#sessions.set(id, password)
    }
  }

  async remove(id: string) {
    await this.#vault.delete('ssh', id)
    this.forget(id)
  }

  forget(id: string) {
    this.#sessions.delete(id)
    this.#revisions.delete(id)
  }

  clear() {
    this.#revisions.clear()
    this.#sessions.clear()
  }
}
