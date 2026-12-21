import type { Ref } from 'vue'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { useDialog } from 'naive-ui'
import { workbenchLabels } from '@/workbench/common/workbenchLabels'
import { confirmViewClose } from './closeConfirmation'

export function useWorkbenchDialogs(language: Readonly<Ref<BuddyLocale>>) {
  const dialog = useDialog()
  const labels = () => workbenchLabels(language.value)
  async function promptUnsentDraftAction(windowId?: string, signal?: AbortSignal): Promise<'split' | 'discard' | 'cancel'> {
    const text = labels()
    let selected: 'split' | 'discard' = 'split'
    const accepted = await confirmViewClose({ title: text.unsentDraftPrompt, content: text.unsentDraftDetail, cancel: text.cancel, choices: [
      { label: text.discardDraft, type: 'error', accept: () => { selected = 'discard' } },
      { label: text.splitOpen, type: 'primary' },
    ] }, windowId, signal)
    return accepted ? selected : 'cancel'
  }

  function promptUnsentDraftCloseAction(windowId?: string, signal?: AbortSignal): Promise<boolean> {
    const text = labels()
    return confirmViewClose({ title: text.unsentDraftPrompt, content: text.unsentDraftCloseDetail, cancel: text.cancel, choices: [{ label: text.discardDraft, type: 'error' }] }, windowId, signal)
  }

  function confirmSaveFiles(paths: readonly string[]): Promise<boolean> {
    return new Promise((resolve) => {
      const chinese = language.value === 'zh-CN'
      dialog.warning({ title: chinese ? '先保存打开的文件' : 'Save open files first', content: `${chinese ? '这些文件有未保存的修改：' : 'These files have unsaved changes:'}\n${[...new Set(paths)].join('\n')}`, positiveText: chinese ? '保存并继续' : 'Save and continue', negativeText: chinese ? '取消' : 'Cancel', onPositiveClick: () => resolve(true), onNegativeClick: () => resolve(false), onClose: () => resolve(false), onMaskClick: () => resolve(false), onEsc: () => resolve(false) })
    })
  }

  function confirmFileClose(title: string, actions: { discard: () => void, save: () => Promise<boolean> }, windowId?: string, signal?: AbortSignal): Promise<boolean> {
    const text = labels()
    return confirmViewClose({ title: text.savePrompt, content: title, cancel: text.cancel, choices: [
      { label: text.discard, type: 'error', accept: actions.discard },
      { label: text.save, type: 'primary', accept: actions.save },
    ] }, windowId, signal)
  }

  return { confirmSaveFiles, confirmFileClose, promptUnsentDraftAction, promptUnsentDraftCloseAction }
}
