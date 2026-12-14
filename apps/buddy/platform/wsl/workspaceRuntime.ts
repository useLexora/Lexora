import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { DownloadSettings } from '../../shared/network/downloadSettings.ts'
import type { WorkspaceRuntimeRelease, WslDirectoryPage, WslWorkspace } from '../../shared/spaces/wslWorkspace.ts'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { win32 } from 'node:path'
import process from 'node:process'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import { workspaceRuntimeTargets } from '../../shared/releases/workspaceRuntime.ts'
import { workspaceRuntimeReleaseSchema } from '../../shared/spaces/wslWorkspace.ts'

import { importWorkspaceRuntimeArchive, resolveWorkspaceRuntimeDownload } from './workspaceRuntimeDownload.ts'

const execute = promisify(execFile)

function windowsEnvironment(): NodeJS.ProcessEnv {
  const { SystemRoot, SystemDrive, USERPROFILE, LOCALAPPDATA, TEMP, TMP } = process.env
  return { SystemRoot, SystemDrive, USERPROFILE, LOCALAPPDATA, TEMP, TMP, WSL_UTF8: '1' }
}
const registrationSchema = z.object({ id: z.uuid(), name: z.string().min(1).max(256) })
const targetSchema = z.enum(workspaceRuntimeTargets)
type Distribution = z.infer<typeof registrationSchema>
export interface PreparedWslRuntime {
  distribution: Distribution
  uid: number
  release: WorkspaceRuntimeRelease
}

