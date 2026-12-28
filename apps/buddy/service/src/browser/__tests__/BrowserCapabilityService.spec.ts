import type {
  BrowserObservation,
  BrowserStateSnapshot,
} from '../../../../shared/browser'
import type { DirectoryGrant } from '../../directories/resolveGrantedPath'
import type { BrowserCapabilityActInput, BrowserCapabilityHost } from '../BrowserCapabilityService'
import { deferred as createDeferred } from '@buddy-tests/deferred'
import { describe, expect, it, vi } from 'vitest'
import { BrowserCapabilityService } from '../BrowserCapabilityService'

const SESSION_ID = '6f828cc1-6549-4245-b26e-43b2917c9281'
const OTHER_SESSION_ID = '06b0a789-94da-41bd-b9d0-e34a99e35ec8'
const PAGE_ID = 'ed312709-baf9-44b3-a292-108055838477'
const CURRENT_PAGE_ID = '9b230ce2-b3eb-4ae4-ac33-37c4c7b2339a'
const OBSERVATION_ID = 'b3a5d63b-17b7-4b5a-863a-37f135e297d4'
const POST_ACTION_OBSERVATION_ID = '2e7d9de1-fd2f-4f83-aef2-74a3b830dc48'

const OWNER = { runId: 'run-1', buddyId: 'default' }
const READY_STATE: BrowserStateSnapshot = {
  owner: OWNER,
  canGoBack: false,
  canGoForward: false,
  controller: 'human',
  controlEpoch: 0,
  conversationId: 'conversation-1',
  error: null,
  pageId: PAGE_ID,
  profileMode: 'default',
  security: { kind: 'secure', origin: 'https://example.com' },
  sessionId: SESSION_ID,
  status: 'ready',
  title: 'Example',
  url: 'https://example.com/docs',
  visible: true,
}

const OBSERVATION: BrowserObservation = {
  documentRevision: 2,
  elements: [],
  observationId: OBSERVATION_ID,
  pageId: CURRENT_PAGE_ID,
  sessionId: SESSION_ID,
  status: 'ready',
  title: 'Current page',
  truncated: false,
  url: 'https://example.com/current',
}

const ACTION_INPUT = {
  action: { kind: 'click', ref: 'e1' } as const,
  documentRevision: 2,
  frameId: 'main-frame',
  observationId: OBSERVATION_ID,
  pageId: PAGE_ID,
}

