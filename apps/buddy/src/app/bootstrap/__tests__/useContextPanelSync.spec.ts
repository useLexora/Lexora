import { describe, expect, it, onTestFinished } from 'vitest'
import { computed, effectScope, nextTick, reactive, shallowRef } from 'vue'
import { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { useContextPanelSync } from '../useContextPanelSync'

function fixture() {
  const scope = effectScope()
  const controller = new WorkbenchController(new ContributionRegistry())
  const initialized = shallowRef(false)
  const tab = reactive({ kind: 'view' as const, scope: 'workspace' as const, id: 'detail', viewId: 'detail', label: 'First', pinned: undefined as boolean | undefined })
  const selected = shallowRef(false)
  scope.run(() => useContextPanelSync({
    controller,
    get initialized() {
      return initialized.value
    },
  }, {
    activeTab: computed(() => selected.value ? tab : null),
    snapshot: () => ({ tabs: [tab], selections: [] }),
  }))
  onTestFinished(async () => {
    scope.stop()
    await controller.dispose()
  })
  return { controller, initialized, selected, tab, scope }
}

describe('desktop context panel bindings', () => {
  it('waits for restoration, normalizes optional fields and isolates nested changes until the next tick', async () => {
    const { controller, initialized, tab, scope } = fixture()
    controller.setAuxiliary('context', { tabs: [], selections: [] })
    tab.label = 'Restored'
    await nextTick()
    expect(controller.layout.auxiliary.context).toEqual({ tabs: [], selections: [] })
    initialized.value = true
    await nextTick()
    const restored = controller.layout.auxiliary.context
    expect(restored).toHaveProperty('tabs.0.label', 'Restored')
    expect(restored).not.toHaveProperty('tabs.0.pinned')
    const revision = controller.layoutRevision
    tab.label = 'Changed'
    tab.pinned = true
    await nextTick()
    expect(controller.layoutRevision).toBe(revision + 1)
    expect(controller.layout.auxiliary.context).toHaveProperty('tabs.0.pinned', true)
    expect(restored).toHaveProperty('tabs.0.label', 'Restored')
    scope.stop()
    tab.pinned = false
    await nextTick()
    expect(controller.layoutRevision).toBe(revision + 1)
  })

  it('follows the active view synchronously only while the context panel has focus', async () => {
    const { controller, selected, tab } = fixture()
    controller.registry.register('details', scope => scope.view({ id: 'detail', renderer: 'detail', label: 'Detail', locations: ['context'], supports: () => true, multiple: true }))
    tab.viewId = (await controller.open({ scheme: 'detail', id: 'one', data: {} }, 'Detail', { focus: false }))!
    selected.value = true
    expect(controller.context.values['focus.area']).toBe('main')
    selected.value = false
    controller.focusContext()
    selected.value = true
    expect(controller.context.view?.id).toBe(tab.viewId)
    selected.value = false
    expect(controller.context.view).toBeNull()
    expect(controller.context.values['focus.area']).toBe('context')
  })
})
