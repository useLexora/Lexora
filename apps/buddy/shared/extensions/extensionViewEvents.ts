import type { EventSnapshot } from '../events/eventTypes'
import type { ReadonlyJsonValue } from '../workbench/workbenchState'
import type { AnchorGeometry, MountGeometry } from '../workbench/workbenchUi'
import type { ExtensionDataSnapshot } from './extensionData'

export interface ViewEnvironment {
  readonly language: string
  readonly colorScheme: 'light' | 'dark'
  readonly themeRevision?: number
  readonly fileIconRevision?: number
  readonly colors: Readonly<Record<string, string>>
}
export interface ExtensionDataEvents {
  'data:changed': { readonly id: string, readonly snapshot: ExtensionDataSnapshot | null }
}
export interface ViewStateEvents {
  'workspace:changed': Record<string, never>
  'workspace:diff:requested': { readonly id: string, readonly key: string, readonly path: string }
  'view:settings-header-action:activated': { readonly id: string }
  'view:visibility:changed': { readonly visible: boolean }
  'view:environment:changed': { readonly environment: ViewEnvironment }
}
export interface ViewGeometryEvents {
  'view:mount:changed': { readonly mount: EventSnapshot<MountGeometry> }
  'view:anchor:changed': { readonly anchor: EventSnapshot<AnchorGeometry> }
}
export interface ViewMessageEvents {
  'view:message:received': { readonly message: ReadonlyJsonValue }
}
