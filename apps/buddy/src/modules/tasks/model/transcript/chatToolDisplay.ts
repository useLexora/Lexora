import type { WebToolPresentation } from '@buddy-shared/runs/runEventPresentation'
import type { ChatAgentToolNode } from './chatAgentTurn'
import type { BuddyI18nKey, BuddyLocale, BuddyTranslate } from '@/i18n/buddyI18n'
import { webToolHeading } from '@buddy-shared/runs/webToolDisplay'
import { translateBuddy } from '@/i18n/buddyI18n'
import { translateSystemAction, translateSystemToolStatus } from '../approvals/systemActionPresentation'
import { chatToolInputOperation, chatToolInputStatus, isChatToolInputPhase } from './chatToolInput'
import { getChatToolRegistration, isRegisteredChatTool } from './chatToolRegistry'

const automationLabels = {
  list: 'desktop.chat.processToolAutomationList',
  get: 'desktop.chat.processToolAutomationGet',
  upsert: 'desktop.chat.processToolAutomationUpsert',
  pause: 'desktop.chat.processToolAutomationPause',
  resume: 'desktop.chat.processToolAutomationResume',
  delete: 'desktop.chat.processToolAutomationDelete',
  run_now: 'desktop.chat.processToolAutomationRunNow',
} as const satisfies Record<string, BuddyI18nKey>

export function isChatToolActive(node: ChatAgentToolNode): boolean {
  if (node.executionPhase === 'finished')
    return false
  return isChatToolInputPhase(node.status) || node.status === 'preparing' || node.status === 'running' || node.status === 'awaiting_approval'
}

export function getChatToolWaitPhase(node: Pick<ChatAgentToolNode, 'status' | 'executionPhase'>): 'queued' | 'resource' | null {
  return (node.status === 'running' || node.status === 'preparing') && (node.executionPhase === 'queued' || node.executionPhase === 'resource') ? node.executionPhase : null
}

export function isChatToolIssue(node: ChatAgentToolNode): boolean {
  return node.status === 'failed' || node.status === 'denied' || node.status === 'interrupted'
    || (node.status === 'completed' && node.presentation.card === 'web'
      && !!node.presentation.result?.items.some(item => !item.ok))
}

export function chatToolPreviewPath(node: Pick<ChatAgentToolNode, 'presentation' | 'status' | 'errorCode'>): string | undefined {
  const p = node.presentation
  if (node.errorCode || node.status === 'denied')
    return undefined
  return p.card === 'read' || (p.card === 'diff' && node.status === 'completed') ? p.path : undefined
}

export function canExpandChatTool(node: ChatAgentToolNode, canPreviewFile?: (path: string) => boolean): boolean {
  const p = node.presentation
  const previewPath = chatToolPreviewPath(node)
  return !!node.deferred || p.card === 'terminal'
    || (p.card === 'directory-authorization' && Boolean(p.requestedRoot || p.selectedRoot))
    || (p.card === 'image' && Boolean(p.prompt || p.reference || p.artifactIds.length))
    || (node.status !== 'denied' && p.card === 'web' && !!p.result)
    || (node.status !== 'denied' && 'output' in p && Boolean(p.output))
    || (node.status !== 'denied' && p.card === 'diff' && Boolean(p.diff))
    || (previewPath !== undefined && canPreviewFile?.(previewPath) === true)
}

export function describeChatTool(node: ChatAgentToolNode, language: BuddyLocale) {
  const t: BuddyTranslate = (key, params) => translateBuddy(language, key, params)
  const registration = getChatToolRegistration(node)
  const p = node.presentation
  if (isChatToolInputPhase(node.status)) {
    const target = node.toolInput?.target ?? ''
    return { label: chatToolInputOperation(node.toolName, language), icon: registration.icon, target, fullTarget: target, context: '', status: chatToolInputStatus(node.status, node.toolInput?.argumentChars, language) }
  }
  if (!isRegisteredChatTool(node.toolName)) {
    const name = node.toolLabel && node.toolLabel !== node.toolName
      ? node.toolLabel
      : p.card === 'connector' ? p.tool : node.toolName
    return { label: t('tool.use'), icon: 'tool' as const, target: name, fullTarget: name, context: '', status: toolStatus(node, language, t) }
  }
  let label = t(registration.label)
  if (p.card === 'automation')
    label = t(automationLabels[p.operation])
  else if (p.card === 'system')
    label = translateSystemAction(language, p.action)

  const heading = p.card === 'web'
    ? webToolHeading(p)
    : {
        target: toolTarget(p, node.description, t),
        context: p.card === 'search' && p.query ? p.path ?? '' : '',
      }
  const target = heading.target === label ? '' : heading.target
  const path = p.card === 'read' || p.card === 'diff' ? splitDisplayPath(target) : null
  const skillName = registration.icon === 'skill' && path ? splitDisplayPath(path.directory.slice(0, -1)).name : null
  return {
    label,
    icon: registration.icon,
    target: skillName ?? path?.name ?? target,
    context: skillName ? '' : path?.directory ?? heading.context,
    fullTarget: [target, heading.context].filter(Boolean).join(' · '),
    status: toolStatus(node, language, t),
  }
}

