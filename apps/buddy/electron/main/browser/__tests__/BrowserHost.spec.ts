import { rename, symlink, unlink } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { deferred as createDeferred } from '@buddy-tests/deferred'
import { describe, expect, it, vi } from 'vitest'
import { BrowserHostError } from '../BrowserHost'
import { BrowserSecurityPolicy } from '../BrowserSecurityPolicy'
import { configureSemanticObservation, createFixture, createLocalSite } from './browserHostFixture'

describe('browserHost sessions and navigation', () => {
  it.each(['web', 'local'] as const)('recovers a destroyed %s page on explicit reload, ignoring the old guest', async (kind) => {
    const f = createFixture()
    const { host } = f
    const initial = host.ensureSession(null, 'preview')
    const { sessionId } = initial
    try {
      const before = kind === 'web'
        ? await host.navigate(sessionId, 'https://example.test/preview?detail=1#anchor')
        : await host.openLocalFile(sessionId, { ...await createLocalSite(), entryOnly: true })
      f.webContents.title = 'Current preview'
      f.webContents.emit('page-title-updated', {}, f.webContents.title)
      f.webContents.close()
      expect(host.getState(sessionId)).toMatchObject({ status: 'error', title: 'Current preview', url: before.url })
      expect(host.hasPage(initial)).toBe(false)
      expect(f.webContentsInstances).toHaveLength(1)
      await host.reload(sessionId)
      const replacement = host.getState(sessionId)
      expect(replacement).toMatchObject({ status: 'ready', error: null, url: before.url })
      expect(replacement.pageId).not.toBe(initial.pageId)
      expect(f.webContentsInstances[1]!.currentUrl).toBe(before.url)
      f.webContents.emit('did-navigate', {}, 'https://example.test/stale')
      f.webContents.emit('destroyed')
      expect(host.getState(sessionId)).toEqual(replacement)
    }
    finally {
      host.dispose()
      await host.whenIdle()
    }
  })

  it('revalidates a recovered file selection without broadening its original grant', async () => {
    const f = createFixture()
    const { host } = f
    const site = await createLocalSite()
    const { sessionId } = host.ensureSession(null, 'selected-file')
    try {
      const preview = await host.openLocalFile(sessionId, { ...site, entryOnly: true })
      f.webContents.close()
      const other = `${site.entryPath}.other.html`
      await rename(site.entryPath, other)
      await symlink(other, site.entryPath)
      await expect(host.reload(sessionId)).rejects.toMatchObject({ code: 'BROWSER_NAVIGATION_BLOCKED', reason: 'INVALID_TARGET' })
      expect(f.webContentsInstances[1]!.currentUrl).toBe('about:blank')
      await unlink(site.entryPath)
      await rename(other, site.entryPath)
      await host.reload(sessionId)
      expect(host.getState(sessionId)).toMatchObject({ status: 'ready', error: null, url: preview.url })
    }
    finally {
      host.dispose()
      await host.whenIdle()
    }
  })

  it('keeps a completed main document ready during subframe loads and starts a new main navigation independently', async () => {
    const fixture = createFixture()
    try {
      const session = fixture.host.ensureSession('conversation-1')
      await fixture.host.navigate(session.sessionId, 'https://example.com/')
      const ready = fixture.host.getState(session.sessionId)
      fixture.webContents.emit('did-start-loading')
      fixture.webContents.emit('did-start-navigation', {}, 'https://frame.example/', false, false)
      fixture.webContents.emit('did-frame-navigate', {}, 'https://frame.example/', 200, 'OK', false)
      expect(fixture.host.getState(session.sessionId)).toMatchObject({
        status: 'ready',
        documentVersion: ready.documentVersion,
        error: null,
      })
      fixture.webContents.emit('did-stop-loading')
      fixture.webContents.emit('did-start-navigation', {}, 'https://example.com/#section', true, true)
      expect(fixture.host.getState(session.sessionId).status).toBe('ready')

      fixture.webContents.emit('did-start-loading')
      fixture.webContents.emit('did-start-navigation', {}, 'https://frame.example/again', false, false)
      fixture.webContents.emit('did-start-navigation', {}, 'https://example.com/next', false, true)
      expect(fixture.host.getState(session.sessionId)).toMatchObject({
        status: 'loading',
        documentVersion: (ready.documentVersion ?? 0) + 1,
        url: ready.url,
        pendingUrl: 'https://example.com/next',
      })
      fixture.webContents.emit('did-redirect-navigation', {}, 'https://different.test/', false, true)
      fixture.webContents.emit('did-redirect-navigation', {}, 'https://frame.test/', false, false)
      expect(fixture.host.getState(session.sessionId)).toMatchObject({ pendingUrl: 'https://different.test/', url: ready.url, security: ready.security })
      fixture.webContents.currentUrl = 'https://example.com/next'
      fixture.webContents.emit('did-navigate', {}, fixture.webContents.currentUrl)
      fixture.webContents.emit('did-stop-loading')
      expect(fixture.host.getState(session.sessionId)).toMatchObject({ status: 'ready', url: 'https://example.com/next' })
      expect(fixture.host.getState(session.sessionId).pendingUrl).toBeUndefined()
    }
    finally {
      fixture.host.dispose()
    }
  })

  it('publishes loading before guest attachment and keeps it through bootstrap and authorization', async () => {
    const fixture = createFixture()
    fixture.createPage.mockReturnValueOnce(undefined as never)
    const session = fixture.host.ensureSession('conversation-1')
    const navigation = fixture.host.navigate(session.sessionId, 'https://example.com/docs')

    expect(fixture.host.getState(session.sessionId)).toMatchObject({ status: 'loading', error: null })
    expect(fixture.onStateChanged).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'loading', pendingUrl: 'https://example.com/docs', url: 'about:blank' }))

    const page = fixture.createPage(fixture.host.getGuestDescriptor(session.sessionId))
    const guard = createDeferred<unknown>()
    page.debugger.sendCommand.mockImplementationOnce(() => guard.promise)
    fixture.host.attachGuest(session.sessionId, page as never)
    page.emit('did-start-navigation', {}, 'about:blank', false, true)
    page.emit('did-stop-loading')
    expect(fixture.host.getState(session.sessionId).status).toBe('loading')
    await vi.waitFor(() => expect(page.debugger.sendCommand).toHaveBeenCalled())
    expect(page.loadURL).not.toHaveBeenCalled()

    guard.resolve({})
    await expect(navigation).resolves.toMatchObject({ status: 'ready', url: 'https://example.com/docs' })
    fixture.host.dispose()
  })

  it('keeps the first submitted destination provisional and blocks it if the prewarmed chooser guard fails', async () => {
    const fixture = createFixture()
    try {
      fixture.createPage.mockReturnValueOnce(undefined as never)
      const { sessionId } = fixture.host.ensureSession(null, 'address')
      const page = fixture.createPage(fixture.host.getGuestDescriptor(sessionId))
      page.currentUrl = ''
      const guard = createDeferred<unknown>()
      page.debugger.sendCommand.mockImplementationOnce(() => guard.promise)
      fixture.host.attachGuest(sessionId, page as never)
      await vi.waitFor(() => expect(page.currentUrl).toBe('about:blank'))
      const opening = fixture.host.navigate(sessionId, 'https://example.test/slow')
      expect(fixture.host.getState(sessionId)).toMatchObject({ url: 'about:blank', pendingUrl: 'https://example.test/slow', security: { kind: 'blank' } })
      guard.reject(new Error('interception unavailable'))
      await expect(opening).rejects.toMatchObject({ code: 'BROWSER_NAVIGATION_BLOCKED', reason: 'FILE_CHOOSER_GUARD_UNAVAILABLE' })
      expect(page.currentUrl).toBe('about:blank')
      expect(fixture.host.getState(sessionId).pendingUrl).toBeUndefined()
    }
    finally { fixture.host.dispose() }
  })

  it('publishes attachment timeout errors and allows retry after a late guest attachment', async () => {
    vi.useFakeTimers()
    const fixture = createFixture()
    try {
      fixture.createPage.mockReturnValueOnce(undefined as never)
      const session = fixture.host.ensureSession('conversation-1')
      const failure = expect(fixture.host.navigate(session.sessionId, 'https://example.com/docs'))
        .rejects
        .toMatchObject({ code: 'BROWSER_PAGE_FAILED' })
      await vi.advanceTimersByTimeAsync(10_000)
      await failure
      expect(fixture.host.getState(session.sessionId)).toMatchObject({
        status: 'error',
        error: { code: 'BROWSER_PAGE_FAILED', message: 'Browser guest did not attach to the Desktop renderer' },
      })

      const page = fixture.createPage(fixture.host.getGuestDescriptor(session.sessionId))
      fixture.host.attachGuest(session.sessionId, page as never)
      page.emit('did-start-navigation', {}, 'about:blank', false, true)
      page.emit('did-stop-loading')
      expect(fixture.host.getState(session.sessionId).status).toBe('error')
      await fixture.host.reload(session.sessionId)
      expect(fixture.host.getState(session.sessionId)).toMatchObject({
        status: 'ready',
        error: null,
        url: 'https://example.com/docs',
      })
      expect(page.loadURL.mock.calls).toEqual([['https://example.com/docs']])
      expect(page.reload).not.toHaveBeenCalled()
    }
    finally {
      fixture.host.dispose()
      vi.useRealTimers()
    }
  })

  it('does not navigate when stopped before the guest attaches', async () => {
    const fixture = createFixture()
    fixture.createPage.mockReturnValueOnce(undefined as never)
    const session = fixture.host.ensureSession('conversation-1')
    const navigation = fixture.host.navigate(session.sessionId, 'https://example.com/cancelled')
    fixture.host.stop(session.sessionId)
    expect(fixture.host.getState(session.sessionId)).toMatchObject({ status: 'idle', error: null })

    const page = fixture.createPage(fixture.host.getGuestDescriptor(session.sessionId))
    fixture.host.attachGuest(session.sessionId, page as never)
    page.emit('did-start-navigation', {}, 'about:blank', false, true)
    page.emit('did-stop-loading')
    await expect(navigation).resolves.toMatchObject({ status: 'idle', url: 'about:blank', error: null })
    expect(page.loadURL).not.toHaveBeenCalled()
    fixture.host.dispose()
  })

  it('does not replace a stopped preparation with a late attachment timeout', async () => {
    vi.useFakeTimers()
    const fixture = createFixture()
    try {
      fixture.createPage.mockReturnValueOnce(undefined as never)
      const session = fixture.host.ensureSession('conversation-1')
      const navigation = fixture.host.navigate(session.sessionId, 'https://example.com/cancelled')
      fixture.host.stop(session.sessionId)
      await vi.advanceTimersByTimeAsync(10_000)
      await expect(navigation).resolves.toMatchObject({ status: 'idle', error: null })
      expect(fixture.host.getState(session.sessionId)).toMatchObject({ status: 'idle', error: null })
    }
    finally {
      fixture.host.dispose()
      vi.useRealTimers()
    }
  })

  it.each([false, true])('loads only the newest request awaiting the guest (stopped: %s)', async (stopped) => {
    const fixture = createFixture()
    fixture.createPage.mockReturnValueOnce(undefined as never)
    const session = fixture.host.ensureSession('conversation-1')
    const first = fixture.host.navigate(session.sessionId, 'https://example.com/old')
    if (stopped)
      fixture.host.stop(session.sessionId)
    const latest = fixture.host.navigate(session.sessionId, 'https://example.com/latest')

    const page = fixture.createPage(fixture.host.getGuestDescriptor(session.sessionId))
    fixture.host.attachGuest(session.sessionId, page as never)
    await first
    await expect(latest).resolves.toMatchObject({ status: 'ready', url: 'https://example.com/latest' })
    expect(page.loadURL.mock.calls).toEqual([['https://example.com/latest']])
    fixture.host.dispose()
  })

  it('does not let an obsolete attachment timeout replace a newer loading request', async () => {
    vi.useFakeTimers()
    const fixture = createFixture()
    try {
      fixture.createPage.mockReturnValueOnce(undefined as never)
      const session = fixture.host.ensureSession('conversation-1')
      const first = fixture.host.navigate(session.sessionId, 'https://example.com/old')
      await vi.advanceTimersByTimeAsync(5_000)
      const latest = fixture.host.navigate(session.sessionId, 'https://example.com/latest')
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(first).resolves.toMatchObject({ status: 'loading', error: null })
      expect(fixture.host.getState(session.sessionId)).toMatchObject({ status: 'loading', error: null })

      const page = fixture.createPage(fixture.host.getGuestDescriptor(session.sessionId))
      fixture.host.attachGuest(session.sessionId, page as never)
      await expect(latest).resolves.toMatchObject({ status: 'ready', url: 'https://example.com/latest' })
      expect(page.loadURL.mock.calls).toEqual([['https://example.com/latest']])
    }
    finally {
      fixture.host.dispose()
      vi.useRealTimers()
    }
  })

  it('retries a preparation failure at its requested URL instead of reloading the old document', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    await fixture.host.navigate(session.sessionId, 'https://example.com/old')
    vi.spyOn(BrowserSecurityPolicy.prototype, 'authorizeNavigation')
      .mockRejectedValueOnce(new Error('Navigation preparation failed'))

    await expect(fixture.host.navigate(session.sessionId, 'https://example.com/new'))
      .rejects
      .toMatchObject({ code: 'BROWSER_PAGE_FAILED' })
    expect(fixture.host.getState(session.sessionId)).toMatchObject({
      status: 'error',
      url: 'https://example.com/old',
      error: { code: 'BROWSER_PAGE_FAILED', message: 'Navigation preparation failed' },
    })
    await fixture.host.reload(session.sessionId)
    expect(fixture.host.getState(session.sessionId)).toMatchObject({
      status: 'ready',
      error: null,
      url: 'https://example.com/new',
    })
    expect(fixture.webContents.loadURL.mock.calls).toEqual([
      ['https://example.com/old'],
      ['https://example.com/new'],
    ])
    await fixture.host.reload(session.sessionId)
    expect(fixture.webContents.reload).toHaveBeenCalledOnce()
    fixture.host.dispose()
  })

  it('revalidates a rejected target on retry and forgets it when a new navigation succeeds', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    await expect(fixture.host.navigate(session.sessionId, 'https://10.0.0.5/')).resolves.toMatchObject({
      security: { kind: 'secure', origin: 'https://10.0.0.5' },
      status: 'ready',
      url: 'https://10.0.0.5/',
    })
    await expect(fixture.host.navigate(session.sessionId, 'javascript:alert(1)'))
      .rejects
      .toMatchObject({ code: 'BROWSER_NAVIGATION_BLOCKED' })
    await expect(fixture.host.reload(session.sessionId))
      .rejects
      .toMatchObject({ code: 'BROWSER_NAVIGATION_BLOCKED' })
    expect(fixture.host.getState(session.sessionId)).toMatchObject({
      status: 'error',
      error: { code: 'BROWSER_NAVIGATION_BLOCKED' },
    })
    expect(fixture.webContents.loadURL.mock.calls).toEqual([['https://10.0.0.5/']])
    expect(fixture.webContents.reload).not.toHaveBeenCalled()

    await fixture.host.navigate(session.sessionId, 'https://example.com/new')
    await fixture.host.reload(session.sessionId)
    expect(fixture.webContents.reload).toHaveBeenCalledOnce()
    expect(fixture.webContents.loadURL.mock.calls).toEqual([
      ['https://10.0.0.5/'],
      ['https://example.com/new'],
    ])
    fixture.host.dispose()
  })

  it('does not publish a late preparation failure after its session closes', async () => {
    const fixture = createFixture()
    fixture.createPage.mockReturnValueOnce(undefined as never)
    const session = fixture.host.ensureSession('conversation-1')
    const failure = expect(fixture.host.navigate(session.sessionId, 'https://example.com/docs'))
      .rejects
      .toMatchObject({ code: 'BROWSER_SESSION_NOT_FOUND' })
    fixture.host.close(session.sessionId)
    fixture.onStateChanged.mockClear()
    await failure
    expect(fixture.host.snapshot.sessions).toEqual([])
    expect(fixture.onStateChanged).not.toHaveBeenCalled()
    fixture.host.dispose()
  })

  it('returns a committed main document before trailing resources load and still tracks completion', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    const readinessListeners = fixture.webContents.listenerCount('dom-ready')
    const load = createDeferred<void>()
    fixture.webContents.loadURL.mockImplementation(async (url) => {
      fixture.webContents.currentUrl = url
      await load.promise
    })
    const opening = fixture.host.navigate(session.sessionId, 'https://example.com/slow', 'document-ready')
    await vi.waitFor(() => expect(fixture.webContents.loadURL).toHaveBeenCalled())
    let returned = false
    void opening.then(() => {
      returned = true
    })
    fixture.webContents.emit('dom-ready')
    await Promise.resolve()
    expect(returned).toBe(false)
    fixture.webContents.emit('did-navigate', {}, 'https://example.com/slow')
    fixture.webContents.emit('dom-ready')
    await expect(opening).resolves.toMatchObject({ url: 'https://example.com/slow', status: 'loading' })
    expect(fixture.webContents.listenerCount('dom-ready')).toBe(readinessListeners)
    load.resolve()
    await vi.waitFor(() => expect(fixture.host.getState(session.sessionId).status).toBe('ready'))
    fixture.host.dispose()
  })

  it.each(['load', 'document-ready'] as const)('preserves a committed page after the %s navigation budget and tracks its eventual completion', async (readiness) => {
    vi.useFakeTimers()
    const fixture = createFixture()
    const load = createDeferred<void>()
    try {
      const session = fixture.host.ensureSession('conversation-1')
      const listeners = fixture.webContents.listenerCount('dom-ready')
      const phases: string[] = []
      fixture.host.onDidChange((change) => {
        if (change.kind === 'timing')
          phases.push(change.phase)
      })
      fixture.webContents.loadURL.mockImplementationOnce(async (url) => {
        fixture.webContents.currentUrl = url
        fixture.webContents.emit('did-navigate', {}, url)
        if (readiness === 'load')
          fixture.webContents.emit('dom-ready')
        await load.promise
      })
      const opening = fixture.host.navigate(session.sessionId, 'https://example.com/slow', readiness)
      await vi.advanceTimersByTimeAsync(30_001)
      await expect(opening).resolves.toMatchObject({ pageId: session.pageId, status: 'loading', error: null })
      expect(fixture.webContents.isDestroyed()).toBe(false)
      expect(fixture.webContents.listenerCount('dom-ready')).toBe(listeners)
      expect(phases).not.toContain('document_ready')

      await vi.advanceTimersByTimeAsync(6_000)
      load.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(fixture.host.getState(session.sessionId)).toMatchObject({ pageId: session.pageId, status: 'ready', error: null, url: 'https://example.com/slow' })
      expect(phases).toContain('load_complete')
    }
    finally {
      load.resolve()
      fixture.host.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['resolve', 'reject'] as const)('fails an uncommitted navigation without destroying the page or accepting its late %s and allows retry', async (settlement) => {
    vi.useFakeTimers()
    const fixture = createFixture()
    const load = createDeferred<void>()
    try {
      const session = fixture.host.ensureSession('conversation-1')
      await fixture.host.navigate(session.sessionId, 'https://example.com/previous')
      fixture.webContents.emit('did-navigate', {}, 'https://example.com/previous')
      fixture.webContents.loadURL.mockImplementationOnce(() => load.promise)
      const failure = expect(fixture.host.navigate(session.sessionId, 'https://example.com/uncommitted'))
        .rejects
        .toMatchObject({ code: 'BROWSER_PAGE_FAILED', message: 'Browser navigation did not commit before its deadline' })
      await vi.advanceTimersByTimeAsync(30_001)
      await failure
      expect(fixture.host.getState(session.sessionId)).toMatchObject({ pageId: session.pageId, status: 'error', error: { code: 'BROWSER_PAGE_FAILED' } })
      expect(fixture.webContents.isDestroyed()).toBe(false)
      expect(fixture.webContents.stop).toHaveBeenCalledOnce()

      if (settlement === 'resolve')
        load.resolve()
      else
        load.reject(new Error('ERR_ABORTED'))
      await vi.advanceTimersByTimeAsync(0)
      expect(fixture.host.getState(session.sessionId).status).toBe('error')
      await fixture.host.reload(session.sessionId)
      expect(fixture.host.getState(session.sessionId)).toMatchObject({ pageId: session.pageId, status: 'ready', error: null, url: 'https://example.com/uncommitted' })
    }
    finally {
      load.resolve()
      fixture.host.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['same-document-change', 'stop-error'] as const)('keeps an uncommitted navigation bounded despite %s', async (scenario) => {
    vi.useFakeTimers()
    const fixture = createFixture()
    const load = createDeferred<void>()
    try {
      const session = fixture.host.ensureSession('conversation-1')
      await fixture.host.navigate(session.sessionId, 'https://example.com/previous')
      fixture.webContents.loadURL.mockImplementationOnce(() => load.promise)
      const failure = expect(fixture.host.navigate(session.sessionId, 'https://other.example/pending', 'document-ready'))
        .rejects
        .toMatchObject({ code: 'BROWSER_PAGE_FAILED', message: 'Browser navigation did not commit before its deadline' })
      await vi.advanceTimersByTimeAsync(0)
      if (scenario === 'same-document-change') {
        fixture.webContents.currentUrl = 'https://example.com/previous#changed'
        fixture.webContents.emit('did-navigate-in-page', {}, fixture.webContents.currentUrl, true)
      }
      else {
        fixture.webContents.stop.mockImplementationOnce(() => {
          throw new Error('Object has been destroyed')
        })
      }
      await vi.advanceTimersByTimeAsync(30_001)
      await failure
      expect(fixture.host.getState(session.sessionId)).toMatchObject({ pageId: session.pageId, status: 'error', error: { code: 'BROWSER_PAGE_FAILED' } })
      expect(fixture.webContents.isDestroyed()).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      fixture.host.dispose()
      load.resolve()
      vi.useRealTimers()
    }
  })

  it.each(['stop', 'replace', 'takeover', 'crash', 'unresponsive'] as const)('settles a navigation on %s even when loadURL does not settle', async (interruption) => {
    vi.useFakeTimers()
    const fixture = createFixture()
    const load = createDeferred<void>()
    try {
      const session = fixture.host.ensureSession('conversation-1')
      const lease = fixture.host.acquireControl({ sessionId: session.sessionId, pageId: session.pageId })
      fixture.webContents.loadURL.mockImplementationOnce(() => load.promise)
      const opening = fixture.host.navigate(session.sessionId, 'https://example.com/pending', 'document-ready', () => fixture.host.assertControl(lease))
      const outcome = Promise.allSettled([opening])
      await vi.advanceTimersByTimeAsync(0)
      expect(fixture.webContents.loadURL).toHaveBeenCalledOnce()
      if (interruption === 'stop')
        fixture.host.stop(session.sessionId)
      else if (interruption === 'replace')
        await fixture.host.navigate(session.sessionId, 'https://example.com/replacement')
      else if (interruption === 'takeover')
        fixture.host.takeControl(session.sessionId)
      else
        fixture.webContents.emit(interruption === 'crash' ? 'render-process-gone' : 'unresponsive')
      await vi.advanceTimersByTimeAsync(0)
      const result = await outcome
      if (interruption === 'stop' || interruption === 'replace') {
        expect(result[0]).toMatchObject({ status: 'fulfilled' })
      }
      else {
        expect(result[0]).toMatchObject({ status: 'rejected', reason: { code: interruption === 'takeover' ? 'BROWSER_CONTROL_REQUIRED' : interruption === 'crash' ? 'BROWSER_PAGE_CRASHED' : 'BROWSER_PAGE_UNRESPONSIVE' } })
      }
      const state = fixture.host.getState(session.sessionId)
      await vi.advanceTimersByTimeAsync(31_000)
      expect(fixture.webContents.isDestroyed()).toBe(false)
      expect(fixture.host.getState(session.sessionId)).toEqual(state)
      if (interruption !== 'stop')
        expect(fixture.webContents.stop).not.toHaveBeenCalled()
    }
    finally {
      fixture.host.dispose()
      load.resolve()
      vi.useRealTimers()
    }
  })

  it('settles a signal-cancelled navigation without waiting for loadURL or destroying the page', async () => {
    vi.useFakeTimers()
    const fixture = createFixture()
    const load = createDeferred<void>()
    try {
      const session = fixture.host.ensureSession('conversation-1')
      const controller = new AbortController()
      fixture.webContents.loadURL.mockImplementationOnce(() => load.promise)
      const opening = fixture.host.withNetworkAuthorization(session.sessionId, async () => {}, controller.signal, () => fixture.host.navigate(session.sessionId, 'https://example.com/pending'))
      const failure = expect(opening).rejects.toThrow('Navigation cancelled')
      await vi.advanceTimersByTimeAsync(0)
      controller.abort(new Error('Navigation cancelled'))
      await failure
      await vi.advanceTimersByTimeAsync(31_000)
      expect(fixture.webContents.isDestroyed()).toBe(false)
      expect(fixture.webContents.stop).toHaveBeenCalledOnce()
      expect(fixture.host.getState(session.sessionId)).toMatchObject({ pageId: session.pageId, error: null })
    }
    finally {
      fixture.host.dispose()
      load.resolve()
      vi.useRealTimers()
    }
  })

  it.each(['close', 'cancel'] as const)('keeps the destruction barrier when pending navigation is explicitly removed by %s', async (action) => {
    vi.useFakeTimers()
    const fixture = createFixture()
    const load = createDeferred<void>()
    try {
      const owner = { runId: 'run-navigation', buddyId: 'actor-navigation' }
      const session = fixture.host.ensureAgentSession('conversation-1', owner)
      const lease = fixture.host.acquireControl({ owner, sessionId: session.sessionId, pageId: session.pageId })
      fixture.webContents.loadURL.mockImplementationOnce(() => load.promise)
      fixture.webContents.close.mockImplementation(() => {})
      const opening = fixture.host.navigate(session.sessionId, 'https://example.com/pending', 'document-ready', () => fixture.host.assertControl(lease))
      const outcome = Promise.allSettled([opening])
      let settled = false
      void outcome.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(0)
      const cleanup = action === 'close'
        ? fixture.host.close(session.sessionId)
        : fixture.host.cancelExecution('conversation-1', owner)
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)
      expect(fixture.webContents.isDestroyed()).toBe(false)
      fixture.webContents.destroyed = true
      fixture.webContents.emit('destroyed')
      await cleanup
      expect((await outcome)[0]).toMatchObject({ status: 'rejected', reason: { code: action === 'close' ? 'BROWSER_PAGE_FAILED' : 'BROWSER_CONTROL_REQUIRED' } })
      expect(fixture.webContents.isDestroyed()).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      fixture.webContents.destroyed = true
      fixture.webContents.emit('destroyed')
      fixture.host.dispose()
      load.resolve()
      vi.useRealTimers()
    }
  })

  it('does not return an observation when the document changes during readiness', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    configureSemanticObservation(fixture.webContents)
    await fixture.host.navigate(session.sessionId, 'https://example.com/first')
    const evaluate = createDeferred<unknown>()
    const original = fixture.webContents.debugger.sendCommand.getMockImplementation()!
    fixture.webContents.debugger.sendCommand.mockImplementation((method, params) => method === 'Runtime.evaluate' ? evaluate.promise : original(method, params))
    const observing = fixture.host.observe({ sessionId: session.sessionId, pageId: session.pageId })
    const rejected = expect(observing).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    await vi.waitFor(() => expect(fixture.webContents.debugger.sendCommand).toHaveBeenCalledWith('Runtime.evaluate', expect.anything()))
    fixture.webContents.emit('did-navigate-in-page', {}, 'https://example.com/next', true)
    evaluate.resolve({ result: { value: true } })
    await rejected
    fixture.host.dispose()
  })

  it('reads the current default zoom only for new pages and explicit reset', async () => {
    let defaultZoomFactor = 1.25
    const fixture = createFixture({ getDefaultZoomFactor: () => defaultZoomFactor })
    const first = fixture.host.ensureSession(null, 'first')
    expect(first.zoomFactor).toBe(1.25)
    defaultZoomFactor = 1.5
    const second = fixture.host.ensureSession(null, 'second')
    expect(second.zoomFactor).toBe(1.5)
    expect(fixture.host.getState(first.sessionId).zoomFactor).toBe(1.25)
    expect((await fixture.host.setZoomFactor(first.sessionId, 2)).zoomFactor).toBe(2)
    expect(fixture.host.getState(second.sessionId).zoomFactor).toBe(1.5)
    expect((await fixture.host.setZoomFactor(first.sessionId, null)).zoomFactor).toBe(1.5)
    await expect(fixture.host.setZoomFactor(first.sessionId, 10)).rejects.toThrow()
    expect(fixture.host.getState(first.sessionId).zoomFactor).toBe(1.5)
    fixture.host.dispose()
  })

  it('keeps standalone tabs independent through conversation and profile changes', async () => {
    const fixture = createFixture()
    const first = fixture.host.ensureSession(null, 'manual-1')
    const second = fixture.host.ensureSession(null, 'manual-2')
    const agent = fixture.host.ensureSession('conversation')
    expect(new Set([first.sessionId, second.sessionId, agent.sessionId]).size).toBe(3)
    expect(first.conversationId).toBeNull()
    expect(fixture.host.ensureSession(null, 'manual-1').sessionId).toBe(first.sessionId)
    expect(fixture.host.getStateForConversation('conversation').sessionId).toBe(agent.sessionId)
    expect(() => fixture.host.acquireControl({ sessionId: first.sessionId, pageId: first.pageId }))
      .toThrowError(expect.objectContaining({ code: 'BROWSER_CONTROL_REQUIRED' }))

    const incognito = await fixture.host.setProfileMode(first.sessionId, 'incognito')
    expect(incognito).toMatchObject({ conversationId: null, profileMode: 'incognito', controller: 'human' })
    expect(incognito.sessionId).not.toBe(first.sessionId)
    expect(fixture.host.ensureSession(null, 'manual-1').sessionId).toBe(incognito.sessionId)
    fixture.host.close(incognito.sessionId)
    expect(fixture.host.getState(second.sessionId).sessionId).toBe(second.sessionId)
    expect(fixture.host.getStateForConversation('conversation').sessionId).toBe(agent.sessionId)
  })

  it('hardens renderer-owned guests before attachment', () => {
    const fixture = createFixture()
    fixture.host.ensureSession('conversation-1')

    const event = { preventDefault: vi.fn() }
    const webPreferences: Record<string, unknown> = {
      nodeIntegration: true,
      preload: '/untrusted/preload.cjs',
      sandbox: false,
    }
    fixture.window.webContents.emit('will-attach-webview', event, webPreferences, {
      partition: 'persist:buddy-browser-default-v1',
      src: 'about:blank',
    })
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(webPreferences).toMatchObject({
      allowRunningInsecureContent: false,
      contextIsolation: true,
      devTools: false,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    })
    expect(webPreferences).not.toHaveProperty('preload')
    fixture.host.dispose()
  })

  it('switches one browser tab profile without replacing the agent or other tabs', async () => {
    const fixture = createFixture()
    const agent = fixture.host.ensureSession('conversation')
    const first = fixture.host.ensureSession('conversation', 'first')
    const second = fixture.host.ensureSession('conversation', 'second')
    const privateTab = await fixture.host.setProfileMode(first.sessionId, 'incognito')
    expect(fixture.host.ensureSession('conversation')).toEqual(agent)
    expect(fixture.host.ensureSession('conversation', 'second')).toEqual(second)
    expect(fixture.host.ensureSession('conversation', 'first')).toEqual(privateTab)
    expect(privateTab.profileMode).toBe('incognito')
    expect(() => fixture.host.getState(first.sessionId)).toThrow()
  })

  it('switches between default and incognito without clearing saved browser data', async () => {
    const fixture = createFixture()
    const initial = fixture.host.ensureSession('conversation-1')
    fixture.host.setSurface({ sessionId: initial.sessionId, visible: true })
    await fixture.host.navigate(initial.sessionId, 'http://127.0.0.1:4173/account')

    const incognito = await fixture.host.setProfileMode(initial.sessionId, 'incognito')

    expect(incognito).toMatchObject({
      conversationId: 'conversation-1',
      profileMode: 'incognito',
      url: 'http://127.0.0.1:4173/account',
      visible: true,
    })
    expect(incognito.sessionId).not.toBe(initial.sessionId)
    expect(incognito.pageId).not.toBe(initial.pageId)
    expect(fixture.guestDescriptors.at(1)?.partition).toBe(
      `buddy-browser-incognito:${incognito.sessionId}`,
    )
    expect(fixture.webContentsInstances.at(0)?.close).toHaveBeenCalledOnce()
    expect(fixture.webContentsInstances.at(1)?.loadURL).toHaveBeenCalledExactlyOnceWith(
      'http://127.0.0.1:4173/account',
    )
    expect(() => fixture.host.getState(initial.sessionId)).toThrowError(BrowserHostError)

    const restoredDefault = await fixture.host.setProfileMode(incognito.sessionId, 'default')

    expect(restoredDefault).toMatchObject({
      conversationId: 'conversation-1',
      profileMode: 'default',
      url: 'http://127.0.0.1:4173/account',
    })
    expect(fixture.guestDescriptors.at(2)?.partition).toBe(
      'persist:buddy-browser-default-v1',
    )
    expect(fixture.webContentsInstances.every(contents => (
      contents.session.clearStorageData.mock.calls.length === 0
      && contents.session.clearCache.mock.calls.length === 0
      && contents.session.flushStorageData.mock.calls.length === 0
    ))).toBe(true)
  })

  it('opens a Runtime-authorized local file without carrying its grant across profile switches', async () => {
    const fixture = createFixture()
    const initial = fixture.host.ensureSession('conversation-1')
    const local = await createLocalSite()
    const entryUrl = pathToFileURL(local.entryPath).toString()
    await expect(fixture.host.openLocalFile(initial.sessionId, {
      entryPath: local.entryPath,
      rootPath: local.rootPath,
    })).resolves.toMatchObject({
      security: { kind: 'local', origin: 'file://' },
      sessionId: initial.sessionId,
      status: 'ready',
      url: entryUrl,
    })
    expect(fixture.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(entryUrl)

    const incognito = await fixture.host.setProfileMode(initial.sessionId, 'incognito')

    expect(incognito).toMatchObject({
      profileMode: 'incognito',
      url: 'about:blank',
    })
    expect(fixture.webContentsInstances.at(1)?.loadURL).not.toHaveBeenCalled()
  })

  it('switches isolated conversation pages without losing their state', async () => {
    const fixture = createFixture()
    const first = fixture.host.ensureSession('conversation-1')
    const second = fixture.host.ensureSession('conversation-2')

    await fixture.host.navigate(first.sessionId, 'https://example.com/first')
    await fixture.host.navigate(second.sessionId, 'https://example.com/second')

    expect(fixture.guestDescriptors.map(descriptor => descriptor.partition)).toEqual([
      'persist:buddy-browser-default-v1',
      'persist:buddy-browser-default-v1',
    ])

    fixture.host.setSurface({ sessionId: first.sessionId, visible: true })
    fixture.host.setSurface({ sessionId: second.sessionId, visible: true })

    expect(fixture.host.getState(first.sessionId)).toMatchObject({
      url: 'https://example.com/first',
      visible: false,
    })
    expect(fixture.host.getState(second.sessionId)).toMatchObject({
      url: 'https://example.com/second',
      visible: true,
    })

    fixture.host.setSurface({ sessionId: first.sessionId, visible: true })

    expect(fixture.host.getState(first.sessionId)).toMatchObject({
      url: 'https://example.com/first',
      visible: true,
    })
    expect(fixture.host.getState(second.sessionId)).toMatchObject({
      url: 'https://example.com/second',
      visible: false,
    })
    expect(fixture.webContentsInstances.every(contents => (
      contents.close.mock.calls.length === 0
    ))).toBe(true)
  })

  it('recovers semantic observation from a stale page load error when the page is still live', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    configureSemanticObservation(fixture.webContents)
    await fixture.host.navigate(session.sessionId, 'https://example.com/app')
    fixture.webContents.emit(
      'did-fail-load',
      {},
      -2,
      'ERR_FAILED',
      'https://example.com/app',
      true,
    )

    await expect(fixture.host.observe({
      pageId: session.pageId,
      sessionId: session.sessionId,
    })).resolves.toMatchObject({
      status: 'ready',
      url: 'https://example.com/app',
    })
    expect(fixture.host.getState(session.sessionId)).toMatchObject({
      error: null,
      status: 'ready',
      url: 'https://example.com/app',
    })
  })

  it('rejects semantic observation with the active crash or unresponsive error', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    await fixture.host.navigate(session.sessionId, 'https://example.com/app')
    fixture.webContents.debugger.sendCommand.mockClear()

    fixture.webContents.emit('unresponsive')
    expect(fixture.host.getState(session.sessionId)).toMatchObject({
      error: { code: 'BROWSER_PAGE_UNRESPONSIVE' },
      status: 'error',
    })

    await expect(fixture.host.observe({
      pageId: session.pageId,
      sessionId: session.sessionId,
    })).rejects.toMatchObject({ code: 'BROWSER_PAGE_UNRESPONSIVE' })
    expect(fixture.webContents.debugger.sendCommand).not.toHaveBeenCalled()

    fixture.webContents.emit('responsive')
    expect(fixture.host.getState(session.sessionId)).toMatchObject({ error: null, status: 'ready' })
    fixture.webContents.emit('render-process-gone')
    expect(fixture.host.getState(session.sessionId)).toMatchObject({
      error: { code: 'BROWSER_PAGE_CRASHED' },
      status: 'error',
    })

    await expect(fixture.host.observe({
      pageId: session.pageId,
      sessionId: session.sessionId,
    })).rejects.toMatchObject({ code: 'BROWSER_PAGE_CRASHED' })
    expect(fixture.webContents.debugger.sendCommand).not.toHaveBeenCalled()
  })

  it('reloads a page and stops an active load without reporting an abort failure', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    const deferred = createDeferred<void>()
    const targetUrl = 'http://127.0.0.1:4173/slow'
    fixture.webContents.loadURL.mockImplementationOnce((url) => {
      fixture.webContents.currentUrl = url
      return deferred.promise
    })

    const navigation = fixture.host.navigate(session.sessionId, targetUrl)
    await vi.waitFor(() => expect(fixture.webContents.loadURL).toHaveBeenCalledOnce())

    fixture.host.stop(session.sessionId)
    fixture.webContents.emit(
      'did-fail-load',
      {},
      -3,
      'ERR_ABORTED',
      targetUrl,
      true,
    )
    deferred.reject(new Error('ERR_ABORTED'))

    await expect(navigation).resolves.toMatchObject({
      error: null,
      status: 'ready',
      url: targetUrl,
    })
    expect(fixture.webContents.stop).toHaveBeenCalledOnce()

    await fixture.host.reload(session.sessionId)

    expect(fixture.webContents.reload).toHaveBeenCalledOnce()
    expect(fixture.host.getState(session.sessionId).status).toBe('loading')
  })

  it('accepts a client redirect that aborts the initial load before the final page is ready', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    const deferred = createDeferred<void>()
    const initialUrl = 'https://example.com/'
    const redirectedUrl = 'https://example.com/city/'
    fixture.webContents.loadURL.mockImplementationOnce((url) => {
      fixture.webContents.currentUrl = url
      return deferred.promise
    })

    const navigation = fixture.host.navigate(session.sessionId, initialUrl)
    await vi.waitFor(() => expect(fixture.webContents.loadURL).toHaveBeenCalledOnce())

    fixture.webContents.emit(
      'did-fail-load',
      {},
      -3,
      'ERR_ABORTED',
      initialUrl,
      true,
    )
    deferred.reject(new Error(`ERR_ABORTED (-3) loading '${initialUrl}'`))
    await Promise.resolve()
    fixture.webContents.currentUrl = redirectedUrl
    fixture.webContents.emit('did-navigate', {}, redirectedUrl)
    fixture.webContents.emit('did-stop-loading')

    await expect(navigation).resolves.toMatchObject({
      error: null,
      status: 'ready',
      url: redirectedUrl,
    })
  })

  it('keeps a replacement load in the original navigation after the initial load rejects', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    const deferred = createDeferred<void>()
    const initialUrl = 'https://example.com/'
    const redirectedUrl = 'https://example.com/city/'
    fixture.webContents.loadURL.mockImplementationOnce((url) => {
      fixture.webContents.currentUrl = url
      fixture.webContents.emit('did-start-navigation', {}, url, false, true)
      return deferred.promise
    })

    const navigation = fixture.host.navigate(session.sessionId, initialUrl)
    await vi.waitFor(() => expect(fixture.webContents.loadURL).toHaveBeenCalledOnce())

    fixture.webContents.emit(
      'did-fail-load',
      {},
      -2,
      'ERR_FAILED',
      initialUrl,
      true,
    )
    deferred.reject(new Error(`ERR_FAILED (-2) loading '${initialUrl}'`))
    await Promise.resolve()
    fixture.webContents.emit('did-start-navigation', {}, redirectedUrl, false, true)
    await new Promise(resolve => setTimeout(resolve, 75))
    fixture.webContents.currentUrl = redirectedUrl
    fixture.webContents.emit('did-navigate', {}, redirectedUrl)
    fixture.webContents.emit('did-stop-loading')

    await expect(navigation).resolves.toMatchObject({
      error: null,
      status: 'ready',
      url: redirectedUrl,
    })
  })

  it.each(['stop', 'replace'] as const)('discards a pending load failure on %s during settlement', async (interruption) => {
    vi.useFakeTimers()
    const fixture = createFixture()
    try {
      const { sessionId } = fixture.host.ensureSession('conversation-1')
      const replacement = 'https://example.com/replacement'
      fixture.webContents.loadURL.mockRejectedValueOnce(new Error('ERR_CONNECTION_RESET'))
      const opening = fixture.host.navigate(sessionId, 'https://example.com/first')
      await vi.advanceTimersByTimeAsync(75)
      expect(fixture.host.getState(sessionId).status).toBe('loading')

      if (interruption === 'stop')
        fixture.host.stop(sessionId)
      else
        await fixture.host.navigate(sessionId, replacement)
      await vi.advanceTimersByTimeAsync(250)
      await opening
      expect(fixture.host.getState(sessionId)).toMatchObject({
        status: interruption === 'stop' ? 'idle' : 'ready',
        url: interruption === 'stop' ? 'about:blank' : replacement,
        error: null,
      })

      const next = 'https://example.com/next'
      fixture.webContents.emit('did-start-navigation', {}, next, false, true)
      expect(fixture.host.getState(sessionId)).toMatchObject({ status: 'loading', pendingUrl: next })
    }
    finally {
      fixture.host.dispose()
      vi.useRealTimers()
    }
  })

  it('fails an aborted load without a replacement at the settlement deadline and accepts a fresh navigation', async () => {
    vi.useFakeTimers()
    const fixture = createFixture()
    try {
      const { sessionId, pageId } = fixture.host.ensureSession('conversation-1')
      fixture.webContents.loadURL.mockRejectedValueOnce(new Error('ERR_ABORTED'))
      const error = { code: 'BROWSER_PAGE_FAILED', message: 'Browser navigation did not settle after the initial load was replaced' }
      const failure = expect(fixture.host.navigate(sessionId, 'https://example.com/aborted')).rejects.toMatchObject(error)
      await vi.advanceTimersByTimeAsync(14_999)
      expect(fixture.host.getState(sessionId)).toMatchObject({ status: 'loading', error: null })
      await vi.advanceTimersByTimeAsync(2)
      await failure
      expect(fixture.host.getState(sessionId)).toMatchObject({ pageId, status: 'error', error })
      const url = 'https://example.com/fresh'
      await expect(fixture.host.navigate(sessionId, url)).resolves.toMatchObject({ pageId, status: 'ready', url, error: null })
    }
    finally {
      fixture.host.dispose()
      vi.useRealTimers()
    }
  })

  it('returns Chromium network failures without retrying the navigation', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    const url = 'https://example.com/'
    fixture.webContents.loadURL.mockImplementationOnce(async (target) => {
      fixture.webContents.currentUrl = target
      fixture.webContents.emit('did-start-navigation', {}, target, false, true)
      fixture.webContents.emit('did-fail-load', {}, -7, 'ERR_TIMED_OUT', target, true)
      fixture.webContents.emit('did-start-loading')
      fixture.webContents.emit('did-stop-loading')
      throw new Error(`ERR_TIMED_OUT (-7) loading '${target}'`)
    })

    await expect(fixture.host.navigate(session.sessionId, url)).rejects.toMatchObject({
      code: 'BROWSER_PAGE_FAILED',
      message: 'ERR_TIMED_OUT',
    })
    expect(fixture.webContents.loadURL).toHaveBeenCalledOnce()
    expect(fixture.host.getState(session.sessionId)).toMatchObject({ status: 'error' })
  })

  it('returns the Chromium load rejection when no failure event follows', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    const url = 'http://127.0.0.1:65534/'
    const message = `ERR_CONNECTION_REFUSED (-102) loading '${url}'`
    fixture.webContents.loadURL.mockRejectedValueOnce(new Error(message))

    await expect(fixture.host.navigate(session.sessionId, url)).rejects.toMatchObject({
      code: 'BROWSER_PAGE_FAILED',
      message,
    })
    expect(fixture.webContents.loadURL).toHaveBeenCalledOnce()
    expect(fixture.host.getState(session.sessionId)).toMatchObject({
      status: 'error',
      error: { code: 'BROWSER_PAGE_FAILED', message },
    })
    fixture.host.dispose()
  })

  it('does not start a navigation after it is stopped during authorization', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    const fileChooserGuard = createDeferred<unknown>()
    fixture.webContents.debugger.sendCommand.mockImplementationOnce(() => fileChooserGuard.promise)

    const navigation = fixture.host.navigate(session.sessionId, 'https://example.com/docs')
    await vi.waitFor(() => {
      expect(fixture.host.getState(session.sessionId).status).toBe('loading')
    })
    fixture.host.stop(session.sessionId)
    fileChooserGuard.resolve({})

    await expect(navigation).resolves.toMatchObject({
      status: 'idle',
      url: 'about:blank',
    })
    expect(fixture.webContents.loadURL).not.toHaveBeenCalled()
  })

  it('ignores an obsolete main-frame failure reported after a later commit', () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    const initialUrl = 'https://example.com/'
    const committedUrl = 'https://example.com/city/'

    fixture.webContents.currentUrl = committedUrl
    fixture.webContents.emit('did-navigate', {}, committedUrl)
    fixture.webContents.emit('did-stop-loading')
    fixture.webContents.emit(
      'did-fail-load',
      {},
      -105,
      'NAME_NOT_RESOLVED',
      initialUrl,
      true,
    )

    expect(fixture.host.getState(session.sessionId)).toMatchObject({
      error: null,
      status: 'ready',
      url: committedUrl,
    })
  })

  it('does not expose Chromium internal error-page URLs as browser state', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    const targetUrl = 'https://example.com/unavailable'
    await fixture.host.navigate(session.sessionId, targetUrl)

    fixture.webContents.currentUrl = 'chrome-error://chromewebdata/'
    fixture.webContents.emit('did-stop-loading')

    expect(fixture.host.getState(session.sessionId)).toMatchObject({
      security: {
        kind: 'secure',
        origin: 'https://example.com',
      },
      url: targetUrl,
    })
  })

  it('resumes the original navigation after a certificate decision longer than the navigation budget', async () => {
    vi.useFakeTimers()
    const fixture = createFixture()
    try {
      const { sessionId, pageId } = fixture.host.ensureSession(null, 'address')
      const page = fixture.webContents
      const url = 'https://example.test:8443/form'
      const decision = createDeferred<boolean>()
      page.loadURL.mockImplementationOnce(async (target) => {
        page.emit('did-start-navigation', {}, target, false, true)
        page.emit('certificate-error', { preventDefault() {} }, target, 'net::ERR_CERT_AUTHORITY_INVALID', { fingerprint: 'AC'.repeat(32) }, decision.resolve, true)
        if (!await decision.promise)
          throw new Error('denied')
        page.currentUrl = target
        page.emit('did-navigate', {}, target)
      })
      const navigation = fixture.host.navigate(sessionId, url)
      await vi.advanceTimersByTimeAsync(240_000)
      const pending = fixture.host.getState(sessionId).certificate
      if (pending?.status !== 'pending')
        throw new Error('Missing certificate review')
      const response = { sessionId, pageId, id: pending.id, action: 'trust' } as const
      expect(fixture.host.respondToCertificate({ ...response, pageId: 'stale' })).toBe(false)
      expect(fixture.host.respondToCertificate(response)).toBe(true)
      expect(fixture.host.respondToCertificate(response)).toBe(false)
      await expect(navigation).resolves.toMatchObject({ url, status: 'ready', security: { kind: 'certificate-error' }, certificate: { status: 'trusted' } })
      expect(page.loadURL.mock.calls).toEqual([[url]])
    }
    finally {
      fixture.host.dispose()
      vi.useRealTimers()
    }
  })

  it('rejects errors without a usable leaf certificate and projects the failing page', () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    const callback = vi.fn()

    fixture.webContents.emit(
      'certificate-error',
      {},
      'https://expired.example/',
      'net::ERR_CERT_DATE_INVALID',
      {},
      callback,
      true,
    )

    expect(callback).toHaveBeenCalledExactlyOnceWith(false)
    fixture.webContents.currentUrl = 'chrome-error://chromewebdata/'
    fixture.webContents.emit('did-fail-load', {}, -201, 'ERR_CERT_DATE_INVALID', 'https://expired.example/', true)
    fixture.webContents.emit('did-stop-loading')
    expect(fixture.host.getState(session.sessionId)).toMatchObject({
      error: {
        code: 'BROWSER_CERTIFICATE_ERROR',
        message: 'net::ERR_CERT_DATE_INVALID',
      },
      security: {
        kind: 'certificate-error',
        origin: 'https://expired.example',
      },
      status: 'error',
      url: 'https://expired.example/',
    })
  })

  it('projects an explicit permission-denied state without treating the page as crashed', async () => {
    const fixture = createFixture()
    const session = fixture.host.ensureSession('conversation-1')
    await fixture.host.navigate(session.sessionId, 'https://example.com/')
    const callback = vi.fn()

    fixture.webContents.session.permissionRequestHandler?.(
      fixture.webContents,
      'geolocation',
      callback,
    )

    expect(callback).toHaveBeenCalledExactlyOnceWith(false)
    expect(fixture.host.getState(session.sessionId)).toMatchObject({
      error: { code: 'BROWSER_PERMISSION_DENIED' },
      status: 'ready',
    })
    expect(fixture.onStateChanged).toHaveBeenLastCalledWith(expect.objectContaining({
      error: expect.objectContaining({ code: 'BROWSER_PERMISSION_DENIED' }),
    }))
  })

  it('releases guests, shared debugger connections and listeners on session close and window teardown', async () => {
    const fixture = createFixture()
    const first = fixture.host.ensureSession('conversation-1')
    fixture.host.setSurface({
      sessionId: first.sessionId,
      visible: true,
    })
    configureSemanticObservation(fixture.webContents)
    await fixture.host.navigate(first.sessionId, 'https://example.com/')
    await fixture.host.observe({ sessionId: first.sessionId, pageId: first.pageId })
    expect(fixture.webContents.debuggerAttached).toBe(true)

    await fixture.host.close(first.sessionId)

    expect(fixture.webContents.debuggerAttached).toBe(false)
    expect(fixture.webContents.eventNames()).toEqual([])
    expect(fixture.webContents.session.eventNames()).toEqual([])
    fixture.onStateChanged.mockClear()
    fixture.webContents.emit('did-navigate', {}, 'https://obsolete.example/')
    expect(fixture.onStateChanged).not.toHaveBeenCalled()
    expect(fixture.webContents.close).toHaveBeenCalledOnce()
    expect(fixture.onSessionClosed).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ sessionId: first.sessionId }),
      'closed',
    )
    expect(() => fixture.host.getState(first.sessionId)).toThrowError(BrowserHostError)

    const second = fixture.host.ensureSession('conversation-2')
    fixture.window.emit('closed')
    await fixture.host.whenIdle()

    expect(fixture.host.isDisposed).toBe(true)
    expect(() => fixture.host.getState(second.sessionId)).toThrowError(BrowserHostError)
    expect(fixture.webContentsInstances.at(-1)?.close).toHaveBeenCalledOnce()
    expect(fixture.onSessionClosed).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ sessionId: second.sessionId }),
      'disposed',
    )
    expect(fixture.window.eventNames()).toEqual([])
    expect(fixture.window.webContents.eventNames()).toEqual([])
  })

  it('protects the visible session and evicts the least recently used detached page', () => {
    const fixture = createFixture()
    const first = fixture.host.ensureSession('conversation-1')
    fixture.host.setSurface({
      sessionId: first.sessionId,
      visible: true,
    })
    const second = fixture.host.ensureSession('conversation-2')
    fixture.host.ensureSession('conversation-3')
    fixture.host.ensureSession('conversation-4')

    fixture.host.ensureSession('conversation-5')

    expect(fixture.host.getState(first.sessionId)).toMatchObject({
      conversationId: 'conversation-1',
      visible: true,
    })
    expect(() => fixture.host.getState(second.sessionId)).toThrowError(BrowserHostError)
    expect(fixture.webContentsInstances.at(0)?.close).not.toHaveBeenCalled()
    expect(fixture.webContentsInstances.at(1)?.close).toHaveBeenCalledOnce()
    expect(fixture.onSessionClosed).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'conversation-2',
      error: expect.objectContaining({ code: 'BROWSER_SESSION_EVICTED' }),
      status: 'error',
    }), 'evicted')

    expect(fixture.host.ensureSession('conversation-2')).toMatchObject({
      conversationId: 'conversation-2',
      error: { code: 'BROWSER_SESSION_EVICTED' },
      status: 'error',
      url: 'about:blank',
    })
  })
})
