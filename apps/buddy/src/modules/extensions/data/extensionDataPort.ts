import type { ExtensionViewInput } from '@buddy-shared/extensions/extensionApi'
import type { ExtensionDataSource } from '@buddy-shared/extensions/extensionData'
import type { TextComparison, WorkspaceComparison, WorkspaceConfirmation } from '@buddy-shared/extensions/extensionWorkspace'
import type { ExtensionDataBinding } from './ExtensionDataClient'

export type { ExtensionDataBinding } from './ExtensionDataClient'
export interface ExtensionDataPort {
  workspace?: (input: ExtensionViewInput) => {
    local: boolean
    dirty: (paths: string[]) => boolean
    confirm: (prompt: WorkspaceConfirmation, signal: AbortSignal) => Promise<boolean>
    openFile: (path: string) => Promise<boolean>
    openDiff: (item: WorkspaceComparison, read: () => Promise<TextComparison>) => boolean
    closeDiffs: () => void
  } | undefined
  binding: (input: ExtensionViewInput, source: ExtensionDataSource) => ExtensionDataBinding | null
  observeChanges: (input: ExtensionViewInput, listener: () => void) => () => void
}
