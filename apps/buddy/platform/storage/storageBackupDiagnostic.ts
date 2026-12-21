import { privateDirectoryErrorCodeSchema } from '../../shared/diagnostics/privateDirectoryFailure'
import { backupEntryLimitDetailSchema, backupFileDetailSchema } from '../../shared/diagnostics/storageBackupFailure'
import { readStorageErrorDetail } from './storageFiles'

const backupCodes = new Set([
  'SNAPSHOT_ENTRY_LIMIT_EXCEEDED',
  'SNAPSHOT_MANIFEST_TOO_LARGE',
  'SNAPSHOT_DATABASE_MISSING',
  'SNAPSHOT_DATABASE_INVALID',
  'SNAPSHOT_DEPENDENCY_CONFLICT',
  'SNAPSHOT_ISOLATED_CONSTRUCTION_REQUIRED',
  'SNAPSHOT_INVALID_LINK',
  'SNAPSHOT_UNEXPECTED_FILE',
  'SNAPSHOT_CHECKSUM_FAILED',
  'SNAPSHOT_FILE_MISSING',
  'SNAPSHOT_FILE_CHANGED',
  'SNAPSHOT_INVALID_METADATA',
  'SNAPSHOT_INVALID_CREDENTIALS',
  'SNAPSHOT_FAILED',
  'STORAGE_NO_SPACE',
  'STORAGE_SOURCE_CHANGED',
  'STORAGE_SPECIAL_FILE',
  'STORAGE_WRITE_FAILED',
  'STORAGE_COPY_INVALID',
  'STORAGE_INVALID_METADATA',
  'STORAGE_INVALID_PATH',
  'STORAGE_WORKER_INTERRUPTED',
  'EXTENSION_STORAGE_BUSY',
  'CREDENTIAL_STORE_UNAVAILABLE',
  'EACCES',
  'EPERM',
  'ENOENT',
  'ENOTDIR',
  'EISDIR',
  'EEXIST',
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EIO',
  'EMFILE',
  'ENFILE',
  'EINVAL',
  'ENAMETOOLONG',
  'ELOOP',
  'EBUSY',
  'EXDEV',
  'ERR_SQLITE_ERROR',
  ...privateDirectoryErrorCodeSchema.options,
])

function allowedCode(code: unknown) {
  return typeof code === 'string' && backupCodes.has(code) ? code : undefined
}

function readStorageBackupError(error: unknown) {
  const detail = readStorageErrorDetail(error)
  const code = (error && typeof error === 'object' && 'code' in error ? allowedCode(error.code) : undefined) ?? (error instanceof Error ? allowedCode(error.message) : undefined)
  const errorCode = (code === 'SNAPSHOT_FAILED' ? allowedCode(detail?.diagnosticCode) : undefined) ?? code ?? 'OPERATION_FAILED'
  if (errorCode === 'SNAPSHOT_ENTRY_LIMIT_EXCEEDED') {
    const facts = backupEntryLimitDetailSchema.safeParse({ count: detail?.count, limit: detail?.limit, topCategories: detail?.topCategories })
    return { errorCode, detail: facts.data }
  }
  if (errorCode === 'STORAGE_SOURCE_CHANGED' || errorCode === 'STORAGE_SPECIAL_FILE') {
    const facts = backupFileDetailSchema.safeParse({ category: detail?.category, stage: detail?.stage })
    return { errorCode, detail: facts.data }
  }
  return { errorCode }
}

export function snapshotWorkerFailure(error: unknown) {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'SNAPSHOT_FAILED'
  const { errorCode, detail } = readStorageBackupError(error)
  const diagnosticCode = code === 'SNAPSHOT_FAILED' && errorCode !== code && errorCode !== 'OPERATION_FAILED' ? errorCode : undefined
  return { error: code, ...(detail || diagnosticCode ? { detail: { ...detail, ...(diagnosticCode ? { diagnosticCode } : {}) } } : {}) }
}

export function storageBackupDiagnostic(error: unknown) {
  const { errorCode, detail } = readStorageBackupError(error)
  if (!detail)
    return { errorCode }
  const kind = 'storage_backup' as const
  if ('count' in detail) {
    const { count, ...summary } = detail
    return { errorCode, count, failure: { kind, ...summary } }
  }
  return { errorCode, failure: { kind, ...detail } }
}
