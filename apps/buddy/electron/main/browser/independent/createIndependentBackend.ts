import type { BrowserBackend, BrowserBackendInstance } from '../runtime/BrowserBackend'
import type { FirefoxConnection } from './firefoxConnection'
import { randomUUID } from 'node:crypto'
import { app, dialog } from 'electron'
import { redactBrowserDiagnosticUrl } from '../browserPrivacy'
import { stale } from '../runtime/BrowserExecution'
import { firefoxError } from './firefoxConnection'
import { initialTab, selectedDocument } from './firefoxDocument'
import { watchFirefoxPage } from './firefoxPage'
import { launchFirefox } from './launchFirefox'

interface Instance {
  identity: BrowserBackendInstance
  connection: FirefoxConnection
  tab: string
}

async function confirm(signal: AbortSignal, step: 'launch' | 'choose' | 'authorize', url?: string) {
  signal.throwIfAborted()
  const english = !app.getLocale().startsWith('zh')
  const prompts = english
    ? {
        launch: ['Start an isolated Firefox window?', 'Firefox will use a new temporary profile and a local automation port. The port stays open until you close this Firefox window. Do not enter secrets.', 'Start Firefox'],
        choose: ['Open the page in the original Firefox tab', 'Use the original tab in the isolated window to open an HTTP or HTTPS page without embedded frames. Keep that tab selected, then return here.', 'Check this tab'],
        authorize: ['Allow this task to read this Firefox page?', 'Only this document’s visible text, links and tables will be shared. Using the page or changing tabs ends access.', 'Allow once'],
      }
    : {
        launch: ['启动隔离的 Firefox 窗口？', '将使用全新临时配置和本机自动化端口。关闭此 Firefox 窗口后端口才会关闭。请勿输入机密信息。', '启动 Firefox'],
        choose: ['在 Firefox 原标签页中打开网页', '请在隔离窗口的原标签页中打开不含嵌入框架的 HTTP 或 HTTPS 网页，保持该标签页选中，再返回这里。', '检查该标签页'],
        authorize: ['允许本次任务读取这个 Firefox 网页？', '仅读取当前文档可见的文字、链接和表格。操作网页或切换标签页将停止共享。', '仅允许这一次'],
      }
  const [message, detail, accept] = prompts[step]
  const result = await dialog.showMessageBox({
    type: 'question',
    title: 'Lexora · Firefox',
    message,
    detail: url ? `${redactBrowserDiagnosticUrl(url)}\n\n${detail}` : detail,
    buttons: [english ? 'Cancel' : '取消', accept],
    defaultId: 0,
    cancelId: 0,
    signal,
  })
  signal.throwIfAborted()
  if (result.response !== 1)
    throw firefoxError('BROWSER_TARGET_UNAUTHORIZED')
}

export function createIndependentBackend(): BrowserBackend {
  const lifetime = new AbortController()
  let generation = 0
  let active: Instance | undefined
  let grant: Awaited<ReturnType<typeof watchFirefoxPage>> | undefined
  let discovering = false

  async function select(signal: AbortSignal, requested?: Partial<BrowserBackendInstance>) {
    if (active?.connection.signal.aborted)
      active = undefined
    if (requested?.instanceId !== undefined || requested?.generation !== undefined) {
      if (!active || requested.instanceId !== active.identity.instanceId || (requested.generation !== undefined && requested.generation !== active.identity.generation))
        stale()
    }
    if (!active) {
      await confirm(signal, 'launch')
      const connection = await launchFirefox(signal)
      try {
        const tab = await initialTab(connection, signal)
        signal.throwIfAborted()
        active = { connection, tab, identity: { instanceId: randomUUID(), generation: ++generation } }
        connection.listen((method, params) => {
          if (method === 'browsingContext.contextDestroyed' && params.context === tab)
            void connection.end()
        })
      }
      catch (error) {
        await connection.end()
        throw error
      }
    }
    return active
  }

  return {
    source: 'firefox',
    async list(parent, requested) {
      const signal = AbortSignal.any([parent, lifetime.signal])
      signal.throwIfAborted()
      if (discovering || grant)
        throw firefoxError('BROWSER_IN_USE')
      discovering = true
      try {
        const { connection, tab, identity } = await select(signal, requested)
        const pending = AbortSignal.any([signal, connection.signal])
        await confirm(pending, 'choose')
        const doc = await selectedDocument(connection, tab, pending)
        const selection = await watchFirefoxPage(connection, identity, doc, pending)
        const consent = AbortSignal.any([pending, selection.signal])
        try {
          await confirm(consent, 'authorize', doc.url)
          await selection.verify(consent)
          consent.throwIfAborted()
        }
        catch (error) {
          selection.detach()
          throw error
        }
        grant = selection
        grant.signal.addEventListener('abort', () => {
          if (grant === selection)
            grant = undefined
        }, { once: true })
        return [{ ...selection.target }]
      }
      finally {
        discovering = false
      }
    },
    isCurrent(target) {
      const current = grant && !grant.attached && !grant.signal.aborted ? grant.target : undefined
      return current?.instanceId === target.instanceId && current.generation === target.generation
        && current.tabId === target.tabId && current.documentId === target.documentId && current.url === target.url
    },
    discard(target) {
      if (grant && !grant.attached && grant.target.documentId === target.documentId && grant.target.instanceId === target.instanceId
        && grant.target.generation === target.generation && grant.target.tabId === target.tabId) {
        grant.detach()
      }
    },
    async attach(target, context) {
      context.assertCurrent()
      context.signal.throwIfAborted()
      if (!grant || discovering || lifetime.signal.aborted)
        stale()
      const current = grant.target
      if (target.instanceId !== current.instanceId || target.generation !== current.generation || target.tabId !== current.tabId
        || target.documentId !== current.documentId || target.url !== current.url) {
        stale()
      }
      return grant.attach(context)
    },
    async dispose() {
      lifetime.abort(firefoxError())
      grant?.detach()
      grant = undefined
      await active?.connection.end()
      active = undefined
    },
  }
}
