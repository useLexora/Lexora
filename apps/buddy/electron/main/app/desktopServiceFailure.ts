import type { LexoraConfig } from '../../shared/desktopApi'
import { translateDesktopNative } from '../desktopNativeI18n'

export type ServiceStartupStage = 'connect' | 'storage' | 'service_start' | 'open_desktop'

export interface ServiceStartupFailure {
  code: string
  stage: ServiceStartupStage
  causeCode?: string
  pid?: number
  process?: string
  path?: string
}

type MessageKey = Parameters<typeof translateDesktopNative>[1]
interface ReasonText { reason: MessageKey, hint: MessageKey }
const codePattern = /^[A-Z][A-Z0-9_]{0,95}$/
const permissionCodes = new Set(['EACCES', 'EPERM'])
const missingCodes = new Set(['ENOENT', 'ENOTDIR'])

/**
 * Extracts a stable failure code, optional cause code and a few actionable fields.
 * Raw error messages can contain local paths and are never shown in the dialog.
 */
export function readServiceStartupFailure(error: unknown, stage: ServiceStartupStage): ServiceStartupFailure {
  const chain = errorChain(error)
  const codes = chain.map(codeOf).filter((code): code is string => !!code)
  const code = codes[0] ?? 'SERVICE_START_FAILED'
  const causeCode = codes.slice(1).find(candidate => candidate !== code)
  const pid = firstField(chain, 'pid')
  const process = firstField(chain, 'process')
  const path = firstField(chain, 'path') ?? firstField(chain, 'root')
  return {
    code,
    stage,
    ...(causeCode ? { causeCode } : {}),
    ...(typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? { pid } : {}),
    ...(typeof process === 'string' && process.length > 0 && process.length <= 128 ? { process } : {}),
    ...(typeof path === 'string' && path.length > 0 && path.length <= 2048 ? { path } : {}),
  }
}

export function serviceStartupFailureText(failure: ServiceStartupFailure, language: LexoraConfig['desktop']['language'], recordPath?: string) {
  const t = (key: MessageKey) => translateDesktopNative(language, key)
  const { reason, hint } = serviceStartupReason(failure)
  const stage = t(serviceStartupStageKey(failure.stage))
  const code = failure.causeCode ? `${failure.code} / ${failure.causeCode}` : failure.code
  const process = failure.process
    ? `${failure.process}${failure.pid ? ` (PID ${failure.pid})` : ''}`
    : failure.pid ? `PID ${failure.pid}` : undefined
  return {
    message: t('serviceStartupFailed'),
    detail: [
      `${t('serviceStartupFailureReason')}: ${t(reason)}`,
      `${t('startupErrorCode')}: ${code}`,
      `${t('startupFailureStage')}: ${stage} (${failure.stage})`,
      ...(process ? [`${t('serviceStartupProcess')}: ${process}`] : []),
      ...(failure.path ? [`${t('serviceStartupPath')}: ${failure.path}`] : []),
      `${t('serviceStartupSuggestion')}: ${t(hint)}`,
      ...(recordPath ? [`${t('serviceStartupDiagnosticRecord')}: ${recordPath}`] : []),
      t('serviceStartupRetryHint'),
    ].join('\n'),
  }
}

