export const workspaceRuntimeChecksumDirectory = '.output/artifacts/workspace-runtime'
export const workspaceRuntimeTargets = ['linux-x64', 'linux-arm64'] as const
export type WorkspaceRuntimeTarget = typeof workspaceRuntimeTargets[number]

export function workspaceRuntimeArtifactName(version: string, target: WorkspaceRuntimeTarget): string {
  return `lexora-workspace-runtime-${version}-${target}.tar.gz`
}

export interface WslDistribution {
  id: string
  name: string
}

export type WslPreparationError = 'release' | 'download' | 'distribution' | 'timeout' | 'storage' | 'hostStorage' | 'execution' | 'localPackage' | 'verification'

export type WslPreparationResult
  = | { status: 'ready', version: string, target: WorkspaceRuntimeTarget }
    | { status: 'failed', reason: WslPreparationError }