describe('browserCapabilityService', () => {
  it('cancels an opening page before its response and rejects late rebinding', async () => {
    const host = createHost()
    const pending = createDeferred<Awaited<ReturnType<BrowserCapabilityHost['openUrl']>>>()
    host.openUrl.mockReturnValue(pending.promise)
    const service = createService(host)
    const controller = new AbortController()
    const opening = service.open({ kind: 'url', url: READY_STATE.url }, [], controller.signal)
    const rejected = expect(opening).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(host.openUrl).toHaveBeenCalledOnce())
    controller.abort()
    await vi.waitFor(() => expect(host.cancel).toHaveBeenCalledWith('conversation-1', OWNER))
    pending.resolve({ ok: true, state: READY_STATE })
    await rejected
    expect(service.snapshot.sessionId).toBeNull()
    expect(service.snapshot.count).toBe(0)
    await service.dispose()
  })

  it('rejects queued and late work from an old execution without rebinding the next one', async () => {
    const host = createHost()
    const pending = createDeferred<Awaited<ReturnType<BrowserCapabilityHost['openUrl']>>>()
    host.openUrl.mockReturnValueOnce(pending.promise)
    let owner = OWNER
    const service = new BrowserCapabilityService({ host, getOwner: () => owner, getGrants: () => [], conversationId: 'conversation-1' })
    const opening = service.open({ kind: 'url', url: READY_STATE.url })
    const rejected = expect(opening).rejects.toThrow('BROWSER_TARGET_STALE')
    await vi.waitFor(() => expect(host.openUrl).toHaveBeenCalledOnce())
    const observing = service.observe()
    const rejectedQueued = expect(observing).rejects.toThrow('BROWSER_TARGET_STALE')
    owner = { ...OWNER, runId: 'run-2' }
    const nextState = { ...READY_STATE, owner, sessionId: OTHER_SESSION_ID }
    host.openUrl.mockResolvedValueOnce({ ok: true, state: nextState })
    const next = service.open({ kind: 'url', url: READY_STATE.url })
    pending.resolve({ ok: true, state: READY_STATE })
    await rejected
    await rejectedQueued
    expect(await next).toEqual({ ok: true, state: nextState })
    expect(service.snapshot.sessionId).toBe(OTHER_SESSION_ID)
    expect(host.observe).not.toHaveBeenCalled()
    await service.dispose()
  })

  it('keeps screenshot resolution bound to the current session and observation across async changes', async () => {
    const host = createHost()
    const state = { ...READY_STATE, pageId: CURRENT_PAGE_ID }
    const observation: BrowserObservation = { ...OBSERVATION, screenshot: { byteLength: 8, height: 600, mimeType: 'image/png', reasons: ['explicit-request'], screenshotId: 'da56fda3-f4de-4622-908b-39978c98194d', width: 800 } }
    host.openUrl.mockResolvedValue({ ok: true, state })
    host.getState.mockResolvedValue({ ok: true, state })
    host.observe.mockResolvedValue({ ok: true, observation })
    const service = createService(host)
    await service.open({ kind: 'url', url: state.url })
    await service.observe({ mode: 'screenshot' })
    for (const stale of [{ ...observation, sessionId: OTHER_SESSION_ID }, { ...observation, pageId: PAGE_ID }, { ...observation, documentRevision: 1 }])
      expect(await service.readScreenshot(stale)).toMatchObject({ ok: false, error: { code: 'BROWSER_TARGET_STALE' } })
    const pending = createDeferred<Awaited<ReturnType<BrowserCapabilityHost['readScreenshot']>>>()
    host.readScreenshot.mockReturnValue(pending.promise)
    const resolving = service.readScreenshot(observation)
    await vi.waitFor(() => expect(service.snapshot.pending).toBe(1))
    await service.open({ kind: 'url', url: state.url })
    pending.resolve({ ok: true, image: { data: 'iVBORw0KGgo=', mimeType: 'image/png' } })
    expect(await resolving).toMatchObject({ ok: false, error: { code: 'BROWSER_TARGET_STALE' } })
    await service.dispose()
  })

  it('never treats an explicit Linux workspace grant as a host file grant', async () => {
    const host = createHost()
    const root = '/home/tester/project'
    const grants = [{ grantId: 'remote', kind: 'workspace' as const, canonicalRoot: root, root }]
    const getGrants = vi.fn(() => grants)
    const service = new BrowserCapabilityService({
      conversationId: READY_STATE.conversationId,
      getOwner: () => OWNER,
      getGrants,
      host,
      linuxWorkspace: { alias: 'dev', identity: 'a'.repeat(64), uid: 1000, user: 'tester', home: '/home/tester' },
    })
    const target = { kind: 'local-file' as const, entryPath: `${root}/index.html` }
    await expect(service.open(target, grants)).resolves.toMatchObject({ ok: false, error: { code: 'BROWSER_PERMISSION_DENIED' } })
    await expect(service.open(target)).resolves.toMatchObject({ ok: false, error: { code: 'BROWSER_PERMISSION_DENIED' } })
    expect(service.snapshot).toMatchObject({ sessionId: null, pending: 0 })
    expect(getGrants).not.toHaveBeenCalled()
    expect(host.openLocal).not.toHaveBeenCalled()
    await service.dispose()
  })

  it('reads and copies the current Pi session grants for local files', async () => {
    const host = createHost()
    host.openLocal.mockResolvedValue({ ok: true, state: READY_STATE })
    const grants: DirectoryGrant[] = [{
      canonicalRoot: '/workspace/space',
      grantId: 'space-1',
      kind: 'workspace' as const,
      root: '/workspace/space-link',
    }]
    const service = createService(host, () => grants)
    grants.push({
      canonicalRoot: '/workspace/additional',
      grantId: 'space-directory-2',
      kind: 'workspace' as const,
      root: '/workspace/additional-link',
    })

    await service.open({
      entryPath: '/workspace/space/report.html',
      kind: 'local-file',
    })
    grants[1]!.canonicalRoot = '/other'

    expect(host.openLocal).toHaveBeenCalledExactlyOnceWith({
      owner: OWNER,
      conversationId: 'conversation-1',
      entryPath: '/workspace/space/report.html',
      grants: [
        {
          canonicalRoot: '/workspace/space',
          grantId: 'space-1',
          kind: 'workspace' as const,
          root: '/workspace/space-link',
        },
        {
          canonicalRoot: '/workspace/additional',
          grantId: 'space-directory-2',
          kind: 'workspace' as const,
          root: '/workspace/additional-link',
        },
      ],
    })
  })

  it('does not adopt a successful open state from another conversation', async () => {
    const host = createHost()
    host.openUrl.mockResolvedValue({
      ok: true,
      state: {
        ...READY_STATE,
        conversationId: 'conversation-2',
        sessionId: OTHER_SESSION_ID,
      },
    })
    const service = createService(host)

    await expect(service.open({
      kind: 'url',
      url: READY_STATE.url,
    })).resolves.toEqual(sessionNotFound())
    await expect(service.observe()).resolves.toEqual(sessionNotFound())

    expect(host.getState).not.toHaveBeenCalled()
    expect(host.observe).not.toHaveBeenCalled()
  })

  it('refreshes the page identity and rejects observations from a different page', async () => {
    const host = createHost()
    host.openUrl.mockResolvedValue({ ok: true, state: READY_STATE })
    host.getState.mockResolvedValue({
      ok: true,
      state: {
        ...READY_STATE,
        pageId: CURRENT_PAGE_ID,
        title: 'Current page',
        url: 'https://example.com/current',
      },
    })
    host.observe
      .mockResolvedValueOnce({ observation: OBSERVATION, ok: true })
      .mockResolvedValueOnce({ observation: { ...OBSERVATION, pageId: PAGE_ID }, ok: true })
    const service = createService(host)
    await service.open({ kind: 'url', url: READY_STATE.url })

    await expect(service.observe({ maxElements: 120 })).resolves.toEqual({
      observation: OBSERVATION,
      ok: true,
    })

    expect(host.getState).toHaveBeenCalledExactlyOnceWith(SESSION_ID, OWNER)
    expect(host.observe).toHaveBeenCalledExactlyOnceWith({
      owner: OWNER,
      maxElements: 120,
      pageId: CURRENT_PAGE_ID,
      sessionId: SESSION_ID,
    })
    await expect(service.observe()).resolves.toEqual({
      error: { code: 'BROWSER_TARGET_STALE', reason: null, recovery: 'read_again' },
      ok: false,
    })
  })

  it.each(['session', 'page'] as const)('rejects content returned for a different %s', async (identity) => {
    const host = createHost()
    host.openUrl.mockResolvedValue({ ok: true, state: READY_STATE })
    host.getState.mockResolvedValue({ ok: true, state: READY_STATE })
    host.read.mockResolvedValue({
      content: {
        documentRevision: 0,
        frameId: 'main-frame',
        items: [{ kind: 'text', text: 'Content belonging to another browser target' }],
        mode: 'text',
        pageId: identity === 'page' ? CURRENT_PAGE_ID : PAGE_ID,
        sessionId: identity === 'session' ? OTHER_SESSION_ID : SESSION_ID,
        sourceTruncated: false,
        title: 'Foreign content',
        truncated: false,
        url: READY_STATE.url,
      },
      ok: true,
    })
    const service = createService(host)
    await service.open({ kind: 'url', url: READY_STATE.url })
    const result = await service.read({ mode: 'text' })
    expect(result).toEqual({
      error: { code: identity === 'session' ? 'BROWSER_SESSION_NOT_FOUND' : 'BROWSER_TARGET_STALE', reason: null, recovery: identity === 'session' ? 'open_again' : 'read_again' },
      ok: false,
    })
    await service.dispose()
  })

  it('classifies actions only from an immutable latest Host observation', async () => {
    const host = createHost()
    const observed: BrowserObservation = {
      ...OBSERVATION,
      elements: [{
        actions: ['click'],
        frameId: 'main-frame',
        name: 'Publish now',
        ref: 'e1',
        role: 'button',
        states: ['focusable'],
      }, {
        actions: ['fill', 'type'],
        frameId: 'main-frame',
        name: 'Search',
        ref: 'e2',
        role: 'textbox',
        states: ['editable'],
        valueState: 'empty',
      }, {
        actions: [],
        frameId: 'main-frame',
        inputMode: 'human',
        name: 'Password',
        ref: 'e3',
        role: 'textbox',
        states: ['editable'],
        valueState: 'redacted',
      }],
      pageId: PAGE_ID,
    }
    host.openUrl.mockResolvedValue({ ok: true, state: READY_STATE })
    host.getState.mockResolvedValue({ ok: true, state: READY_STATE })
    host.observe.mockResolvedValue({ observation: observed, ok: true })
    const service = createService(host)
    await service.open({ kind: 'url', url: READY_STATE.url })
    const result = await service.observe()

    const actionInput = {
      action: { kind: 'click', ref: 'e1' },
      documentRevision: 2,
      frameId: 'main-frame',
      observationId: OBSERVATION_ID,
      pageId: PAGE_ID,
    } as const
    const firstClassification = service.classifyAction(actionInput)
    expect(firstClassification).toEqual({
      approvalReview: {
        action: 'click',
        actionDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        documentRevision: 2,
        effect: null,
        key: null,
        observationId: OBSERVATION_ID,
        origin: 'https://example.com',
        pageId: PAGE_ID,
        risk: 'interaction',
        sessionId: SESSION_ID,
        targetName: 'Publish now',
        targetRole: 'button',
      },
      access: 'interaction',
    })
    const pressClassification = service.classifyAction({
      ...actionInput,
      action: { key: 'Enter', kind: 'press', ref: 'e1' },
    })
    if (
      'blocked' in firstClassification
      || !firstClassification.approvalReview
      || 'blocked' in pressClassification
      || !pressClassification.approvalReview
    ) {
      throw new Error('Expected action-bound browser approval reviews')
    }
    expect(pressClassification.approvalReview.actionDigest).not.toBe(
      firstClassification.approvalReview.actionDigest,
    )
    expect(service.classifyAction({
      action: { kind: 'fill', ref: 'e2', text: 'release notes' },
      documentRevision: 2,
      frameId: 'main-frame',
      observationId: OBSERVATION_ID,
      pageId: PAGE_ID,
    })).toMatchObject({ access: 'interaction', approvalReview: { action: 'fill', effect: null, risk: 'interaction' } })
    expect(service.classifyAction({
      action: { kind: 'fill', ref: 'e3', text: 'not-allowed' },
      documentRevision: 2,
      frameId: 'main-frame',
      observationId: OBSERVATION_ID,
      pageId: PAGE_ID,
    })).toEqual({ blocked: true, reason: 'BROWSER_HUMAN_INPUT_REQUIRED' })

    if (result.ok)
      result.observation.elements[0]!.name = 'Open details'
    const secondClassification = service.classifyAction(actionInput)
    expect(secondClassification).toEqual(firstClassification)
    if (
      'blocked' in secondClassification
      || !secondClassification.approvalReview
    ) {
      throw new Error('Expected a browser approval binding')
    }
    host.validateAction
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({
        error: {
          code: 'BROWSER_TARGET_STALE',
          reason: null,
          recovery: 'read_again',
        },
        ok: false,
      })
    await expect(service.validateActionApproval(
      actionInput,
      secondClassification.approvalReview,
    )).resolves.toBeNull()
    await expect(service.validateActionApproval(
      actionInput,
      secondClassification.approvalReview,
    )).resolves.toEqual({
      blocked: true,
      reason: 'BROWSER_TARGET_STALE',
    })
    expect(host.validateAction).toHaveBeenCalledWith({
      owner: OWNER,
      ...actionInput,
      sessionId: SESSION_ID,
    })
    expect(service.classifyAction(actionInput)).toEqual({
      blocked: true,
      reason: 'BROWSER_TARGET_STALE',
    })
  })

  it.each([
    [{ kind: 'clickAt', x: 10, y: 20, clickCount: 2 }, { kind: 'clickAt', x: 10, y: 20 }],
    [{ kind: 'fill', ref: 'e1', text: 'private draft' }, { kind: 'fill', ref: 'e1', text: 'different draft' }],
    [{ kind: 'select', ref: 'e1', values: ['draft'] }, { kind: 'select', ref: 'e1', values: ['public'] }],
    [{ kind: 'batch', actions: [{ kind: 'fill', ref: 'e1', text: 'private draft' }, { kind: 'select', ref: 'e2', values: ['internal'] }] }, { kind: 'batch', actions: [{ kind: 'fill', ref: 'e1', text: 'private draft' }, { kind: 'select', ref: 'e2', values: ['public'] }] }],
    [{ kind: 'upload', ref: 'e3', paths: ['/workspace/first.txt'] }, { kind: 'upload', ref: 'e3', paths: ['/workspace/second.txt'] }],
    [{ kind: 'navigate', url: 'https://example.com/a' }, { kind: 'navigate', url: 'https://example.com/b' }],
  ] satisfies [BrowserCapabilityActInput['action'], BrowserCapabilityActInput['action']][])(
    'binds review approval to the complete action without storing input content',
    async (action, changedAction) => {
      const host = createHost()
      host.openUrl.mockResolvedValue({ ok: true, state: READY_STATE })
      host.getState.mockResolvedValue({ ok: true, state: READY_STATE })
      host.observe.mockResolvedValue({
        ok: true,
        observation: {
          ...OBSERVATION,
          pageId: PAGE_ID,
          elements: [
            { actions: ['fill', 'select'], frameId: 'main-frame', ref: 'e1', role: 'textbox', name: 'Draft', states: ['editable'] },
            { actions: ['select'], frameId: 'main-frame', ref: 'e2', role: 'combobox', name: 'Visibility', states: [] },
            { actions: ['upload'], frameId: 'main-frame', ref: 'e3', role: 'button', name: 'Attachment', states: [] },
          ],
        },
      })
      const service = createService(host)
      await service.open({ kind: 'url', url: READY_STATE.url })
      await service.observe()
      const input = { action, documentRevision: 2, frameId: 'main-frame', observationId: OBSERVATION_ID, pageId: PAGE_ID }
      const classification = service.classifyAction(input)
      if ('blocked' in classification || !classification.approvalReview)
        throw new Error('Expected an action-bound review')
      if (action.kind === 'clickAt')
        expect(classification.approvalReview.action).toBe('dblclick')
      if (action.kind === 'batch')
        expect(classification.approvalReview.intent).toEqual({ kind: 'batch', fields: ['Draft', 'Visibility'] })
      if (action.kind === 'upload')
        expect(classification.approvalReview.intent).toEqual({ kind: 'upload', paths: ['/workspace/first.txt'] })
      expect(JSON.stringify(classification.approvalReview)).not.toContain('private draft')
      expect(classification.approvalReview).not.toHaveProperty('text')
      await expect(service.validateActionApproval({ ...input, action: changedAction }, classification.approvalReview))
        .resolves
        .toEqual({ blocked: true, reason: 'BROWSER_TARGET_STALE' })
      expect(host.validateAction).not.toHaveBeenCalled()
      await service.dispose()
    },
  )

  it('acquires one Main lease for an action and releases it after success or failure', async () => {
    const host = createHost()
    host.openUrl.mockResolvedValue({ ok: true, state: READY_STATE })
    host.getState.mockResolvedValue({ ok: true, state: READY_STATE })
    host.acquireControl
      .mockResolvedValueOnce({
        lease: {
          owner: OWNER,
          controller: 'agent',
          controlEpoch: 1,
          pageId: PAGE_ID,
          sessionId: SESSION_ID,
        },
        ok: true,
      })
      .mockResolvedValueOnce({
        lease: {
          owner: OWNER,
          controller: 'agent',
          controlEpoch: 3,
          pageId: PAGE_ID,
          sessionId: SESSION_ID,
        },
        ok: true,
      })
      .mockResolvedValueOnce({
        lease: {
          owner: OWNER,
          controller: 'agent',
          controlEpoch: 5,
          pageId: PAGE_ID,
          sessionId: SESSION_ID,
        },
        ok: true,
      })
    const actionSuccess = {
      actionKind: 'click',
      observation: {
        ...OBSERVATION,
        documentRevision: 3,
        observationId: POST_ACTION_OBSERVATION_ID,
        pageId: PAGE_ID,
      },
      ok: true,
      state: {
        ...READY_STATE,
        controller: 'agent',
        controlEpoch: 1,
      },
    } as const
    const actionFailure = {
      error: {
        code: 'BROWSER_TARGET_STALE',
        reason: null,
        recovery: 'read_again',
      },
      ok: false,
    } as const
    host.act
      .mockResolvedValueOnce(actionSuccess)
      .mockResolvedValueOnce(actionFailure)
      .mockRejectedValueOnce(new Error('Runtime action request failed'))
    host.releaseControl.mockResolvedValue({ ok: true })
    const service = createService(host)
    await service.open({ kind: 'url', url: READY_STATE.url })

    await expect(service.act(ACTION_INPUT)).resolves.toEqual(actionSuccess)
    expect(service.classifyAction({
      action: { amount: 'half-page', direction: 'down', kind: 'scroll' },
      documentRevision: 3,
      observationId: POST_ACTION_OBSERVATION_ID,
      pageId: PAGE_ID,
    })).toEqual({ access: 'read' })
    await expect(service.act(ACTION_INPUT)).resolves.toEqual(actionFailure)
    await expect(service.act(ACTION_INPUT)).resolves.toEqual({
      ok: false,
      receipt: { effect: 'unknown' },
      error: { code: 'BROWSER_PAGE_FAILED', reason: 'HOST_UNAVAILABLE', recovery: 'read_again' },
    })

    expect(host.acquireControl).toHaveBeenNthCalledWith(1, {
      owner: OWNER,
      pageId: PAGE_ID,
      sessionId: SESSION_ID,
    })
    expect(host.act).toHaveBeenNthCalledWith(1, {
      owner: OWNER,
      ...ACTION_INPUT,
      controlEpoch: 1,
      sessionId: SESSION_ID,
    })
    expect(host.act).toHaveBeenNthCalledWith(2, {
      owner: OWNER,
      ...ACTION_INPUT,
      controlEpoch: 3,
      sessionId: SESSION_ID,
    })
    expect(host.releaseControl.mock.calls).toEqual([
      [{ owner: OWNER, controlEpoch: 1, pageId: PAGE_ID, sessionId: SESSION_ID }],
      [{ owner: OWNER, controlEpoch: 3, pageId: PAGE_ID, sessionId: SESSION_ID }],
      [{ owner: OWNER, controlEpoch: 5, pageId: PAGE_ID, sessionId: SESSION_ID }],
    ])
  })

  it('releases control promptly when an in-flight action is cancelled', async () => {
    const host = createHost()
    const action = createDeferred<never>()
    host.openUrl.mockResolvedValue({ ok: true, state: READY_STATE })
    host.getState.mockResolvedValue({ ok: true, state: READY_STATE })
    host.acquireControl.mockResolvedValue({
      lease: {
        owner: OWNER,
        controller: 'agent',
        controlEpoch: 5,
        pageId: PAGE_ID,
        sessionId: SESSION_ID,
      },
      ok: true,
    })
    host.act.mockReturnValue(action.promise)
    host.releaseControl.mockResolvedValue({ ok: true })
    const service = createService(host)
    await service.open({ kind: 'url', url: READY_STATE.url })
    const controller = new AbortController()
    const acting = service.act(ACTION_INPUT, controller.signal)
    await vi.waitFor(() => expect(host.act).toHaveBeenCalledOnce())

    controller.abort()

    await expect(acting).rejects.toMatchObject({ name: 'AbortError' })
    expect(host.releaseControl).toHaveBeenCalledExactlyOnceWith({
      owner: OWNER,
      controlEpoch: 5,
      pageId: PAGE_ID,
      sessionId: SESSION_ID,
    })
    let disposed = false
    const stopping = service.dispose().then(() => {
      disposed = true
    })
    await Promise.resolve()
    expect(disposed).toBe(false)
    action.reject(new Error('cancelled action finished later'))
    await stopping
    expect(service.snapshot.pending).toBe(0)
  })

  it('fails closed and releases a binding when Host state crosses conversation or session', async () => {
    const host = createHost()
    host.openUrl.mockResolvedValue({ ok: true, state: READY_STATE })
    host.getState.mockResolvedValue({
      ok: true,
      state: {
        ...READY_STATE,
        conversationId: 'conversation-2',
        sessionId: OTHER_SESSION_ID,
      },
    })
    const service = createService(host)
    await service.open({ kind: 'url', url: READY_STATE.url })

    await expect(service.getState()).resolves.toEqual(sessionNotFound())
    await expect(service.getState()).resolves.toEqual(sessionNotFound())

    expect(host.getState).toHaveBeenCalledOnce()
  })

  it('preserves Host failures and clears unavailable sessions', async () => {
    const host = createHost()
    host.openUrl
      .mockResolvedValueOnce({ ok: true, state: READY_STATE })
      .mockResolvedValueOnce({
        error: {
          code: 'BROWSER_PAGE_FAILED',
          reason: null,
          recovery: 'open_again',
        },
        ok: false,
      })
    host.getState.mockResolvedValue({
      error: {
        code: 'BROWSER_SESSION_EVICTED',
        reason: null,
        recovery: 'open_again',
      },
      ok: false,
    })
    const service = createService(host)
    await service.open({ kind: 'url', url: READY_STATE.url })

    await expect(service.getState()).resolves.toEqual({
      error: {
        code: 'BROWSER_SESSION_EVICTED',
        reason: null,
        recovery: 'open_again',
      },
      ok: false,
    })
    await expect(service.observe()).resolves.toEqual(sessionNotFound())
    await expect(service.open({
      kind: 'url',
      url: 'http://127.0.0.1:4173',
    })).resolves.toEqual({
      error: {
        code: 'BROWSER_PAGE_FAILED',
        reason: null,
        recovery: 'open_again',
      },
      ok: false,
    })

    expect(host.getState).toHaveBeenCalledOnce()
    expect(host.observe).not.toHaveBeenCalled()
  })

  it('recovers an already-open owned session via findSession and auto-fills latest observation context for simplified act calls', async () => {
    const host = { ...createHost(), findSession: vi.fn<NonNullable<BrowserCapabilityHost['findSession']>>() }
    const observation = {
      ...OBSERVATION,
      pageId: PAGE_ID,
      elements: [{ actions: ['click'], frameId: 'main-frame', name: 'Continue', ref: 'e1', role: 'button', states: ['focusable'] }],
    }
    host.findSession.mockResolvedValue({ ok: true, state: READY_STATE })
    host.getState.mockResolvedValue({ ok: true, state: READY_STATE })
    host.observe.mockResolvedValue({ ok: true, observation })
    host.acquireControl.mockResolvedValue({
      lease: { owner: OWNER, controller: 'agent', controlEpoch: 1, pageId: PAGE_ID, sessionId: SESSION_ID },
      ok: true,
    })
    host.releaseControl.mockResolvedValue({ ok: true })
    host.act.mockResolvedValue({
      actionKind: 'hover',
      observation: { ...observation, documentRevision: 3 },
      ok: true,
      state: READY_STATE,
    })
    const service = createService(host)
    await expect(service.observe()).resolves.toEqual({ ok: true, observation })
    expect(host.findSession).toHaveBeenCalledWith('conversation-1', OWNER)

    const simplified = { action: { kind: 'hover' as const, ref: 'e1' } }
    const classified = service.classifyAction(simplified)
    expect(classified).toMatchObject({
      access: 'interaction',
      approvalReview: { action: 'hover', pageId: PAGE_ID, observationId: OBSERVATION_ID, documentRevision: 2 },
    })

    await expect(service.act(simplified)).resolves.toMatchObject({ ok: true, actionKind: 'hover' })
    expect(host.act).toHaveBeenCalledWith(expect.objectContaining({
      action: { kind: 'hover', ref: 'e1' },
      documentRevision: 2,
      frameId: 'main-frame',
      observationId: OBSERVATION_ID,
      pageId: PAGE_ID,
      sessionId: SESSION_ID,
    }))
    await service.dispose()
  })
})

