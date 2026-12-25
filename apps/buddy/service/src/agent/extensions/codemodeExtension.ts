import type { CodemodeMode } from '../../../../shared/runtime/runtimePreferences'
import type { CodemodeJsonSchema } from '../codemode/types'
import type { ExtensionAPI } from '../contracts/session'
import type { BuddyCapability } from './BuddyCapability'
import { Type } from 'typebox'
import { describeToolOutput, toCodemodeIdentifier } from '../codemode/declarations'
import { CODEMODE_DESCRIPTION, codemodeSection } from '../codemode/discovery'
import { CODEMODE_SOURCE_GRAMMAR } from '../codemode/source'
import { codemodeCatalog } from './codemodeCatalog'

export const CODEMODE_EXTENSION = 'lexora-codemode'
export const CODEMODE_TOOL_NAME = 'codemode'

export function resolveCodemodeCatalog(pi: ExtensionAPI, active: ReadonlySet<string>, mode: CodemodeMode) {
  if (mode === 'off' || !active.has(CODEMODE_TOOL_NAME))
    return { declared: active, section: null, catalog: undefined }

  const tools = pi.getAllTools()
  const direct = new Set(tools.filter(tool => mode === 'only' && tool.exposure === 'direct' && active.has(tool.name)).map(tool => tool.name))
  const scripted = tools.filter(tool => tool.exposure === 'codemode' || tool.exposure === 'deferred' || direct.has(tool.name))
  const catalog = codemodeSection(codemodeCatalog(scripted), pi.getSettings().codemode?.inlineBudget ?? 0, direct)
  const declared = mode === 'only'
    ? new Set(tools.filter(tool => tool.exposure === 'model-only' && active.has(tool.name)).map(tool => tool.name))
    : active
  return { declared, catalog, section: catalog ? `<codemode>\n${catalog}\n</codemode>` : null }
}

export class CodemodeCleanupIncompleteError extends Error {
  constructor() {
    super('CodeMode cleanup is incomplete; the session cannot continue safely')
    this.name = 'CodemodeCleanupIncompleteError'
  }
}

export interface CodemodeRuntimeOptions {
  beginManagedOutput?: () => (text: string) => string
  acquireWorker?: (toolCallId: string, signal: AbortSignal | undefined) => Promise<() => void>
  computeTimeoutMs?: number
  maxPendingToolCalls?: number
  maxQueuedToolCalls?: number
  cleanupTimeoutMs?: number
  onCleanupIncomplete?: (pending: Promise<void>) => void
}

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
  const options: CodemodeRuntimeOptions = {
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
  }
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
        pi.registerTool({
          name: CODEMODE_TOOL_NAME,
          label: CODEMODE_TOOL_NAME,
          defaultActive: false,
          description: CODEMODE_DESCRIPTION,
          exposure: 'model-only',
          parameters: Type.Object({ code: Type.String({ description: 'Raw JavaScript source.' }) }),
          constrainedSampling: { type: 'grammar', variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR } },
          promptSnippet: 'Run JavaScript that calls other tools',
          promptGuidelines: [
            'Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.',
          ],
          reachesTools: () => [],
          prepareLoadout({ callable, declared, getExposure }) {
            if (getMode() === 'only')
              return { hiddenDeclarations: declared.filter(tool => getExposure(tool.name) !== 'model-only').map(tool => tool.name) }
            const names = new Set(callable.map(tool => tool.name))
            const direct = declared.filter(tool => names.has(tool.name) && getExposure(tool.name) === 'direct')
            const descriptions: Record<string, string> = {}
            for (const tool of direct) {
              const output = describeToolOutput(tool.name, (tool.outputSchema ?? { type: 'string' }) as CodemodeJsonSchema)
              if (output !== undefined)
                descriptions[tool.name] = `${tool.description.trim()}\n\nCodemode: \`tools.${toCodemodeIdentifier(tool.name)}(args)\` resolves to ${output}.`
            }
            return { descriptions }
          },
          async execute(id, { code }, signal, update, context) {
            assertReady()
            const { runCodemode } = await import('./runCodemode')
            return runCodemode(pi, context, options, id, code, signal, update)
          },
        })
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
