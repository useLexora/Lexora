import type { SshImportDecision, SshImportProgress, SshImportResult, SshImportSource } from '@buddy-shared/spaces/linuxWorkspace'
import { computed, onScopeDispose, shallowRef } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'

export function useSshImport(added: (alias: string) => void, close: () => void) {
  const api = requireDesktopApi().app.ssh
  const stage = shallowRef<SshImportProgress | { stage: 'installing' | 'scan' }>()
  const failure = shallowRef<Extract<SshImportResult, { status: 'failed' }>['reason']>()
  const canceling = shallowRef(false)
  const canCancel = computed(() => !canceling.value && stage.value?.stage !== 'saving')
  let active: string | undefined
  let back = false

  async function start(source: SshImportSource) {
    if (active)
      return
    const id = crypto.randomUUID()
    active = id
    failure.value = undefined
    back = false
    stage.value = { stage: typeof source === 'string' ? 'connecting' : 'scan' }
    try {
      const result = await api.importHost(source, id, (progress) => {
        if (active === id)
          stage.value = progress
      })
      if (active !== id)
        return
      active = undefined
      canceling.value = false
      if (result.status === 'added')
        added(result.alias)
      else if (result.status === 'failed')
        failure.value = result.reason
      else if (back)
        stage.value = undefined
      else
        close()
    }
    catch {
      if (active === id) {
        active = undefined
        canceling.value = false
        failure.value = 'connection'
      }
    }
  }

  async function decide(decision: SshImportDecision, returnToForm = false) {
    const id = active
    if (!canCancel.value && !failure.value)
      return
    if (!id) {
      if (returnToForm) {
        failure.value = undefined
        stage.value = undefined
      }
      else {
        close()
      }
      return
    }
    if (decision === 'cancel') {
      back = returnToForm
      canceling.value = true
    }
    else {
      stage.value = { stage: decision === 'install' ? 'installing' : decision.action === 'trust' ? 'connecting' : 'saving' }
    }
    try {
      await api.decideImport(id, decision)
    }
    catch {
      if (id === active) {
        active = undefined
        canceling.value = false
        failure.value = 'connection'
        void api.decideImport(id, 'cancel').catch(() => {})
      }
    }
  }

  onScopeDispose(() => {
    if (active)
      void api.decideImport(active, 'cancel').catch(() => {})
    active = undefined
  })
  return { stage, failure, canCancel, canceling, start, decide }
}
