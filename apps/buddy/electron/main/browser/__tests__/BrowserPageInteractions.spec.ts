import type { HandlerDetails } from 'electron'
import type { DesktopBrowserChildTab, DesktopBrowserPageIdentity } from '../../../../shared/browser/browserDesktopApi'
import type { BrowserSessionState } from '../BrowserPageSession'
import type { BrowserWindowRequest } from '../BrowserSecurityPolicy'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BrowserPageInteractions } from '../BrowserPageInteractions'
import { configureSemanticObservation, createFixture } from './browserHostFixture'

const origin = 'https://source.example'
const url = `${origin}/work`
const target = 'https://destination.example/result'
const link: HandlerDetails = {
  url: target,
  frameName: '',
  disposition: 'foreground-tab',
  features: '',
  referrer: { url, policy: 'default' },
}

function file(itemUrl = target) {
  const item = Object.assign(new EventEmitter(), {
    getURL: () => itemUrl,
    getURLChain: () => [itemUrl],
    getInitiatorOrigin: () => origin,
    getFilename: () => 'file.txt',
    getReceivedBytes: () => 12,
    getTotalBytes: () => 12,
    getSavePath: () => resolve('saved.txt'),
    setSaveDialogOptions: () => {},
    cancel: () => item.emit('done', {}, 'cancelled'),
  })
  return item
}

async function manual() {
  const opened: DesktopBrowserChildTab[] = []
  const closed: DesktopBrowserPageIdentity[] = []
  const external: string[] = []
  const f = createFixture({
    onChildTabOpened: event => opened.push(event),
    onChildTabClosed: event => closed.push(event),
    openExternal: url => external.push(url),
  })
  const state = f.host.ensureSession('task')
  await f.host.navigate(state.sessionId, url)
  f.host.setSurface({ sessionId: state.sessionId, visible: true })
  const click = () => f.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' })
  const open = f.webContents.setWindowOpenHandler.mock.calls[0]![0] as BrowserWindowRequest
  const download = (item: ReturnType<typeof file>, source: object = f.webContents) => {
    let allowed = true
    f.webContents.session.emit('will-download', {
      preventDefault: () => {
        allowed = false
      },
    }, item, source)
    return allowed
  }
  return { ...f, state, click, open, download, opened, closed, external }
}

