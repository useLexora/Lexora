import type { LocalChatIpcContext } from './registrar'
import { clipboard, shell } from 'electron'
import { validationRequestSchemas } from '../../../shared/runtime/apiValidation'
import { linuxWorkspaceOf, parseWslNetworkPath } from '../../../shared/spaces/linuxWorkspace'
import { gitProgramActionSchema } from '../../../shared/spaces/repository'
import { spacesRequestSchemas, spacesRpc } from '../../../shared/spaces/spaceApi'
import { repositoryActionRequestSchema, repositoryDiffRequestSchema, repositoryRequestSchema, spaceDirectoryRequestSchema, spaceFilesRpc, spaceFileTargetSchema, spaceSaveDocumentSchema } from '../../../shared/spaces/spaceFileApi'
import { LOCAL_CHAT_IPC_CHANNELS } from '../../shared/localChatApi'
import { translateDesktopNative } from '../desktopNativeI18n'
import { SpaceDirectorySelectionLedger } from '../spaceDirectorySelections'
import { selectPaths } from './nativeSelection'

export function registerSpacesIpc(context: LocalChatIpcContext): void {
  const { handle, request, options } = context
  const spaceDirectorySelections = options.spaceDirectorySelections ?? new SpaceDirectorySelectionLedger()
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesMutate, (_event, input) => request(spaceFilesRpc.mutate, spaceFilesRpc.mutate.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesHistory, (_event, input) => request(spaceFilesRpc.history, spaceFilesRpc.history.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesQuery, (_event, input) => request(spaceFilesRpc.query, spaceFilesRpc.query.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesAcknowledge, (_event, input) => request(spaceFilesRpc.acknowledge, spaceFilesRpc.acknowledge.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesCancel, (_event, input) => request(spaceFilesRpc.cancel, spaceFilesRpc.cancel.input.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.spaceDocumentRead, (_event, input) => request(spaceFilesRpc.readDocument, spaceFileTargetSchema.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceDocumentSave, (_event, input) => request(spaceFilesRpc.saveDocument, spaceSaveDocumentSchema.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceGitProgram, async (_event, input) => {
    const action = gitProgramActionSchema.parse(input)
    const settings = options.gitProgram
    if (!settings)
      throw new Error('FILE_UNSUPPORTED')
    let configured = action === 'reset' ? undefined : settings.current()
    if (action === 'select') {
      const [selected] = await selectPaths(options.getWindow(), {
        title: translateDesktopNative(options.getLanguage(), 'selectGitProgram'),
        defaultPath: configured,
        properties: ['openFile'],
      })
      if (!selected)
        return null
      configured = selected
    }
    const program = await request(spaceFilesRpc.gitProgram, { executable: configured })
    if (action === 'select' && !program)
      return 'invalid'
    if (action !== 'detect' && settings.current() !== configured)
      await settings.save(configured)
    return { configured, program }
  })
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesRepositoryDiff, (_event, input) => request(spaceFilesRpc.repositoryDiff, {
    ...repositoryDiffRequestSchema.parse(input),
    executable: options.gitProgram?.current(),
  }))
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesRepositoryAction, (_event, input) => request(spaceFilesRpc.repositoryAction, {
    ...repositoryActionRequestSchema.parse(input),
    executable: options.gitProgram?.current(),
  }))
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesRepository, (_event, input) => request(spaceFilesRpc.repository, {
    ...repositoryRequestSchema.parse(input),
    executable: options.gitProgram?.current(),
  }))
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesSearch, (_event, input) => request(spaceFilesRpc.search, spaceFilesRpc.search.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesList, (_event, input) => request(spaceFilesRpc.list, spaceDirectoryRequestSchema.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesRead, (_event, input) => request(spaceFilesRpc.read, spaceFileTargetSchema.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesCopyPath, async (_event, input) => {
    const target = await request(spaceFilesRpc.locate, spaceFileTargetSchema.parse(input))
    clipboard.writeText(target.path)
  })
  handle(LOCAL_CHAT_IPC_CHANNELS.spaceFilesReveal, async (_event, input) => {
    const target = await request(spaceFilesRpc.locate, spaceFileTargetSchema.parse(input))
    if (target.shellPath === null)
      throw new Error('REMOTE_REVEAL_UNAVAILABLE')
    if (target.kind === 'file') {
      shell.showItemInFolder(target.shellPath ?? target.path)
      return
    }
    const error = await shell.openPath(target.shellPath ?? target.path)
    if (error)
      throw new Error(error)
  })
  handle(LOCAL_CHAT_IPC_CHANNELS.spacesCreate, (_event, input) => {
    const parsed = spacesRequestSchemas.spaceCreate.parse(input)
    return request(spacesRpc.create, withSpaceDirectorySelection(parsed, spaceDirectorySelections))
  })

  handle(LOCAL_CHAT_IPC_CHANNELS.spacesDelete, (_event, input) => request(spacesRpc.delete, spacesRequestSchemas.spaceId.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.spacesList, (_event, input) => request(spacesRpc.list, validationRequestSchemas.limit.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.spacesSearchFiles, (_event, input) => request(spacesRpc.searchFiles, spacesRequestSchemas.spaceFileSearch.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.spacesSelectDirectory, async () => {
    const paths = await selectPaths(options.getWindow(), {
      properties: ['openDirectory'],
      title: translateDesktopNative(options.getLanguage(), 'selectSpaceDirectory'),
    })
    const selected = paths[0] ?? null
    if (selected && !parseWslNetworkPath(selected))
      spaceDirectorySelections.issue(selected)
    return selected
  })

  handle(LOCAL_CHAT_IPC_CHANNELS.spacesUpdate, (_event, input) => {
    const parsed = spacesRequestSchemas.spaceUpdate.parse(input)
    return request(spacesRpc.update, withSpaceDirectorySelection(parsed, spaceDirectorySelections))
  })
}

function withSpaceDirectorySelection<SpaceInput extends {
  wsl?: import('../../../shared/spaces/linuxWorkspace').WslWorkspace
  ssh?: import('../../../shared/spaces/linuxWorkspace').SshWorkspace
  primaryDirectory: { root: string } | null
  additionalDirectoryChanges?: { add: string[], remove: string[] }
}>(
  input: SpaceInput,
  selections: SpaceDirectorySelectionLedger,
): SpaceInput & { primaryDirectorySelectionVerified: boolean, additionalDirectorySelectionsVerified: boolean } {
  const workspace = linuxWorkspaceOf(input)
  return {
    ...input,
    additionalDirectorySelectionsVerified: selections.consumeAll(input.additionalDirectoryChanges?.add ?? [], workspace),
    primaryDirectorySelectionVerified: input.primaryDirectory
      ? selections.consume(input.primaryDirectory.root, workspace)
      : false,
  }
}
