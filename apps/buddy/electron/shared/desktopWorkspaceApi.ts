import type { WorkspaceRuntimeCache, WorkspaceRuntimeCacheAction, WorkspaceRuntimeCacheResult, WslDistribution, WslPreparationResult } from '../../shared/releases/workspaceRuntime'
import type { SshBrowseResult, SshConnectionError, SshHost, SshHostChange, SshHostOption, SshImportDecision, SshImportProgress, SshImportResult, SshImportSource, SshWorkspace, WslBrowseResult, WslConnectionError, WslWorkspace } from '../../shared/spaces/linuxWorkspace'
import type { SshManagementError, SshPasswordChange, SshProtection } from '../../shared/spaces/sshPassword'
import type { RuntimeAccessRequest, RuntimeAccessResult } from '../../shared/spaces/workspaceRuntimeAccess'

export interface DesktopSshApi {
  listHosts: () => Promise<SshHost[]>
  candidates: () => Promise<SshHostOption[]>
  importHost: (source: SshImportSource, id: string, progress: (state: SshImportProgress) => void) => Promise<SshImportResult>
  decideImport: (id: string, decision: SshImportDecision) => Promise<void>
  passwordConfigured: () => Promise<boolean>
  passwordChange: (change: SshPasswordChange) => Promise<SshManagementError | SshConnectionError | null>
  updateHost: (change: SshHostChange, protection?: SshProtection) => Promise<SshManagementError | null>
  test: (alias: string, password?: string) => Promise<SshConnectionError | null>
  browse: (input: { alias: string, binding?: string, path?: string, offset?: number, expected?: SshWorkspace }) => Promise<SshBrowseResult>
  checkBinding: (input: { expected: SshWorkspace, path: string }) => Promise<SshConnectionError | null>
  confirmFolders: (input: { workspace: SshWorkspace, roots: string[] }) => Promise<boolean>
}

export interface DesktopWorkspaceRuntimeApi {
  inspect: () => Promise<WorkspaceRuntimeCache>
  access: (input: RuntimeAccessRequest) => Promise<RuntimeAccessResult>
  manage: (action: WorkspaceRuntimeCacheAction, progress?: (percent: number) => void) => Promise<WorkspaceRuntimeCacheResult>
}

export interface DesktopWslApi {
  supported: boolean
  confirmFolders: (input: { workspace: WslWorkspace, roots: string[] }) => Promise<boolean>
  checkBinding: (input: { expected: WslWorkspace, path: string }) => Promise<WslConnectionError | null>
  browse: (input: { distributionId: string, path?: string, offset?: number, expected?: WslWorkspace }) => Promise<WslBrowseResult>
  listDistributions: () => Promise<WslDistribution[]>
  prepare: (distributionId: string) => Promise<WslPreparationResult>
  installLocal: (distributionId: string) => Promise<WslPreparationResult | { status: 'canceled' }>
}
