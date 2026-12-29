import type { BuddyComposerSourceList, BuddyComposerSourceListResponse } from '@buddy-shared/conversation/composerResource'
import type { ChatComposerContextOptions } from '@/modules/prompt-input'
import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it } from 'vitest'
import { effectScope, shallowRef } from 'vue'
import { useComposerContextOptions } from '../useComposerContextOptions'

function source(name: string, category: 'space' | 'history'): BuddyComposerSourceListResponse {
  return { files: [{ name, label: name, category, description: null, kind: 'file', mimeType: 'text/plain', path: null, sizeBytes: 1, source: { localPath: `/files/${name}` } }] }
}

function fixture(listSources: (input: BuddyComposerSourceList) => Promise<BuddyComposerSourceListResponse>) {
  const scope = effectScope()
  const activeBranchId = shallowRef('branch')
  const updates: string[][] = []
  const controller = new AbortController()
  const { listContextOptions } = scope.run(() => useComposerContextOptions({
    activeBranchId,
    activeConversationId: shallowRef('conversation'),
    draftId: shallowRef('draft'),
    spaceId: shallowRef('space'),
    memberIds: shallowRef([]),
    listSources,
    listBuddies: async () => { throw new Error('Unexpected actor lookup') },
    listSkills: async () => { throw new Error('Unexpected skill lookup') },
    sessionOptions: async () => [{ category: 'sessions', kind: 'sessionGroup', description: null, path: null, label: 'Other', value: 'other' }],
  }))!
  const search = {
    id: crypto.randomUUID(),
    signal: controller.signal,
    tab: 'files' as const,
    onProgress: (value: ChatComposerContextOptions) => updates.push(value.files.map(item => item.label)),
  }
  return { activeBranchId, updates, controller, search, listContextOptions, scope }
}

describe('composer source delivery', () => {
  it('shows available files before slow history, keeps group order and preserves other groups across directory continuations', async () => {
    const history = deferred<BuddyComposerSourceListResponse>()
    const f = fixture(async ({ section, continuation }) => {
      if (section === 'history')
        return history.promise
      if (section === 'artifacts')
        throw new Error('Unavailable catalogue')
      if (continuation)
        return source('nested.txt', 'space')
      return { ...source('current.txt', 'space'), directory: { path: '/files', status: 'ready', hasMore: false, scan: 'scanning' } }
    })
    try {
      const pending = f.listContextOptions('', true, undefined, undefined, f.search)
      await expect.poll(() => f.updates).toContainEqual(['current.txt'])
      history.resolve(source('old.txt', 'history'))
      const result = await pending
      expect(result.files.map(file => file.label)).toEqual(['current.txt', 'old.txt'])
      const next = await result.refreshDirectory!()
      expect(next.files.map(file => file.label)).toEqual(['nested.txt', 'old.txt'])
      expect(next.sessions).toBeUndefined()
    }
    finally { f.scope.stop() }
  })

  it('does not show history above a still pending working directory', async () => {
    const directory = deferred<BuddyComposerSourceListResponse>()
    const history = deferred<void>()
    const f = fixture(async ({ section }) => {
      if (section === 'directory')
        return directory.promise
      history.resolve()
      return section === 'history' ? source('previous.txt', 'history') : { files: [] }
    })
    try {
      const pending = f.listContextOptions('', false, undefined, undefined, f.search)
      await history.promise
      directory.resolve(source('first.txt', 'space'))
      const result = await pending
      expect(f.updates[0]).toEqual(['first.txt'])
      expect(result.files.map(file => file.label)).toEqual(['first.txt', 'previous.txt'])
    }
    finally { f.scope.stop() }
  })

  it.each(['branch', 'cancel'] as const)('drops pending results on %s and keeps session browsing independent of files', async (reason) => {
    const files = deferred<BuddyComposerSourceListResponse>()
    const f = fixture(() => files.promise)
    try {
      const sessions = await f.listContextOptions('', false, undefined, undefined, { ...f.search, tab: 'sessions' })
      expect(sessions.sessions?.map(item => item.label)).toEqual(['Other'])
      const pending = f.listContextOptions('note', false, undefined, undefined, f.search)
      if (reason === 'branch')
        f.activeBranchId.value = 'other'
      else
        f.controller.abort()
      files.resolve(source('stale.txt', 'space'))
      expect((await pending).files).toEqual([])
      expect(f.updates.flat()).toEqual([])
    }
    finally { f.scope.stop() }
  })
})