function splitDisplayPath(value: string): { name: string, directory: string } {
  const index = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
  return index < 0 || index === value.length - 1
    ? { name: value, directory: '' }
    : { name: value.slice(index + 1), directory: value.slice(0, index + 1) }
}

function toolTarget(p: Exclude<ChatAgentToolNode['presentation'], WebToolPresentation>, description: string | null, t: BuddyTranslate): string {
  switch (p.card) {
    case 'session': return p.target ?? p.title ?? ''
    case 'terminal': return p.command
    case 'read':
    case 'diff': return p.path
    case 'search': return p.query || p.path || p.glob || ''
    case 'connector': return p.connector
    case 'browser': return p.origin ?? ''
    case 'pet': return p.macro
    case 'image': return p.status !== 'completed' || p.generatedCount === null ? '' : t('desktop.chat.processToolImageCount', { count: p.generatedCount })
    case 'automation': return p.name ?? (p.itemCount === null ? '' : t('desktop.chat.processToolAutomationCount', { count: p.itemCount }))
    case 'system': return ['action-expired', 'target-ambiguous', 'target-changed', 'target-not-found'].includes(p.status ?? '')
      ? ''
      : p.target ?? t('desktop.chat.processToolSystemTargetPending')
    case 'directory-authorization': return p.authorizedRoot ?? p.selectedRoot ?? p.requestedRoot ?? ''
    case 'generic': return description ?? p.description ?? ''
  }
}

export function webErrorLabel(code: string | undefined, operation: WebToolPresentation['operation'], t: BuddyTranslate): string {
  switch (code) {
    case 'WEB_DOMAIN_MISMATCH': return t('desktop.chat.web.domainMismatch')
    case 'WEB_CURSOR_INVALID_OR_EXPIRED':
    case 'WEB_REFERENCE_EXPIRED': return t('desktop.chat.web.expired')
    case 'WEB_SECTION_INVALID': return t('desktop.chat.web.sectionInvalid')
    case 'WEB_OFFSET_INVALID': return t('desktop.chat.web.offsetInvalid')
    case 'WEB_PAGE_NOT_FOUND': return t('desktop.chat.web.pageNotFound')
    case 'WEB_PAGE_SHELL': return t('desktop.chat.web.pageShell')
    case 'WEB_QUEUE_TIMEOUT': return t('desktop.chat.web.queueTimeout')
    case 'WEB_TIMEOUT': return t('desktop.chat.web.timeout')
    case 'WEB_URL_BLOCKED': return t('desktop.chat.web.blocked')
    case 'WEB_CHALLENGE': return t('desktop.chat.web.challenge')
    case 'WEB_ACCESS_DENIED': return t('desktop.chat.web.denied')
    case 'WEB_PROVIDER_UNAVAILABLE': return t('desktop.chat.web.unavailable')
    case 'WEB_EMPTY_CONTENT': return t(operation === 'search' ? 'desktop.chat.web.emptySearch' : 'desktop.chat.web.empty')
    case 'WEB_BUSY': return t('desktop.chat.web.busy')
    case 'WEB_RATE_LIMITED': return t('desktop.chat.web.rateLimited')
    case 'WEB_NATIVE_SEARCH_NOT_USED': return t('desktop.chat.web.noNativeSearch')
    case 'WEB_NETWORK_ERROR': return t('desktop.chat.web.networkError')
    case 'WEB_HTTP_ERROR': return t('desktop.chat.web.httpError')
    case 'WEB_INVALID_RESPONSE': return t('desktop.chat.web.invalidResponse')
    case 'WEB_UNSUPPORTED_CONTENT': return t('desktop.chat.web.unsupportedContent')
    case 'WEB_RESPONSE_TOO_LARGE': return t('desktop.chat.web.tooLarge')
    case 'WEB_RENDER_REQUIRED': return t('desktop.chat.web.renderRequired')
    case 'WEB_CACHE_FAILED': return t('desktop.chat.web.cacheFailed')
    case 'WEB_CANCELLED': return t('run.status.cancelled')
    default: return t('desktop.chat.processToolFailed')
  }
}

