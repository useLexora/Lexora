import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { CodemodeMode } from '../../../../shared/runtime/runtimePreferences'
import type { BuddyCapability } from './BuddyCapability'
import { createCodemodeExtension, createCodemodeSection } from '@earendil-works/pi-coding-agent'

export const CODEMODE_EXTENSION = 'lexora-codemode'
export const CODEMODE_TOOL_NAME = 'codemode'

export function resolveCodemodeCatalog(pi: ExtensionAPI, active: ReadonlySet<string>, mode: CodemodeMode) {
  if (mode === 'off' || !active.has(CODEMODE_TOOL_NAME))
    return { declared: active, section: null }

  const tools = pi.getAllTools()
  const catalog = createCodemodeSection(tools, pi.getPendingNamespaces(), active, mode, pi.getSettings().codemode?.inlineBudget ?? 0)
  const declared = mode === 'only'
    ? new Set(tools.filter(tool => tool.exposure === 'model-only' && active.has(tool.name)).map(tool => tool.name))
    : active
  return { declared, section: catalog ? `<codemode>\n${catalog}\n</codemode>` : null }
}

export class CodemodeCleanupIncompleteError extends Error {
  constructor() {
    super('CodeMode cleanup is incomplete; the session cannot continue safely')
    this.name = 'CodemodeCleanupIncompleteError'
  }
}

type CodemodeRuntimeOptions = NonNullable<Parameters<typeof createCodemodeExtension>[0]>['runtime']

export function createCodemodeCapability(
  getMode: () => CodemodeMode,
  runtime?: CodemodeRuntimeOptions,
): BuddyCapability & { assertReady: () => void } {
  let poisoned = false
  let pending = 0
  const assertReady = () => {
    if (poisoned)
      throw new CodemodeCleanupIncompleteError()
  }
  const extension = createCodemodeExtension({
    get mode() { return getMode() === 'only' ? 'only' : 'on' },
    models: false,
    runtime: {
      computeTimeoutMs: 30_000,
      maxPendingToolCalls: 16,
      maxQueuedToolCalls: 128,
      ...runtime,
      onCleanupIncomplete(cleanup) {
        poisoned = true
        pending++
        void cleanup.then(() => {
          pending--
        })
        runtime?.onCleanupIncomplete?.(cleanup)
      },
    },
  })
  return {
    assertReady,
    dispose() {
      if (pending > 0)
        throw new CodemodeCleanupIncompleteError()
    },
    extension: {
      name: CODEMODE_EXTENSION,
      factory(pi) {
        pi.on('tool_call', () => poisoned ? { block: true, reason: new CodemodeCleanupIncompleteError().message } : undefined)
        return extension(pi)
      },
    },
    classify: event => event.toolName === CODEMODE_TOOL_NAME ? { access: 'read', paths: [] } : null,
    disclosure: [{
      source: { kind: 'builtin', id: 'codemode', title: 'Tool orchestration' },
      exposure: 'direct',
      keywords: 'JavaScript parallel batch filter tools',
      tools: [{ name: CODEMODE_TOOL_NAME }],
      available: () => getMode() !== 'off',
    }],
  }
}
