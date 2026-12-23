import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import metadata from './buddy.version.json' with { type: 'json' }
import { runtimeAsset } from './platform/linuxWorkspace/workspaceRuntimeCatalog.ts'
import { workspaceRuntimeTargets } from './shared/releases/workspaceRuntime.ts'
import history from './workspace-runtime.json' with { type: 'json' }

export function workspaceRuntimeBuild(raw: string | undefined) {
  if (!raw)
    return { __LEXORA_WORKSPACE_RUNTIME__: 'undefined' }
  const version = metadata.workspaceRuntimeVersion
  const pin = runtimeAsset.extend({ version: z.literal(version), target: z.enum(workspaceRuntimeTargets) })
  const entries = z.array(pin).length(workspaceRuntimeTargets.length).parse(JSON.parse(raw))
  const assets = Object.fromEntries(entries.map(({ target, version: _version, ...asset }) => [target, asset]))
  const recorded = history.find(item => item.version === version)
  if (workspaceRuntimeTargets.some(target => !assets[target]) || (recorded && !isDeepStrictEqual(recorded.assets, assets)))
    throw new Error(`Invalid workspace runtime inputs for ${version}`)
  return { __LEXORA_WORKSPACE_RUNTIME__: recorded ? 'undefined' : JSON.stringify({ version, assets }) }
}
