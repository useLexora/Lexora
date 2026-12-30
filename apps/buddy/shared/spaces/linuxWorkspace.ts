import type { WorkspaceRuntimeTarget, WslPreparationError } from '../releases/workspaceRuntime.ts'
import type { RuntimeRequestContract } from '../runtime/apiContract.ts'
import type { ManualSshHost, SshManagementError } from './sshPassword.ts'
import { z } from 'zod'
import { releaseVersionSchema } from '../releases/version.ts'
import { workspaceRuntimeTargets } from '../releases/workspaceRuntime.ts'
import { manualAliasSchema, manualSshSchema, sshKeySchema, sshNameSchema } from './sshPassword.ts'

export const workspaceRuntimeReleaseSchema = z.object({
  target: z.enum(workspaceRuntimeTargets),
  version: releaseVersionSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).toLowerCase(),
}).strict()
export type WorkspaceRuntimeRelease = z.infer<typeof workspaceRuntimeReleaseSchema>

const linuxUserSchema = z.object({
  uid: z.number().int().min(0).max(0xFFFF_FFFF),
  user: z.string().min(1).max(256),
  home: z.string().startsWith('/').max(4096),
}).strict()
export const wslWorkspaceSchema = linuxUserSchema.extend({
  distributionId: z.uuid(),
  distributionName: z.string().min(1).max(256),
})
export type WslWorkspace = z.infer<typeof wslWorkspaceSchema>

export const openSshAliasSchema = z.string().max(255).regex(/^\w[\w.-]*$/)
export const sshAliasSchema = z.union([openSshAliasSchema, manualAliasSchema])
export const sshHostBindingSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const sshWorkspaceSchema = linuxUserSchema.extend({
  alias: sshAliasSchema,
  name: sshNameSchema.optional(),
  identity: z.string().regex(/^[a-f0-9]{64}$/),
})

export type SshWorkspace = z.infer<typeof sshWorkspaceSchema>
export type LinuxWorkspace = WslWorkspace | SshWorkspace

export const sshHostChangeSchema = z.object({
  alias: sshAliasSchema,
  action: z.enum(['enable', 'disable', 'remove']),
}).strict()
export type SshHostChange = z.infer<typeof sshHostChangeSchema>
export const checkRegisteredWorkspaceRpc = {
  method: 'desktopWorkspace.checkRegistered',
  input: z.object({ expected: z.union([sshWorkspaceSchema, wslWorkspaceSchema]), path: z.string().startsWith('/').max(4096) }).strict(),
  response: z.boolean(),
} as const satisfies RuntimeRequestContract

export const updateSshHostRpc = {
  method: 'desktopSsh.updateHost',
  input: z.discriminatedUnion('action', [
    z.object({ action: z.literal('import'), workspace: sshWorkspaceSchema.extend({ alias: openSshAliasSchema }), target: z.enum(workspaceRuntimeTargets).optional() }).strict(),
    z.object({ action: z.literal('manual'), workspace: sshWorkspaceSchema.extend({ alias: manualAliasSchema }), target: z.enum(workspaceRuntimeTargets), host: manualSshSchema, key: sshKeySchema }).strict(),
    z.object({ action: z.literal('rename'), alias: manualAliasSchema, name: sshNameSchema }).strict(),
    z.object({ action: z.literal('disconnect'), alias: manualAliasSchema }).strict(),
    sshHostChangeSchema,
  ]),
  response: z.null(),
} as const satisfies RuntimeRequestContract
export type SshHostUpdate = z.infer<typeof updateSshHostRpc.input>

export interface SshHostOption {
  alias: string
  address?: string
  configModifiedAt?: number
}

export interface SshHost extends SshHostOption {
  binding: string
  enabled: boolean
  available: boolean
  target?: WorkspaceRuntimeTarget
  name?: string
  manual?: ManualSshHost
  passwordSaved?: boolean
  fingerprint?: string
}

export type SshImportSource = string | (ManualSshHost & { remember: boolean })
export type SshImportDecision = 'install' | 'cancel' | { action: 'trust', password: string }

export type SshImportProgress
  = | { stage: 'confirm', user: string, version: string, target: WorkspaceRuntimeTarget, size: number, location: string }
    | { stage: 'trust', type: string, fingerprint: string }
    | { stage: 'checking' | 'verifying' | 'saving' | 'connecting' }

export type SshImportResult
  = | { status: 'added', alias: string }
    | { status: 'canceled' }
    | { status: 'failed', reason: SshConnectionError | SshManagementError }

export interface LinuxDirectoryPage<T extends LinuxWorkspace = LinuxWorkspace> {
  workspace: T
  path: string
  directories: string[]
  nextOffset: number | null
}

export type WslConnectionError = WslPreparationError | 'identity' | 'replaced' | 'directory'
export type SshConnectionError = Exclude<WslConnectionError, 'distribution'> | 'disabled' | 'connection' | 'unsupported' | 'passwordRequired' | 'hostKey' | 'authentication' | 'vault'
export type LinuxConnectionError = WslConnectionError | SshConnectionError
export type WslDirectoryPage = LinuxDirectoryPage<WslWorkspace>
export type WslBrowseResult = { status: 'ready', page: WslDirectoryPage } | { status: 'failed', reason: WslConnectionError }
export type SshBrowseResult = { status: 'ready', page: LinuxDirectoryPage<SshWorkspace> } | { status: 'failed', reason: SshConnectionError }

export function parseWslNetworkPath(path: string): { name: string, path: string } | null {
  const parts = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i.exec(path)
  return parts ? { name: parts[1]!, path: `/${(parts[2] ?? '').split('\\').filter(Boolean).join('/')}` } : null
}

export function linuxChildPath(parent: string, name: string): string {
  return parent === '/' ? `/${name}` : `${parent}/${name}`
}

export function linuxParentPath(path: string): string {
  return path.slice(0, path.lastIndexOf('/')) || '/'
}

export function linuxWorkspaceOf(space?: { wsl?: WslWorkspace, ssh?: SshWorkspace } | null): LinuxWorkspace | undefined {
  if (space?.ssh && space.wsl)
    throw new Error('AMBIGUOUS_WORKSPACE')
  return space?.ssh ?? space?.wsl
}

export function linuxWorkspaceKey(workspace: LinuxWorkspace): string {
  const target = 'alias' in workspace ? ['ssh', workspace.alias, workspace.identity] : ['wsl', workspace.distributionId]
  return JSON.stringify([...target, workspace.uid, workspace.user, workspace.home])
}

export function sameLinuxWorkspace(left?: LinuxWorkspace, right?: LinuxWorkspace): boolean {
  return left && right ? linuxWorkspaceKey(left) === linuxWorkspaceKey(right) : left === right
}