function createHost() {
  return {
    cancel: vi.fn<BrowserCapabilityHost['cancel']>().mockResolvedValue({ ok: true }),
    acquireControl: vi.fn(),
    act: vi.fn(),
    close: vi.fn<BrowserCapabilityHost['close']>(),
    getState: vi.fn<BrowserCapabilityHost['getState']>(),
    observe: vi.fn<BrowserCapabilityHost['observe']>(),
    read: vi.fn<BrowserCapabilityHost['read']>(),
    readScreenshot: vi.fn<BrowserCapabilityHost['readScreenshot']>(),
    openLocal: vi.fn<BrowserCapabilityHost['openLocal']>(),
    openUrl: vi.fn<BrowserCapabilityHost['openUrl']>(),
    releaseControl: vi.fn(),
    validateAction: vi.fn(),
  }
}

function createService(
  host: BrowserCapabilityHost,
  getGrants: () => readonly DirectoryGrant[] = () => [{
    canonicalRoot: '/workspace',
    grantId: 'space-1',
    kind: 'workspace' as const,
    root: '/workspace',
  }],
) {
  return new BrowserCapabilityService({
    getOwner: () => OWNER,
    conversationId: 'conversation-1',
    getGrants,
    host,
  })
}

function sessionNotFound() {
  return {
    error: {
      code: 'BROWSER_SESSION_NOT_FOUND',
      reason: null,
      recovery: 'open_again',
    },
    ok: false,
  } as const
}
