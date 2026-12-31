import { join } from 'node:path'
import process from 'node:process'
import { app, dialog } from 'electron'
import { z } from 'zod'
import { BrowserHostError } from '../BrowserHostError'
import { redactBrowserDiagnosticUrl } from '../browserPrivacy'
import { unavailable } from './ChromiumConnection'

export const chromiumTargetSchema = z.object({
  targetId: z.string().min(1),
  type: z.string(),
  subtype: z.string().optional(),
  browserContextId: z.string().optional(),
  url: z.string(),
  title: z.string(),
  attached: z.boolean(),
})

export type ChromiumTarget = z.infer<typeof chromiumTargetSchema>

export function webUrl(raw: string) {
  const url = URL.parse(raw)
  if (!url || url.username || url.password || !['http:', 'https:'].includes(url.protocol))
    return null
  return url
}

export function denied() {
  return new BrowserHostError('BROWSER_TARGET_UNAUTHORIZED', 'The selected browser or tab was not authorized.')
}

function prompt(signal: AbortSignal, message: string, detail: string, buttons: string[]) {
  signal.throwIfAborted()
  return dialog.showMessageBox({ type: 'question', title: 'Lexora', message, detail, buttons, defaultId: 0, cancelId: 0, noLink: true, signal })
}

export async function chooseActivePort(signal: AbortSignal) {
  const zh = app.getLocale().startsWith('zh')
  const title = zh ? '允许 Lexora 连接哪个已打开的浏览器？' : 'Which running browser may Lexora connect to?'
  const detail = zh
    ? '请先在浏览器的 chrome://inspect/#remote-debugging（Edge 使用 edge://inspect）开启远程调试，连接时在浏览器中确认。调试权限覆盖整个浏览器。Lexora 只读取所选浏览器的 DevToolsActivePort，在本机列出普通网页供你选择。'
    : 'Enable remote debugging in chrome://inspect/#remote-debugging (edge://inspect in Edge), then approve the connection in your browser. Debugging grants browser-wide access. Lexora reads only the chosen DevToolsActivePort file and lists regular web tabs locally for you to choose from.'
  const buttons = [zh ? '取消' : 'Cancel', 'Google Chrome', 'Microsoft Edge', 'Chromium', zh ? '选择文件…' : 'Choose file…']
  const { response } = await prompt(signal, title, detail, buttons)
  signal.throwIfAborted()
  if (response === 4) {
    const result = await dialog.showOpenDialog({
      title: zh ? '选择此浏览器的 DevToolsActivePort' : 'Select this browser’s DevToolsActivePort',
      properties: ['openFile', 'showHiddenFiles', 'dontAddToRecent'],
    })
    signal.throwIfAborted()
    if (result.canceled || result.filePaths.length !== 1)
      throw denied()
    return result.filePaths[0]!
  }
  if (![1, 2, 3].includes(response))
    throw denied()
  const path = response - 1
  if (process.platform === 'win32') {
    if (!process.env.LOCALAPPDATA)
      throw unavailable()
    return join(process.env.LOCALAPPDATA, ['Google/Chrome', 'Microsoft/Edge', 'Chromium'][path]!, 'User Data', 'DevToolsActivePort')
  }
  const directory = process.platform === 'darwin'
    ? ['Google/Chrome', 'Microsoft Edge', 'Chromium'][path]!
    : ['google-chrome', 'microsoft-edge', 'chromium'][path]!
  return join(app.getPath('appData'), directory, 'DevToolsActivePort')
}

function pageLabel({ title, url }: Pick<ChromiumTarget, 'title' | 'url'>) {
  const name = title.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 90)
  return `${redactBrowserDiagnosticUrl(url).slice(0, 180)}\n    ${name}`
}

export async function chooseExistingPage(targets: ChromiumTarget[], signal: AbortSignal) {
  if (!targets.length)
    throw new BrowserHostError('BROWSER_TARGET_NOT_FOUND', 'No available regular HTTP(S) tabs in the default browser profile.')
  const zh = app.getLocale().startsWith('zh')
  const labels = targets.map(pageLabel)
  for (let offset = 0; offset < targets.length; offset += 3) {
    const rows = targets.slice(offset, offset + 3)
    const detail = rows.map((_, index) => `${index + 1}. ${labels[offset + index]}`).join('\n\n')
    const buttons = [zh ? '取消' : 'Cancel', ...rows.map((_, index) => `${index + 1}`)]
    if (offset + rows.length < targets.length)
      buttons.push(zh ? '下一组' : 'More')
    const { response } = await prompt(signal, zh ? '选择要核实的标签页' : 'Choose a tab to verify', detail, buttons)
    signal.throwIfAborted()
    if (!response)
      throw denied()
    const chosen = rows[response - 1]
    if (chosen) {
      const label = labels[offset + response - 1]
      if (labels.indexOf(label) !== labels.lastIndexOf(label))
        throw new BrowserHostError('BROWSER_TARGET_AMBIGUOUS', 'These tabs have the same visible title and address. Please distinguish them in the browser before sharing.')
      return chosen
    }
  }
  throw denied()
}

export async function confirmSharing(target: Pick<ChromiumTarget, 'title' | 'url'>, signal: AbortSignal) {
  const zh = app.getLocale().startsWith('zh')
  const message = zh ? '本轮允许伙伴只读此页面？' : 'Let the agent read this page this turn?'
  const scope = zh
    ? '允许读取页面内容和当前视口截图，包括已登录的信息。不会输入、刷新或关闭原页。操作页面、导航或断开调试即可停止共享。'
    : 'Includes content and viewport screenshots, even when signed in. No input, reload or closing. Interact with the page, navigate or disconnect debugging to stop sharing.'
  const { response } = await prompt(signal, message, `${pageLabel(target)}\n\n${scope}`, zh ? ['取消', '允许只读'] : ['Cancel', 'Allow read-only'])
  signal.throwIfAborted()
  if (response !== 1)
    throw denied()
}

export async function confirmManagedPage(signal: AbortSignal) {
  const zh = app.getLocale().startsWith('zh')
  const message = zh ? '启动临时隔离的 Chromium？' : 'Start an isolated, temporary Chromium browser?'
  const scope = zh
    ? '伙伴可在无窗口的新实例中读取、截图、点击和填写表单。仅允许经授权的 GET 请求，不使用已有登录态，不支持文件传输或额外标签页。回合结束或撤销授权时将关闭实例，草稿不会保留。'
    : 'The agent may read, take screenshots, click and fill forms in a new headless instance. Only authorized GET requests are allowed. No existing login, file transfers or extra tabs. The session and drafts are discarded when the turn ends or access is revoked.'
  const { response } = await prompt(signal, message, scope, zh ? ['取消', '启动临时浏览器'] : ['Cancel', 'Start temporary browser'])
  signal.throwIfAborted()
  if (response !== 1)
    throw denied()
}
