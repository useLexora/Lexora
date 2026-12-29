import { describe, expect, it, vi } from 'vitest'
import { browserAgentTabId } from '../../../../shared/browser'
import { BROWSER_OPERATION_TIMEOUT_MS } from '../BrowserDebugger'
import { configureSemanticObservation, createFixture } from './browserHostFixture'

const ownerA = { runId: 'run-a', buddyId: 'actor-a' }
const ownerB = { runId: 'run-b', buddyId: 'actor-b' }

describe('browser execution ownership', () => {
  it.each(['finish', 'cancel', 'disconnect'] as const)('reclaims only temporary pages on %s', async (reason) => {
    const f = createFixture()
    const { host } = f
    const scope = { conversationId: 'task', owner: { ...ownerA, turn: { branchId: 'main', generation: 1 } } }
    host.workspace({ ...scope, action: 'begin' })
    const owner = { ...scope.owner, tabId: 't0123456789ab' }
    const temp = host.ensureAgentSession('task', owner)
    const shown = host.ensureAgentSession('task', { ...owner, tabId: 't0123456789ac' })
    const paused = host.ensureAgentSession('task', { ...owner, tabId: 't0123456789ad' })
    const manual = host.ensureSession(null, 'manual')
    try {
      await host.navigate(temp.sessionId, 'https://example.test/research')
      expect(temp.background).toBe(true)
      expect(() => host.revealAgentPage({ ...temp, pageId: shown.pageId })).toThrow()
      expect(() => host.revealAgentPage(manual)).toThrow()
      const lease = host.acquireControl({ ...shown, owner: shown.owner })
      const revealed = host.revealAgentPage(shown)
      expect(revealed.background).toBeUndefined()
      expect(revealed).toMatchObject({ pageId: shown.pageId, controller: 'agent', controlEpoch: lease.controlEpoch, visible: false })
      host.takeControl(paused.sessionId)
      if (reason === 'disconnect') {
        host.releaseRuntimeControl()
      }
      else {
        if (reason === 'cancel')
          await host.cancelExecution('task', owner)
        host.workspace({ ...scope, action: 'finish' })
      }
      expect(f.webContents.destroyed).toBe(true)
      expect(host.listGuests().map(g => g.sessionId)).toEqual([shown.sessionId, paused.sessionId, manual.sessionId])
      expect(host.getState(shown.sessionId).controller).toBe('human')
      expect(host.getState(paused.sessionId).workState).toBe('user_controlled')
      expect(() => host.revealAgentPage(temp)).toThrow()
    }
    finally {
      host.dispose()
      await host.whenIdle()
    }
  })

  it('removes an unresponsive work page before a new list or late reply can reuse it', async () => {
    vi.useFakeTimers()
    const f = createFixture()
    const { host } = f
    const scope = { conversationId: 'task', owner: { ...ownerA, turn: { branchId: 'child', generation: 1 } } }
    const owner = { ...scope.owner, tabId: 't0123456789ab' }
    const late = Promise.withResolvers<unknown>()
    try {
      host.workspace({ ...scope, action: 'begin' })
      const state = host.ensureAgentSession('task', owner)
      await host.navigate(state.sessionId, 'https://example.test/research')
      f.webContents.debugger.sendCommand.mockImplementation(() => late.promise)
      const failure = expect(host.observe({ sessionId: state.sessionId, pageId: state.pageId, owner })).rejects.toMatchObject({ code: 'BROWSER_PAGE_UNRESPONSIVE' })
      await vi.advanceTimersByTimeAsync(BROWSER_OPERATION_TIMEOUT_MS)
      await failure
      expect(host.workspace({ ...scope, action: 'list' })).toEqual([])
      expect(host.findAgentSession('task', owner)).toBeNull()
      late.resolve({})
      await vi.advanceTimersByTimeAsync(0)
      expect(host.listGuests()).toEqual([])
      expect(f.webContents.destroyed).toBe(true)
    }
    finally {
      late.resolve({})
      host.dispose()
      await host.whenIdle()
      vi.useRealTimers()
    }
  })

  it('drops a dead background guest immediately but keeps a revealed tab recoverable', async () => {
    const f = createFixture()
    const { host } = f
    const scope = { conversationId: 'task', owner: { ...ownerA, turn: { branchId: 'main', generation: 1 } } }
    host.workspace({ ...scope, action: 'begin' })
    const first = host.ensureAgentSession('task', { ...scope.owner, tabId: 't0123456789ab' })
    const second = host.ensureAgentSession('task', { ...scope.owner, tabId: 't0123456789ac' })
    try {
      host.revealAgentPage(second)
      await host.navigate(second.sessionId, 'https://example.test/kept')
      f.webContents.emit('render-process-gone')
      expect(host.hasPage(first)).toBe(false)
      expect(host.listGuests().map(g => g.sessionId)).toEqual([second.sessionId])
      const page = f.webContentsInstances[1]!
      page.close()
      const failed = host.getState(second.sessionId)
      expect(failed).toMatchObject({ status: 'error', url: 'https://example.test/kept' })
      expect(host.hasPage(failed)).toBe(false)
      expect(host.workspace({ ...scope, action: 'list' })).toMatchObject([{ tabId: second.owner!.tabId, canControl: false }])
      expect(host.findAgentSession('task', second.owner!)).toBeNull()
      expect(() => host.acquireControl({ ...failed, owner: second.owner })).toThrow()
      host.takeControl(second.sessionId)
      await host.reload(second.sessionId)
      expect(host.hasPage(second)).toBe(false)
      expect(host.hasPage(host.getState(second.sessionId))).toBe(true)
      expect(f.webContentsInstances[2]!.currentUrl).toBe('https://example.test/kept')
    }
    finally {
      host.dispose()
      await host.whenIdle()
    }
  })

  it('rebinds a live tab on the same branch without transferring observations or control across turns', async () => {
    const fixture = createFixture()
    const { host } = fixture
    const first = { ...ownerA, turn: { branchId: 'main', generation: 1 } }
    const second = { ...ownerA, runId: 'next', turn: { branchId: 'main', generation: 2 } }
    const tabId = 't0123456789ab'
    const scope = { conversationId: 'task', owner: first }
    host.workspace({ ...scope, action: 'begin' })
    const owner = { ...first, tabId }
    const { sessionId, pageId } = host.revealAgentPage(host.ensureAgentSession('task', owner))
    configureSemanticObservation(fixture.webContents)
    await host.navigate(sessionId, 'https://example.com/draft')
    const page = { sessionId, pageId, owner }
    const observation = await host.observe(page)
    const lease = host.acquireControl(page)
    host.releaseControl(lease)
    expect(host.getState(sessionId)).toMatchObject({ workState: 'working', controller: 'human' })
    expect(() => host.workspace({ ...scope, owner: second, action: 'begin' })).toThrow('busy')
    host.workspace({ ...scope, action: 'finish' })
    expect(host.getState(sessionId).workState).toBeUndefined()
    for (const peer of [{ ...second, buddyId: 'another' }, { ...second, turn: { branchId: 'fork', generation: 2 } }]) {
      expect(host.workspace({ ...scope, action: 'begin', owner: peer })).toEqual([{ tabId, canControl: false, reason: 'other_owner', visible: false, workState: 'idle' }])
      expect(host.findAgentSession('task', { ...peer, tabId })).toBeNull()
    }
    expect(host.workspace({ ...scope, owner: second, action: 'begin' })).toHaveLength(1)
    const next = { ...second, tabId }
    expect(host.findAgentSession('task', next)).toMatchObject({ sessionId, pageId, owner: next })
    expect(() => host.acquireControl(page)).toThrow('no longer active')
    expect(() => host.validateAction({ sessionId, pageId, owner: next, documentRevision: observation.documentRevision, observationId: observation.observationId, action: { kind: 'click', ref: 'e1' }, frameId: 'main-frame' })).toThrow()
    await host.observe({ ...page, owner: next })
    host.workspace({ ...scope, action: 'finish' })
    expect(host.getState(sessionId).workState).toBe('working')
    const interrupted = host.observe({ ...page, owner: next })
    const paused = host.takeControl(sessionId)
    expect(() => host.returnToAgent(sessionId, lease.controlEpoch)).toThrow('handoff')
    const denied = host.observe({ ...page, owner: next })
    host.returnToAgent(sessionId, paused.controlEpoch)
    await expect(denied).rejects.toMatchObject({ code: 'BROWSER_USER_CONTROLLED' })
    await expect(interrupted).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    expect((await host.observe({ ...page, owner: next })).pageId).toBe(pageId)
    host.dispose()
    await host.whenIdle()
  })

  it('claims one listed user page for an interactive turn without changing its desktop identity', async () => {
    const { host } = createFixture()
    const owner = { ...ownerA, turn: { branchId: 'main', generation: 1 } }
    const scope = { conversationId: 'task', owner }
    const manual = host.ensureSession(null, 'user-draft')
    const unrelated = host.ensureSession(null, 'other-task')
    host.setManualTabTask(unrelated.sessionId, 'unrelated')
    await host.navigate(unrelated.sessionId, 'https://example.com/unrelated')
    await host.navigate(manual.sessionId, 'https://example.com/draft?token=private#secret')
    const [tab, ...rest] = host.workspace({ ...scope, action: 'begin', allowUserTabs: true })
    expect(rest).toEqual([])
    if (!tab || !('target' in tab))
      throw new Error('Missing user tab')
    expect(tab).toMatchObject({ canControl: false, reason: 'user_tab', visible: false, url: 'https://example.com/draft' })
    const actor = { ...owner, tabId: tab.tabId }
    const claim = { ...scope, action: 'claim' as const, tabId: tab.tabId, target: tab.target }
    expect(host.findAgentSession('task', actor)).toBeNull()
    const worker = { conversationId: 'worker', owner: { ...owner, ...ownerB } }
    expect(host.workspace({ ...worker, action: 'begin' })).toEqual([])
    expect(() => host.workspace({ ...claim, ...worker })).toThrow()
    expect(host.workspace(claim)).toMatchObject([{ canControl: true, userTab: true, tabId: tab.tabId }])
    expect(host.findAgentSession('task', actor)).toMatchObject({ sessionId: manual.sessionId, pageId: manual.pageId, owner: actor })
    expect(host.getState(manual.sessionId).conversationId).toBeNull()
    expect(host.getGuestDescriptor(manual.sessionId).owner).toBeUndefined()
    const other = { conversationId: 'elsewhere', owner: { ...owner, runId: 'another' } }
    expect(host.workspace({ ...other, action: 'begin', allowUserTabs: true })).toEqual([])
    expect(() => host.workspace({ ...claim, ...other })).toThrow()
    const paused = host.takeControl(manual.sessionId)
    expect(() => host.workspace(claim)).toThrow()
    expect(() => host.assertOwner(manual.sessionId, actor)).toThrow()
    host.workspace({ ...scope, action: 'finish' })
    expect(host.workspace({ ...other, action: 'list' })).toMatchObject([{ reason: 'user_controlled' }])
    host.returnToAgent(manual.sessionId, paused.controlEpoch)
    expect(() => host.workspace({ ...claim, ...other })).toThrow()
    expect(host.workspace({ ...other, action: 'list' })).toMatchObject([{ tabId: tab.tabId, reason: 'user_tab' }])
    host.dispose()
    await host.whenIdle()
  })

  it('isolates diagnostic records and cursors across user control, navigation and task release', async () => {
    const f = createFixture()
    const { host } = f
    const scope = { conversationId: 'task', owner: { ...ownerA, turn: { branchId: 'main', generation: 1 } } }
    const { sessionId, pageId } = host.ensureSession(null, 'manual-diagnostics')
    const entry = (message: string) => f.webContents.emit('console-message', { level: 'info', message, lineNumber: 1, sourceId: '' })
    try {
      await host.navigate(sessionId, 'https://example.test/')
      entry('before claim')
      await expect(host.read({ sessionId, pageId, mode: 'console' })).rejects.toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED' })
      const [tab] = host.workspace({ ...scope, action: 'begin', allowUserTabs: true })
      if (!tab || !('target' in tab))
        throw new Error('Missing user tab')
      host.workspace({ ...scope, action: 'claim', tabId: tab.tabId, target: tab.target })
      const input = { sessionId, pageId, owner: { ...scope.owner, tabId: tab.tabId } }
      entry('first')
      entry('second')
      const first = await host.read({ ...input, mode: 'console', maxItems: 1 })
      expect(first.items).toMatchObject([{ message: 'second' }])
      expect(first.cursor).toBeDefined()
      const paused = host.takeControl(sessionId)
      entry('private while paused')
      await expect(host.read({ ...input, mode: 'memory' })).rejects.toMatchObject({ code: 'BROWSER_USER_CONTROLLED' })
      host.returnToAgent(sessionId, paused.controlEpoch)
      await expect(host.read({ ...input, cursor: first.cursor })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
      expect((await host.read({ ...input, mode: 'console' })).items).toEqual([])
      entry('resumed')
      expect((await host.read({ ...input, mode: 'console' })).items).toMatchObject([{ message: 'resumed' }])
      f.webContents.emit('did-start-navigation', {}, 'https://example.test/next', false, true)
      expect((await host.read({ ...input, mode: 'console' })).items).toEqual([])
      host.workspace({ ...scope, action: 'finish' })
      await expect(host.read({ ...input, mode: 'network' })).rejects.toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED' })
    }
    finally {
      host.dispose()
      await host.whenIdle()
    }
  })

  it('keeps a paused task tab under user control across private browsing until explicit handback', async () => {
    const { host } = createFixture()
    const scope = { conversationId: 'task', owner: { ...ownerA, turn: { branchId: 'main', generation: 1 } } }
    const owner = { ...scope.owner, tabId: 't0123456789ab' }
    host.workspace({ ...scope, action: 'begin' })
    const page = host.ensureAgentSession('task', owner)
    await host.navigate(page.sessionId, 'https://example.com/draft')
    host.takeControl(page.sessionId)
    const incognito = await host.setProfileMode(page.sessionId, 'incognito')
    expect(host.workspace({ ...scope, action: 'list' })).toMatchObject([{ canControl: false }])
    const restored = await host.setProfileMode(incognito.sessionId, 'default')
    expect(host.workspace({ ...scope, action: 'list' })).toMatchObject([{ canControl: false, reason: 'user_controlled' }])
    expect(() => host.assertOwner(restored.sessionId, owner)).toThrow('Return control')
    host.returnToAgent(restored.sessionId, restored.controlEpoch)
    expect(host.workspace({ ...scope, action: 'list' })).toMatchObject([{ canControl: true }])
    host.dispose()
    await host.whenIdle()
  })

  it('rejects changed documents during approval and never offers incognito tabs', async () => {
    const fixture = createFixture()
    const { host } = fixture
    const scope = { conversationId: 'task', owner: { ...ownerA, turn: { branchId: 'main', generation: 1 } } }
    const { sessionId } = host.ensureSession('task', 'manual')
    await host.navigate(sessionId, 'https://example.com/start')
    const [tab] = host.workspace({ ...scope, action: 'begin', allowUserTabs: true })
    if (!tab || !('target' in tab))
      throw new Error('Missing user tab')
    fixture.webContents.emit('did-navigate-in-page', {}, 'https://example.com/start?item=changed', true)
    expect(() => host.workspace({ ...scope, action: 'claim', tabId: tab.tabId, target: tab.target })).toThrow('changed')
    await host.setProfileMode(sessionId, 'incognito')
    expect(host.workspace({ ...scope, action: 'list' })).toEqual([])
    host.dispose()
    await host.whenIdle()
  })

  it('revokes the cancelled execution while allowing a fresh turn to recover the live document', async () => {
    const { host } = createFixture()
    const first = { ...ownerA, turn: { branchId: 'main', generation: 1 } }
    const next = { ...first, runId: 'next', turn: { branchId: 'main', generation: 2 } }
    const scope = { conversationId: 'task', owner: first }
    host.workspace({ ...scope, action: 'begin' })
    const tabId = 't0123456789ab'
    const owner = { ...first, tabId }
    const { sessionId, pageId } = host.revealAgentPage(host.ensureAgentSession('task', owner))
    await host.navigate(sessionId, 'https://example.com/draft')
    const lease = host.acquireControl({ sessionId, pageId, owner })
    const pending = Promise.withResolvers<void>()
    const running = host.withNetworkAuthorization(sessionId, async () => {}, undefined, () => pending.promise)
    const stopping = host.cancelExecution('task', owner)
    expect(() => host.assertControl(lease)).toThrow()
    expect(host.workspace({ ...scope, action: 'list' })).toMatchObject([{ tabId, canControl: false }])
    host.workspace({ ...scope, action: 'finish' })
    expect(host.workspace({ ...scope, owner: next, action: 'begin' })).toMatchObject([{ tabId, canControl: false, reason: 'busy' }])
    pending.resolve()
    await Promise.all([running, stopping])
    expect(host.workspace({ ...scope, owner: next, action: 'list' })).toMatchObject([{ tabId, canControl: true, workState: 'idle' }])
    expect(host.findAgentSession('task', { ...next, tabId })).toMatchObject({ sessionId, pageId })
    expect(() => host.assertControl(lease)).toThrow()
    host.dispose()
    await host.whenIdle()
  })

  it('keeps concurrent runs and the human page separate, with lookup-only presentation', async () => {
    const { host } = createFixture()
    const human = host.ensureSession('task')
    const a = host.ensureAgentSession('task', ownerA)
    const b = host.ensureAgentSession('task', ownerB)
    expect(new Set([human.sessionId, a.sessionId, b.sessionId]).size).toBe(3)
    expect(host.ensureAgentSession('task', ownerA)).toEqual(a)
    expect(host.ensureSession('task', browserAgentTabId(ownerA.runId))).toEqual(a)
    expect(host.getGuestDescriptor(a.sessionId)).toMatchObject({ conversationId: 'task', owner: ownerA })
    expect(() => host.ensureAgentSession('task', { ...ownerA, buddyId: ownerB.buddyId })).toThrow('another execution')
    host.close(a.sessionId)
    expect(() => host.ensureSession('task', browserAgentTabId(ownerA.runId))).toThrow('unavailable')
    expect(host.getState(b.sessionId).pageId).toBe(b.pageId)
    expect(host.getState(human.sessionId).pageId).toBe(human.pageId)
    host.dispose()
    await host.whenIdle()
  })

  it('rejects another execution and missing ownership before reads, input, or lease changes', async () => {
    const fixture = createFixture()
    const { host } = fixture
    const a = host.ensureAgentSession('task', ownerA)
    configureSemanticObservation(fixture.webContents)
    await host.navigate(a.sessionId, 'https://example.com/app')
    const target = { sessionId: a.sessionId, pageId: a.pageId }
    const observation = await host.observe({ ...target, owner: ownerA })
    const lease = host.acquireControl({ ...target, owner: ownerA })
    for (const owner of [ownerB, undefined]) {
      await expect(host.observe({ ...target, owner })).rejects.toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED' })
      await expect(host.read({ ...target, owner })).rejects.toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED' })
      expect(() => host.acquireControl({ ...target, owner })).toThrow('another execution')
      expect(() => host.releaseControl({ ...target, owner, controlEpoch: lease.controlEpoch })).toThrow('another execution')
      await expect(host.act({ ...target, owner, action: { kind: 'click', ref: 'e1' }, frameId: 'main-frame', documentRevision: observation.documentRevision, observationId: observation.observationId, controlEpoch: lease.controlEpoch })).rejects.toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED' })
    }
    expect(host.getState(a.sessionId)).toMatchObject({ controller: 'agent', controlEpoch: lease.controlEpoch })
    expect(() => host.acquireControl({ ...target, owner: ownerA })).toThrow('active controller')
    host.takeControl(a.sessionId)
    expect(() => host.releaseControl({ ...target, owner: ownerA, controlEpoch: lease.controlEpoch })).toThrow('control is required')
    host.dispose()
    await host.whenIdle()
  })

  it('cancels only the owning execution and retains idle pages for human inspection', async () => {
    const { host, webContentsInstances } = createFixture()
    const a = host.ensureAgentSession('task', ownerA)
    const b = host.ensureAgentSession('task', ownerB)
    host.acquireControl({ ...a, owner: ownerA })
    host.acquireControl({ ...b, owner: ownerB })
    await host.cancelExecution('task', ownerA)
    expect(host.getState(a.sessionId).controller).toBe('human')
    expect(host.getState(b.sessionId).controller).toBe('agent')
    expect(webContentsInstances.every(page => !page.isDestroyed())).toBe(true)
    expect(() => host.ensureAgentSession('task', ownerA)).toThrow('cancelled')
    expect(() => host.acquireControl({ ...a, owner: ownerA })).toThrow('cancelled')
    expect(host.ensureSession('task', browserAgentTabId(ownerA.runId)).sessionId).toBe(a.sessionId)
    host.dispose()
    await host.whenIdle()
  })
})
