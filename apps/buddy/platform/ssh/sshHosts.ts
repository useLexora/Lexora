import type { SshHost, SshHostOption, SshHostUpdate, SshWorkspace } from '../../shared/spaces/linuxWorkspace.ts'
import type { ManualSshHost, SshHostKey } from '../../shared/spaces/sshPassword.ts'
import type { SshLogin } from './sshPassword.ts'
import { createHash, randomUUID } from 'node:crypto'
import { glob, link, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { workspaceRuntimeTargets } from '../../shared/releases/workspaceRuntime.ts'
import { linuxWorkspaceKey, openSshAliasSchema, sshHostBindingSchema, updateSshHostRpc } from '../../shared/spaces/linuxWorkspace.ts'
import { manualAliasSchema, manualSshSchema, sshAddress, sshKeySchema } from '../../shared/spaces/sshPassword.ts'
import { bindSshLogin, sshFingerprint } from './sshPassword.ts'

function configArguments(line: string): string[] {
  const words = []
  let value = ''
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (!quote && c === '#' && !value)
      break
    if (c === '\\' && /[\s"'\\#]/.test(line[i + 1] ?? '')) {
      value += line[++i]
      continue
    }
    if (quote && c === quote) {
      quote = ''
      continue
    }
    if (!quote && (c === '"' || c === '\'')) {
      quote = c
      continue
    }
    if (!quote && /\s/.test(c)) {
      if (value)
        words.push(value)
      value = ''
      continue
    }
    value += c
  }
  if (quote)
    return []
  if (value)
    words.push(value)
  return words
}

async function readConfig(path: string) {
  const file = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT')
      throw error
  })
  if (!file)
    return
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 1024 * 1024)
      throw new Error('SSH_CONFIG_LIMIT')
    return { text: await file.readFile('utf8'), modifiedAt: stat.mtimeMs }
  }
  finally {
    await file.close()
  }
}

interface HostHint {
  hostname?: string
  user?: string
  port?: string
}

function hostOption(alias: string, { hostname, user, port }: HostHint = {}): SshHostOption {
  if (!hostname && !user && !port)
    return { alias }
  const address = hostname?.includes(':') ? `[${hostname}]` : hostname ?? alias
  return { alias, address: `${user ? `${user}@` : ''}${address}${port ? `:${port}` : ''}` }
}

