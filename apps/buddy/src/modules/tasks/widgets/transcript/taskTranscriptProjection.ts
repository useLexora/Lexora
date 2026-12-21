import type { LocalExecutionDetail } from '@buddy-shared/executions/executionPresentationApi'
import type { InjectionKey } from 'vue'
import type { ExecutionGroups } from '../../model/executions/executionGroups'
import type { ChatTranscriptBindings } from '../../model/transcript/chatTranscriptPresentation'
import type { ChatTranscriptRow } from '../../model/transcript/chatTranscriptProjection'
import type BuddyChatMessageList from './BuddyChatMessageList.vue'
import type { ChatMessageScrollAnchor } from './chatMessageViewport'

export interface ActorProcessPresentation {
  rows: readonly ChatTranscriptRow[]
  detail: Pick<LocalExecutionDetail, 'usage' | 'artifacts' | 'changes'> | null
  loading: boolean
  failed: boolean
  incompleteHistory: boolean
}

interface TaskTranscriptFacts {
  list: InstanceType<typeof BuddyChatMessageList>['$props']
  buddies: ReadonlyMap<string, string>
  bindings?: ChatTranscriptBindings
  groups?: ExecutionGroups
  selectedRunId?: string | null
}

export interface TaskTranscriptProjection extends TaskTranscriptFacts {
  anchor: ChatMessageScrollAnchor | null
  current?: () => TaskTranscriptFacts | null
  presentation?: ReadonlyMap<string, ReadonlyMap<string, unknown>>
  processes?: ReadonlyMap<string, ActorProcessPresentation>
  images?: ReadonlyMap<string, string>
}

export const projectedTranscriptKey: InjectionKey<TaskTranscriptProjection> = Symbol('projected-transcript')
export const chatProjectionViewportKey: InjectionKey<HTMLElement> = Symbol('chat-projection-viewport')

export function createMountedTranscriptResources() {
  const processes = new Set<() => readonly [string, ActorProcessPresentation] | null>()
  const images = new Set<() => ReadonlyMap<string, string> | undefined>()
  return {
    processes,
    images,
    capture: () => ({
      processes: new Map([...processes].map(read => read()).filter(item => item !== null)),
      images: new Map([...images].flatMap(read => [...read() ?? []])),
    }),
  }
}

export const mountedTranscriptResourcesKey: InjectionKey<ReturnType<typeof createMountedTranscriptResources>> = Symbol('mounted-transcript-resources')
const sources = new WeakMap<HTMLElement, () => TaskTranscriptProjection | null>()

export function registerTaskTranscript(view: HTMLElement, capture: () => TaskTranscriptProjection | null) {
  sources.set(view, capture)
  return () => {
    if (sources.get(view) === capture)
      sources.delete(view)
  }
}

export function captureTaskTranscript(view: HTMLElement | null) {
  const source = view && sources.get(view)
  const initial = source?.()
  if (!view || !source || !initial)
    return null
  const { conversationId, activeBranchId } = initial.list
  const matchesView = () => view.isConnected && view.dataset.resourceId === conversationId
    && (!view.dataset.resourceBranchId || view.dataset.resourceBranchId === activeBranchId)
  if (!matchesView())
    return null

  return {
    ...initial,
    current: () => {
      if (!matchesView() || sources.get(view) !== source)
        return null
      const facts = initial.current?.()
      return facts?.list.conversationId === conversationId && facts.list.activeBranchId === activeBranchId ? facts : null
    },
  }
}
