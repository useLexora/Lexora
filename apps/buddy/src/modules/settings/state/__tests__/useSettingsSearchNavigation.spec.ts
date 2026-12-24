import type { SettingsModuleNode } from '../../model/settingsRegistry'
// @vitest-environment jsdom
import type { SettingsSearchResult } from '../../model/settingsSearch'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { settingsModuleLocation } from '../../model/settingsNavigation'
import { settingsSearchHighlightClass, useSettingsSearchNavigation } from '../useSettingsSearchNavigation'

function moduleNode(id: string, category?: SettingsModuleNode['category']): SettingsModuleNode {
  return {
    id,
    category,
    title: id,
    section: category ? 'personal' : 'plugins',
    order: 0,
    requiresRuntime: false,
    owner: category ? 'settings' : id,
    groups: [],
  }
}

const generalModule = moduleNode('settings.general', 'general')
const webModule = moduleNode('settings.web', 'web')
const pluginModule = moduleNode('tests.plugin.module')

function searchResult(module: SettingsModuleNode, extra: Partial<SettingsSearchResult> = {}): SettingsSearchResult {
  return { id: `${module.id}:${extra.target ?? extra.groupId ?? 'page'}`, title: module.id, path: module.id, module, ...extra }
}

async function flush(steps = 12) {
  for (let index = 0; index < steps; index++) {
    await Promise.resolve()
    await nextTick()
  }
}

async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms)
  await flush(24)
}

const cleanups: (() => void)[] = []

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  document.body.innerHTML = ''
  vi.useRealTimers()
})

function buildRouter(generalComponent?: ReturnType<typeof defineComponent>) {
  const AsyncTargetView = defineComponent({
    setup() {
      const visible = ref(false)
      let timer: ReturnType<typeof setTimeout>
      onMounted(() => {
        timer = setTimeout(() => {
          visible.value = true
        }, 120)
      })
      onBeforeUnmount(() => clearTimeout(timer))
      return () => h('section', { class: 'desktop-settings-page' }, [
        h('div', { 'data-settings-group': 'settings.web.content' }, 'Web group'),
        visible.value ? h('div', { 'data-settings-target': 'settings.web.source' }, 'Search source') : h('p', 'Loading'),
      ])
    },
  })
  const GeneralView = generalComponent ?? defineComponent({
    setup: () => () => h('section', { class: 'desktop-settings-page' }, [
      h('div', { 'data-settings-group': 'settings.general.general' }, [
        h('div', { 'data-settings-target': 'settings.general.language' }, 'Language'),
        h('div', { 'data-settings-target': 'settings.general.pasteTextAsAttachment' }, 'Paste as attachment'),
      ]),
    ]),
  })
  const PluginView = defineComponent({
    setup: () => () => h('section', { class: 'desktop-settings-page' }, [
      h('div', { 'data-settings-target': 'tests.plugin.field' }, 'Plugin field'),
    ]),
  })
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/settings/general', name: 'desktop.settings.general', component: GeneralView },
      { path: '/settings/web', name: 'desktop.settings.web', component: AsyncTargetView },
      { path: '/settings/models/:providerId', name: 'provider', meta: { settingsModule: 'settings.models' }, component: defineComponent({
        setup: () => () => h('section', { class: 'desktop-settings-page' }, [h('div', { 'data-settings-target': 'models.providerAuth' })]),
      }) },
      { path: '/settings/plugins/:moduleId', name: 'desktop.settings.plugin', component: PluginView },
    ],
  })
}

async function mountHarness(generalComponent?: ReturnType<typeof defineComponent>) {
  const router = buildRouter(generalComponent)
  router.push(settingsModuleLocation(generalModule))
  await router.isReady()

  let navigate: ((result: SettingsSearchResult) => void) | undefined
  let unmounted = false
  const root = document.createElement('div')
  const Host = defineComponent({
    setup() {
      navigate = useSettingsSearchNavigation()
      return () => h('div', [h('input', { class: 'search-input' }), h(RouterView)])
    },
  })
  const app = createApp(Host)
  app.use(router)
  document.body.append(root)
  app.mount(root)
  await flush()
  const unmount = () => {
    if (!unmounted) {
      unmounted = true
      app.unmount()
    }
    root.remove()
  }
  cleanups.push(unmount)
  const input = root.querySelector<HTMLInputElement>('.search-input')!
  input.focus()
  return { navigate: (result: SettingsSearchResult) => navigate!(result), input, router, root, unmount }
}

