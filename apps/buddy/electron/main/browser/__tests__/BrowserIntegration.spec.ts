import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { describe, expect, it, vi } from 'vitest'
import { localTransports } from '../../../../platform/ipc/localTransport'
import { DEFAULT_BROWSER_PREFERENCES } from '../../../../shared/browser/browserPreferences'
import { BrowserIntegration } from '../BrowserIntegration'

vi.mock('electron', () => ({ app: {}, BrowserWindow: {}, Menu: {}, nativeTheme: {}, screen: {}, shell: {} }))

describe.skipIf(process.platform !== 'linux')('desktop browser adapter ownership', () => {
  it('preserves an existing endpoint when startup fails before acquiring the adapter', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'buddy-window-host-'))
    const socket = join(directory, 'adapter.sock')
    const previousServer = createServer()
    await new Promise<void>((resolve, reject) => {
      previousServer.once('error', reject)
      previousServer.listen(socket, resolve)
    })
    try {
      const windows = new BrowserIntegration({ endpoint: localTransports.unix(socket), getPreferences: () => DEFAULT_BROWSER_PREFERENCES })
      await windows.start()
      expect(windows.host).not.toBeNull()
      await expect(windows.createAdapterLease({ conversationId: 'conversation-1' })).rejects.toMatchObject({ code: 'BROWSER_SESSION_NOT_FOUND' })
      expect(windows.host?.isDisposed).toBe(false)
      await windows.stop()
      expect((await lstat(socket)).isSocket()).toBe(true)
    }
    finally {
      await new Promise<void>(resolve => previousServer.close(() => resolve()))
      await rm(directory, { force: true, recursive: true })
    }
  })

  it('opens the endpoint only for leases, retries after contention and drains concurrent requests', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'buddy-window-host-'))
    const socket = join(directory, 'adapter.sock')
    const endpoint = localTransports.unix(socket)
    const windows = new BrowserIntegration({ endpoint, getPreferences: () => DEFAULT_BROWSER_PREFERENCES })
    const prepare = vi.spyOn(endpoint, 'prepare').mockRejectedValueOnce(new Error('EADDRINUSE'))
    try {
      await windows.start()
      await expect(lstat(socket)).rejects.toMatchObject({ code: 'ENOENT' })
      const conversationId = 'conversation-1'
      const sessionId = randomUUID()
      vi.spyOn(windows.host!, 'getStateForConversation').mockReturnValue({
        conversationId,
        sessionId,
        pageId: randomUUID(),
        status: 'ready',
        controller: 'human',
        controlEpoch: 0,
        profileMode: 'default',
        visible: true,
        zoomFactor: 1,
        error: null,
        title: 'Test',
        url: 'about:blank',
        canGoBack: false,
        canGoForward: false,
        security: { kind: 'local', origin: 'http://127.0.0.1' },
      })
      const issue = () => windows.createAdapterLease({ conversationId })
      await expect(issue()).rejects.toMatchObject({ code: 'BROWSER_SESSION_NOT_FOUND' })
      const [a, b] = await Promise.all([issue(), issue()])
      expect(a.sessionId).toBe(sessionId)
      expect(a.token).not.toBe(b.token)
      expect(prepare).toHaveBeenCalledTimes(2)
      expect((await lstat(socket)).isSocket()).toBe(true)
      await windows.stop()
      await expect(lstat(socket)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(issue()).rejects.toThrow('BROWSER_SESSION_NOT_FOUND')
      await windows.stop()
    }
    finally {
      await windows.stop()
      await rm(directory, { force: true, recursive: true })
    }
  })
})
