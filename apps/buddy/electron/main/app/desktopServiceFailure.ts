import type { LexoraConfig } from '../../shared/desktopApi'
import { isAbsolute, win32 } from 'node:path'
import { translateDesktopNative } from '../desktopNativeI18n'

export type ServiceStartupStage = 'installation' | 'connect' | 'storage' | 'service_start' | 'open_desktop'

export interface ServiceStartupFailure {
  code: string
  stage: ServiceStartupStage
  causeCode?: string
  sqliteCode?: number
  corePid?: number
  path?: string
}

const codePattern = /^[A-Z][A-Z0-9_]{0,95}$/
const codeMessage = /^(?:SERVICE_|STORAGE_|PRIVATE_DIRECTORIES_|PLATFORM_HOST_|INSTALLATION_|NATIVE_COMMAND_|RUNTIME_|DESKTOP_OPEN_)/
const pathFailures = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR', 'ENOSPC', 'STORAGE_ROOT_UNAVAILABLE'])

// Keep raw errors, secrets and local paths out of the record and clipboard.
export function readServiceStartupFailure(error: unknown, stage: ServiceStartupStage): ServiceStartupFailure {
  let current = error
  const codes = new Set<string>()
  const failure: ServiceStartupFailure = { code: 'SERVICE_START_FAILED', stage }
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const value = current as Record<string, unknown>
    const code = typeof value.code === 'string' && codePattern.test(value.code)
      ? value.code
      : current instanceof Error && codeMessage.test(current.message) && codePattern.test(current.message) ? current.message : undefined
    if (code) {
      codes.add(code)
      if (code === 'ERR_SQLITE_ERROR' && typeof value.errcode === 'number' && Number.isInteger(value.errcode) && value.errcode > 0 && value.errcode <= 0x7FFFFFFF)
        failure.sqliteCode = value.errcode
      const details = value.details
      if (details && typeof details === 'object' && 'pid' in details && 'phase' in details && typeof details.pid === 'number' && Number.isInteger(details.pid) && details.pid > 0 && details.pid <= 0xFFFFFFFF)
        failure.corePid ??= details.pid
      const path = value.path ?? value.root ?? value.dest
      if (pathFailures.has(code) && typeof path === 'string' && path.length <= 2048 && (isAbsolute(path) || win32.isAbsolute(path)) && !/[\p{Cc}\p{Cf}]/u.test(path))
        failure.path ??= path
    }
    current = value.cause
  }
  const [code, cause] = codes
  failure.code = code ?? 'SERVICE_START_FAILED'
  if (cause)
    failure.causeCode = cause
  return failure
}

export function serviceStartupFailureText(failure: ServiceStartupFailure, language: LexoraConfig['desktop']['language']) {
  const t = (key: Parameters<typeof translateDesktopNative>[1]) => translateDesktopNative(language, key)
  const { code, causeCode, stage, sqliteCode, path } = failure
  const effective = code === 'SERVICE_START_FAILED' && causeCode ? causeCode : code
  const reason = t(serviceStartupMessage(effective, stage, sqliteCode))
  const localPath = path && pathFailures.has(effective) ? path : undefined
  return {
    message: t('startupFailed'),
    reason,
    effective,
    localPath,
    detail: [
      reason,
      ...(localPath ? [`${t('serviceStartupPath')}: ${localPath}`] : []),
      `${t('startupErrorCode')}: ${effective}`,
    ].join('\n\n'),
    copyDetails: [
      'Lexora Buddy',
      `stage: ${stage}`,
      `code: ${code}`,
      ...(causeCode ? [`cause: ${causeCode}`] : []),
      ...(sqliteCode ? [`sqlite: ${sqliteCode}`] : []),
    ].join('\n'),
  }
}