const readRegistrations = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$key = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss'
$distros = @(if (Test-Path -LiteralPath $key) {
  Get-ChildItem -LiteralPath $key | ForEach-Object {
    $id = [Guid]::Empty
    if ($_.GetValue('Version') -eq 2 -and [Guid]::TryParse($_.PSChildName, [ref]$id)) {
      @{ id = $id.ToString(); name = $_.GetValue('DistributionName') }
    }
  }
})
$defaultId = if (Test-Path -LiteralPath $key) { (Get-Item -LiteralPath $key).GetValue('DefaultDistribution') }
$ordered = @($distros | Sort-Object @{Expression={ if ('{' + $_.id + '}' -eq $defaultId) { 0 } else { 1 } }}, @{Expression={$_.name}})
ConvertTo-Json -InputObject $ordered -Compress
`

function systemBinary(name: string) {
  if (process.platform !== 'win32' || !process.env.SystemRoot || !win32.isAbsolute(process.env.SystemRoot))
    throw new Error('WSL_REQUIRES_WINDOWS')
  return win32.join(process.env.SystemRoot, 'System32', name)
}

export async function listWslDistributions(signal?: AbortSignal): Promise<Distribution[]> {
  const { stdout } = await execute(systemBinary('WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', readRegistrations], { env: windowsEnvironment(), windowsHide: true, timeout: 10_000, maxBuffer: 256 * 1024, signal })
  return registrationSchema.array().parse(JSON.parse(stdout)).filter(({ name }) => !/^docker-desktop(?:-data)?$/i.test(name))
}

async function resolveDistribution(id: string, signal?: AbortSignal) {
  const registrationId = z.uuid().parse(id).toLowerCase()
  const distribution = (await listWslDistributions(signal)).find(item => item.id === registrationId)
  if (!distribution)
    throw new Error('WSL_DISTRIBUTION_UNAVAILABLE')
  return distribution
}

function wslArguments(distribution: Distribution, bootstrap: string, args: string[]) {
  return ['--distribution-id', `{${distribution.id}}`, '--cd', '/', '--exec', '/bin/sh', '-c', bootstrap, 'lexora-workspace-runtime', ...args]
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

async function runWslProbe(distribution: Distribution, bootstrap: string, args: string[], signal?: AbortSignal) {
  try {
    const { stdout } = await execute(systemBinary('wsl.exe'), wslArguments(distribution, bootstrap, args), { env: windowsEnvironment(), windowsHide: true, timeout: 120_000, maxBuffer: 4096, signal })
    return stdout
  }
  catch (error) {
    signal?.throwIfAborted()
    checkRuntimeAccess(error as { code?: unknown, stdout?: string })
    if (error instanceof Error && 'killed' in error && error.killed)
      throw new Error('WSL_RUNTIME_TIMEOUT', { cause: error })
    throw error
  }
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
  const stdout = await runWslProbe(distribution, bootstrap, ['identity'], signal)
  return { distribution, ...readIdentity(stdout) }
}

export async function inspectWslDirectory(distribution: Distribution, uid: number, path: string, offset: number | null, bootstrap: string, signal?: AbortSignal): Promise<WslDirectoryPage> {
  if (path.includes('\0') || path.length > 4096 || (offset !== null && (!Number.isSafeInteger(offset) || offset < 0)))
    throw new Error('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE')
  try {
    const args = [offset === null ? 'directory' : 'browse', String(uid), path || '~', String(offset ?? 0)]
    const { stdout } = await execute(systemBinary('wsl.exe'), wslArguments(distribution, bootstrap, args), { env: windowsEnvironment(), windowsHide: true, timeout: 30_000, maxBuffer: 128 * 1024, signal })
    const parts = stdout.split('\0')
    if (parts.pop() !== '')
      throw new Error('WSL_RUNTIME_IDENTITY_INVALID')
    const [user, home, canonicalPath, ...entries] = parts
    if (!user || !home?.startsWith('/') || !canonicalPath?.startsWith('/'))
      throw new Error('WSL_RUNTIME_IDENTITY_INVALID')
    const workspace: WslWorkspace = { distributionId: distribution.id, distributionName: distribution.name, uid, user, home }
    return { workspace, path: canonicalPath, directories: entries.slice(0, 100), nextOffset: offset !== null && entries.length > 100 ? offset + 100 : null }
  }
  catch (error) {
    checkRuntimeAccess(error as { code?: unknown, stdout?: string })
    throw error
  }
}

export async function prepareWslWorkspaceRuntime(options: {
  identity: Awaited<ReturnType<typeof probeWslIdentity>>
  release: WorkspaceRuntimeRelease
  bootstrap: string
  getArchive: () => Promise<string>
  signal?: AbortSignal
}): Promise<PreparedWslRuntime> {
  const release = workspaceRuntimeReleaseSchema.parse(options.release)
  const { bootstrap, signal } = options
  const { distribution, uid, target } = options.identity
  if (target !== release.target)
    throw new Error('WSL_RUNTIME_TARGET_CHANGED')
  const wsl = systemBinary('wsl.exe')
  const args = (action: string) => [action, release.version, release.sha256, String(uid)]
  const check = async () => {
    const stdout = await runWslProbe(distribution, bootstrap, args('check'), signal)
    const checked = readIdentity(stdout)
    if (checked.uid !== uid || checked.target !== target)
      throw new Error('WSL_RUNTIME_IDENTITY_INVALID')
    return { distribution, uid, release }
  }
  try {
    return await check()
  }
  catch (error) {
    const result = error as { code?: unknown, stdout?: string }
    const repairable = (result.code === 3 && result.stdout?.trim() === 'WORKSPACE_RUNTIME_MISSING')
      || (result.code === 4 && result.stdout?.trim() === 'WORKSPACE_RUNTIME_DAMAGED')
    if (!repairable)
      throw error
  }

  const archive = await options.getArchive()
  signal?.throwIfAborted()
  const install = execute(wsl, wslArguments(distribution, bootstrap, args('install')), { env: windowsEnvironment(), windowsHide: true, timeout: 120_000, maxBuffer: 8192, signal })
  const child = install.child
  const hash = createHash('sha256')
  const checksum = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk)
      callback(null, chunk)
    },
    flush(callback) {
      callback(hash.digest('hex') === release.sha256 ? null : new Error('WSL_RUNTIME_ARCHIVE_INVALID'))
    },
  })
  try {
    await Promise.all([install, pipeline(createReadStream(archive), checksum, child.stdin!, { signal })])
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPIPE' && code !== 'ERR_STREAM_PREMATURE_CLOSE')
      child.kill()
    await install.catch((failure: { code?: number, killed?: boolean, stdout?: string }) => {
      signal?.throwIfAborted()
      checkRuntimeAccess(failure)
      if (failure.killed && failure === error)
        throw new Error('WSL_RUNTIME_TIMEOUT', { cause: error })
    })
    throw error
  }
  return check()
}

export async function prepareReleasedWslRuntime(options: ({ distributionId: string, workspace?: never } | { workspace: WslWorkspace, distributionId?: never }) & {
  bootstrap: string
  directory: string
  version: string
  signal: AbortSignal
  settings?: DownloadSettings
  localPackage?: { archive: string, checksumDirectory: string }
  get?: (url: string, init: { signal: AbortSignal, headers?: Record<string, string> }) => Promise<Response>
}): Promise<PreparedWslRuntime> {
  const { workspace, bootstrap, signal } = options
  const identity = workspace
    ? await readDistributionIdentity({ id: workspace.distributionId, name: workspace.distributionName }, bootstrap, signal)
    : await probeWslIdentity(options.distributionId, bootstrap, signal)
  if (workspace && identity.uid !== workspace.uid)
    throw new Error('WSL_WORKSPACE_USER_CHANGED')
  const source = options.localPackage
    ? await importWorkspaceRuntimeArchive({ ...options, ...options.localPackage, target: identity.target })
    : await resolveWorkspaceRuntimeDownload({ ...options, target: identity.target })
  return prepareWslWorkspaceRuntime({ identity, bootstrap, signal, ...source })
}

export async function startWslFileService(runtime: PreparedWslRuntime, profileId: string, bootstrap: string, signal?: AbortSignal): Promise<ChildProcessWithoutNullStreams> {
  const owner = z.uuid().parse(profileId).toLowerCase()
  const release = workspaceRuntimeReleaseSchema.parse(runtime.release)
  const uid = z.number().int().min(0).max(0xFFFF_FFFF).parse(runtime.uid)
  const distribution = await resolveDistribution(runtime.distribution.id, signal)
  return spawnWslFileService({ distribution, release, uid }, owner, bootstrap, signal)
}

export function spawnWslFileService(runtime: PreparedWslRuntime, profileId: string, bootstrap: string, signal?: AbortSignal) {
  return spawn(systemBinary('wsl.exe'), wslArguments(runtime.distribution, bootstrap, ['files', runtime.release.version, runtime.release.sha256, String(runtime.uid), profileId]), { env: windowsEnvironment(), stdio: 'pipe', windowsHide: true, signal })
}

export interface WslShellTarget {
  runtime: PreparedWslRuntime
  workspace: WslWorkspace
  bootstrap: string
}

export function spawnWslTerminal(workspace: WslWorkspace, release: WorkspaceRuntimeRelease, cwd: string, bootstrap: string) {
  const distribution = { id: workspace.distributionId, name: workspace.distributionName }
  const args = ['terminal', release.version, release.sha256, String(workspace.uid), workspace.home, workspace.user, cwd]
  return spawn(systemBinary('wsl.exe'), wslArguments(distribution, bootstrap, args), { env: windowsEnvironment(), stdio: 'pipe', windowsHide: true })
}

export function spawnWslShellSupervisor(target: WslShellTarget, cwd: string, launch: string) {
  const { runtime, workspace, bootstrap } = target
  const { distribution, release, uid } = runtime
  if (workspace.distributionId !== distribution.id || workspace.uid !== uid)
    throw new Error('WSL_WORKSPACE_USER_CHANGED')
  const args = ['shell', release.version, release.sha256, String(uid), workspace.home, workspace.user, cwd, launch]
  return spawn(systemBinary('wsl.exe'), wslArguments(distribution, bootstrap, args), { env: windowsEnvironment(), stdio: 'pipe', windowsHide: true })
}

export async function searchWslDirectory(runtime: PreparedWslRuntime, bootstrap: string, root: string, start: string, term: string, deep: boolean) {
  const args = ['search', runtime.release.version, runtime.release.sha256, String(runtime.uid), root, start, deep ? '32' : '1', ...(term ? [term] : [])]
  const { stdout } = await execute(systemBinary('wsl.exe'), wslArguments(runtime.distribution, bootstrap, args), { env: windowsEnvironment(), windowsHide: true, timeout: 20_000, maxBuffer: 512 * 1024 })
  return stdout.split('\0').filter(Boolean).map((entry) => {
    const directory = entry.endsWith('/')
    return { relativePath: entry.slice(2, directory ? -1 : undefined), kind: directory ? 'directory' as const : 'file' as const }
  })
}

export function spawnWslMediaStream(target: { distributionId: string, uid: number, version: string, sha256: string }, bootstrap: string) {
  return spawn(systemBinary('wsl.exe'), wslArguments({ id: target.distributionId, name: '' }, bootstrap, ['stream', target.version, target.sha256, String(target.uid)]), { env: windowsEnvironment(), stdio: 'pipe', windowsHide: true })
}

export async function readWslFileBytes(runtime: PreparedWslRuntime, bootstrap: string, root: string, path: string, maxBytes: number, signal?: AbortSignal) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 64 * 1024 * 1024)
    throw new Error('BOUNDED_FILE_OUTPUT_LIMIT')
  const args = wslArguments(runtime.distribution, bootstrap, ['read', runtime.release.version, runtime.release.sha256, String(runtime.uid)])
  const read = execute(systemBinary('wsl.exe'), args, { env: windowsEnvironment(), windowsHide: true, timeout: 30_000, maxBuffer: Math.max(4096, maxBytes + 1), encoding: 'buffer', signal })
  read.child.stdin!.on('error', () => {})
  read.child.stdin!.end(JSON.stringify({ root, path, maxBytes }))
  const { stdout } = await read
  return stdout
}

export async function statWslPath(workspace: WslWorkspace, path: string, bootstrap: string) {
  const out = await runWslProbe({ id: workspace.distributionId, name: workspace.distributionName }, bootstrap, ['metadata', String(workspace.uid), path])
  const match = /^(directory|file) (\d+) (\d+:\d+:[^\n]+)\n$/.exec(out)
  if (!match || !Number.isSafeInteger(Number(match[2])))
    throw new Error('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE')
  return { kind: match[1] === 'directory' ? 'directory' as const : 'file' as const, size: Number(match[2]), identity: match[3]! }
}
