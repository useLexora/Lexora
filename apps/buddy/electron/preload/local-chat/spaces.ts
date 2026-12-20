import type { SpaceChangeNotice } from '../../../shared/spaces/spaceApi'
import type { LocalChatApi } from '../../shared/localChatApi'
import { ipcRenderer } from 'electron'
import { LOCAL_CHAT_IPC_CHANNELS } from '../../shared/localChatApi'
import { subscribe } from '../subscribe'

export function createSpacesApi(): Pick<LocalChatApi, 'spaces'> {
  return {
    spaces: Object.freeze({
      onFilesChanged: listener => subscribe(LOCAL_CHAT_IPC_CHANNELS.spaceFilesChanged, listener),
      mutateFile: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesMutate, JSON.parse(JSON.stringify(input))),
      fileHistory: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesHistory, { ...input }),
      queryFileOperation: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesQuery, { ...input }),
      acknowledgeFileOperation: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesAcknowledge, { ...input }),
      cancelFileOperation: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesCancel, { ...input }),
      onChanged: listener => subscribe<SpaceChangeNotice>(LOCAL_CHAT_IPC_CHANNELS.spacesChanged, listener),
      readDocument: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceDocumentRead, { ...input }),
      saveDocument: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceDocumentSave, { ...input }),
      gitProgram: action => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceGitProgram, action),
      repositoryDiff: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesRepositoryDiff, { ...input }),
      repositoryAction: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesRepositoryAction, { ...input }),
      repository: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesRepository, { ...input }),
      searchDirectory: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesSearch, { ...input }),
      listDirectory: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesList, { ...input }),
      readFile: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesRead, { ...input }),
      revealFile: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesReveal, { ...input }),
      copyFilePath: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spaceFilesCopyPath, { ...input }),
      create: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spacesCreate, input),
      delete: spaceId => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spacesDelete, { spaceId }),
      list: limit => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spacesList, { limit }),
      searchFiles: (spaceId, query) =>
        ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spacesSearchFiles, { spaceId, query }),
      selectDirectory: () => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spacesSelectDirectory),
      update: input => ipcRenderer.invoke(LOCAL_CHAT_IPC_CHANNELS.spacesUpdate, input),
    }),
  }
}