describe('browser page actions', () => {
  it('binds a single popup to the visible human gesture, handles native closure and never evicts a tab for a popup', async () => {
    const f = await manual()
    const { host, state, click, open } = f
    try {
      expect(open(link).action).toBe('deny')
      click()
      host.takeControl(state.sessionId)
      expect(open(link).action).toBe('deny')
      click()
      const result = open({ ...link, disposition: 'background-tab' })
      expect(result.action).toBe('allow')
      const child = result.createWindow!({})
      expect(f.opened).toMatchObject([{ source: { sessionId: state.sessionId, pageId: state.pageId }, background: true }])
      expect(open(link).action).toBe('deny')
      const childState = f.opened[0]!.state
      expect(host.ensureSession(null, f.opened[0]!.browserKey).sessionId).toBe(childState.sessionId)
      child.close()
      expect(f.closed).toEqual([{ sessionId: childState.sessionId, pageId: childState.pageId }])
      await host.whenIdle()
      for (const id of ['one', 'two', 'three'])
        host.ensureSession(id)
      const before = host.listGuests()
      click()
      expect(open(link).action).toBe('deny')
      expect(host.getState(state.sessionId).notice?.kind).toBe('tab-limit')
      expect(host.listGuests()).toEqual(before)
    }
    finally { host.dispose() }
  })

  it('shares the private partition only with descendants and keeps them out of claimable user tabs', async () => {
    const { host, webContentsInstances, opened } = await manual()
    try {
      const current = host.getStateForConversation('task')
      const source = await host.setProfileMode(current.sessionId, 'incognito')
      const parent = webContentsInstances.at(-1)!
      const open = parent.setWindowOpenHandler.mock.calls[0]![0] as BrowserWindowRequest
      parent.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' })
      open(link).createWindow!({})
      const child = opened[0]!.state
      expect(child.profileMode).toBe('incognito')
      expect(host.getGuestDescriptor(child.sessionId).partition).toBe(host.getGuestDescriptor(source.sessionId).partition)
      const owner = { buddyId: 'actor', runId: 'run', turn: { branchId: 'main', generation: 1 } }
      await host.navigate(child.sessionId, target)
      expect(host.workspace({ conversationId: 'task', action: 'begin', owner, allowUserTabs: true })).toEqual([])
    }
    finally { host.dispose() }
  })

  it('limits external handoff to a human action on a web document and rejects privileged new-window targets', async () => {
    const f = await manual()
    try {
      const mail = { ...link, url: 'mailto:person@example.test' }
      expect(f.open(mail).action).toBe('deny')
      expect(f.external).toEqual([])
      f.click()
      expect(f.open(mail).action).toBe('deny')
      expect(f.open(mail).action).toBe('deny')
      expect(f.external).toEqual([mail.url])
      for (const url of ['file:///private', 'javascript:alert(1)', 'lexora-app://renderer', 'https://user:pass@example.test/']) {
        f.click()
        expect(f.open({ ...link, url }).action).toBe('deny')
      }
      expect(f.opened).toEqual([])
      expect(f.host.getState(f.state.sessionId).notice?.kind).toBe('unsupported-link')
    }
    finally { f.host.dispose() }
  })

  it('requires the exact initiator, consumes activation once and keeps saved paths behind session-bound actions', async () => {
    const f = await manual()
    const { host, click, download, state: { sessionId } } = f
    try {
      click()
      expect(download(file(), { id: f.webContents.id })).toBe(false)
      expect(download(file('blob:https://other.example/id'))).toBe(false)
      expect(download(file())).toBe(false)
      click()
      const item = file()
      f.webContents.emit('did-start-navigation', {}, target, false, true)
      f.webContents.emit('did-stop-loading')
      expect(download(item)).toBe(true)
      f.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', target, true)
      expect(host.getState(sessionId)).toMatchObject({ url, status: 'ready', error: null })
      expect(host.getState(sessionId).pendingUrl).toBeUndefined()
      expect(download(file())).toBe(false)
      const { id } = host.downloads.list(sessionId)[0]!
      const other = host.ensureSession('other').sessionId
      const paths: string[] = []
      const reveal = (path: string) => {
        paths.push(path)
        return true
      }
      expect(host.downloads.act(other, id, 'cancel', reveal)).toBe(false)
      expect(host.downloads.act(sessionId, id, 'reveal', reveal)).toBe(false)
      item.emit('done', {}, 'completed')
      expect(host.downloads.list(sessionId)).toEqual([{ id, filename: 'saved.txt', status: 'completed', receivedBytes: 12, totalBytes: 12, hasLink: true }])
      expect(host.downloads.list(other)).toEqual([])
      expect(host.downloads.act(other, id, 'reveal', reveal)).toBe(false)
      expect(host.downloads.act(sessionId, id, 'reveal', reveal)).toBe(true)
      expect(paths).toEqual([item.getSavePath()])
      await host.close(sessionId)
      expect(host.downloads.act(sessionId, id, 'reveal', reveal)).toBe(false)
    }
    finally { host.dispose() }
  })

  it('does not transfer a prior gesture to an Agent or a different document', async () => {
    const f = await manual()
    const { host, state, click, download } = f
    try {
      click()
      const lease = host.acquireControl({ sessionId: state.sessionId, pageId: state.pageId })
      expect(download(file())).toBe(false)
      host.releaseControl(lease)
      expect(download(file())).toBe(false)
      click()
      f.webContents.emit('did-navigate', {}, `${origin}/next`)
      expect(download(file())).toBe(false)
      expect(host.downloads.list(state.sessionId)).toEqual([])
    }
    finally { host.dispose() }
  })

  it('routes only one explicit unnamed same-origin GET popup to an Agent tab, never to a native window', () => {
    const state = { url, controller: 'agent', controlEpoch: 1, visible: false } as BrowserSessionState
    const opened: string[] = []
    const interactions = new BrowserPageInteractions(state, {
      openWindow: (request, agent) => {
        if (agent)
          opened.push(request.url)
        return { action: 'deny' }
      },
    }, () => {})
    const popup: HandlerDetails = { ...link, url: `${origin}/details`, disposition: 'new-window', features: 'popup' }
    expect(interactions.open(popup)).toEqual({ action: 'deny' })
    interactions.beginAction(true)
    interactions.open(popup)
    interactions.endAction()
    interactions.beginAction(false)
    interactions.armPopup()
    interactions.open(popup)
    interactions.endAction()
    interactions.beginAction(true)
    interactions.armPopup()
    interactions.committed()
    interactions.armPopup()
    interactions.open(popup)
    interactions.endAction()
    expect(opened).toEqual([])
    for (const request of [
      { ...popup, url: target },
      { ...popup, url: 'about:blank' },
      { ...popup, frameName: 'auth' },
      { ...popup, postBody: { data: [], contentType: 'text/plain', boundary: '' } },
    ]) {
      interactions.beginAction(true)
      interactions.armPopup()
      expect(interactions.open(request)).toEqual({ action: 'deny' })
      expect(interactions.outcome).toMatchObject({ kind: 'blocked', reason: 'popup-blocked' })
      interactions.endAction()
    }
    interactions.beginAction(true)
    interactions.armPopup()
    state.controlEpoch++
    interactions.open(popup)
    expect(opened).toEqual([])
    interactions.beginAction(true)
    interactions.armPopup()
    expect(interactions.open(popup)).toEqual({ action: 'deny' })
    interactions.armPopup()
    interactions.open(popup)
    expect(opened).toEqual([popup.url])
  })

  it('authorizes an Agent child independently and rejects traffic after its turn ends', async () => {
    const f = createFixture()
    const { host } = f
    const actor = { buddyId: 'actor', runId: 'run', turn: { branchId: 'branch', generation: 1 } }
    const scope = { conversationId: 'task', owner: actor }
    const owner = { ...actor, tabId: 't123456789abc' }
    const requested: string[] = []
    try {
      host.workspace({ ...scope, action: 'begin' }, async (url) => {
        requested.push(url)
        if (url === target)
          throw new Error('denied')
      })
      const { pageId, sessionId } = host.ensureAgentSession(scope.conversationId, owner)
      configureSemanticObservation(f.webContents)
      await host.navigate(sessionId, url)
      const observation = await host.observe({ owner, sessionId, pageId })
      const lease = host.acquireControl({ owner, sessionId, pageId })
      const open = f.webContents.setWindowOpenHandler.mock.calls[0]![0] as BrowserWindowRequest
      const respond = f.webContents.debugger.sendCommand.getMockImplementation()!
      f.webContents.debugger.sendCommand.mockImplementation(async (method, params) => {
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased')
          open(link)
        return respond(method, params)
      })
      const result = await host.act({ ...lease, action: { kind: 'click', ref: 'e1' }, frameId: 'main-frame', documentRevision: observation.documentRevision, observationId: observation.observationId })
      expect(result.outcome?.kind).toBe('opened-tab')
      if (result.outcome?.kind !== 'opened-tab')
        throw new Error('Missing child')
      const child = f.webContentsInstances[1]!
      const childOwner = { ...actor, tabId: result.outcome.tabId }
      expect(host.findAgentSession('task', childOwner)).toMatchObject({ owner: childOwner, workState: 'working', visible: false })
      const before = child.session.webRequest.onBeforeRequest.mock.calls[0]![1] as (details: object, callback: (response: { cancel: boolean }) => void) => void
      const request = (url: string) => new Promise(resolve => before({ id: 1, method: 'GET', resourceType: 'mainFrame', webContentsId: child.id, url }, resolve))
      expect(await request(target)).toEqual({ cancel: true })
      expect(await request(url)).toEqual({ cancel: false })
      host.workspace({ ...scope, action: 'finish' })
      expect(await request(url)).toEqual({ cancel: true })
      expect(requested).toEqual([target, url])
    }
    finally { host.dispose() }
  })
})
