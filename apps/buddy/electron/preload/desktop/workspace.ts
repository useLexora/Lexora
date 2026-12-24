import type { SshImportProgress } from '../../../shared/spaces/linuxWorkspace'
import type { DesktopSshApi, DesktopWorkspaceRuntimeApi, DesktopWslApi } from '../../shared/desktopWorkspaceApi'
import { ipcRenderer } from 'electron'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopIpc'
import { subscribe } from '../subscribe'

export function createSshApi(): DesktopSshApi {
  return Object.freeze<DesktopSshApi>({
    listHosts: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.sshListHosts),
    candidates: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.sshCandidates),
    async importHost(source, id, progress) {
      const stop = subscribe<{ id: string, state: SshImportProgress }>(DESKTOP_IPC_CHANNELS.sshImportProgress, (event) => {
        if (event.id === id)
          progress(event.state)
      })
      try {
        return await ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.sshImportHost, source, id)
      }
      finally {
        stop()
      }
    },
    decideImport: (id, decision) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.sshImportDecision, id, decision),
    passwordConfigured: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.sshPasswordConfigured),
    passwordChange: change => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.sshPasswordChange, change),
    updateHost: (change, protection) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.sshUpdateHost, change, protection),
    test: (alias, password) => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.sshTest, alias, password),
    browse: input => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.sshBrowse, input),
    checkBinding: input => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.sshCheckBinding, input),
    confirmFolders: input => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.sshConfirmFolders, input),
  })
}

export function createWorkspaceRuntimeApi(): DesktopWorkspaceRuntimeApi {
  return Object.freeze<DesktopWorkspaceRuntimeApi>({
    inspect: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.workspaceRuntimeInspect),
    access: input => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.workspaceRuntimeAccess, input),
    async manage(action, progress) {
      if (!progress)
        return ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.workspaceRuntimeManage, action)
      const id = crypto.randomUUID()
      const stop = subscribe<{ id: string, percent: number }>(DESKTOP_IPC_CHANNELS.workspaceRuntimeProgress, (event) => {
        if (event.id === id)
          progress(event.percent)
      })
      try {
        return await ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.workspaceRuntimeManage, action, id)
      }
      finally {
        stop()
      }
    },
  })
}

export function createWslApi(platform: NodeJS.Platform): DesktopWslApi {
  return Object.freeze<DesktopWslApi>({
    supported: platform === 'win32',
    confirmFolders: input => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.wslConfirmFolders, input),
    checkBinding: input => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.wslCheckBinding, input),
    browse: input => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.wslBrowse, input),
    listDistributions: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.wslListDistributions),
    prepare: distributionId => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.wslPrepare, distributionId),
    installLocal: distributionId => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.wslPrepare, distributionId, 'file'),
  })
}