function toolStatus(node: ChatAgentToolNode, language: BuddyLocale, t: BuddyTranslate): string {
  if (node.status === 'cancelled')
    return t('run.status.cancelled')
  if (node.status === 'skipped')
    return t('desktop.chat.processToolSkipped')
  if (node.errorCode === 'SHELL_RESOURCE_TIMEOUT')
    return t('desktop.chat.processToolResourceTimeout')
  if (node.errorCode === 'SHELL_COMMAND_TIMEOUT')
    return t('desktop.chat.processToolCommandTimeout')
  if (node.errorCode === 'PATH_NOT_FOUND') {
    if (node.toolName === 'ls' || node.toolName === 'find')
      return t('desktop.chat.processToolDirectoryNotFound')
    return t(node.presentation.card === 'read' || node.presentation.card === 'diff'
      ? 'desktop.chat.processToolFileNotFound'
      : 'desktop.chat.processToolPathNotFound')
  }
  if (node.errorCode === 'INVALID_PATH')
    return t('desktop.chat.processToolInvalidPath')
  if (node.errorCode === 'VALIDATION_FAILED')
    return t('desktop.chat.processToolInvalidInput')
  if (node.denialCode === 'NETWORK_PERMISSION_DENIED' && node.presentation.card === 'web')
    return t('desktop.chat.web.networkDenied')
  if (node.denialCode === 'READ_ONLY_PROFILE')
    return t('desktop.chat.toolDeniedReadOnly')
  if (node.status === 'awaiting_approval')
    return t('desktop.chat.processAwaitingApproval')
  if (node.status === 'denied')
    return t('desktop.chat.processToolApprovalDenied')
  if (node.status === 'interrupted')
    return t('desktop.chat.processToolInterrupted')
  if (getChatToolWaitPhase(node) === 'resource')
    return t('desktop.chat.processToolResourceWaiting')
  if (getChatToolWaitPhase(node) === 'queued')
    return t('desktop.chat.processToolQueued')
  if (node.status === 'preparing')
    return t('desktop.chat.processToolPreparing')
  if (node.status === 'running')
    return t('desktop.chat.processToolRunning')
  const p = node.presentation
  if (p.card === 'image' && ['unknown', 'partial', 'blocked'].includes(p.status))
    return t(`images.result.${p.status as 'unknown' | 'partial' | 'blocked'}`)
  if (p.card === 'system')
    return translateSystemToolStatus(language, p.status)
  if (p.card === 'web' && p.result) {
    const { items, partial } = p.result
    if (items.some(item => !item.ok)) {
      if (partial || items.some(item => item.ok))
        return t('desktop.chat.web.partial')
      return items.length === 1 ? webErrorLabel(items[0]!.code, p.operation, t) : t('desktop.chat.processToolFailed')
    }
  }
  if (node.status === 'failed') {
    return p.card === 'terminal' && p.exitCode !== null
      ? t('desktop.chat.processToolExitCode', { code: p.exitCode })
      : t('desktop.chat.processToolFailed')
  }
  if (p.card === 'directory-authorization') {
    if (p.requestSatisfied === false)
      return t('desktop.chat.processToolDirectoryRequestUnsatisfied')
    if (p.status === 'cancelled')
      return t('desktop.chat.processToolDirectoryAuthorizationCancelled')
    if (p.status === 'failed')
      return t('desktop.chat.processToolDirectoryAuthorizationFailed')
    if (p.status === 'scope-changed')
      return t('desktop.chat.processToolDirectoryScopeChanged')
    if (p.grantStatus === 'expanded')
      return t('desktop.chat.processToolDirectoryExpanded')
  }
  return t('tool.completed')
}
