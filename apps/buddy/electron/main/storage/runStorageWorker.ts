import type { StorageErrorDetail } from '../../../platform/storage/storageFiles'
import type { BackupOptions } from '../../../shared/storage/backupScope'
import type { SnapshotManifest } from '../../../shared/storage/snapshot'
import type { StorageProgress } from '../../../shared/storage/storageApi'
import process from 'node:process'
import { Worker } from 'node:worker_threads'
import { app } from 'electron'
import { resolveBuddySession } from '../../../platform/native/nativeHost'
import { storageError } from '../../../platform/storage/storageFiles'

// Storage workers can upgrade a pre-v51 profile or backup before the local
// service starts. Resolve its native session reader from the same app bundle.
export function startStorageWorker(workerData: unknown): Worker {
  const binding = resolveBuddySession({ appPath: app.getAppPath(), resourcesPath: process.resourcesPath, isPackaged: app.isPackaged })
  return new Worker(new URL('./storage-worker.js', import.meta.url), {
    env: { ...process.env, LEXORA_BUDDY_SESSION: binding },
    workerData,
  })
}

export interface SnapshotWorkerHandle {
  staged: Promise<void>
  completed: Promise<SnapshotManifest>
}

export function startSnapshotWorker(root: string, dataId: string, report: (progress: StorageProgress) => void, signal: AbortSignal, privateDirectoriesExecutable?: string, options?: BackupOptions & { automatic?: string }, encryptedCredentials?: Uint8Array): SnapshotWorkerHandle {
  signal.throwIfAborted()
  const staged = Promise.withResolvers<void>()
  const completed = Promise.withResolvers<SnapshotManifest>()
  // Avoid unhandled rejections if completed fails before the caller awaits it.
  completed.promise.catch(() => {})
  staged.promise.catch(() => {})
  const worker = startStorageWorker({ kind: 'snapshot', root, dataId, privateDirectoriesExecutable, options, encryptedCredentials })
  const cancel = () => worker.postMessage('cancel')
  signal.addEventListener('abort', cancel, { once: true })
  let stagedSettled = false
  let completedSettled = false
  const rejectBoth = (error: unknown) => {
    if (!stagedSettled) {
      stagedSettled = true
      staged.reject(error)
    }
    if (!completedSettled) {
      completedSettled = true
      completed.reject(error)
    }
  }
  worker.on('message', (message: {
    progress?: StorageProgress
    staged?: boolean
    snapshot?: SnapshotManifest
    error?: string
    detail?: StorageErrorDetail
  }) => {
    if (message.progress)
      report(message.progress)
    if (message.staged && !stagedSettled) {
      stagedSettled = true
      staged.resolve()
    }
    if (message.snapshot) {
      if (!stagedSettled) {
        stagedSettled = true
        staged.resolve()
      }
      if (!completedSettled) {
        completedSettled = true
        completed.resolve(message.snapshot)
      }
    }
    if (message.error)
      rejectBoth(storageError(message.error, message.detail))
  })
  worker.on('error', rejectBoth)
  worker.on('exit', () => {
    signal.removeEventListener('abort', cancel)
    if (!completedSettled)
      rejectBoth(new Error('STORAGE_WORKER_INTERRUPTED'))
  })
  return { staged: staged.promise, completed: completed.promise }
}

export function runSnapshotWorker(root: string, dataId: string, report: (progress: StorageProgress) => void, signal: AbortSignal, privateDirectoriesExecutable?: string, options?: BackupOptions & { automatic?: string }, encryptedCredentials?: Uint8Array): Promise<SnapshotManifest> {
  return startSnapshotWorker(root, dataId, report, signal, privateDirectoriesExecutable, options, encryptedCredentials).completed
}
