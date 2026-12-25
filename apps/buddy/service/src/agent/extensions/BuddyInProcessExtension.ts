import type { InlineExtension } from '../contracts/session'

export interface BuddyInProcessExtension {
  factory: Exclude<InlineExtension, (...arguments_: never[]) => unknown>['factory']
  hidden?: boolean
  name: `lexora-${string}`
}