function serviceStartupReason(failure: ServiceStartupFailure): ReasonText {
  const { code, causeCode } = failure
  const effective = code === 'SERVICE_START_FAILED' && causeCode ? causeCode : code
  if (effective === 'SERVICE_REQUIRES_RECOVERY')
    return { reason: 'serviceStartupReasonRecovery', hint: 'serviceStartupHintRecovery' }
  if (effective === 'SERVICE_RUNNING_DIFFERENT_RELEASE_OR_SESSION')
    return { reason: 'serviceStartupReasonDifferentRelease', hint: 'serviceStartupHintDifferentRelease' }
  if (effective === 'SERVICE_LAUNCHER_UNAVAILABLE')
    return { reason: 'serviceStartupReasonLauncher', hint: 'serviceStartupHintLauncher' }
  if (effective === 'SERVICE_STOP_UNCONFIRMED')
    return { reason: 'serviceStartupReasonStopUnconfirmed', hint: 'serviceStartupHintStopUnconfirmed' }
  if (effective.endsWith('_TIMEOUT'))
    return { reason: 'serviceStartupReasonTimeout', hint: 'serviceStartupHintTimeout' }
  if (/^SERVICE_(?:RELEASE|ACTIVATION|RESOURCE)_/.test(effective))
    return { reason: 'serviceStartupReasonRelease', hint: 'serviceStartupHintRelease' }
  if (/^SERVICE_(?:PRIVATE|PATH)_/.test(effective) || effective === 'SERVICE_LISTENER_STATE_INVALID')
    return { reason: 'serviceStartupReasonPrivateState', hint: 'serviceStartupHintPrivateState' }
  if (/^SERVICE_(?:PROCESS|SESSION)_/.test(effective))
    return { reason: 'serviceStartupReasonIdentity', hint: 'serviceStartupHintIdentity' }
  if (effective.includes('RUNTIME_GUARD'))
    return { reason: 'serviceStartupReasonGuard', hint: 'serviceStartupHintGuard' }
  if (effective.startsWith('NATIVE_COMMAND_'))
    return { reason: 'serviceStartupReasonNativeHelper', hint: 'serviceStartupHintNativeHelper' }
  if (effective.includes('CLEANUP_UNCONFIRMED'))
    return { reason: 'serviceStartupReasonCleanup', hint: 'serviceStartupHintCleanup' }
  if (/^(?:SERVICE_)?STORAGE_/.test(effective))
    return { reason: 'serviceStartupReasonStorage', hint: 'serviceStartupHintStorage' }
  if (effective === 'SERVICE_CONNECTION_UNAVAILABLE' || /^SERVICE_(?:CONNECTION|HANDSHAKE|RPC|LISTENER)_/.test(effective))
    return { reason: 'serviceStartupReasonConnection', hint: 'serviceStartupHintConnection' }
  if (permissionCodes.has(effective))
    return { reason: 'serviceStartupReasonPermission', hint: 'serviceStartupHintPermission' }
  if (missingCodes.has(effective))
    return { reason: 'serviceStartupReasonFilesMissing', hint: 'serviceStartupHintFilesMissing' }
  if (effective === 'ENOSPC')
    return { reason: 'serviceStartupReasonDiskFull', hint: 'serviceStartupHintDiskFull' }
  return { reason: 'serviceStartupReasonGeneric', hint: 'serviceStartupHintGeneric' }
}

function serviceStartupStageKey(stage: ServiceStartupStage): MessageKey {
  switch (stage) {
    case 'connect': return 'serviceStartupStageConnect'
    case 'storage': return 'serviceStartupStageStorage'
    case 'service_start': return 'serviceStartupStageService'
    case 'open_desktop': return 'serviceStartupStageDesktop'
  }
}

function errorChain(error: unknown): object[] {
  const chain: object[] = []
  let current: unknown = error
  for (let depth = 0; current && typeof current === 'object' && depth < 5; depth++) {
    chain.push(current)
    current = 'cause' in current ? current.cause : undefined
  }
  return chain
}

function codeOf(value: object): string | undefined {
  const code = 'code' in value ? value.code : undefined
  if (typeof code === 'string' && codePattern.test(code))
    return code
  if (value instanceof Error && codePattern.test(value.message))
    return value.message
  return undefined
}

function firstField(chain: object[], key: 'pid' | 'process' | 'path' | 'root') {
  for (const value of chain) {
    const details = 'details' in value ? value.details : undefined
    if (details && typeof details === 'object' && key in details) {
      const field = (details as Record<string, unknown>)[key]
      if (field !== undefined)
        return field
    }
    if (key !== 'process' && key in value) {
      const field = (value as Record<string, unknown>)[key]
      if (field !== undefined)
        return field
    }
    if (key === 'path' && 'dest' in value) {
      const field = (value as Record<string, unknown>).dest
      if (typeof field === 'string')
        return field
    }
  }
  return undefined
}
