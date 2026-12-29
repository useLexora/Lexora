import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { BuddyComposerSourceList, BuddyComposerSourceListResponse } from '@buddy-shared/conversation/composerResource'
import type { Ref } from 'vue'
import type { ComposerContextLoader } from './typing'
import type { ChatComposerContextOptions, ChatComposerSessionScope, ChatPromptContextOption } from '@/modules/prompt-input'
import { isSkillAvailable, skillInvocationName } from '@buddy-shared/skills/skillApi'
import { onScopeDispose, watch } from 'vue'
import { createActorContextOptions } from '../../model/composer/actorContextOptions'

interface ComposerContextOptions {
  activeBranchId: Readonly<Ref<string | null>>
  activeConversationId: Readonly<Ref<string | null>>
  draftId: Readonly<Ref<string>>
  spaceId: Readonly<Ref<string | null>>
  sessionOptions?: (query: string, scope?: ChatComposerSessionScope) => Promise<readonly ChatPromptContextOption[]>
  listSources: LocalChatApi['composerResources']['listSources']
  listSkills: LocalChatApi['skills']['list']
  listBuddies: LocalChatApi['buddies']['list']
  memberIds: Readonly<Ref<readonly string[]>>
}

function fileOptions(result: BuddyComposerSourceListResponse): ChatPromptContextOption[] {
  return result.files.map(file => ({
    category: file.category,
    description: null,
    fileName: file.name,
    fileMetadata: file.sizeBytes === null
      ? undefined
      : {
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
          createdAt: file.history?.createdAt,
          messageNumber: file.history?.messageNumber,
          nameSource: file.nameSource,
        },
    kind: 'file',
    entryKind: file.kind,
    label: file.label,
    path: file.path,
    value: JSON.stringify(file.source),
    source: file.source,
  }))
}

export function useComposerContextOptions(options: ComposerContextOptions) {
  let scopeVersion = 0
  watch([options.activeBranchId, options.activeConversationId, options.draftId, options.spaceId], () => {
    scopeVersion += 1
  }, { flush: 'sync' })
  onScopeDispose(() => {
    scopeVersion += 1
  })

  const listContextOptions: ComposerContextLoader = async (fileQuery, deepSearch = false, sessionScope, entryKind, search) => {
    const current = scopeVersion
    const isCurrent = () => current === scopeVersion && !search?.signal.aborted
    const spaceId = options.spaceId.value
    const empty = { files: [], skills: [] }
    if (fileQuery === null) {
      const catalog = await options.listSkills(spaceId, true)
      if (!isCurrent())
        return empty
      return {
        files: [],
        skills: catalog.skills.filter(isSkillAvailable).map(skill => ({
          description: skill.plugin ? `${skill.plugin.extensionName} · ${skill.plugin.extensionId}\n${skill.description}` : skill.description,
          kind: 'skill',
          label: skillInvocationName(skill),
          path: null,
          value: skillInvocationName(skill),
          skillScope: skill.source,
          skillPlugin: skill.plugin,
          skill: { id: skill.id, name: skillInvocationName(skill), revision: skill.referenceRevision ?? skill.revision },
        })),
      }
    }
    const tab = sessionScope ? 'sessions' : entryKind ? 'files' : search?.tab ?? 'all'
    const request: BuddyComposerSourceList = {
      branchId: options.activeBranchId.value,
      conversationId: options.activeConversationId.value,
      draftId: options.draftId.value,
      query: fileQuery,
      deepSearch,
      entryKind,
      spaceId,
      searchSession: search?.id,
    }
    const files = { directory: [] as ChatPromptContextOption[], history: [] as ChatPromptContextOption[], artifacts: [] as ChatPromptContextOption[] }
    let context: ChatComposerContextOptions = empty
    const sections: Promise<(() => void) | void>[] = []
    let failure: unknown
    function enqueue<T>(result: Promise<T>, apply: (value: T) => void) {
      sections.push(result.then(value => () => apply(value), (error) => {
        failure ??= error
      }))
    }
    async function refreshDirectory(): Promise<ChatComposerContextOptions> {
      const result = await options.listSources({ ...request, section: 'directory', continuation: true })
      if (!isCurrent())
        return empty
      applyFiles('directory', result)
      return context
    }
    function applyFiles(section: keyof typeof files, result: BuddyComposerSourceListResponse) {
      files[section] = fileOptions(result)
      context = {
        ...context,
        ...section === 'directory'
          ? {
              directory: result.directory,
              refreshDirectory: result.directory?.scan === 'scanning' ? () => refreshDirectory() : undefined,
            }
          : {},
        files: [...files.directory, ...files.history, ...files.artifacts],
      }
    }
    if ((tab === 'all' || tab === 'actors') && options.memberIds.value.length) {
      enqueue(options.listBuddies(), ({ buddies }) => {
        const actors = createActorContextOptions(buddies.filter(buddy => options.memberIds.value.includes(buddy.id)), fileQuery)
        if (actors.length)
          context = { ...context, actors }
      })
    }
    if (tab === 'all' || tab === 'files') {
      const sources: Array<keyof typeof files> = request.conversationId ? ['directory', 'history', 'artifacts'] : ['directory']
      for (const section of sources)
        enqueue(options.listSources({ ...request, section, continuation: false }), result => applyFiles(section, result))
    }
    if ((tab === 'all' || tab === 'sessions') && options.sessionOptions) {
      enqueue(options.sessionOptions(fileQuery, sessionScope), (sessions) => {
        if (sessions.length)
          context = { ...context, sessions: sessions.slice(0, 100), hasMoreSessions: sessions.length > 100 }
      })
    }
    for (const section of sections) {
      const apply = await section
      if (!isCurrent())
        return empty
      const previous = context
      apply?.()
      if (previous !== context)
        search?.onProgress(context)
    }
    if (failure && !context.files.length && !context.actors?.length && !context.sessions?.length && !context.directory)
      throw failure
    return context
  }

  return { listContextOptions }
}
