import type { SshImportProgress, SshImportResult } from '@buddy-shared/spaces/linuxWorkspace'
import { computed, onMounted, onScopeDispose, shallowRef } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'

type ImportState = SshImportProgress | { stage: 'connecting' | 'installing' }

export function useSshImport(alias: string, finish: (added: boolean) => void) {
  const api = requireDesktopApi().app.ssh
  const state = shallowRef<ImportState>({ stage: 'connecting' })
  const failure = shallowRef<Extract<SshImportResult, { status: 'failed' }>['reason']>()
  const canceling = shallowRef(false)
  const canCancel = computed(() => !canceling.value && (state.value.stage !== 'saving' || !!failure.value))
  let active: string | undefined

  async function start() {
    if (active)
      return
    const id = crypto.randomUUID()
    active = id
    failure.value = undefined
    canceling.value = false
    state.value = { stage: 'connecting' }
    try {
      const result = await api.importHost(alias, id, (progress) => {
        if (active === id)
          state.value = progress
      })
      if (active !== id)
        return
      active = undefined
      canceling.value = false
      if (result.status === 'failed')
        failure.value = result.reason
      else
        finish(result.status === 'added')
    }
    catch {
      if (active === id) {
        active = undefined
        canceling.value = false
        failure.value = 'connection'
      }
    }
  }

  async function decide(decision: 'install' | 'cancel') {
    const id = active
    if (!canCancel.value)
      return
    if (!id)
      return finish(false)
    if (decision === 'cancel')
      canceling.value = true
    else
      state.value = { stage: 'installing' }
    try {
      await api.decideImport(id, decision)
    }
    catch {
      if (id === active) {
        active = undefined
        canceling.value = false
        failure.value = 'connection'
      }
    }
  }

  onMounted(start)
  onScopeDispose(() => {
    if (active && canCancel.value)
      void api.decideImport(active, 'cancel').catch(() => {})
    active = undefined
  })
  return { state, failure, canCancel, canceling, start, decide }
}
