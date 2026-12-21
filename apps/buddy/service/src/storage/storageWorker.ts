import type { StorageMigrationInput } from './StorageMigration'
import { parentPort, workerData } from 'node:worker_threads'
import { snapshotWorkerFailure } from '../../../platform/storage/storageBackupDiagnostic'
import { readStorageMigrationDiagnostic, runStorageMigration } from './StorageMigration'
import { finalizeStorageSnapshot, stageStorageSnapshot } from './StorageSnapshots'

const controller = new AbortController()
parentPort!.on('message', (message: unknown) => {
  if (message === 'cancel')
    controller.abort()
})
if (workerData.kind === 'snapshot') {
  const report = (progress: unknown) => parentPort!.postMessage({ progress })
  void (async () => {
    const staged = await stageStorageSnapshot(workerData.root, workerData.dataId, controller.signal, report, workerData.privateDirectoriesExecutable, workerData.options, workerData.encryptedCredentials)
    parentPort!.postMessage({ staged: true })
    const snapshot = await finalizeStorageSnapshot(staged, controller.signal, report)
    parentPort!.postMessage({ snapshot })
  })().catch((error) => {
    parentPort!.postMessage(snapshotWorkerFailure(error))
  }).finally(() => parentPort!.close())
}
else {
  void runStorageMigration(workerData as StorageMigrationInput, controller.signal, progress => parentPort!.postMessage({ progress })).then(() => {
    parentPort!.postMessage({ done: true })
  }, (error: unknown) => {
    parentPort!.postMessage({ done: false, failure: readStorageMigrationDiagnostic(error) })
  }).finally(() => parentPort!.close())
}
