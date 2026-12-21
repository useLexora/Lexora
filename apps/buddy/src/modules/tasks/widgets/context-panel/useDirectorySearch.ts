import type { FileSearch, FileSearchResult, SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { WorkspaceFilesApi } from './useWorkspaceFilePreview'
import type { WorkingCopyService } from '@/workbench/services/WorkingCopyService'
import { computed, reactive, shallowRef, watch } from 'vue'
import { fileResourceId } from '@/workbench/common/workbench'

export type SearchHit = FileSearchResult['hits'][number]

export function createDirectorySearch() {
  return reactive({
    query: '',
    names: false,
    caseSensitive: false,
    wholeWord: false,
    regexp: false,
    replacing: false,
    replacement: '',
    preserveCase: false,
    filters: false,
    history: { include: [] as string[], exclude: [] as string[] },
    include: '',
    exclude: '',
    onlyOpen: false,
    useIgnore: true,
  })
}

export interface DirectorySearchProps {
  target: SpaceFileTarget
  api: WorkspaceFilesApi
  paths: readonly string[]
  search: ReturnType<typeof createDirectorySearch>
}

async function replaceFile(api: WorkspaceFilesApi, copies: WorkingCopyService, target: SpaceFileTarget, hits: SearchHit[]) {
  const document = await api.readDocument(target)
  const resource = { scheme: 'file', id: fileResourceId(target), data: { ...target } }
  const copy = copies.get(resource)
  if (copy?.dirty || copy?.conflict || copy?.saving || copy?.loading || copies.isBlocked(resource))
    return false
  const chunks: string[] = []
  let cursor = 0
  for (const { edit, length } of hits) {
    if (!edit || edit.etag !== document.etag || edit.start < cursor || length === undefined || edit.start + length > document.text.length)
      return false
    chunks.push(document.text.slice(cursor, edit.start), edit.text)
    cursor = edit.start + length
  }
  chunks.push(document.text.slice(cursor))
  const text = chunks.join('')
  if (text === document.text)
    return true
  const release = copies.guard(item => item.scheme === 'file' && item.id === resource.id)
  try {
    const result = await api.saveDocument({ ...target, text, etag: document.etag, operationId: crypto.randomUUID() })
    if (result.status !== 'saved')
      return false
  }
  finally {
    release()
  }
  await copies.refresh(resource)
  return true
}

export function useDirectorySearch(props: DirectorySearchProps, copies: WorkingCopyService) {
  const session = crypto.randomUUID()
  const result = shallowRef<FileSearchResult>()
  const loading = shallowRef(false)
  const failed = shallowRef(false)
  const refresh = shallowRef(0)
  const writing = shallowRef(false)
  const confirmation = shallowRef<SearchHit[]>()
  const hits = computed(() => result.value?.hits ?? [])
  const request = computed<FileSearch>(() => {
    const { spaceId, directoryId, revision } = props.target
    const s = props.search
    return {
      spaceId,
      directoryId,
      revision,
      session,
      path: '',
      query: s.query,
      names: s.names,
      caseSensitive: s.caseSensitive,
      regexp: s.regexp,
      wholeWord: !s.names && s.wholeWord,
      include: s.include,
      exclude: s.exclude,
      disregardIgnore: !s.useIgnore,
      paths: s.onlyOpen ? [...props.paths] : undefined,
      replacement: !s.names && s.replacing ? s.replacement : undefined,
      preserveCase: s.preserveCase,
    }
  })
  watch([() => JSON.stringify(request.value), refresh], (_, __, cleanup) => {
    const input = request.value
    let current = true
    result.value = undefined
    confirmation.value = undefined
    failed.value = false
    loading.value = !!input.query
    if (!loading.value)
      return
    let pending = false
    const timer = setTimeout(async () => {
      pending = true
      try {
        const response = await props.api.searchDirectory(input)
        if (current)
          result.value = response
      }
      catch {
        if (current)
          failed.value = true
      }
      finally {
        pending = false
        if (current)
          loading.value = false
      }
    }, 160)
    cleanup(() => {
      current = false
      clearTimeout(timer)
      if (pending)
        void props.api.searchDirectory({ ...input, query: '' }).catch(() => {})
    })
  }, { immediate: true })

  async function replace(matches: SearchHit[]) {
    if (writing.value || !matches.length || matches.some(item => !item.edit || !hits.value.includes(item)))
      return []
    const { directoryId, revision, spaceId } = request.value
    const skipped: string[] = []
    const files = Map.groupBy(matches, item => item.path)
    writing.value = true
    confirmation.value = undefined
    try {
      for (const [path, edits] of files) {
        const saved = await replaceFile(props.api, copies, { directoryId, revision, spaceId, path }, edits).catch(() => false)
        if (!saved)
          skipped.push(path)
      }
    }
    finally {
      writing.value = false
      refresh.value++
    }
    return skipped
  }
  return { hits, result, loading, failed, refresh, writing, confirmation, replace }
}
