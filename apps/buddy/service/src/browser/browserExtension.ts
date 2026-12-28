import type { TSchema } from 'typebox'
import type {
  BrowserActionReceipt,
  BrowserActResult,
  BrowserError,
  BrowserErrorCode,
  BrowserObservation,
  BrowserPageOwner,
  BrowserReadContent,
  BrowserStateSnapshot,
  BrowserWaitOutcome,
} from '../../../shared/browser'
import type { BrowserInteractionHandler } from '../../../shared/browser/browserInteraction'
import type { BuddyCapability, BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { BuddyInProcessExtension } from '../agent/extensions/BuddyInProcessExtension'
import type { BrowserCapabilityService, BrowserCapabilityServiceOptions } from './BrowserCapabilityService'
import type {
  BrowserToolDetails,
  BrowserToolFailureCode,
  BrowserToolOperation,
} from './browserToolContract'
import type { BrowserWorkspaceOptions } from './BrowserWorkspace'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { filePaths } from '../../../platform/filesystem/filePaths'
import { BROWSER_ERROR_CODES, browserErrorSchema } from '../../../shared/browser'
import { GrantedPathError } from '../directories/resolveGrantedPath'
import { withNetworkAuthorization } from '../network/networkAuthorizationContext'
import { browserLocationGuideline, browserToolGuidance, browserToolKeywords } from './browserGuidance'
import { BROWSER_ACT_TOOL_NAME, BROWSER_TASK_TABS_TOOL_NAME, BROWSER_TOOLS, browserActToolParameters, browserActWebToolParameters, browserOpenToolParameters, browserOpenUrlToolParameters, browserReadToolParameters, browserSnapshotToolParameters, browserTabsToolParameters, browserToolFailureCodes, classifyBrowserTool, isBrowserActToolInput, isBrowserOpenToolInput, isBrowserReadToolInput, isBrowserSnapshotToolInput, isBrowserTabsToolInput } from './browserToolContract'
import { browserToolOperation, browserFailureResult as failureResult } from './browserToolFailure'
import { BrowserWorkspace } from './BrowserWorkspace'

type BrowserExtensionService = Pick<BrowserCapabilityService, 'act' | 'observe' | 'open' | 'read' | 'readScreenshot'>

const browserErrorCodeSet = new Set<string>(BROWSER_ERROR_CODES)
interface BrowserExtensionOptions extends Pick<BrowserCapabilityServiceOptions, 'getExecutionGrants' | 'linuxWorkspace'> {
  getExecutionProfile?: () => BuddyCapabilityContext['executionProfile']
  getExecutionInputFiles?: BuddyCapabilityContext['getExecutionInputFiles']
  authorizeNetwork?: BuddyCapabilityContext['authorizeNetwork']
  interactionForTool?: (toolCallId: string, toolName: string) => BrowserInteractionHandler | undefined
  onOpening?: (owner: BrowserPageOwner, lookupOnly?: boolean) => Promise<void>
}

export interface CreateBrowserExtensionOptions extends BrowserExtensionOptions {
  workspace: Pick<BrowserWorkspace, 'resolve' | 'list' | 'claim'>
}

export function createBrowserCapability(options: BrowserWorkspaceOptions & BrowserExtensionOptions): BuddyCapability {
  const workspace = new BrowserWorkspace(options)
  return {
    dispose: () => workspace.dispose(),
    extension: createBrowserExtension({ ...options, workspace }),
    async classify(event) {
      if (blockedBrowserFileOperation(options, event.toolName, event.input))
        return { blocked: true, reason: 'BROWSER_FILE_ACTION_UNAVAILABLE' }
      if (event.toolName === BROWSER_TASK_TABS_TOOL_NAME && isBrowserTabsToolInput(event.input) && event.input.action === 'claim')
        return workspace.classifyClaim(event.input.tabId, event.toolCallId)
      if (event.toolName !== BROWSER_ACT_TOOL_NAME || !isBrowserActToolInput(event.input))
        return classifyBrowserTool(event)
      try {
        const { service } = await workspace.resolve('classify', event.input.tabId, event.toolCallId)
        return classifyBrowserTool(event, service)
      }
      catch (error) {
        return { blocked: true, reason: readFailureCode(error) }
      }
    },
    disclosure: [{
      source: { kind: 'builtin', id: 'browser', title: 'Browser' },
      exposure: 'on_demand',
      keywords: browserToolKeywords,
      tools: Object.values(BROWSER_TOOLS),
    }],
  }
}

export function createBrowserExtension(
  options: CreateBrowserExtensionOptions,
): BuddyInProcessExtension {
  const { linuxWorkspace } = options
  const location = browserLocationGuideline(linuxWorkspace)
  return {
    name: 'lexora-browser',
    factory(pi) {
      for (const tool of [
        createBrowserTabsTool(options),
        createBrowserOpenTool(options),
        createBrowserSnapshotTool(options),
        createBrowserReadTool(options),
        createBrowserActTool(options),
      ]) {
        pi.registerTool({
          ...tool,
          promptGuidelines: location ? [location, ...tool.promptGuidelines ?? []] : tool.promptGuidelines,
          async execute(toolCallId, input, signal, update, context) {
            const blocked = blockedBrowserFileOperation(options, tool.name, input)
            if (blocked)
              return failureResult(blocked, 'BROWSER_FILE_ACTION_UNAVAILABLE', null)
            return withNetworkAuthorization(
              { authorizeNetwork: options.authorizeNetwork, browserInteraction: options.interactionForTool?.(toolCallId, tool.name), toolCallId, toolName: tool.name, signal },
              () => tool.execute(toolCallId, input, signal, update, context),
            )
          },
        })
      }
      pi.on('tool_result', normalizeBrowserToolResult)
    },
  }
}

function blockedBrowserFileOperation(options: BrowserExtensionOptions, toolName: string, input: unknown) {
  const operation = browserToolOperation(toolName)
  if ((operation !== 'act' && operation !== 'open') || !input || typeof input !== 'object')
    return
  const target = operation === 'act' && 'action' in input ? input.action : input
  if (!target || typeof target !== 'object' || !('kind' in target))
    return
  if (target.kind === 'download' && options.getExecutionProfile?.() === 'read_only')
    return operation
  if (options.linuxWorkspace && (target.kind === 'local-file' || target.kind === 'upload' || target.kind === 'download'
    || ('url' in target && typeof target.url === 'string' && /^\s*file:/i.test(target.url)))) {
    return operation
  }
}

function normalizeBrowserToolResult(event: {
  details: unknown
  toolName: string
}): { isError: true } | undefined {
  const operation = browserToolOperation(event.toolName)
  if (!operation || !event.details || typeof event.details !== 'object')
    return undefined
  const details = event.details as Record<string, unknown>
  return details.operation === operation
    && typeof details.code === 'string'
    && browserToolFailureCodes.has(details.code)
    ? { isError: true }
    : undefined
}

function createBrowserTabsTool(options: CreateBrowserExtensionOptions) {
  const { workspace, onOpening: present } = options
  return defineTool<TSchema, BrowserToolDetails>({
    label: 'Manage this task’s browser tabs',
    ...BROWSER_TOOLS.task_tabs,
    parameters: browserTabsToolParameters,
    ...browserToolGuidance('task_tabs', !!options.linuxWorkspace),
    async execute(toolCallId, input, signal) {
      if (!isBrowserTabsToolInput(input))
        return failureResult('tabs', 'VALIDATION_FAILED', null)
      const details = { operation: 'tabs' as const }
      try {
        signal?.throwIfAborted()
        if (input.action === 'claim') {
          const tab = await workspace.claim(input.tabId, toolCallId, signal)
          return { content: textContent(tab), details, isError: false }
        }
        if (input.action === 'list') {
          const tabs = await workspace.list()
          signal?.throwIfAborted()
          return { content: textContent({ tabs }), details, isError: false }
        }
        const { service, owner, tabId } = await workspace.resolve('use', input.tabId)
        signal?.throwIfAborted()
        if (input.action === 'show') {
          if (!present)
            return failureResult('tabs', 'CONTEXT_PANEL_UNAVAILABLE', null)
          try {
            await present(owner, true)
          }
          catch (error) {
            signal?.throwIfAborted()
            const code = readFailureCode(error)
            return failureResult('tabs', code === 'BROWSER_CAPABILITY_FAILED' ? 'CONTEXT_PANEL_UNAVAILABLE' : code, 'list_tabs')
          }
        }
        else {
          const result = await service.close()
          if (!result.ok)
            return hostFailureResult('tabs', result.error)
        }
        return { content: textContent({ action: input.action, tabId }), details, isError: false }
      }
      catch (error) {
        signal?.throwIfAborted()
        const failure = browserErrorSchema.safeParse(error)
        return failure.success ? hostFailureResult('tabs', failure.data) : failureResult('tabs', readFailureCode(error), null)
      }
    },
  })
}

function createBrowserActTool(options: CreateBrowserExtensionOptions) {
  return defineTool<TSchema, BrowserToolDetails>({
    ...browserToolGuidance('act', !!options.linuxWorkspace),
    async execute(_toolCallId, input, signal) {
      if (!isBrowserActToolInput(input))
        return failureResult('act', 'VALIDATION_FAILED', null)
      const executionSignal = signal ?? new AbortController().signal
      let receipt: BrowserActionReceipt | undefined
      try {
        executionSignal.throwIfAborted()
        const { service, tabId } = await options.workspace.resolve('act', input.tabId, _toolCallId)
        executionSignal.throwIfAborted()
        const { tabId: _tabId, ...params } = input
        if (params.action.kind === 'upload' && options.getExecutionInputFiles) {
          const approved = options.getExecutionInputFiles(_toolCallId, BROWSER_ACT_TOOL_NAME, input)
          const { paths } = params.action
          if (paths.length !== approved.length || paths.some((path, index) => filePaths.resolveInput(path) !== approved[index]))
            return failureResult('act', 'PATH_OUTSIDE_GRANTED_DIRECTORY', null)
        }
        const grants = params.action.kind === 'upload' || params.action.kind === 'download'
          ? options.getExecutionGrants?.(_toolCallId)
          : undefined
        const result = await service.act(params, executionSignal, grants)
        receipt = result.receipt
        executionSignal.throwIfAborted()
        return result.ok
          ? await withScreenshot(actSuccessResult(result, tabId), result.observation, service, executionSignal)
          : hostFailureResult('act', result.error, result.receipt)
      }
      catch (error) {
        executionSignal.throwIfAborted()
        return failureResult('act', readFailureCode(error), null, null, receipt)
      }
    },
    label: 'Act in browser page',
    ...BROWSER_TOOLS.act,
    parameters: options.linuxWorkspace ? browserActWebToolParameters : browserActToolParameters,
  })
}

function createBrowserOpenTool(options: CreateBrowserExtensionOptions) {
  const { getExecutionGrants, linuxWorkspace, onOpening } = options
  return defineTool<TSchema, BrowserToolDetails>({
    ...browserToolGuidance('open', !!options.linuxWorkspace),
    async execute(toolCallId, input, signal) {
      if (!isBrowserOpenToolInput(input))
        return failureResult('open', 'VALIDATION_FAILED', null)
      const executionSignal = signal ?? new AbortController().signal
      try {
        executionSignal.throwIfAborted()
        const { background, ...target } = input
        const { service, owner, tabId } = await options.workspace.resolve('open')
        executionSignal.throwIfAborted()
        if (background === false) {
          if (!onOpening)
            return failureResult('open', 'CONTEXT_PANEL_UNAVAILABLE', null)
          try {
            await onOpening(owner)
          }
          catch {
            executionSignal.throwIfAborted()
            return failureResult('open', 'CONTEXT_PANEL_UNAVAILABLE', null)
          }
          executionSignal.throwIfAborted()
        }
        const grants = target.kind === 'local-file' ? getExecutionGrants?.(toolCallId) : undefined
        const result = await service.open(target, grants, executionSignal)
        executionSignal.throwIfAborted()
        if (!result.ok)
          return hostFailureResult('open', result.error)
        executionSignal.throwIfAborted()
        let observation = await service.observe({}, executionSignal)
        if (!observation.ok && observation.error.code === 'BROWSER_TARGET_STALE') {
          executionSignal.throwIfAborted()
          observation = await service.observe({}, executionSignal)
        }
        executionSignal.throwIfAborted()
        return observation.ok
          ? await withScreenshot(openSuccessResult(observation.observation, result.until, tabId), observation.observation, service, executionSignal)
          : openObservationUnavailableResult(result.state, observation.error, tabId)
      }
      catch (error) {
        executionSignal.throwIfAborted()
        return failureResult('open', readFailureCode(error), null)
      }
    },
    label: 'Open browser page',
    ...BROWSER_TOOLS.open,
    parameters: linuxWorkspace ? browserOpenUrlToolParameters : browserOpenToolParameters,
  })
}

function createBrowserSnapshotTool(options: CreateBrowserExtensionOptions) {
  return defineTool<TSchema, BrowserToolDetails>({
    ...browserToolGuidance('snapshot', !!options.linuxWorkspace),
    async execute(_toolCallId, input, signal) {
      if (!isBrowserSnapshotToolInput(input))
        return failureResult('snapshot', 'VALIDATION_FAILED', null)
      const executionSignal = signal ?? new AbortController().signal
      try {
        executionSignal.throwIfAborted()
        const { service, tabId } = await options.workspace.resolve('use', input.tabId)
        executionSignal.throwIfAborted()
        const { tabId: _tabId, ...params } = input
        const result = await service.observe(params, executionSignal)
        executionSignal.throwIfAborted()
        return result.ok
          ? await withScreenshot(snapshotSuccessResult(result.observation, tabId), result.observation, service, executionSignal)
          : hostFailureResult('snapshot', result.error)
      }
      catch (error) {
        executionSignal.throwIfAborted()
        return failureResult('snapshot', readFailureCode(error), null)
      }
    },
    label: 'Capture browser snapshot',
    ...BROWSER_TOOLS.snapshot,
    parameters: browserSnapshotToolParameters,
  })
}

function createBrowserReadTool(options: CreateBrowserExtensionOptions) {
  return defineTool<TSchema, BrowserToolDetails>({
    ...browserToolGuidance('read', !!options.linuxWorkspace),
    async execute(_toolCallId, input, signal) {
      if (!isBrowserReadToolInput(input))
        return failureResult('read', 'VALIDATION_FAILED', null)
      const executionSignal = signal ?? new AbortController().signal
      try {
        executionSignal.throwIfAborted()
        const { service, tabId } = await options.workspace.resolve('use', input.tabId)
        executionSignal.throwIfAborted()
        const { tabId: _tabId, ...params } = input
        const result = await service.read(params, executionSignal)
        executionSignal.throwIfAborted()
        return result.ok ? readSuccessResult(result.content, tabId) : hostFailureResult('read', result.error)
      }
      catch (error) {
        executionSignal.throwIfAborted()
        return failureResult('read', readFailureCode(error), null)
      }
    },
    label: 'Read browser content',
    ...BROWSER_TOOLS.read,
    parameters: browserReadToolParameters,
  })
}

function readSuccessResult(content: BrowserReadContent, tabId?: string) {
  return {
    content: textContent({ tabId, ...content }),
    details: {
      documentRevision: content.documentRevision,
      operation: 'read' as const,
      pageId: content.pageId,
      sessionId: content.sessionId,
      truncated: content.truncated,
      url: content.url,
    },
    isError: false,
  }
}

function openSuccessResult(
  observation: BrowserObservation,
  until?: BrowserWaitOutcome,
  tabId?: string,
) {
  return {
    content: textContent(until ? { tabId, observation, until } : { tabId, ...observation }),
    details: {
      operation: 'open' as const,
      pageId: observation.pageId,
      sessionId: observation.sessionId,
      status: observation.status,
      url: observation.url,
    },
    isError: false,
  }
}

function openObservationUnavailableResult(
  state: BrowserStateSnapshot,
  issue: BrowserError,
  tabId?: string,
) {
  return {
    content: textContent({
      tabId,
      observation: null,
      observationIssue: issue,
      opened: true,
      page: {
        pageId: state.pageId,
        status: state.status,
        title: state.title,
        url: state.url,
      },
    }),
    details: {
      observationStatus: 'unavailable' as const,
      operation: 'open' as const,
      pageId: state.pageId,
      sessionId: state.sessionId,
      status: state.status,
      url: state.url,
      warningCode: issue.code,
    },
    isError: false,
  }
}

function snapshotSuccessResult(observation: BrowserObservation, tabId?: string) {
  return {
    content: textContent({ tabId, ...observation }),
    details: {
      documentRevision: observation.documentRevision,
      elementCount: observation.elements.length,
      observationId: observation.observationId,
      operation: 'snapshot' as const,
      pageId: observation.pageId,
      sessionId: observation.sessionId,
      status: observation.status,
      truncated: observation.truncated,
      url: observation.url,
    },
    isError: false,
  }
}

function actSuccessResult(result: Extract<BrowserActResult, { ok: true }>, tabId?: string) {
  return {
    content: textContent({
      tabId,
      actionKind: result.actionKind,
      receipt: result.receipt,
      ...(result.outcome && { outcome: result.outcome }),
      observation: result.observation,
    }),
    details: {
      actionKind: result.actionKind,
      operation: 'act' as const,
      pageId: result.state.pageId,
      sessionId: result.state.sessionId,
      status: result.state.status,
      url: result.state.url,
    },
    isError: false,
  }
}

function hostFailureResult(operation: BrowserToolOperation, error: BrowserError, receipt?: BrowserActionReceipt) {
  return failureResult(operation, error.code, error.recovery, error.reason, receipt)
}

async function withScreenshot<T extends { content: { type: 'text', text: string }[], isError: boolean }>(
  result: T,
  observation: BrowserObservation,
  service: BrowserExtensionService,
  signal: AbortSignal,
) {
  const content: ({ type: 'text', text: string } | { type: 'image', data: string, mimeType: string })[] = [...result.content]
  if (observation.screenshot) {
    try {
      const screenshot = await service.readScreenshot(observation)
      signal.throwIfAborted()
      if (screenshot.ok)
        content.push({ type: 'image', ...screenshot.image })
      else
        content.push(...textContent({ screenshotDeliveryIssue: screenshot.error }))
    }
    catch (error) {
      signal.throwIfAborted()
      content.push(...textContent({ screenshotDeliveryIssue: { code: readFailureCode(error), recovery: 'read_again' } }))
    }
  }
  return { ...result, content }
}

function textContent(value: object) {
  return [{ type: 'text' as const, text: JSON.stringify(value) }]
}

function readFailureCode(error: unknown): BrowserToolFailureCode {
  if (error instanceof GrantedPathError)
    return error.code
  const code = (error as { code?: unknown } | undefined)?.code
  return isBrowserErrorCode(code)
    ? code
    : 'BROWSER_CAPABILITY_FAILED'
}

function isBrowserErrorCode(code: unknown): code is BrowserErrorCode {
  return typeof code === 'string'
    && browserErrorCodeSet.has(code)
}
