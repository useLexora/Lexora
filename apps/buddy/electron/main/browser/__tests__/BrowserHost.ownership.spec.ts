import { describe, expect, it } from 'vitest'
import { browserAgentTabId } from '../../../../shared/browser'
import { configureSemanticObservation, createFixture } from './browserHostFixture'

const ownerA = { runId: 'run-a', buddyId: 'actor-a' }
const ownerB = { runId: 'run-b', buddyId: 'actor-b' }

describe('browser execution ownership', () => {
  it('rebinds a live tab on the same branch without transferring observations or control across turns', async () => {
    const fixture = createFixture()
    const { host } = fixture
    const first = { ...ownerA, turn: { branchId: 'main', generation: 1 } }
    const second = { ...ownerA, runId: 'next', turn: { branchId: 'main', generation: 2 } }
    const tabId = 't0123456789ab'
    const scope = { conversationId: 'task', owner: first }
    host.workspace({ ...scope, action: 'begin' })
    const owner = { ...first, tabId }
    const { sessionId, pageId } = host.ensureAgentSession('task', owner)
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
    await expect(denied).rejects.toMatchObject({ code: 'BROWSER_HUMAN_INPUT_REQUIRED' })
    await expect(interrupted).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    expect((await host.observe({ ...page, owner: next })).pageId).toBe(pageId)
    host.dispose()
    await host.whenIdle()
  })

  it('lists manual tabs in this task without granting access or leaking their page metadata', async () => {
    const { host } = createFixture()
    const owner = { ...ownerA, turn: { branchId: 'main', generation: 1 } }
    const manual = host.ensureSession('task', 'user-draft')
    await host.navigate(manual.sessionId, 'https://example.com/private')
    host.ensureSession('other-task', 'unrelated')
    host.ensureSession(null, 'standalone')
    const scope = { conversationId: 'task', owner }
    const tabs = host.workspace({ ...scope, action: 'begin' })
    expect(tabs).toEqual([{ tabId: expect.stringMatching(/^t[0-9a-f]{12}$/), canControl: false, reason: 'user_tab', visible: false, workState: 'idle' }])
    expect(host.findAgentSession('task', { ...owner, tabId: tabs[0]!.tabId })).toBeNull()
    expect(host.workspace({ ...scope, action: 'list' })).toEqual(tabs)
    await host.close(manual.sessionId)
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
    const { sessionId, pageId } = host.ensureAgentSession('task', owner)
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