function scrollCalls() {
  return (Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mock
}

describe('useSettingsSearchNavigation', () => {
  it('keeps the selected provider when the detail page contains the requested field', async () => {
    const { router, navigate } = await mountHarness()
    await router.push('/settings/models/example')
    await nextTick()
    navigate(searchResult(moduleNode('settings.models', 'models'), { target: 'models.providerAuth' }))
    await flush()
    expect(router.currentRoute.value.params.providerId).toBe('example')
    expect(document.querySelector('[data-settings-target="models.providerAuth"]')?.classList.contains(settingsSearchHighlightClass)).toBe(true)
  })

  it('navigates across pages to an async target, centers and briefly highlights it without stealing focus or setting group query', async () => {
    const { navigate, input, router } = await mountHarness()
    navigate!(searchResult(webModule, { target: 'settings.web.source', groupId: 'settings.web.content' }))
    await advance(0)

    expect(router.currentRoute.value.name).toBe('desktop.settings.web')
    expect(router.currentRoute.value.query).toEqual({})
    expect(document.querySelector(`[data-settings-target="settings.web.source"]`)).toBeNull()

    await advance(120)
    const target = document.querySelector<HTMLElement>('[data-settings-target="settings.web.source"]')!
    expect(target).not.toBeNull()
    expect(target.classList.contains(settingsSearchHighlightClass)).toBe(true)
    expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'center' })
    expect(document.activeElement).toBe(input)

    await advance(1600)
    expect(target.classList.contains(settingsSearchHighlightClass)).toBe(false)
  })

  it('repeats same-page target and group location while restarting the highlight timer', async () => {
    const { navigate, input, router } = await mountHarness()
    const result = searchResult(generalModule, { target: 'settings.general.language', groupId: 'settings.general.general' })

    navigate!(result)
    await advance(0)
    const target = document.querySelector<HTMLElement>('[data-settings-target="settings.general.language"]')!
    expect(target.classList.contains(settingsSearchHighlightClass)).toBe(true)
    expect(scrollCalls().calls).toHaveLength(1)

    await advance(1000)
    expect(target.classList.contains(settingsSearchHighlightClass)).toBe(true)
    navigate!(result)
    await advance(0)
    expect(scrollCalls().calls).toHaveLength(2)
    expect(target.classList.contains(settingsSearchHighlightClass)).toBe(true)

    await advance(1000)
    expect(target.classList.contains(settingsSearchHighlightClass)).toBe(true)
    await advance(600)
    expect(target.classList.contains(settingsSearchHighlightClass)).toBe(false)

    const groupResult = searchResult(generalModule, { groupId: 'settings.general.general' })
    navigate!(groupResult)
    await advance(0)
    navigate!(groupResult)
    await advance(0)
    expect(scrollCalls().calls).toHaveLength(4)
    const groupElement = document.querySelector<HTMLElement>('[data-settings-group="settings.general.general"]')!
    expect(groupElement.scrollIntoView).toHaveBeenCalledWith({ block: 'center' })
    expect(router.currentRoute.value.name).toBe('desktop.settings.general')
    expect(document.activeElement).toBe(input)
  })

  it('supports plugin module locations and prefers targets inside the settings content over sidebar decoys', async () => {
    const { root, navigate, router } = await mountHarness()
    const decoy = document.createElement('div')
    decoy.setAttribute('data-settings-target', 'tests.plugin.field')
    document.body.append(decoy)

    navigate!(searchResult(pluginModule, { target: 'tests.plugin.field' }))
    await advance(0)

    expect(router.currentRoute.value.name).toBe('desktop.settings.plugin')
    expect(router.currentRoute.value.params.moduleId).toBe('tests.plugin.module')
    const realTarget = root.querySelector('.desktop-settings-page [data-settings-target="tests.plugin.field"]')!
    expect(realTarget.classList.contains(settingsSearchHighlightClass)).toBe(true)
    expect(decoy.classList.contains(settingsSearchHighlightClass)).toBe(false)
  })

  it('cancels pending waits on route leave, superseding clicks and unmount, and cleans timers and highlights', async () => {
    const { navigate, router, root, unmount } = await mountHarness()
    navigate!(searchResult(webModule, { target: 'missing.target' }))
    await advance(0)
    expect(vi.getTimerCount()).toBeGreaterThan(0)

    router.push(settingsModuleLocation(generalModule))
    await advance(0)
    await advance(6000)
    expect(vi.getTimerCount()).toBe(0)
    expect(document.querySelector(`.${settingsSearchHighlightClass}`)).toBeNull()

    // Leaving the target module before its async mount cancels the observer before it appears.
    navigate!(searchResult(webModule, { target: 'settings.web.source' }))
    await advance(0)
    expect(router.currentRoute.value.name).toBe('desktop.settings.web')
    router.push(settingsModuleLocation(generalModule))
    await advance(0)
    await advance(200)
    expect(document.querySelector(`[data-settings-target="settings.web.source"]`)?.classList.contains(settingsSearchHighlightClass)).toBeFalsy()

    navigate!(searchResult(generalModule, { target: 'missing.target' }))
    await advance(0)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    expect(root.isConnected).toBe(false)
  })

  it('expands details ancestors and only explicitly marked controlling triggers', async () => {
    let explicitClicks = 0
    let unmarkedClicks = 0
    const ExpansionView = defineComponent({
      setup() {
        const expanded = ref(false)
        return () => h('section', { class: 'desktop-settings-page' }, [
          h('details', { class: 'native-details' }, [
            h('summary', 'More'),
            h('div', { 'id': 'inside-details', 'data-settings-target': 'inside.details' }, 'Inside details'),
          ]),
          h('button', {
            'type': 'button',
            'data-settings-expand-trigger': '',
            'aria-expanded': String(expanded.value),
            'aria-controls': 'explicit-panel',
            'onClick': () => {
              explicitClicks++
              expanded.value = true
            },
          }, 'Expand explicitly'),
          h('div', { id: 'explicit-panel', style: expanded.value ? undefined : { display: 'none' } }, [
            h('div', { 'data-settings-target': 'inside.explicit' }, 'Explicit target'),
          ]),
          h('button', {
            'type': 'button',
            'aria-expanded': 'false',
            'aria-controls': 'unmarked-panel',
            'onClick': () => { unmarkedClicks++ },
          }, 'Unmarked'),
          h('div', { id: 'unmarked-panel' }, [
            h('div', { 'data-settings-target': 'inside.unmarked' }, 'Unmarked target'),
          ]),
        ])
      },
    })
    const { navigate } = await mountHarness(ExpansionView)

    navigate!(searchResult(generalModule, { target: 'inside.details' }))
    await advance(0)
    expect(document.querySelector<HTMLDetailsElement>('.native-details')!.open).toBe(true)
    expect(document.querySelector('[data-settings-target="inside.details"]')!.classList.contains(settingsSearchHighlightClass)).toBe(true)

    navigate!(searchResult(generalModule, { target: 'inside.explicit' }))
    await advance(0)
    expect(explicitClicks).toBe(1)
    expect(document.querySelector('[data-settings-target="inside.explicit"]')!.classList.contains(settingsSearchHighlightClass)).toBe(true)

    navigate!(searchResult(generalModule, { target: 'inside.unmarked' }))
    await advance(0)
    expect(unmarkedClicks).toBe(0)
    expect(document.querySelector('[data-settings-target="inside.unmarked"]')!.classList.contains(settingsSearchHighlightClass)).toBe(true)
  })

  it('immediately highlights fallbackTarget when primary target is absent, preferring primary when present', async () => {
    const { navigate } = await mountHarness()
    const fallback = document.querySelector<HTMLElement>('[data-settings-target="settings.general.pasteTextAsAttachment"]')!
    const primary = document.querySelector<HTMLElement>('[data-settings-target="settings.general.language"]')!

    navigate(searchResult(generalModule, { target: 'settings.general.hiddenChild', fallbackTarget: 'settings.general.pasteTextAsAttachment' }))
    await advance(0)
    expect(fallback.classList.contains(settingsSearchHighlightClass)).toBe(true)
    expect(fallback.scrollIntoView).toHaveBeenCalledWith({ block: 'center' })

    navigate(searchResult(generalModule, { target: 'settings.general.language', fallbackTarget: 'settings.general.pasteTextAsAttachment' }))
    await advance(0)
    expect(primary.classList.contains(settingsSearchHighlightClass)).toBe(true)
    expect(fallback.classList.contains(settingsSearchHighlightClass)).toBe(false)
  })

  it('falls back to the group on target timeout and removes highlight when leaving the module', async () => {
    const { navigate, router } = await mountHarness()
    navigate!(searchResult(generalModule, { target: 'never.mounts', groupId: 'settings.general.general' }))
    await advance(0)
    const group = document.querySelector('[data-settings-group="settings.general.general"]')!
    expect(group.classList.contains(settingsSearchHighlightClass)).toBe(false)

    await advance(5000)
    expect(group.classList.contains(settingsSearchHighlightClass)).toBe(true)

    router.push(settingsModuleLocation(webModule))
    await advance(0)
    expect(group.classList.contains(settingsSearchHighlightClass)).toBe(false)
  })
})
