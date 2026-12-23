export const workspaceRuntimeChecksumDirectory = '.output/artifacts/workspace-runtime'
export const workspaceRuntimeTargets = ['linux-x64', 'linux-arm64'] as const
export type WorkspaceRuntimeTarget = typeof workspaceRuntimeTargets[number]

export function workspaceRuntimeArtifactName(version: string, target: WorkspaceRuntimeTarget): string {
  return `lexora-workspace-runtime-${version}-${target}.tar.gz`
}

export interface WslDistribution {
  id: string
  name: string
  prepared?: { version: string, target: WorkspaceRuntimeTarget }
}

export interface WorkspaceRuntimeCacheEntry {
  target: WorkspaceRuntimeTarget
  status: 'missing' | 'verified' | 'invalid' | 'unavailable'
  verification: 'bundled' | 'release' | null
  bytes: number
  archiveDigest?: string
}

export interface CachedRuntimeArchive {
  compatible?: boolean
  version: string
  target: WorkspaceRuntimeTarget
  archiveDigest: string
  bytes: number
}

export interface WorkspaceRuntimeCache {
  version: string
  entries: WorkspaceRuntimeCacheEntry[]
  previous?: CachedRuntimeArchive[]
}

export type WorkspaceRuntimeCacheAction
  = | { type: 'download' | 'import', target: WorkspaceRuntimeTarget }
    | { type: 'clear', target: WorkspaceRuntimeTarget, archiveDigest: string, version?: string }

export type WorkspaceRuntimeCacheResult
  = | { status: 'done' | 'canceled' }
    | { status: 'failed', reason: 'download' | 'release' | 'localPackage' | 'verification' | 'hostStorage' | 'cache' }

export type WslPreparationError = 'release' | 'download' | 'distribution' | 'timeout' | 'storage' | 'hostStorage' | 'execution' | 'localPackage' | 'verification'

export type WslPreparationResult
  = | { status: 'ready', version: string, target: WorkspaceRuntimeTarget }
    | { status: 'failed', reason: WslPreparationError }
