import type { StorageMigrationInput } from './StorageMigration'
import { parentPort, workerData } from 'node:worker_threads'
import { snapshotWorkerFailure } from '../../../platform/storage/storageBackupDiagnostic'
import { readStorageMigrationDiagnostic, runStorageMigration } from './StorageMigration'
import { createStorageSnapshot } from './StorageSnapshots'

const controller = new AbortController()
parentPort!.on('message', (message: unknown) => {
  if (message === 'cancel')
    controller.abort()
})
if (workerData.kind === 'snapshot') {
  void createStorageSnapshot(workerData.root, workerData.dataId, controller.signal, progress => parentPort!.postMessage({ progress }), workerData.privateDirectoriesExecutable, workerData.options, workerData.encryptedCredentials).then(snapshot => parentPort!.postMessage({ snapshot }), (error) => {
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
