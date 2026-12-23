import type { WorkspaceRuntimeTarget } from '../../shared/releases/workspaceRuntime.ts'
import { z } from 'zod'
import { REPOSITORY_URL } from '../../shared/releases/repository.ts'
import { compareReleaseVersions, releaseVersionSchema } from '../../shared/releases/version.ts'
import { workspaceRuntimeArtifactName, workspaceRuntimeTargets } from '../../shared/releases/workspaceRuntime.ts'
import history from '../../workspace-runtime.json' with { type: 'json' }

const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const runtimeAsset = z.object({
  sha256: digest,
  manifestSha256: digest,
  size: z.number().int().positive().max(1_000_000_000),
}).strict()

declare const __LEXORA_WORKSPACE_RUNTIME__: unknown
const releases = typeof __LEXORA_WORKSPACE_RUNTIME__ === 'undefined' ? history : [__LEXORA_WORKSPACE_RUNTIME__, ...history]
const catalog = z.array(z.object({
  version: releaseVersionSchema,
  assets: z.record(z.enum(workspaceRuntimeTargets), runtimeAsset),
}).strict()).parse(releases).sort((a, b) => compareReleaseVersions(b.version, a.version))

export function publishedRuntime(version: string, target: WorkspaceRuntimeTarget) {
  const pin = catalog.find(item => item.version === version)?.assets[target]
  if (!pin)
    return
  const name = workspaceRuntimeArtifactName(version, target)
  return { version, name, sha256: pin.sha256, size: pin.size, url: `${REPOSITORY_URL}/releases/download/v${version}/${name}` }
}

export function compatibleReleases(recommended: string, target: WorkspaceRuntimeTarget) {
  return catalog.filter(item => compareReleaseVersions(item.version, recommended) < 0)
    .map(({ version, assets }) => ({ version, target, sha256: assets[target].sha256 }))
}

export function runtimeManifest(version: string, sha256: string) {
  const entry = catalog.find(item => item.version === version)
  return entry && Object.values(entry.assets).find(asset => asset.sha256 === sha256)?.manifestSha256
}
