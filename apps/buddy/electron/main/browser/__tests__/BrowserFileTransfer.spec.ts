import type { BrowserFileTransfer } from '../../../../shared/browser/browserFileTransfer'
import type { NetworkAuthorizer } from '../../../../shared/network/networkAuthorization'
import type { BrowserSessionState } from '../BrowserPageSession'
import type { BrowserSecurityPage, BrowserSecuritySession } from '../BrowserSecurityPolicy'
import { EventEmitter } from 'node:events'
import { lstat, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { BrowserNetworkAuthorization } from '../BrowserNetworkAuthorization'
import { BrowserPageInteractions } from '../BrowserPageInteractions'
import { BrowserSecurityPolicy } from '../BrowserSecurityPolicy'

const origin = 'https://site.example'
const attachment = 'https://cdn.example/file?key=private'
const blob = `blob:${origin}/private`
const uploadData = [{ bytes: new TextEncoder().encode('Content-Disposition: form-data; name="file"; filename="a.txt"\r\n') }]
async function allow() {}

function item(url = attachment, initiator = origin) {
  let path = ''
  const download = Object.assign(new EventEmitter(), {
    getInitiatorOrigin: () => initiator,
    getURL: () => url,
    getURLChain: () => [url],
    getReceivedBytes: () => 5,
    getFilename: () => '../private.txt',
    getSavePath: () => path,
    setSavePath: (value: string) => { path = value },
    cancel(): void {
      download.emit('done', {}, 'cancelled')
    },
    async finish() {
      await writeFile(path, 'saved')
      download.emit('done', {}, 'completed')
    },
  })
  return download
}

async function fixture() {
  const directory = await createTemporaryDirectory('lexora-browser-download-', { realpath: true })
  const stat = await lstat(directory, { bigint: true })
  const target: BrowserFileTransfer = { kind: 'download', directory, device: String(stat.dev), inode: String(stat.ino) }
  const state = { controlEpoch: 1, controller: 'agent', url: `${origin}/work`, visible: true } as BrowserSessionState
  const network = new BrowserNetworkAuthorization()
  const interactions = new BrowserPageInteractions(state, { download() {} }, () => {})
  const webRequest = {
    onBeforeRequest: vi.fn(),
    onHeadersReceived: vi.fn(),
    onBeforeRedirect: vi.fn(),
    onCompleted: vi.fn(),
    onErrorOccurred: vi.fn(),
  }
  const session = Object.assign(new EventEmitter(), { webRequest, setPermissionCheckHandler() {}, setPermissionRequestHandler() {} })
  const page = Object.assign(new EventEmitter(), { id: 1, setWindowOpenHandler() {} })
  const security = new BrowserSecurityPolicy({
    interactions,
    session: session as unknown as BrowserSecuritySession,
    page: page as unknown as BrowserSecurityPage,
    authorizeNetwork: network.authorize,
    onDownload: file => interactions.download(file),
  })
  onTestFinished(() => {
    network.dispose()
    security.dispose()
  })
  const request = (extra = {}, headers = false) => new Promise<boolean>((resolve) => {
    const handler = headers ? webRequest.onHeadersReceived.mock.calls[0]![0] : webRequest.onBeforeRequest.mock.calls[0]![1]
    handler({ id: 7, url: attachment, resourceType: 'mainFrame', webContentsId: 1, initiatorOrigin: origin, ...extra }, ({ cancel }: { cancel: boolean }) => resolve(!cancel))
  })
  const receive = (download: ReturnType<typeof item>, source: object = page) => {
    let accepted = true
    session.emit('will-download', {
      preventDefault() {
        accepted = false
      },
    }, download, source)
    return accepted
  }
  const download = (click: (arm: () => void) => Promise<void>, authorize: NetworkAuthorizer = allow, signal?: AbortSignal) => {
    interactions.beginAction(false)
    return network.run(authorize, signal, () => interactions.transfer({ kind: 'download', ref: 'e1' }, target, network, () => {}, allow, click), () => {})
  }
  const upload = (authorize: NetworkAuthorizer, dispatch: Parameters<BrowserPageInteractions['transfer']>[4]) => {
    interactions.beginAction(false)
    return network.run(authorize, undefined, () => interactions.transfer(
      { kind: 'upload', ref: 'e1', paths: [join(directory, 'a.txt')] },
      { kind: 'upload', files: [{ name: 'a.txt', size: 1 }] },
      network,
      () => {},
      dispatch,
      allow,
      Uint8Array.of(65),
    ), () => {})
  }
  return { state, interactions, network, request, receive, upload, download, directory }
}

describe('explicit browser file transfer', () => {
  it('checks the real document before disclosure and authorizes each actual upload destination separately', async () => {
    const f = await fixture()
    const decisions: string[] = []
    const authorize: NetworkAuthorizer = async (url, operation) => {
      decisions.push(`${operation}:${url}`)
    }
    await f.upload(authorize, async (files, source, arm) => {
      expect(source).toBe(origin)
      expect(files).toEqual([{ name: 'a.txt', base64: 'QQ==', mimeType: 'text/plain' }])
      expect(await f.request({ uploadData })).toBe(false)
      arm()
      expect(await f.request({ uploadData, initiatorOrigin: 'https://other.example' })).toBe(false)
      expect(await f.request({ uploadData: [{ file: '/private' }] })).toBe(false)
      expect(await f.request({ uploadData })).toBe(true)
    })
    expect(f.interactions.outcome).toEqual({ kind: 'uploaded', filenames: ['a.txt'] })
    expect(decisions).toEqual([`upload:${origin}`, `access:${attachment}`, 'upload:https://cdn.example'])
    expect(await f.request({ uploadData })).toBe(false)
  })

  it('keeps the authorization context open for a pending upload triggered by the change event', async () => {
    const f = await fixture()
    const approval = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let request: Promise<boolean> | undefined
    const upload = f.upload(async (url, operation) => {
      if (operation === 'upload' && url === 'https://cdn.example') {
        started.resolve()
        await approval.promise
      }
    }, async (_, __, arm) => {
      arm()
      request = f.request({ uploadData })
    })
    await started.promise
    approval.resolve()
    await upload
    expect(await request).toBe(true)
  })

  it('does not reuse document approval for a denied outbound host, another turn or another document', async () => {
    const f = await fixture()
    f.network.continueDuringTurn(async (url, operation) => {
      if (operation === 'upload' && url === 'https://cdn.example')
        throw new Error('denied')
    })
    await f.upload(allow, async (_, __, arm) => arm())
    expect(await f.request({ uploadData })).toBe(false)
    expect(await f.request({ uploadData, url: `${origin}/submit` })).toBe(true)
    f.interactions.committed()
    expect(await f.request({ uploadData, url: `${origin}/submit` })).toBe(false)
    await f.upload(allow, async (_, __, arm) => arm())
    f.network.endTurn()
    expect(await f.request({ uploadData, url: `${origin}/submit` })).toBe(false)
  })

  it('rejects denied transfers and changes during a pending permission decision before dispatch', async () => {
    const f = await fixture()
    let dispatched = false
    const dispatch = async () => {
      dispatched = true
    }
    const deny = async () => {
      throw new Error('denied')
    }
    await expect(f.upload(deny, dispatch)).rejects.toThrow('denied')
    await expect(f.download(dispatch, deny)).rejects.toThrow('denied')
    await expect(f.upload(async () => {
      f.state.url = 'https://other.example/'
    }, dispatch)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    expect(dispatched).toBe(false)
  })

  it('authorizes the actual response, waits for done and publishes only an exclusive task path without a signed URL', async () => {
    const f = await fixture()
    const existing = join(f.directory, 'private.txt')
    await writeFile(existing, 'original')
    const decisions: string[] = []
    const download = item()
    await f.download(async (arm) => {
      expect(f.receive(download)).toBe(false)
      arm()
      expect(await f.request()).toBe(true)
      expect(await f.request({}, true)).toBe(true)
      expect(f.receive(download, { id: 1 })).toBe(false)
      expect(f.receive(download)).toBe(true)
      expect(f.receive(item())).toBe(false)
      expect(f.interactions.outcome).toBeUndefined()
      await download.finish()
    }, async (url, operation) => { decisions.push(`${operation}:${url}`) })
    expect(decisions).toEqual([`download:${origin}`, `access:${attachment}`, `download:${attachment}`])
    const outcome = f.interactions.outcome
    if (outcome?.kind !== 'downloaded')
      throw new Error('Missing receipt')
    expect(outcome.bytes).toBe(5)
    expect(JSON.stringify(outcome)).not.toContain('private')
    expect(await readFile(outcome.path, 'utf8')).toBe('saved')
    expect(await readFile(existing, 'utf8')).toBe('original')
    expect((await readdir(f.directory)).sort()).toEqual([basename(outcome.path), 'private.txt'])
    expect(f.receive(item())).toBe(false)
  })

  it('suspends the start deadline during permission UI and cancels a denied response before accepting any bytes', async () => {
    const f = await fixture()
    vi.useFakeTimers()
    const approval = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const result = f.download(async (arm) => {
      arm()
      await f.request()
      expect(await f.request({}, true)).toBe(false)
    }, async (url, operation) => {
      if (url === attachment && operation === 'download') {
        started.resolve()
        await approval.promise
      }
    })
    const failure = expect(result).rejects.toThrow()
    await started.promise
    await vi.advanceTimersByTimeAsync(45_000)
    expect(f.interactions.agentDownload).toBeDefined()
    approval.reject(new Error('denied'))
    await failure
    expect(f.receive(item())).toBe(false)
    expect(await readdir(f.directory)).toEqual([])
  })

  it('does not mix granted downloads with a prior gesture, a foreign initiator, an unmatched response or late completion', async () => {
    const f = await fixture()
    f.state.controller = 'human'
    f.interactions.activate()
    f.state.controller = 'agent'
    for (const invalid of [item(), item(blob, 'https://other.example'), item('blob:https://other.example/private')]) {
      await expect(f.download(async (arm) => {
        arm()
        expect(f.receive(invalid)).toBe(false)
      })).rejects.toMatchObject({ code: 'BROWSER_PERMISSION_DENIED' })
    }
    f.state.controller = 'human'
    expect(f.receive(item())).toBe(false)
    f.interactions.activate()
    expect(f.receive(item())).toBe(true)
    expect(f.receive(item())).toBe(false)
  })

  it('rejects a symlinked destination and a directory replaced after approval', async () => {
    const f = await fixture()
    const moved = `${f.directory}-moved`
    await rename(f.directory, moved)
    try {
      await symlink(moved, f.directory, 'junction')
      await expect(f.download(async (arm) => {
        arm()
        expect(f.receive(item(blob))).toBe(false)
      })).rejects.toMatchObject({ code: 'BROWSER_PERMISSION_DENIED' })
      expect(await readdir(moved)).toEqual([])
    }
    finally {
      await rm(f.directory, { force: true })
      await rename(moved, f.directory)
    }
  })

  it.each(['abort', 'control', 'navigation', 'interrupted', 'timeout'])('cleans staging and prevents late publication after %s', async (reason) => {
    const f = await fixture()
    const controller = new AbortController()
    const download = item(blob)
    const received = Promise.withResolvers<void>()
    vi.useFakeTimers()
    const transfer = f.download(async (arm) => {
      arm()
      expect(f.receive(download)).toBe(true)
      await writeFile(download.getSavePath(), 'saved')
      received.resolve()
    }, allow, controller.signal)
    const rejected = expect(transfer).rejects.toThrow()
    await received.promise
    if (reason === 'abort')
      controller.abort()
    else if (reason === 'control')
      f.network.useHumanControl()
    else if (reason === 'navigation')
      f.interactions.committed()
    else if (reason === 'interrupted')
      download.emit('done', {}, 'interrupted')
    else
      await vi.advanceTimersByTimeAsync(120_001)
    await rejected
    download.emit('done', {}, 'completed')
    expect(f.interactions.outcome).toBeUndefined()
    expect(await readdir(f.directory)).toEqual([])
  })
})