async function discoverSshHosts(home: string) {
  const directory = join(home, '.ssh')
  const seen = new Set<string>()
  const aliases = new Map<string, HostHint>()
  let configModifiedAt = 0
  async function visit(path: string, depth: number) {
    if (seen.has(path))
      return
    if (seen.size >= 256 || depth > 16)
      throw new Error('SSH_CONFIG_LIMIT')
    seen.add(path)
    const config = await readConfig(path)
    if (!config)
      return
    configModifiedAt = Math.max(configModifiedAt, config.modifiedAt)
    let block: HostHint[] = []
    for (const line of config.text.split(/\r?\n/)) {
      const directive = /^\s*(host|include|match|hostname|user|port)(?=[\s=])/i.exec(line)
      if (!directive)
        continue
      const keyword = directive[1]!.toLowerCase()
      const args = line.slice(directive[0].length).trimStart()
      const values = configArguments(args.startsWith('=') ? args.slice(1) : args)
      if (keyword === 'host' || keyword === 'match') {
        block = []
        if (keyword === 'host') {
          for (const alias of values) {
            if (!openSshAliasSchema.safeParse(alias).success)
              continue
            const hint = aliases.get(alias) ?? {}
            aliases.set(alias, hint)
            block.push(hint)
          }
        }
        continue
      }
      if (keyword !== 'include') {
        const [value] = values
        if (!value || values.length !== 1 || value.length > 255)
          continue
        for (const hint of block) {
          if (keyword === 'hostname' && /^[\w.:-]+$/.test(value))
            hint.hostname ??= value
          if (keyword === 'user' && /^[\w.-]+$/.test(value))
            hint.user ??= value
          if (keyword === 'port' && /^\d{1,5}$/.test(value) && +value > 0 && +value <= 65535)
            hint.port ??= value
        }
        continue
      }
      for (const argument of values) {
        const pattern = argument.startsWith('~/') ? resolve(home, argument.slice(2)) : resolve(directory, argument)
        if (!/[?*[]/.test(pattern)) {
          await visit(pattern, depth + 1)
          continue
        }
        const matches: string[] = []
        for await (const file of glob(pattern.replaceAll('**', '*'), { withFileTypes: true })) {
          if (file.isFile() || file.isSymbolicLink())
            matches.push(join(file.parentPath, file.name))
          if (matches.length > 256)
            throw new Error('SSH_CONFIG_LIMIT')
        }
        for (const file of matches.sort())
          await visit(file, depth + 1)
      }
    }
  }
  await visit(join(directory, 'config'), 0)
  return { aliases, configModifiedAt }
}

const storedHost = z.object({
  alias: openSshAliasSchema,
  enabled: z.boolean(),
  binding: sshHostBindingSchema,
  target: z.enum(workspaceRuntimeTargets).optional(),
}).strict()
const manualHost = storedHost.extend({ alias: manualAliasSchema, host: manualSshSchema, key: sshKeySchema })
const storedHosts = z.array(z.union([storedHost, manualHost]))
type StoredHost = z.infer<typeof storedHosts>[number]
export type StoredManualHost = z.infer<typeof manualHost>

export interface SshPasswordAccess {
  helper: string
  read: (id: string) => Promise<string>
  has?: (id: string) => Promise<boolean>
  available: (id: string) => Promise<boolean>
}

export function sshCredentialId(entry: Pick<StoredManualHost, 'alias' | 'host' | 'key' | 'binding'>) {
  const { alias, host, key, binding } = entry
  return createHash('sha256').update(JSON.stringify([alias, host.hostname, host.port, host.user, key.type, key.data, binding])).digest('hex')
}

export function manualCredentialId(workspace: SshWorkspace, host: ManualSshHost, key: SshHostKey) {
  return sshCredentialId({ alias: workspace.alias, binding: binding(workspace), host, key })
}

function checkDuplicate(entries: Map<string, StoredHost>, name: string, host?: ManualSshHost, except?: string) {
  for (const entry of entries.values()) {
    if (entry.alias === except)
      continue
    const other = 'host' in entry ? entry.host : undefined
    if ((other?.name ?? entry.alias).toLowerCase() === name.toLowerCase() || (host && other && sshAddress(host) === sshAddress(other)))
      throw new Error('SSH_DUPLICATE_HOST')
  }
}

function binding(workspace: SshWorkspace) {
  return createHash('sha256').update(linuxWorkspaceKey(workspace)).digest('hex')
}

export class SshHostStore {
  readonly #path: string
  readonly #home: string
  #pending: Promise<void> = Promise.resolve()

  readonly #passwords?: SshPasswordAccess

  constructor(buddyHome: string, home = homedir(), passwords?: SshPasswordAccess) {
    this.#passwords = passwords
    this.#path = join(buddyHome, 'ssh-imports.json')
    this.#home = home
  }

  async fileOwner(profileId: string, workspace: SshWorkspace) {
    const directory = join(this.#home, '.lexora-locations', 'ssh-owners', z.uuid().parse(profileId))
    const path = join(directory, binding(workspace))
    const read = async () => z.uuid().parse(await readFile(path, 'utf8'))
    try {
      return await read()
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error
    }
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const owner = randomUUID()
    const temporary = join(directory, `.${owner}`)
    await writeFile(temporary, owner, { flag: 'wx', mode: 0o600, flush: true })
    try {
      await link(temporary, path)
      return owner
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        throw error
      return read()
    }
    finally {
      await rm(temporary)
    }
  }

  private async saved() {
    const content = await readFile(this.#path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT')
        throw error
      return '[]'
    })
    return new Map(storedHosts.parse(JSON.parse(content)).map(host => [host.alias, host]))
  }

  async list(): Promise<SshHost[]> {
    const saved = await this.saved()
    if (!saved.size)
      return []
    const config = [...saved.values()].some(entry => !('host' in entry)) ? await discoverSshHosts(this.#home) : undefined
    return Promise.all(Array.from(saved, async ([alias, entry]) => {
      const { binding, enabled, target } = entry
      const base = { alias, binding, enabled, ...target && { target } }
      if (!('host' in entry)) {
        const hint = config?.aliases.get(alias)
        return { ...base, ...hostOption(alias, hint), available: !!hint, configModifiedAt: config?.configModifiedAt }
      }
      const passwordSaved = await this.#passwords?.has?.(sshCredentialId(entry)) ?? false
      return { ...base, available: true, manual: entry.host, name: entry.host.name, address: sshAddress(entry.host), fingerprint: sshFingerprint(entry.key), passwordSaved }
    }))
  }

  async candidates() {
    const [{ aliases, configModifiedAt }, saved] = await Promise.all([discoverSshHosts(this.#home), this.saved()])
    const candidates = []
    for (const [alias, hint] of aliases) {
      if (!saved.has(alias))
        candidates.push({ ...hostOption(alias, hint), configModifiedAt })
    }
    return candidates
  }

  async requireConfigured(alias: string) {
    if (!(await discoverSshHosts(this.#home)).aliases.has(alias))
      throw new Error('SSH_HOST_DISABLED')
  }

  async stored(alias: string): Promise<StoredHost | undefined> {
    return (await this.saved()).get(alias)
  }

  async requireImported(alias: string, requireEnabled = true): Promise<StoredHost> {
    const host = await this.stored(alias)
    if (!host || (requireEnabled && !host.enabled))
      throw new Error('SSH_HOST_DISABLED')
    if (!('host' in host))
      await this.requireConfigured(alias)
    return host
  }

  async checkManual(host: ManualSshHost) {
    checkDuplicate(await this.saved(), host.name, host)
  }

  async login(target: string | Pick<SshHost, 'alias' | 'binding'>, requireEnabled = true, password?: string): Promise<SshLogin | undefined> {
    const entry = await this.requireImported(typeof target === 'string' ? target : target.alias, requireEnabled)
    if (typeof target !== 'string' && target.binding !== entry.binding)
      throw new Error('SSH_IDENTITY_CHANGED')
    if ('host' in entry)
      return this.#login(entry, requireEnabled, password)
  }

  async #login(entry: StoredManualHost, requireEnabled: boolean, password?: string): Promise<SshLogin> {
    const access = this.#passwords
    if (!access?.helper)
      throw new Error('SSH_CONNECTION_FAILED')
    const id = sshCredentialId(entry)
    if (!password && !await access.available(id))
      throw new Error('SSH_PASSWORD_REQUIRED')
    const verify = async () => {
      const current = await this.requireImported(entry.alias, requireEnabled)
      if (!('host' in current) || sshCredentialId(current) !== id)
        throw new Error('SSH_IDENTITY_CHANGED')
    }
    return {
      host: entry.host,
      key: entry.key,
      helper: access.helper,
      read: async () => {
        await verify()
        const secret = password ?? await access.read(id)
        await verify()
        return secret
      },
    }
  }

  async authorize(workspace: SshWorkspace, requireEnabled = true, expectedBinding?: string) {
    const host = await this.requireImported(workspace.alias, requireEnabled)
    if ((expectedBinding !== undefined && host.binding !== expectedBinding) || host.binding !== binding(workspace))
      throw new Error('SSH_IDENTITY_CHANGED')
    if ('host' in host && requireEnabled)
      bindSshLogin(workspace, await this.#login(host, true))
  }

  update(input: SshHostUpdate) {
    const update = this.#pending.then(async () => {
      const change = updateSshHostRpc.input.parse(input)
      const alias = 'workspace' in change ? change.workspace.alias : change.alias
      const entries = await this.saved()
      const existing = entries.get(alias)
      if ('workspace' in change) {
        if (existing)
          throw new Error('SSH_HOST_DISABLED')
        const verified = { alias, enabled: true, binding: binding(change.workspace), target: change.target }
        if (change.action === 'manual') {
          if (change.host.user !== change.workspace.user)
            throw new Error('SSH_IDENTITY_CHANGED')
          checkDuplicate(entries, change.host.name, change.host)
          entries.set(alias, { ...verified, host: change.host, key: change.key })
        }
        else {
          await this.requireConfigured(alias)
          checkDuplicate(entries, alias)
          entries.set(alias, verified)
        }
      }
      else {
        if (!existing)
          throw new Error('SSH_HOST_DISABLED')
        if (change.action === 'disconnect')
          return
        if (change.action === 'enable' && !('host' in existing))
          await this.requireConfigured(alias)
        if (change.action === 'rename') {
          if (!('host' in existing))
            throw new Error('SSH_HOST_DISABLED')
          checkDuplicate(entries, change.name, undefined, alias)
          existing.host.name = change.name
        }
        else if (change.action === 'remove') {
          entries.delete(alias)
        }
        else {
          existing.enabled = change.action === 'enable'
        }
      }
      await mkdir(resolve(this.#path, '..'), { recursive: true, mode: 0o700 })
      const temp = `${this.#path}.${randomUUID()}.tmp`
      try {
        const file = await open(temp, 'wx', 0o600)
        try {
          await file.writeFile(JSON.stringify([...entries.values()]))
        }
        finally {
          await file.close()
        }
        await rename(temp, this.#path)
      }
      finally {
        await rm(temp, { force: true })
      }
    })
    this.#pending = update.catch(() => {})
    return update
  }
}
