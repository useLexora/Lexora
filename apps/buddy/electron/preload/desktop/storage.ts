import type { StorageApi } from '../../../shared/storage/storageApi'
import type { SyncApi } from '../../../shared/sync/syncApi'
import { ipcRenderer } from 'electron'
import { STORAGE_CHANGED, STORAGE_CHANNEL } from '../../../shared/storage/storageApi'
import { SYNC_CHANGED, SYNC_CHANNEL } from '../../../shared/sync/syncApi'
import { subscribe } from '../subscribe'

export function createSyncApi(): SyncApi {
  return Object.freeze<SyncApi>({
    selectAdapter: adapter => ipcRenderer.invoke(SYNC_CHANNEL, { action: 'selectAdapter', adapter }),
    setFrequency: frequency => ipcRenderer.invoke(SYNC_CHANNEL, { action: 'frequency', frequency }),
    backupNow: (options, configuration) => ipcRenderer.invoke(SYNC_CHANNEL, { action: 'backupNow', options: { ...options, scopes: [...options.scopes] }, ...(configuration ? { configuration: { frequency: configuration.frequency, connection: { ...configuration.connection } } } : {}) }),
    testConnection: connection => ipcRenderer.invoke(SYNC_CHANNEL, { action: 'testConnection', connection: { ...connection } }),
    credential: id => ipcRenderer.invoke(SYNC_CHANNEL, { action: 'credential', id }),
    state: () => ipcRenderer.invoke(SYNC_CHANNEL, { action: 'state' }),
    setEnabled: enabled => ipcRenderer.invoke(SYNC_CHANNEL, { action: 'setEnabled', enabled }),
    onChanged: listener => subscribe(SYNC_CHANGED, listener),
  })
}

export function createStorageApi(): StorageApi {
  return Object.freeze<StorageApi>({
    prune: () => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'prune' }),
    delete: id => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'delete', id }),
    snapshots: () => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'snapshots' }),
    snapshot: options => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'snapshot', options }),
    restore: (id, options) => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'restore', id, options }),
    import: () => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'import' }),
    export: id => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'export', id }),
    onProgress: listener => subscribe(STORAGE_CHANGED, listener),
    summary: () => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'summary' }),
    usage: () => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'usage' }),
    choose: () => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'choose' }),
    open: () => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'open' }),
    relocate: target => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'relocate', target }),
    cancel: () => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'cancel' }),
    restart: () => ipcRenderer.invoke(STORAGE_CHANNEL, { action: 'restart' }),
  })
}
