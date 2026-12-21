import type { LexoraConfigPatch } from '../../../shared/desktopApi'
import { Buffer } from 'node:buffer'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { parse } from 'smol-toml'
import { describe, expect, it } from 'vitest'
import { DEFAULT_TYPOGRAPHY } from '../../../../shared/typography/typographyPreferences'
import { DESKTOP_CHAT_READING_WIDTHS } from '../../../shared/desktopApi'
import { LexoraConfigStore } from '../LexoraConfigStore'

const welcomePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/aU1cAAAAASUVORK5CYII='
const welcomeGif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

async function createConfigStore(content?: string) {
  const directory = await createTemporaryDirectory('lexora-config-test-')
  const configPath = join(directory, '.lexora', 'config.toml')
  if (content !== undefined) {
    await mkdir(dirname(configPath), { recursive: true })
    await writeFile(configPath, content)
  }
  return { configPath, store: new LexoraConfigStore({ configPath }) }
}

describe('lexoraConfigStore', () => {
  it('persists the selected Git program across unrelated edits and clears the override on reset', async () => {
    const { store, configPath } = await createConfigStore('[desktop]\nfuture=true\n')
    const program = '/opt/Git Tools/bin/git'
    await store.updateGitExecutable(program, async () => {})
    await store.update({ desktop: { language: 'en-US' } })
    const reopened = new LexoraConfigStore({ configPath })
    expect((await reopened.read()).desktop.gitExecutable).toBe(program)
    await reopened.updateGitExecutable(undefined, async () => {})
    expect((await new LexoraConfigStore({ configPath }).read()).desktop.gitExecutable).toBeUndefined()
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({ desktop: { future: true, language: 'en-US' } })
  })

  it('keeps composer preferences opt-in and persists the choice across unrelated updates and restarts', async () => {
    const content = '[desktop.chat]\npaste_text_as_attachment=false\nfuture=true\n'
    const { store, configPath } = await createConfigStore(content)
    expect((await store.read()).desktop.chat).toMatchObject({ chineseInputTriggers: false, deepSearch: false })
    expect(await readFile(configPath, 'utf8')).toBe(content)
    await store.update({ desktop: { chat: { chineseInputTriggers: true, deepSearch: true } } })
    await store.update({ desktop: { language: 'en-US' } })
    expect((await new LexoraConfigStore({ configPath }).read()).desktop.chat).toMatchObject({ chineseInputTriggers: true, deepSearch: true })
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      desktop: { chat: { chinese_input_triggers: true, deep_search: true, paste_text_as_attachment: false, future: true } },
    })
  })

  it.each(['', '[desktop]\nlanguage="en-US"\n', '[desktop.chat]\noutline_position="bottom-left"\n'])('defaults missing reading width without rewriting existing configuration: %s', async (content) => {
    const { store, configPath } = await createConfigStore(content)
    expect((await store.read()).desktop.chat.readingWidth).toBe('standard')
    expect(await readFile(configPath, 'utf8')).toBe(content)
  })

  it.each(DESKTOP_CHAT_READING_WIDTHS)('persists %s reading width independently of theme and other conversation preferences', async (readingWidth) => {
    const { store, configPath } = await createConfigStore('[desktop.chat]\noutline_position="bottom-left"\nwelcome="none"\nfuture=true\n')
    await store.update({ desktop: { chat: { readingWidth } } })
    await store.update({ desktop: { theme: { id: 'lexora.themes.classic-dark' }, chat: { welcomeGreetingEnabled: false } } })
    await store.update({ desktop: { theme: { id: 'system' } } })
    expect((await new LexoraConfigStore({ configPath }).read()).desktop.chat).toMatchObject({
      readingWidth,
      outlinePosition: 'bottom-left',
      welcome: 'none',
      welcomeGreetingEnabled: false,
    })
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      desktop: { chat: { reading_width: readingWidth, future: true } },
    })
  })

  it('rejects invalid reading widths without changing saved preferences', async () => {
    const { store, configPath } = await createConfigStore('[desktop.chat]\nreading_width="wide"\n')
    const before = await readFile(configPath, 'utf8')
    await expect(store.update({ desktop: { chat: { readingWidth: '50rem' } } } as unknown as LexoraConfigPatch)).rejects.toThrow()
    expect(await readFile(configPath, 'utf8')).toBe(before)
    expect((await store.read()).desktop.chat.readingWidth).toBe('wide')
  })

  it('defaults existing installations to stable and preserves explicit Beta choice across writes and restarts', async () => {
    const content = '[desktop]\nauto_download_updates=false\nfuture=true\n'
    const { store, configPath } = await createConfigStore(content)
    expect((await store.read()).desktop).toMatchObject({ updateChannel: 'stable', autoDownloadUpdates: false, incrementalUpdates: true })
    expect(await readFile(configPath, 'utf8')).toBe(content)
    await store.update({ desktop: { updateChannel: 'beta', incrementalUpdates: false } })
    await store.update({ desktop: { language: 'en-US' } })
    expect((await new LexoraConfigStore({ configPath }).read()).desktop).toMatchObject({ updateChannel: 'beta', autoDownloadUpdates: false, incrementalUpdates: false })
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({ desktop: { update_channel: 'beta', future: true } })
    await store.update({ desktop: { updateChannel: 'stable' } })
    expect((await new LexoraConfigStore({ configPath }).read()).desktop.updateChannel).toBe('stable')
  })

  it('defaults legacy welcome images and preserves selections and animated GIF bytes across partial writes and restarts', async () => {
    const { store, configPath } = await createConfigStore('[desktop.chat]\nwelcome_companion_enabled=false\nfuture=true\n')
    expect((await store.read()).desktop.chat).toMatchObject({ welcomeCompanionEnabled: false, welcomeCompanionImage: 'lexora', welcomeCompanionImages: [] })
    const header = '47494638396101000100800000000000ffffff'
    const frame = '21f904000a0000002c0000000001000100000202440100'
    const animatedGif = `data:image/gif;base64,${Buffer.from(`${header}${frame}${frame}3b`, 'hex').toString('base64')}`
    for (const welcomeCompanionImage of ['whale', animatedGif, 'lexora']) {
      await store.update({ desktop: { chat: { welcomeCompanionImage } } })
      await store.update({ desktop: { language: 'en-US', chat: { welcomeGreetingEnabled: false } } })
      expect((await new LexoraConfigStore({ configPath }).read()).desktop.chat)
        .toMatchObject({ welcomeCompanionImage, welcomeCompanionEnabled: false, welcomeGreetingEnabled: false })
      expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
        desktop: { chat: { welcome_companion_image: welcomeCompanionImage, future: true } },
      })
    }
  })

  it('migrates the selected custom image and deduplicates stored galleries without writing on read', async () => {
    for (const gallery of ['', `welcome_companion_images=["${welcomeGif}", "${welcomeGif}"]\n`]) {
      const content = `[desktop.chat]\nwelcome_companion_image="${welcomePng}"\n${gallery}future=true\n`
      const { store, configPath } = await createConfigStore(content)
      const images = gallery ? [welcomeGif, welcomePng] : [welcomePng]
      expect((await store.read()).desktop.chat).toMatchObject({ welcomeCompanionImage: welcomePng, welcomeCompanionImages: images })
      expect(await readFile(configPath, 'utf8')).toBe(content)
      await store.update({ desktop: { chat: { welcomeCompanionImage: 'lexora' } } })
      expect((await new LexoraConfigStore({ configPath }).read()).desktop.chat)
        .toMatchObject({ welcomeCompanionImage: 'lexora', welcomeCompanionImages: images })
      expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
        desktop: { chat: { welcome_companion_image: 'lexora', welcome_companion_images: images, future: true } },
      })
    }
  })

  it('saves and deduplicates galleries independently while disabled and preserves them across selection and restart', async () => {
    const { store, configPath } = await createConfigStore('[desktop.chat]\nwelcome_companion_enabled=false\n')
    await store.update({ desktop: { chat: { welcomeCompanionImages: [welcomeGif, welcomeGif] } } })
    expect((await new LexoraConfigStore({ configPath }).read()).desktop.chat)
      .toMatchObject({ welcomeCompanionEnabled: false, welcomeCompanionImage: 'lexora', welcomeCompanionImages: [welcomeGif] })
    await store.update({ desktop: { chat: { welcomeCompanionImage: welcomePng } } })
    expect((await store.read()).desktop.chat).toMatchObject({ welcomeCompanionImage: welcomePng, welcomeCompanionImages: [welcomeGif, welcomePng] })
    await store.update({ desktop: { chat: { welcomeCompanionImages: [welcomeGif, welcomeGif] } } })
    expect((await store.read()).desktop.chat).toMatchObject({ welcomeCompanionImage: welcomePng, welcomeCompanionImages: [welcomeGif, welcomePng] })
    await store.update({ desktop: { chat: { welcomeCompanionImage: 'lexora' } } })
    expect((await new LexoraConfigStore({ configPath }).read()).desktop.chat)
      .toMatchObject({ welcomeCompanionEnabled: false, welcomeCompanionImage: 'lexora', welcomeCompanionImages: [welcomeGif, welcomePng] })
    await store.update({ desktop: { chat: { welcomeCompanionImages: [welcomePng, welcomePng] } } })
    expect((await store.read()).desktop.chat).toMatchObject({ welcomeCompanionImage: 'lexora', welcomeCompanionImages: [welcomePng] })
    await store.update({ desktop: { chat: { welcomeCompanionImages: [] } } })
    expect((await new LexoraConfigStore({ configPath }).read()).desktop.chat)
      .toMatchObject({ welcomeCompanionImage: 'lexora', welcomeCompanionImages: [] })
  })

  it('preserves independent preferences, ordered pins and unknown fields across partial writes and restart', async () => {
    const { configPath, store } = await createConfigStore('[api]\nbase_url="https://lexora.example"\n[desktop]\nnotify_when_focused=true\nsidebar_collapsed=true\nfuture_setting=true\n[desktop.chat]\nwelcome="none"\nfuture=true\n[desktop.typography]\nfuture=true\n[desktop.task_sidebar]\nfuture=true\n[browser]\nfuture=true\n')
    expect((await store.read()).runtime).toMatchObject({ codemode: 'on', modelRetryLimit: 3 })
    expect((await store.read()).browser).toMatchObject({ downloadDirectory: '', askDownloadLocation: true, notifyDownloadComplete: true })
    const profile = { userName: 'Alice', deviceName: 'Alice-Laptop', avatar: 'data:image/png;base64,abc' }
    const preferences = {
      runtime: { cacheWarming: 'streaming', codemode: 'off' },
      browser: { linkOpening: 'system', screenshotDestination: 'clipboard', downloadDirectory: '/sample/downloads', askDownloadLocation: false, notifyDownloadComplete: false, defaultZoomFactor: 1.25, freezeBackground: false, freezeForeground: true, freezeDelaySeconds: 120 },
      proxy: { mode: 'custom', server: 'http://127.0.0.1:7890' },
      desktop: {
        localBackupLimit: 1,
        navigationLayout: 'immersive',
        subtaskNotificationsEnabled: false,
        updateNotificationsEnabled: false,
        featureAnnouncementsEnabled: false,
        featureDiscovery: { version: '0.13.0', pending: ['npc-team'], notified: ['navigation-layout', 'npc-team'] },
        chat: { welcome: 'writing', pasteTextAsAttachment: false, permissionMode: 'full_access' },
        typography: { bodyFont: 'Noto Serif CJK SC', bodySize: 15 },
        keybindings: { 'task.new': 'Mod+Alt+N', 'view.close': '' },
        pluginAuthor: '山雨海 · Équipe 🎨',
        profile,
        taskSidebar: { collapsed: false, collapsedSections: ['tasks', 'spaces'], collapsedSpaces: ['space-a'], width: 336 },
        taskSidebarPinnedItems: [{ id: 'space-a', kind: 'space' }, { id: 'conversation-a', kind: 'conversation' }],
        contextPanelMode: 'space',
        contextPanelGlobal: true,
        theme: { id: 'lexora.themes.classic-dark' },
      },
    } satisfies LexoraConfigPatch
    await store.update(preferences)
    await store.update({
      proxy: { mode: 'direct', server: preferences.proxy.server },
      desktop: { localBackupLimit: 10, language: 'en-US', contextPanelGlobal: false, profile: { userName: 'Bob' }, taskSidebar: { collapsedSpaces: ['space-b'] }, typography: { codeFont: 'Consolas' } },
    })
    const reopened = new LexoraConfigStore({ configPath })
    expect(await reopened.read()).toMatchObject({
      ...preferences,
      proxy: { mode: 'direct', server: preferences.proxy.server },
      desktop: {
        ...preferences.desktop,
        localBackupLimit: 10,
        sidebarCollapsed: true,
        notificationsEnabled: true,
        notifyWhenFocused: true,
        language: 'en-US',
        contextPanelGlobal: false,
        profile: { ...profile, userName: 'Bob' },
        taskSidebar: { ...preferences.desktop.taskSidebar, collapsedSpaces: ['space-b'] },
        typography: { ...DEFAULT_TYPOGRAPHY, ...preferences.desktop.typography, codeFont: 'Consolas' },
      },
    })
    await store.update({ desktop: { typography: { ...DEFAULT_TYPOGRAPHY }, keybindings: {}, pluginAuthor: '' } })
    expect((await reopened.read()).desktop).toMatchObject({
      typography: DEFAULT_TYPOGRAPHY,
      keybindings: {},
      pluginAuthor: '',
      subtaskNotificationsEnabled: false,
      profile: { ...profile, userName: 'Bob' },
      chat: preferences.desktop.chat,
    })
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      api: { base_url: 'https://lexora.example' },
      desktop: { future_setting: true, subtask_notifications_enabled: false, sidebar_collapsed: true, navigation_layout: 'immersive', task_sidebar: { future: true }, chat: { future: true, paste_text_as_attachment: false }, typography: { future: true } },
      browser: { future: true },
    })
    if (process.platform !== 'win32')
      expect((await stat(configPath)).mode & 0o777).toBe(0o600)
  })

  it('migrates paired and legacy themes without losing the selected appearance or custom themes', async () => {
    const cases = [
      ['[desktop]\ntheme="dark"\naccent_color="violet"\n', 'lexora.themes.violet-dark'],
      ...(['light', 'dark', 'system'] as const).map(mode => [
        `[desktop.theme]\nmode="${mode}"\nlight="author.ocean.day"\ndark="author.ocean.night"\n`,
        mode === 'system' ? 'system' : mode === 'dark' ? 'author.ocean.night' : 'author.ocean.day',
      ]),
    ]
    for (const [content, id] of cases) {
      const { configPath, store } = await createConfigStore(content)
      expect((await store.read()).desktop.theme).toEqual({ id })
      await store.update({ desktop: { language: 'en-US' } })
      expect((await new LexoraConfigStore({ configPath }).read()).desktop.theme).toEqual({ id })
    }
  })

  it('defaults the CodeMode classifier model to null, persists a selection, and clears it back to null', async () => {
    const fresh = await createConfigStore()
    expect((await fresh.store.read()).runtime.codemodeClassifierModel).toBe(null)
    const legacy = '[runtime]\ncache_warming = "streaming"\nfuture = true\n'
    const { store, configPath } = await createConfigStore(legacy)
    expect((await store.read()).runtime.codemodeClassifierModel).toBe(null)
    expect(await readFile(configPath, 'utf8')).toBe(legacy)

    const codemodeClassifierModel = { providerId: 'openrouter', modelId: 'typesafe/jev-1.13' }
    await store.update({ runtime: { codemodeClassifierModel } })
    expect((await new LexoraConfigStore({ configPath }).read()).runtime.codemodeClassifierModel).toEqual(codemodeClassifierModel)
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      runtime: {
        future: true,
        cache_warming: 'streaming',
        codemode_classifier_model: { provider_id: 'openrouter', model_id: 'typesafe/jev-1.13' },
      },
    })

    await store.update({ runtime: { modelRetryLimit: 7 } })
    expect((await new LexoraConfigStore({ configPath }).read()).runtime).toMatchObject({ codemodeClassifierModel, modelRetryLimit: 7 })

    await store.update({ runtime: { codemodeClassifierModel: null } })
    const cleared = await new LexoraConfigStore({ configPath }).read()
    expect(cleared.runtime.codemodeClassifierModel).toBe(null)
    expect(cleared.runtime.modelRetryLimit).toBe(7)
    const saved = parse(await readFile(configPath, 'utf8'))
    expect(saved).toMatchObject({ runtime: { future: true, model_retry_limit: 7 } })
    expect(saved).not.toHaveProperty('runtime.codemode_classifier_model')
    const persisted = await readFile(configPath, 'utf8')
    for (const invalid of [{ providerId: '', modelId: 'typesafe/jev-1.13' }, { providerId: 'openrouter', modelId: '' }, { providerId: 'openrouter' }, { provider: 'openrouter', modelId: 'typesafe/jev-1.13' }] as const)
      await expect(store.update({ runtime: { codemodeClassifierModel: invalid as never } })).rejects.toThrow()
    expect(await readFile(configPath, 'utf8')).toBe(persisted)
  })

  it('defaults the CodeMode text model to null, persists a selection, preserves it, and clears it back to null', async () => {
    const fresh = await createConfigStore()
    expect((await fresh.store.read()).runtime.codemodeTextModel).toBe(null)
    const legacy = '[runtime]\ncache_warming = "streaming"\nfuture = true\n'
    const { store, configPath } = await createConfigStore(legacy)
    expect((await store.read()).runtime.codemodeTextModel).toBe(null)
    expect(await readFile(configPath, 'utf8')).toBe(legacy)

    const codemodeTextModel = { providerId: 'openrouter', modelId: 'typesafe/jev-text-1' }
    await store.update({ runtime: { codemodeTextModel } })
    expect((await new LexoraConfigStore({ configPath }).read()).runtime.codemodeTextModel).toEqual(codemodeTextModel)
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
      runtime: {
        future: true,
        cache_warming: 'streaming',
        codemode_text_model: { provider_id: 'openrouter', model_id: 'typesafe/jev-text-1' },
      },
    })

    await store.update({ runtime: { modelRetryLimit: 7 } })
    expect((await new LexoraConfigStore({ configPath }).read()).runtime).toMatchObject({ codemodeTextModel, modelRetryLimit: 7 })

    await store.update({ runtime: { codemodeTextModel: null } })
    const cleared = await new LexoraConfigStore({ configPath }).read()
    expect(cleared.runtime.codemodeTextModel).toBe(null)
    expect(cleared.runtime.modelRetryLimit).toBe(7)
    const saved = parse(await readFile(configPath, 'utf8'))
    expect(saved).toMatchObject({ runtime: { future: true, model_retry_limit: 7 } })
    expect(saved).not.toHaveProperty('runtime.codemode_text_model')
    const persisted = await readFile(configPath, 'utf8')
    for (const invalid of [{ providerId: '', modelId: 'typesafe/jev-text-1' }, { providerId: 'openrouter', modelId: '' }, { providerId: 'openrouter' }, { provider: 'openrouter', modelId: 'typesafe/jev-text-1' }] as const)
      await expect(store.update({ runtime: { codemodeTextModel: invalid as never } })).rejects.toThrow()
    expect(await readFile(configPath, 'utf8')).toBe(persisted)
  })

  it('defaults CodeMode model concurrency to 4, persists valid values, preserves it, and rejects out-of-range values', async () => {
    const fresh = await createConfigStore()
    expect((await fresh.store.read()).runtime.codemodeModelConcurrency).toBe(4)
    const legacy = '[runtime]\ncache_warming = "streaming"\nfuture = true\n'
    const { store, configPath } = await createConfigStore(legacy)
    expect((await store.read()).runtime.codemodeModelConcurrency).toBe(4)

    for (const codemodeModelConcurrency of [1, 8, 16] as const) {
      await store.update({ runtime: { codemodeModelConcurrency } })
      await store.update({ runtime: { modelRetryLimit: 5 } })
      expect((await new LexoraConfigStore({ configPath }).read()).runtime).toMatchObject({ codemodeModelConcurrency, modelRetryLimit: 5 })
      expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({
        runtime: { future: true, codemode_model_concurrency: codemodeModelConcurrency },
      })
    }

    const persisted = await readFile(configPath, 'utf8')
    for (const invalid of [0, -1, 1.5, 17, 'unlimited'] as const)
      await expect(store.update({ runtime: { codemodeModelConcurrency: invalid as never } })).rejects.toThrow()
    expect(await readFile(configPath, 'utf8')).toBe(persisted)
  })

  it.each([
    ['', 'on'],
    ['true', 'on'],
    ['false', 'off'],
    ['"on"', 'on'],
    ['"only"', 'only'],
    ['"off"', 'off'],
  ] as const)('migrates Codemode %s to %s without rewriting on read or losing other preferences', async (stored, expected) => {
    const content = `[runtime]\n${stored ? `codemode=${stored}\n` : ''}codemode_worker_limit=3\ncodemode_overflow="reject"\nfuture=true\n`
    const { store, configPath } = await createConfigStore(content)
    expect((await store.read()).runtime).toMatchObject({ codemode: expected, codemodeWorkerLimit: 3, codemodeOverflow: 'reject' })
    expect(await readFile(configPath, 'utf8')).toBe(content)
    await store.update({ desktop: { language: 'en-US' } })
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({ runtime: { codemode: expected, future: true } })
    expect((await new LexoraConfigStore({ configPath }).read()).runtime.codemode).toBe(expected)
  })

  it('preserves disabled runtime options and finite or unlimited limits across partial writes and restart', async () => {
    const { store, configPath } = await createConfigStore('[runtime]\ncache_warming="streaming"\ncodemode=false\nfuture=true\n')
    expect((await store.read()).runtime).toMatchObject({ codemode: 'off', codemodeWorkerLimit: 8, codemodeOverflow: 'wait', modelRetryLimit: 3 })
    for (const [modelRetryLimit, codemodeWorkerLimit] of [[0, 1], [7, 16], ['unlimited', 'unlimited']] as const) {
      await store.update({ runtime: { modelRetryLimit, codemodeWorkerLimit, codemodeOverflow: 'reject' } })
      await store.update({ desktop: { language: 'en-US' } })
      expect((await new LexoraConfigStore({ configPath }).read()).runtime)
        .toMatchObject({ cacheWarming: 'streaming', codemode: 'off', modelRetryLimit, codemodeWorkerLimit, codemodeOverflow: 'reject' })
    }
    expect(parse(await readFile(configPath, 'utf8'))).toMatchObject({ runtime: { future: true, model_retry_limit: 'unlimited', codemode_worker_limit: 'unlimited', codemode_overflow: 'reject' } })
  })

  it('restores active and saved preferences after an apply failure or an expired write', async () => {
    for (const failure of ['apply', 'expired'] as const) {
      const { configPath, store } = await createConfigStore()
      const previous = await store.update({ desktop: { profile: { userName: 'Saved profile' } } })
      const saved = await readFile(configPath, 'utf8')
      let active = previous
      let expired = false
      await expect(store.update({ proxy: { mode: 'custom', server: 'http://127.0.0.1:7890' } }, (next) => {
        active = next
        if (next.proxy.mode === 'custom') {
          if (failure === 'apply')
            throw new Error('Isolated settings failure')
          expired = true
        }
      }, () => {
        if (expired)
          throw new Error('Isolated settings failure')
      })).rejects.toThrow('Isolated settings failure')
      expect(active).toEqual(previous)
      expect(await readFile(configPath, 'utf8')).toBe(saved)
      expect(await new LexoraConfigStore({ configPath }).read()).toEqual(previous)
    }
  })

  it('preserves welcome content and selection across concurrent partial writes and restart', async () => {
    const { configPath, store } = await createConfigStore()
    const first = { kind: 'custom' as const, id: 'custom-123', text: '新的一天，尽情创造' }
    const second = { kind: 'custom' as const, id: 'custom-456', text: '第二条自定义' }
    await store.update({ desktop: { chat: { welcome: first.id, welcomeItems: [first] } } })
    await Promise.all([
      store.update({ desktop: { chat: { welcomeItems: [first, second] } } }),
      store.update({ desktop: { chat: { welcome: second.id } } }),
    ])
    expect((await new LexoraConfigStore({ configPath }).read()).desktop.chat).toMatchObject({ welcome: second.id, welcomeItems: [first, second] })
  })

  it('migrates stored welcome text, preserves disabled preferences and does not restore deleted messages', async () => {
    const { configPath, store } = await createConfigStore(`
[desktop.chat]
welcome = "custom-kept"
[[desktop.chat.welcome_items]]
id = "writing"
text = "今天想一起完成什么？"
[[desktop.chat.welcome_items]]
id = "custom-kept"
text = "保留我的内容"
`)
    const loaded = await store.read()
    expect(loaded.desktop.chat.welcomeItems).toEqual([
      { kind: 'preset', id: 'writing' },
      { kind: 'custom', id: 'custom-kept', text: '保留我的内容' },
    ])
    await store.update({ desktop: { chat: { welcomeEnabled: false } } })
    const restarted = new LexoraConfigStore({ configPath })
    expect((await restarted.read()).desktop.chat).toMatchObject({ welcomeEnabled: false, welcome: 'custom-kept', welcomeItems: loaded.desktop.chat.welcomeItems })
    await restarted.update({ desktop: { chat: { welcome: 'writing' } } })
    const remaining = [{ kind: 'custom' as const, id: 'custom-kept', text: '保留我的内容' }]
    await restarted.update({ desktop: { chat: { welcomeItems: remaining } } })
    expect((await store.read()).desktop.chat).toMatchObject({ welcome: 'random', welcomeEnabled: false, welcomeItems: remaining })
    await store.update({ desktop: { chat: { welcomeItems: [] } } })
    expect((await restarted.read()).desktop.chat).toMatchObject({ welcome: 'none', welcomeEnabled: false, welcomeItems: [] })
    await store.update({ desktop: { chat: { welcomeEnabled: true } } })
    expect((await restarted.read()).desktop.chat).toMatchObject({ welcomeEnabled: true, welcome: 'none', welcomeItems: [] })
  })

  it('rejects invalid patches and malformed stored configuration without overwriting previous data', async () => {
    const { configPath, store } = await createConfigStore()
    const previous = await store.update({ desktop: { profile: { userName: 'Saved profile' }, chat: { welcomeCompanionImage: 'whale', welcomeCompanionImages: [welcomeGif] } } })
    const saved = await readFile(configPath, 'utf8')
    const invalidPatches = [
      { desktop: { chat: { welcomeCompanionImage: 'https://example.com/image.gif' } } },
      { desktop: { chat: { welcomeCompanionImage: 'lexora', welcomeCompanionImages: [welcomePng, 'whale'] } } },
      ...[0, 11, 1.5].map(localBackupLimit => ({ desktop: { localBackupLimit } })),
      { desktop: { updateChannel: 'nightly' } },
      { runtime: { modelRetryLimit: -1 } },
      ...[0, -1, 1.5].map(codemodeWorkerLimit => ({ runtime: { codemodeWorkerLimit } })),
      { runtime: { cacheWarming: 'idle' } },
      { browser: { linkOpening: 'external' } },
      { browser: { defaultZoomFactor: 0 } },
      { browser: { freezeDelaySeconds: 1.5 } },
      { desktop: { chat: { permissionMode: 'invalid' } } },
      { desktop: { typography: { bodySize: 100 } } },
      { desktop: { navigationLayout: 'sidebar' } },
      { desktop: { keybindings: { 'task.new': 'not a shortcut' } } },
      { desktop: { pluginAuthor: '名'.repeat(81) } },
    ]
    for (const patch of invalidPatches) {
      await expect(store.update(patch as LexoraConfigPatch)).rejects.toThrow()
      expect(await readFile(configPath, 'utf8')).toBe(saved)
    }
    expect(await new LexoraConfigStore({ configPath }).read()).toEqual(previous)
    for (const content of [
      '[desktop\ntheme="dark"',
      '[runtime]\ncodemode="automatic"\n',
      '[desktop]\nsubtask_notifications_enabled="false"\n',
      '[desktop]\nnavigation_layout="sidebar"\n',
      '[desktop.chat]\npaste_text_as_attachment="false"\n',
      '[desktop.chat]\npermission_mode="invalid"\n',
      '[desktop.chat]\nwelcome_companion_image="https://example.com/image.gif"\n',
      '[desktop.chat]\nwelcome_companion_images=["lexora"]\n',
    ]) {
      await writeFile(configPath, content)
      await expect(store.read()).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
      await expect(store.update({ desktop: { language: 'en-US' } })).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
      expect(await readFile(configPath, 'utf8')).toBe(content)
    }
  })
})

it('persists download proxy edits, order and deletion independently of the master switch and connection proxy', async () => {
  const { configPath, store } = await createConfigStore('[proxy]\nmode="custom"\nserver="http://127.0.0.1:7890"\n')
  const defaults = (await store.read()).downloads
  expect(defaults.enabled).toBe(true)
  const proxies = [...defaults.proxies].reverse().slice(1).map((proxy, index) => ({ ...proxy, name: `Edited ${index}`, enabled: index === 0 }))
  await store.update({ downloads: { proxies } })
  await store.update({ downloads: { enabled: false } })
  expect((await new LexoraConfigStore({ configPath }).read()).downloads).toEqual({ enabled: false, proxies })
  await store.update({ downloads: { enabled: true } })
  expect((await store.read()).downloads).toEqual({ enabled: true, proxies })
  await store.update({ downloads: { proxies: [] } })
  await store.update({ desktop: { language: 'en-US' } })
  expect((await new LexoraConfigStore({ configPath }).read()).downloads).toEqual({ enabled: true, proxies: [] })
  expect(parse(await readFile(configPath, 'utf8')).proxy).toEqual({ mode: 'custom', server: 'http://127.0.0.1:7890' })
})
