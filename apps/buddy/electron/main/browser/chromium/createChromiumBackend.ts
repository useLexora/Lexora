import type { DesktopNetwork } from '../../network/DesktopNetwork'
import type { BrowserBackend } from '../runtime/BrowserBackend'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { z } from 'zod'
import { BrowserHostError } from '../BrowserHostError'
import { ChromiumConnection, unavailable } from './ChromiumConnection'
import { chooseActivePort, chooseExistingPage, chromiumTargetSchema, confirmManagedPage, confirmSharing, webUrl } from './chromiumConsent'
import { ChromiumPage, stale } from './ChromiumPage'

const DEFAULT_CONTEXT = z.object({ defaultBrowserContextId: z.string().min(1) })
const TARGETS = z.object({ targetInfos: z.array(chromiumTargetSchema) })
const SELECTION_LIFETIME = 120_000

export function createChromiumBackend(networkGet?: DesktopNetwork['get']): BrowserBackend {
  const lifetime = new AbortController()
  const pending = new Map<string, { page: ChromiumPage, forget: () => void }>()
  const pages = new Set<ChromiumPage>()
  let generation = 0
  let choosing = false

  return {
    source: 'chromium',
    async list(signal, instance) {
      lifetime.signal.throwIfAborted()
      signal.throwIfAborted()
      if (instance?.instanceId) {
        const state = pending.get(instance.instanceId)?.page.state()
        if (!state || (instance.generation !== undefined && instance.generation !== state.generation))
          throw stale()
        return [state]
      }
      if (choosing)
        throw new BrowserHostError('BROWSER_IN_USE', 'Finish the current browser selection first.')
      choosing = true
      const selecting = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(SELECTION_LIFETIME)])
      let socket: ChromiumConnection | undefined
      const cancel = () => socket?.close()
      try {
        const path = await chooseActivePort(selecting)
        socket = await ChromiumConnection.connect(path, selecting)
        selecting.addEventListener('abort', cancel, { once: true })
        selecting.throwIfAborted()
        // Unknown and non-default contexts (including private windows) are never eligible.
        const contexts = DEFAULT_CONTEXT.safeParse(await socket.command('Target.getBrowserContexts'))
        if (!contexts.success)
          throw new BrowserHostError('BROWSER_CAPABILITY_UNAVAILABLE', 'This browser cannot identify its default profile. Private and unknown profiles cannot be shared.')
        const { defaultBrowserContextId } = contexts.data
        const { targetInfos } = TARGETS.parse(await socket.command('Target.getTargets', { filter: [{ type: 'page' }] }))
        const options = targetInfos.filter(info => info.type === 'page' && !info.subtype && !info.attached
          && info.browserContextId === defaultBrowserContextId && webUrl(info.url))
        const target = await chooseExistingPage(options, AbortSignal.any([selecting, socket.closed]))
        const instanceId = randomUUID()
        const page = new ChromiumPage(socket, target, { instanceId, generation: ++generation })
        const selected = await page.prepare()
        // The picker uses tab metadata only. Bind the loader and arm the takeover
        // guard before the actual grant; even a same-URL reload invalidates it.
        const sharing = AbortSignal.any([selecting, socket.closed])
        try {
          await confirmSharing(selected, sharing)
          await page.verifySelection()
        }
        catch (error) {
          if (socket.closed.aborted && !selecting.aborted)
            throw stale()
          throw error
        }
        selecting.throwIfAborted()
        const release = () => {
          void page.detach()
        }
        const expires = setTimeout(release, SELECTION_LIFETIME)
        expires.unref()
        signal.addEventListener('abort', release, { once: true })
        const forget = () => {
          signal.removeEventListener('abort', release)
          clearTimeout(expires)
          pending.delete(instanceId)
        }
        pending.set(instanceId, { page, forget })
        pages.add(page)
        socket.closed.addEventListener('abort', () => {
          forget()
          pages.delete(page)
        }, { once: true })
        return [selected]
      }
      catch (error) {
        cancel()
        signal.throwIfAborted()
        throw error instanceof BrowserHostError ? error : unavailable()
      }
      finally {
        selecting.removeEventListener('abort', cancel)
        choosing = false
      }
    },
    isCurrent(target) {
      const current = pending.get(target.instanceId)?.page.state()
      return current?.generation === target.generation && current.tabId === target.tabId
        && current.documentId === target.documentId && current.url === target.url
    },
    discard(target) {
      const selection = pending.get(target.instanceId)
      const current = selection?.page.state()
      if (current?.generation === target.generation && current.tabId === target.tabId && current.documentId === target.documentId)
        return selection?.page.detach()
    },
    async attach(target, context) {
      const selection = pending.get(target.instanceId)
      if (!selection || selection.page.state().generation !== target.generation)
        throw stale()
      const { page } = selection
      selection.forget()
      try {
        await page.claim(target, context)
        return page
      }
      catch (error) {
        await page.detach()
        context.signal.throwIfAborted()
        throw error instanceof BrowserHostError ? error : stale()
      }
    },
    create: process.platform === 'linux' && networkGet
      ? async (instance, context) => {
        if (instance)
          throw new BrowserHostError('BROWSER_CAPABILITY_UNAVAILABLE', 'A temporary page requires a new isolated browser, not an existing instance.')
        if (choosing)
          throw new BrowserHostError('BROWSER_IN_USE', 'Finish the current browser selection first.')
        const signal = AbortSignal.any([context.signal, lifetime.signal])
        const owner = { ...context, signal }
        context.assertCurrent()
        choosing = true
        try {
          await confirmManagedPage(AbortSignal.any([signal, AbortSignal.timeout(SELECTION_LIFETIME)]))
        }
        finally {
          choosing = false
        }
        const { launchManagedChromium } = await import('./managed/launchManagedChromium')
        signal.throwIfAborted()
        context.assertCurrent()
        context.onLaunch?.()
        const managed = await launchManagedChromium(owner, networkGet)
        const socket = managed.connection
        try {
          const { targetInfos } = TARGETS.parse(await socket.command('Target.getTargets', { filter: [{ type: 'page' }] }))
          const target = targetInfos[0]
          if (targetInfos.length !== 1 || target.type !== 'page' || target.url !== 'about:blank' || target.subtype || target.attached)
            throw stale()
          const page = new ChromiumPage(socket, target, { instanceId: randomUUID(), generation: ++generation }, managed)
          await page.prepare()
          await page.claim(page.state(), owner)
          signal.throwIfAborted()
          pages.add(page)
          socket.closed.addEventListener('abort', () => {
            pages.delete(page)
          }, { once: true })
          return page
        }
        catch (error) {
          await managed.dispose()
          signal.throwIfAborted()
          throw error instanceof BrowserHostError ? error : unavailable()
        }
      }
      : undefined,
    async dispose() {
      const owned = [...pages]
      lifetime.abort()
      await Promise.allSettled(owned.map(page => page.detach()))
    },
  }
}