function serviceStartupMessage(code: string, stage: ServiceStartupStage, sqliteCode?: number) {
  switch (code) {
    case 'SERVICE_STOPPING': return 'serviceStartupStopping'
    case 'SERVICE_RECOVERING': return 'serviceStartupRecovering'
    case 'SERVICE_MAINTENANCE':
    case 'SERVICE_STORAGE_MAINTENANCE_PENDING': return 'serviceStartupMaintenance'
    case 'SERVICE_REQUIRES_RECOVERY': return 'serviceStartupFailedOwner'
    case 'SERVICE_STOP_UNCONFIRMED':
    case 'SERVICE_CHILD_CLEANUP_UNCONFIRMED': return 'serviceStartupUnconfirmed'
    case 'SERVICE_RUNNING_DIFFERENT_RELEASE_OR_SESSION': return 'serviceStartupOtherSession'
    case 'SERVICE_SESSION_ENTRY_DISABLED': return 'serviceStartupDisabled'
    case 'SERVICE_USER_SESSION_REQUIRED': return 'serviceStartupUserSession'
    case 'SERVICE_START_TIMEOUT': return 'serviceStartupTimeout'
    case 'INSTALLATION_ACTIVE': return 'serviceStartupInstalling'
    case 'STORAGE_ROOT_IN_USE': return 'serviceStartupInUse'
    case 'STORAGE_ROOT_UNAVAILABLE':
    case 'STORAGE_IDENTITY_MISMATCH': return 'serviceStartupStorage'
    case 'EACCES':
    case 'EPERM':
    case 'EROFS': return 'serviceStartupPermission'
    case 'ENOENT':
    case 'ENOTDIR': return 'serviceStartupMissing'
    case 'ENOSPC': return 'serviceStartupDiskFull'
    case 'ERR_SQLITE_ERROR': {
      const primary = (sqliteCode ?? 0) & 0xFF
      if (primary === 5 || primary === 6)
        return 'serviceStartupDatabaseBusy'
      if (primary === 13)
        return 'serviceStartupDiskFull'
      if (sqliteCode === 776)
        return 'serviceStartupRollback'
      return 'serviceStartupDatabase'
    }
    case 'STORAGE_DATABASE_NEWER': return 'serviceDatabaseNewer'
    case 'STORAGE_DATABASE_INCOMPATIBLE': return 'serviceDatabaseIncompatible'
    case 'STORAGE_DATABASE_INVALID': return 'serviceStartupDatabase'
    case 'SERVICE_RESTART_FAILED': return 'serviceRestartFailed'
    case 'POWERSHELL_UNAVAILABLE': return 'powerShellUnavailable'
    case 'NETWORK_START_FAILED': return 'networkStartupFailed'
    case 'SERVICE_LAUNCHER_UNAVAILABLE': return 'serviceStartupLauncher'
    case 'ECONNREFUSED':
    case 'ECONNRESET':
    case 'EPIPE': return 'serviceStartupConnection'
  }
  if (code.startsWith('DESKTOP_OPEN_'))
    return 'serviceStartupDesktop'
  if (/^SERVICE_(?:RELEASE|RESOURCE)_/.test(code))
    return 'serviceStartupRelease'
  if (/^SERVICE_(?:PRIVATE|PATH|ACTIVATION)_/.test(code) || code === 'SERVICE_LISTENER_STATE_INVALID')
    return 'serviceStartupPrivateState'
  if (/^SERVICE_(?:SESSION|PROCESS)_/.test(code))
    return 'serviceStartupIdentity'
  if (code.startsWith('SERVICE_RUNTIME_GUARD_') || code.startsWith('NATIVE_COMMAND_'))
    return 'serviceStartupHelper'
  if (/^SERVICE_(?:CONNECTION|LISTENER|HANDSHAKE|RPC)_/.test(code))
    return 'serviceStartupConnection'
  if (stage === 'storage' || code.startsWith('STORAGE_'))
    return 'serviceStartupStorageCheck'
  return 'serviceStartupGeneric'
}
