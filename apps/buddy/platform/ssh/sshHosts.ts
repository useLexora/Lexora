import type { SshHost, SshHostOption, SshHostUpdate, SshWorkspace } from '../../shared/spaces/linuxWorkspace.ts'
import { createHash, randomUUID } from 'node:crypto'
import { glob, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { linuxWorkspaceKey, sshAliasSchema, updateSshHostRpc } from '../../shared/spaces/linuxWorkspace.ts'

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
    return ''
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 1024 * 1024)
      throw new Error('SSH_CONFIG_LIMIT')
    return await file.readFile('utf8')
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
  async function visit(path: string, depth: number) {
    if (seen.has(path))
      return
    if (seen.size >= 256 || depth > 16)
      throw new Error('SSH_CONFIG_LIMIT')
    seen.add(path)
    let block: HostHint[] = []
    for (const line of (await readConfig(path)).split(/\r?\n/)) {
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
            if (!sshAliasSchema.safeParse(alias).success)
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
  return aliases
}

const storedHosts = z.array(z.object({
  alias: sshAliasSchema,
  enabled: z.boolean(),
  binding: z.string().regex(/^[a-f0-9]{64}$/),
}).strict())

function binding(workspace: SshWorkspace) {
  return createHash('sha256').update(linuxWorkspaceKey(workspace)).digest('hex')
}

export class SshHostStore {
  readonly #path: string
  readonly #home: string
  #pending: Promise<void> = Promise.resolve()

  constructor(buddyHome: string, home = homedir()) {
    this.#path = join(buddyHome, 'ssh-imports.json')
    this.#home = home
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
    const configured = await discoverSshHosts(this.#home)
    return Array.from(saved, ([alias, { enabled }]) => ({ ...hostOption(alias, configured.get(alias)), enabled, available: configured.has(alias) }))
  }

  async candidates() {
    const [configured, saved] = await Promise.all([discoverSshHosts(this.#home), this.saved()])
    const candidates = []
    for (const [alias, hint] of configured) {
      if (!saved.has(alias))
        candidates.push(hostOption(alias, hint))
    }
    return candidates
  }

  async requireConfigured(alias: string) {
    if (!(await discoverSshHosts(this.#home)).has(alias))
      throw new Error('SSH_HOST_DISABLED')
  }

  async requireImported(alias: string, requireEnabled = true) {
    const host = (await this.saved()).get(alias)
    if (!host || (requireEnabled && !host.enabled))
      throw new Error('SSH_HOST_DISABLED')
    await this.requireConfigured(alias)
    return host
  }

  async authorize(workspace: SshWorkspace, requireEnabled = true) {
    const host = await this.requireImported(workspace.alias, requireEnabled)
    if (host.binding !== binding(workspace))
      throw new Error('SSH_IDENTITY_CHANGED')
  }

  update(input: SshHostUpdate) {
    const update = this.#pending.then(async () => {
      const change = updateSshHostRpc.input.parse(input)
      const alias = change.action === 'import' ? change.workspace.alias : change.alias
      const entries = await this.saved()
      const existing = entries.get(alias)
      if (change.action === 'import') {
        if (existing)
          throw new Error('SSH_HOST_DISABLED')
        await this.requireConfigured(alias)
        entries.set(alias, { alias, enabled: true, binding: binding(change.workspace) })
      }
      else {
        if (!existing)
          throw new Error('SSH_HOST_DISABLED')
        if (change.action === 'enable')
          await this.requireConfigured(alias)
        if (change.action === 'remove')
          entries.delete(alias)
        else
          existing.enabled = change.action === 'enable'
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
