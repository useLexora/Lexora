import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { WorkspaceRuntimeTarget } from '../../shared/releases/workspaceRuntime.ts'
import type { LinuxWorkspace, SshWorkspace, WorkspaceRuntimeRelease, WslDirectoryPage, WslWorkspace } from '../../shared/spaces/linuxWorkspace.ts'
import type { Distribution } from '../wsl/wslTransport.ts'
import type { RuntimeDownloadSettings } from './workspaceRuntimeDownload.ts'
import { execFile, spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { posix } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import { compareReleaseVersions, releaseVersionSchema } from '../../shared/releases/version.ts'
import { workspaceRuntimeTargets } from '../../shared/releases/workspaceRuntime.ts'
import { sameLinuxWorkspace, workspaceRuntimeReleaseSchema } from '../../shared/spaces/linuxWorkspace.ts'
import { verifyFileEngineProbe } from '../native/workspaceProtocol.ts'
import { checkSshLoginFailure, launchTransport, sshCommand } from '../ssh/sshTransport.ts'
import { resolveDistribution, wslCommand } from '../wsl/wslTransport.ts'
import { createLinuxFileUpload } from './fileUpload.ts'
import { cachedRuntime } from './workspaceRuntimeCache.ts'
import { developmentRuntime, importWorkspaceRuntimeArchive, resolveWorkspaceRuntimeDownload } from './workspaceRuntimeDownload.ts'

export { listWslDistributions } from '../wsl/wslTransport.ts'

const execute = promisify(execFile)
const targetSchema = z.enum(workspaceRuntimeTargets)
const probeLimit = 8192

type Host = { distribution: Distribution } | { ssh: SshWorkspace }
type Runtime<Connection extends Host> = Connection & { uid: number, release: WorkspaceRuntimeRelease, extensions?: ReadonlySet<string> }
export type PreparedWslRuntime = Runtime<{ distribution: Distribution }>
export type PreparedLinuxRuntime = Runtime<Host>
export interface LinuxShellTarget {
  runtime: PreparedLinuxRuntime
  workspace: LinuxWorkspace
  bootstrap: string
}

function host(workspace: LinuxWorkspace) {
  return 'alias' in workspace
    ? { ssh: workspace }
    : { distribution: { id: workspace.distributionId, name: workspace.distributionName } }
}

function command(target: Host, bootstrap: string, args: string[]) {
  return 'ssh' in target ? sshCommand(target.ssh, bootstrap, args) : wslCommand(target.distribution, bootstrap, args)
}

function spawnRuntime(target: Host, bootstrap: string, args: string[], signal?: AbortSignal) {
  const call = command(target, bootstrap, args)
  return launchTransport(call, () => spawn(call.binary, call.args, { env: call.env, stdio: 'pipe', windowsHide: true, signal }))
}

function checkRuntimeAccess(failure: { code?: unknown, stdout?: string }) {
  const marker = failure.stdout?.trim()
  if (failure.code === 7)
    throw new Error('WSL_WORKSPACE_USER_CHANGED')
  if (failure.code === 8)
    throw new Error(marker === 'WORKSPACE_PATH_NOT_FOUND' ? 'FILE_NOT_FOUND' : 'WSL_WORKSPACE_DIRECTORY_UNAVAILABLE')
  if (failure.code === 5 && marker === 'WORKSPACE_STORAGE_UNWRITABLE')
    throw new Error('WSL_RUNTIME_STORAGE', { cause: failure })
  if (failure.code === 6 && marker === 'WORKSPACE_RUNTIME_NOT_EXECUTABLE')
    throw new Error('WSL_RUNTIME_EXECUTION', { cause: failure })
}

async function runProbe(target: Host, bootstrap: string, args: string[], signal?: AbortSignal, maxBuffer = 4096, timeout = 120_000) {
  const call = command(target, bootstrap, args)
  try {
    const { stdout } = await launchTransport(call, () => execute(call.binary, call.args, { env: call.env, windowsHide: true, timeout, maxBuffer, signal }))
    return stdout
  }
  catch (error) {
    signal?.throwIfAborted()
    const failure = error as { code?: unknown, stdout?: string, stderr?: string, killed?: boolean }
    if ('askpass' in call)
      checkSshLoginFailure(call.askpass, failure)
    if ('ssh' in target && failure.code === 7)
      throw new Error('SSH_IDENTITY_CHANGED')
    checkRuntimeAccess(failure)
    if (failure.killed)
      throw new Error('WSL_RUNTIME_TIMEOUT')
    if ('ssh' in target && !needsInstall(failure))
      throw new Error(failure.code === 9 ? 'SSH_TARGET_UNSUPPORTED' : 'SSH_CONNECTION_FAILED')
    throw error
  }
}

function needsInstall(result: { code?: unknown, stdout?: string }) {
  return (result.code === 3 && result.stdout?.trim() === 'WORKSPACE_RUNTIME_MISSING')
    || (result.code === 4 && result.stdout?.trim() === 'WORKSPACE_RUNTIME_DAMAGED')
}

function readIdentity(output: string) {
  const parts = /^(linux-x64|linux-arm64) (\d+)\n$/.exec(output)
  if (!parts)
    throw new Error('WSL_RUNTIME_IDENTITY_INVALID')
  return { target: targetSchema.parse(parts[1]), uid: z.number().int().min(0).max(0xFFFF_FFFF).parse(Number(parts[2])) }
}

export async function probeWslIdentity(id: string, bootstrap: string, signal?: AbortSignal) {
  const distribution = await resolveDistribution(id, signal)
  return readDistributionIdentity(distribution, bootstrap, signal)
}

async function readDistributionIdentity(distribution: Distribution, bootstrap: string, signal?: AbortSignal) {
  const stdout = await runProbe({ distribution }, bootstrap, ['identity'], signal)
  return { distribution, ...readIdentity(stdout) }
}

export async function inspectLinuxInstallation(workspace: LinuxWorkspace, version: string, bootstrap: string, signal?: AbortSignal) {
  return inventory(host(workspace), workspace.uid, version, bootstrap, signal, workspace)
}

async function inventory(connection: Host, uid: number, version: string, bootstrap: string, signal?: AbortSignal, workspace?: LinuxWorkspace) {
  const args = [workspace ? 'inventory' : 'available', String(uid), workspace?.user ?? '', workspace?.home ?? '']
  const output = await runProbe(connection, bootstrap, args, signal, 64 * 1024)
  const [arch, ...entries] = output.trimEnd().split('\n')
  const target = targetSchema.parse(arch)
  const recommended = releaseVersionSchema.parse(version)
  const candidates: WorkspaceRuntimeRelease[] = []
  for (const entry of entries) {
    const [installed, sha256] = entry.split(' ')
    const result = workspaceRuntimeReleaseSchema.safeParse({ version: installed, target, sha256 })
    if (result.success && compareReleaseVersions(result.data.version, recommended) <= 0)
      candidates.push(result.data)
  }
  candidates.sort((a, b) => compareReleaseVersions(b.version, a.version))
  const status: 'present' | 'update' | 'install' = candidates[0]?.version === recommended ? 'present' : entries.length ? 'update' : 'install'
  return { target, status, candidates }
}

export async function inspectWslDirectory(distribution: Distribution, uid: number, path: string, offset: number | null, bootstrap: string, signal?: AbortSignal): Promise<WslDirectoryPage> {
  const page = await inspectDirectory({ distribution }, uid, path, offset, bootstrap, signal)
  const { user, home, ...listing } = page
  return { ...listing, workspace: { distributionId: distribution.id, distributionName: distribution.name, uid, user, home } }
}

export async function inspectLinuxDirectory<T extends LinuxWorkspace>(workspace: T, path: string, offset: number | null, bootstrap: string, signal?: AbortSignal) {
  const { user, home, ...page } = await inspectDirectory(host(workspace), workspace.uid, path, offset, bootstrap, signal)
  if (user !== workspace.user || home !== workspace.home)
    throw new Error('WSL_WORKSPACE_USER_CHANGED')
  return { workspace, ...page }
}

async function inspectDirectory(target: Host, uid: number, path: string, offset: number | null, bootstrap: string, signal?: AbortSignal) {
  if (path.includes('\0') || path.length > 4096 || (offset !== null && (!Number.isSafeInteger(offset) || offset < 0)))
    throw new Error('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE')
  const args = [offset === null ? 'directory' : 'browse', String(uid), path || '~', String(offset ?? 0)]
  const output = await runProbe(target, bootstrap, args, signal, 128 * 1024, 30_000)
  const parts = output.split('\0')
  if (parts.pop() !== '')
    throw new Error('WSL_RUNTIME_IDENTITY_INVALID')
  const [user, home, canonicalPath, ...entries] = parts
  if (!user || !home?.startsWith('/') || !canonicalPath?.startsWith('/') || entries.some(name => !name || name.includes('/') || name === '.' || name === '..'))
    throw new Error('WSL_RUNTIME_IDENTITY_INVALID')
  return { user, home, path: canonicalPath, directories: entries.slice(0, 100), nextOffset: offset !== null && entries.length > 100 ? offset + 100 : null }
}

interface RuntimeIdentity { uid: number, target: WorkspaceRuntimeTarget }

export function verifyRuntimeProbe(output: string, identity: RuntimeIdentity) {
  const [owner, hello, shutdown, end, ...extra] = output.split('\n')
  if (end !== '\0' || extra.length)
    throw new Error('WORKSPACE_PROTOCOL_INVALID')
  const checked = readIdentity(`${owner}\n`)
  if (checked.uid !== identity.uid || checked.target !== identity.target)
    throw new Error('WSL_RUNTIME_IDENTITY_INVALID')
  return verifyFileEngineProbe(hello, shutdown)
}

interface RuntimeArchive {
  release: WorkspaceRuntimeRelease
  bootstrap: string
  getArchive: () => Promise<string>
  validate?: () => void
  signal?: AbortSignal
}

export function prepareWslWorkspaceRuntime(options: RuntimeArchive & { identity: Awaited<ReturnType<typeof probeWslIdentity>> }) {
  return prepareRuntime({ distribution: options.identity.distribution }, options.identity, options)
}

async function prepareRuntime<T extends Host>(connection: T, identity: RuntimeIdentity, options: RuntimeArchive): Promise<Runtime<T>> {
  const release = workspaceRuntimeReleaseSchema.parse(options.release)
  const { bootstrap, signal } = options
  if (identity.target !== release.target)
    throw new Error('WSL_RUNTIME_TARGET_CHANGED')
  const check = () => checkInstalled(connection, identity, release, bootstrap, signal)
  try {
    return await check()
  }
  catch (error) {
    if (!canReplaceRuntime(error))
      throw error
    const archive = await options.getArchive()
    options.validate?.()
    await installRuntime(connection, identity, { bootstrap, release, archive, signal, validate: options.validate })
    return check()
  }
}

function canReplaceRuntime(error: unknown) {
  return error instanceof Error && (error.message === 'WORKSPACE_PROTOCOL_INVALID' || needsInstall(error as { code?: unknown, stdout?: string }))
}

async function checkInstalled<T extends Host>(connection: T, identity: RuntimeIdentity, release: WorkspaceRuntimeRelease, bootstrap: string, signal?: AbortSignal): Promise<Runtime<T>> {
  const output = await runProbe(connection, bootstrap, ['check', release.version, release.sha256, String(identity.uid)], signal, probeLimit)
  const extensions = verifyRuntimeProbe(output, identity)
  return { ...connection, uid: identity.uid, release, extensions }
}

async function installRuntime(connection: Host, identity: RuntimeIdentity, options: Omit<RuntimeArchive, 'getArchive'> & { archive: string }) {
  const { archive, bootstrap, release, signal } = options
  const info = await lstat(archive)
  const { size } = info
  if (!info.isFile() || !Number.isSafeInteger(size) || size <= 0)
    throw new Error('WSL_RUNTIME_ARCHIVE_INVALID')
  signal?.throwIfAborted()
  const call = command(connection, bootstrap, ['install', release.version, release.sha256, String(identity.uid), String(size)])
  const install = launchTransport(call, () => execute(call.binary, call.args, { env: call.env, windowsHide: true, timeout: 120_000, maxBuffer: probeLimit, signal }))
  const child = install.child
  try {
    const upload = pipeline(createReadStream(archive, { end: size - 1 }), child.stdin!, { signal, end: false })
    const activate = async () => {
      let output = ''
      for await (const chunk of child.stdout!.iterator({ destroyOnReturn: false })) {
        output += chunk
        if (!output.includes('\0'))
          continue
        verifyRuntimeProbe(output, identity)
        await upload
        options.validate?.()
        signal?.throwIfAborted()
        child.stdin!.end('activate\n')
        return
      }
      await install
      throw new Error('WORKSPACE_PROTOCOL_INVALID')
    }
    await Promise.all([install, upload, activate()])
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPIPE' && code !== 'ERR_STREAM_PREMATURE_CLOSE')
      child.kill()
    await install.catch((failure: { code?: number, killed?: boolean, stdout?: string, stderr?: string }) => {
      signal?.throwIfAborted()
      if ('askpass' in call)
        checkSshLoginFailure(call.askpass, failure)
      checkRuntimeAccess(failure)
      if (failure.killed && failure === error)
        throw new Error('WSL_RUNTIME_TIMEOUT', { cause: error })
    })
    options.validate?.()
    if (error instanceof Error && (error.message === 'WORKSPACE_PROTOCOL_INVALID' || error.message === 'WSL_RUNTIME_IDENTITY_INVALID'))
      throw error
    if ('ssh' in connection)
      throw new Error('SSH_INSTALL_FAILED')
    throw error
  }
}

interface ReleaseOptions {
  bootstrap: string
  directory: string
  developmentDirectory?: string
  version: string
  signal: AbortSignal
  settings?: RuntimeDownloadSettings
  validate?: () => void
  confirmInstall?: (target: WorkspaceRuntimeTarget, size: number, version: string) => Promise<void>
  inventory?: Awaited<ReturnType<typeof inspectLinuxInstallation>>
  mode?: 'inspect' | 'reuse' | 'recommended'
  localPackage?: { archive: string, checksumDirectory: string }
  get?: (url: string, init: { signal: AbortSignal, headers?: Record<string, string> }) => Promise<Response>
}

export async function prepareReleasedLinuxRuntime(options: ReleaseOptions & { workspace: LinuxWorkspace }): Promise<PreparedLinuxRuntime> {
  const { workspace, bootstrap, signal } = options
  if (!('alias' in workspace))
    return prepareReleasedWslRuntime({ ...options, workspace })
  const connection = { ssh: workspace }
  const identity = readIdentity(await runProbe(connection, bootstrap, ['identity'], signal))
  if (identity.uid !== workspace.uid)
    throw new Error('WSL_WORKSPACE_USER_CHANGED')
  return prepareRelease(connection, identity, options)
}

export async function prepareReleasedWslRuntime(options: ReleaseOptions & ({ distributionId: string, workspace?: never } | { workspace: WslWorkspace, distributionId?: never })): Promise<PreparedWslRuntime> {
  const { workspace, bootstrap, signal } = options
  const identity = workspace
    ? await readDistributionIdentity({ id: workspace.distributionId, name: workspace.distributionName }, bootstrap, signal)
    : await probeWslIdentity(options.distributionId, bootstrap, signal)
  if (workspace && identity.uid !== workspace.uid)
    throw new Error('WSL_WORKSPACE_USER_CHANGED')
  return prepareRelease({ distribution: identity.distribution }, identity, options)
}

async function prepareRelease<T extends Host>(connection: T, identity: RuntimeIdentity, options: ReleaseOptions & { workspace?: LinuxWorkspace }): Promise<Runtime<T>> {
  const { signal, bootstrap, version, localPackage } = options
  const { target, uid } = identity
  if (options.inventory && options.inventory.target !== target)
    throw new Error('WSL_RUNTIME_TARGET_CHANGED')
  let source = localPackage
    ? await importWorkspaceRuntimeArchive({ ...options, ...localPackage, target })
    : await developmentRuntime({ ...options, target })
  if (!source && options.mode !== 'recommended') {
    const installed = options.inventory ?? await inventory(connection, uid, version, bootstrap, signal, options.workspace)
    if (installed.target !== target)
      throw new Error('WSL_RUNTIME_TARGET_CHANGED')
    for (const release of installed.candidates) {
      try {
        return await checkInstalled(connection, identity, release, bootstrap, signal)
      }
      catch (error) {
        if (!canReplaceRuntime(error))
          throw error
      }
    }
    if (options.mode === 'inspect')
      throw new Error('WORKSPACE_RUNTIME_REPAIR_REQUIRED')
    if (installed.status === 'install')
      source = await cachedRuntime(options.directory, version, target)
  }
  source ??= await resolveWorkspaceRuntimeDownload({ ...options, target, developmentDirectory: undefined })
  return prepareRuntime(connection, identity, {
    bootstrap,
    signal,
    release: source.release,
    validate: options.validate,
    async getArchive() {
      if (options.mode === 'inspect')
        throw new Error('WORKSPACE_RUNTIME_REPAIR_REQUIRED')
      await options.confirmInstall?.(identity.target, source.size, source.release.version)
      signal.throwIfAborted()
      return source.getArchive()
    },
  })
}

export async function startWslFileService(runtime: PreparedWslRuntime, profileId: string, bootstrap: string, signal?: AbortSignal): Promise<ChildProcessWithoutNullStreams> {
  const owner = z.uuid().parse(profileId).toLowerCase()
  const release = workspaceRuntimeReleaseSchema.parse(runtime.release)
  const uid = z.number().int().min(0).max(0xFFFF_FFFF).parse(runtime.uid)
  const distribution = await resolveDistribution(runtime.distribution.id, signal)
  return spawnLinuxFileService({ distribution, release, uid }, owner, bootstrap, signal)
}

export async function resolveSshFileOwner(runtime: PreparedLinuxRuntime, profileId: string, owner: string, bootstrap: string, signal: AbortSignal) {
  if (!('ssh' in runtime))
    throw new Error('SSH_IDENTITY_CHANGED')
  const resolved = await runProbe(runtime, bootstrap, ['file-owner', runtime.release.version, runtime.release.sha256, String(runtime.uid), z.uuid().parse(profileId), z.uuid().parse(owner)], signal)
  if (resolved !== profileId && resolved !== owner)
    throw new Error('WORKSPACE_PROTOCOL_INVALID')
  return resolved
}

export function spawnLinuxFileService(runtime: PreparedLinuxRuntime, owner: string, bootstrap: string, signal?: AbortSignal, workspace?: LinuxWorkspace) {
  if (workspace)
    assertLinuxTarget(runtime, workspace)
  const identity = workspace ? [workspace.home, workspace.user] : []
  return spawnRuntime(runtime, bootstrap, ['files', runtime.release.version, runtime.release.sha256, String(runtime.uid), z.uuid().parse(owner), ...identity], signal)
}

function assertLinuxTarget(runtime: PreparedLinuxRuntime, workspace: LinuxWorkspace) {
  const matches = 'ssh' in runtime ? sameLinuxWorkspace(runtime.ssh, workspace) : 'distributionId' in workspace && workspace.distributionId === runtime.distribution.id
  if (!matches || workspace.uid !== runtime.uid)
    throw new Error('alias' in workspace ? 'SSH_IDENTITY_CHANGED' : 'WSL_WORKSPACE_USER_CHANGED')
}

export function linuxFileUpload(runtime: PreparedLinuxRuntime, workspace: LinuxWorkspace, ownerId: string, bootstrap: string, lifetime: AbortSignal) {
  assertLinuxTarget(runtime, workspace)
  const owner = z.uuid().parse(ownerId)
  const directory = posix.join(workspace.home, '.local/share/lexora/workspace-runtime/state', owner, 'files/publication')
  const args = ['stage', runtime.release.version, runtime.release.sha256, String(runtime.uid), owner, workspace.home, workspace.user]
  return createLinuxFileUpload(directory, lifetime, (id, size) => spawnRuntime(runtime, bootstrap, [...args, id, String(size)]))
}

export function spawnLinuxTerminal(workspace: LinuxWorkspace, release: WorkspaceRuntimeRelease, cwd: string, bootstrap: string) {
  const args = ['terminal', release.version, release.sha256, String(workspace.uid), workspace.home, workspace.user, cwd]
  return spawnRuntime(host(workspace), bootstrap, args)
}

export function spawnLinuxShellSupervisor(target: LinuxShellTarget, cwd: string, launch: string) {
  const { runtime, workspace, bootstrap } = target
  const { release, uid } = runtime
  assertLinuxTarget(runtime, workspace)
  const args = ['shell', release.version, release.sha256, String(uid), workspace.home, workspace.user, cwd, launch]
  return spawnRuntime(runtime, bootstrap, args)
}

export async function searchLinuxDirectory(runtime: PreparedLinuxRuntime, bootstrap: string, root: string, start: string, term: string, deep: boolean, signal?: AbortSignal, entryKind?: 'file' | 'directory') {
  const args = ['search', runtime.release.version, runtime.release.sha256, String(runtime.uid), root, start, deep ? '32' : '1', entryKind ?? 'all', ...(term ? [term] : [])]
  const stdout = await runProbe(runtime, bootstrap, args, signal, 512 * 1024, 20_000)
  return stdout.split('\0').filter(Boolean).map((entry) => {
    const directory = entry.endsWith('/')
    return { relativePath: entry.replace(/^\.\//, '').replace(/\/$/, ''), kind: directory ? 'directory' as const : 'file' as const }
  })
}

export function spawnLinuxMediaStream(target: ({ distributionId: string, uid: number } | { workspace: SshWorkspace }) & { version: string, sha256: string }, bootstrap: string) {
  const connection = 'workspace' in target ? host(target.workspace) : { distribution: { id: target.distributionId, name: '' } }
  const uid = 'workspace' in target ? target.workspace.uid : target.uid
  return spawnRuntime(connection, bootstrap, ['stream', target.version, target.sha256, String(uid)])
}

export interface LinuxFileReadVersion {
  identity: string
  size: number
  range?: { start: number, length: number }
}

export async function readLinuxFileBytes(runtime: PreparedLinuxRuntime, bootstrap: string, root: string, path: string, maxBytes: number, signal: AbortSignal | undefined, metadata: LinuxFileReadVersion) {
  signal?.throwIfAborted()
  const { size, identity } = metadata
  const { start, length } = metadata.range ?? { start: 0, length: size }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 64 * 1024 * 1024
    || !Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(start) || start < 0
    || !Number.isSafeInteger(length) || length < 0 || length > maxBytes || start > size - length) {
    throw new Error('BOUNDED_FILE_OUTPUT_LIMIT')
  }
  const fileId = identity.split(':', 2).join(':')
  if (!/^\d+:\d+$/.test(fileId))
    throw new Error('FILE_INVALID_REQUEST')
  const call = command(runtime, bootstrap, ['stream', runtime.release.version, runtime.release.sha256, String(runtime.uid)])
  const read = execute(call.binary, call.args, { env: call.env, windowsHide: true, timeout: 30_000, maxBuffer: Math.max(4096, length + 1), encoding: 'buffer', signal })
  const { stdin, stdout } = read.child
  stdin!.on('error', () => {})
  stdout!.once('data', (ready: Uint8Array) => {
    stdin!.end(ready.length === 1 && ready[0] === 1 ? Uint8Array.of(1) : undefined)
  })
  stdin!.write(`${JSON.stringify({ root, path, fileId, sizeBytes: size, start, length })}\n`)
  try {
    const result = await read
    signal?.throwIfAborted()
    if (result.stdout.length !== length + 1 || result.stdout[0] !== 1)
      throw new Error('BOUNDED_FILE_READ_FAILED')
    return result.stdout.subarray(1)
  }
  catch (error) {
    signal?.throwIfAborted()
    if ('ssh' in runtime)
      throw new Error('SSH_READ_FAILED')
    throw error
  }
}

export type LinuxFileSearch
  = | { kind: 'find', pattern: string, limit: number }
    | { kind: 'grep', pattern: string, glob?: string, literal?: boolean, ignoreCase?: boolean, context?: number, limit: number }

export async function searchLinuxFiles(runtime: PreparedLinuxRuntime, bootstrap: string, root: string, start: string, query: LinuxFileSearch, signal?: AbortSignal) {
  const args = [query.kind, runtime.release.version, runtime.release.sha256, String(runtime.uid), root, start, query.pattern]
  if (query.kind === 'grep')
    args.push(query.glob ?? '', query.literal ? '1' : '0', query.ignoreCase ? '1' : '0', String(z.number().int().min(0).max(100).parse(query.context ?? 0)))
  if (!Number.isSafeInteger(query.limit) || query.limit <= 0 || args.some(value => value.length > 4096 || value.includes('\0')))
    throw new Error('FILE_INVALID_REQUEST')
  const deadline = AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])])
  const child = spawnRuntime(runtime, bootstrap, args, deadline)
  const done = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  child.stdin.end()
  child.stderr.resume()
  child.stdout.setEncoding('utf8')
  const separator = query.kind === 'find' ? '\0' : '\n'
  const entries: string[] = []
  let pending = ''
  let size = 0
  let truncated = false
  child.stdout.on('data', (chunk: string) => {
    if (truncated)
      return
    pending += chunk
    const lines = pending.split(separator)
    pending = lines.pop()!
    for (const line of lines) {
      if (entries.length >= query.limit || size + line.length > 256 * 1024) {
        truncated = true
        break
      }
      entries.push(line.replace(/^\.\//, ''))
      size += line.length
    }
    if (truncated || pending.length > 256 * 1024) {
      truncated = true
      child.kill()
    }
  })
  const code = await done
  deadline.throwIfAborted()
  if (!truncated && code !== 0 && !(code === 1 && query.kind === 'grep'))
    throw new Error('FILE_SEARCH_FAILED')
  return { entries, truncated }
}

// Compatibility for verified runtimes without the resourceFiles extension.
export async function indexLinuxResources(runtime: PreparedLinuxRuntime, bootstrap: string, root: string, start: string, signal?: AbortSignal) {
  const args = ['resource-index', runtime.release.version, runtime.release.sha256, String(runtime.uid), root, start]
  const output = await runProbe(runtime, bootstrap, args, signal, 512 * 1024, 30_000)
  const entries = output.split('\0')
  if (entries.pop() !== '')
    throw new Error('WORKSPACE_PROTOCOL_INVALID')
  return { entries: entries.map(path => path.replace(/^\.\//, '')), truncated: entries.length > 5000 || output.length > 256 * 1024 }
}

export async function statLinuxResources(workspace: LinuxWorkspace, bootstrap: string, root: string, paths: string[], signal?: AbortSignal) {
  const args = ['resource-metadata', String(workspace.uid), workspace.user, workspace.home, root, ...paths]
  const output = await runProbe(host(workspace), bootstrap, args, signal, 32 * 1024, 30_000)
  const lines = output.split('\n')
  if (lines.pop() !== '' || lines.length !== paths.length)
    throw new Error('WORKSPACE_PROTOCOL_INVALID')
  return lines.map((line) => {
    if (line === 'missing' || line === 'unreadable')
      return line
    const match = /^(\d+) (\d+:\d+:[^\n]+)$/.exec(line)
    if (!match || !Number.isSafeInteger(Number(match[1])))
      throw new Error('WORKSPACE_PROTOCOL_INVALID')
    return { size: Number(match[1]), identity: match[2]! }
  })
}

export async function statLinuxPath(workspace: LinuxWorkspace, path: string, bootstrap: string, signal?: AbortSignal) {
  const out = await runProbe(host(workspace), bootstrap, ['metadata', String(workspace.uid), path], signal)
  const match = /^(directory|file) (\d+) (\d+:\d+:[^\n]+)\n$/.exec(out)
  if (!match || !Number.isSafeInteger(Number(match[2])))
    throw new Error('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE')
  return { kind: match[1] === 'directory' ? 'directory' as const : 'file' as const, size: Number(match[2]), identity: match[3]! }
}
