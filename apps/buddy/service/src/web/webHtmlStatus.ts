import type { parseHTML } from 'linkedom'
import { WebError } from '../../../shared/network/webProtocol'

const ACCESS_DENIED = /^(?:403[ :–—-]+)?access denied(?:[.!… ]*| \| .+)$/i
const CHALLENGE = /^(?:client challenge|just a moment|verify (?:that )?you(?: are|'re) (?:a )?human|security verification|attention required! \| cloudflare)(?:[.!… ]*| \| .+)$/i
const MISSING_MESSAGE = /^(?:sorry[!,. -]+)?(?:we (?:could not|couldn't|can't|cannot) find (?:that|this|the requested) page|(?:the )?(?:requested )?(?:page|url) (?:you (?:requested|are looking for) )?(?:was not found|could not be found|does not exist))\b/i
const HOME_PROMPT = /^(?:go back(?: home)?|go home|(?:back|return) to (?:the )?home(?: ?page)?|home)[.!… ]*$/i
const LOADING = /^(?:loading(?: (?:your |the )?(?:(?:search )?results?|page|content|data|application|report))?|please wait|正在加载(?:数据|页面)?|加载(?:数据|页面)?中|请稍候)(?:[,，] ?(?:please wait|请稍候))?[. …!。！]*$/i
const JAVASCRIPT_PROMPT = /^(?:(?:please )?enable javascript(?: (?:to|and) .+)?|you need to enable javascript to .+)$/i
const TEMPLATE_VARIABLE = /\{\{\s*[a-z_$][\w$]*(?:\.[a-z_$][\w$]*)*\s*\}\}/gi
const FORM_PROMPT = /^(?:please )?use the (?:form|dropdown|drop-down menu) below to (?:select|choose|view|load|generate)\b/i

function label(text?: string | null) {
  return text?.replace(/\s+/g, ' ').trim() ?? ''
}

function pageNotFound(title: string, heading: string, message: string) {
  const labels = [...title.split(/\s*[:|–—-]\s*/), heading]
  const code = labels.some(part => /^(?:error )?404(?: page)?$/i.test(part))
  const missing = labels.some(part => /^(?:404 )?(?:page )?not found$/i.test(part))
  if ((code && missing) || /^(?:404 page not found|page not found 404)$/i.test(title) || (/^page not found$/i.test(title) && /^page not found$/i.test(heading)))
    return true
  if (/^404 not found$/i.test(title) && /^404 not found$/i.test(heading)) {
    const rest = message.replace(/^404 not found */i, '')
    if (!rest || HOME_PROMPT.test(rest))
      return true
  }
  return (code || missing) && (MISSING_MESSAGE.test(heading) || MISSING_MESSAGE.test(message))
}

export function inspectHtml(document: ReturnType<typeof parseHTML>['document'], rawTitle?: string) {
  const title = label(rawTitle)
  if (ACCESS_DENIED.test(title))
    throw new WebError('WEB_ACCESS_DENIED')
  if (document.querySelector('#challenge-form, #cf-challenge-running, form[action*="captcha"], #b_captcha') || CHALLENGE.test(title))
    throw new WebError('WEB_CHALLENGE')
  const scripts = Boolean(document.querySelector('script'))
  for (const element of document.querySelectorAll('script, style, noscript, svg, iframe, template, body > title'))
    element.remove()
  if (document.querySelector('input[type="password"]') && (document.body?.textContent?.trim().length ?? 0) < 2000)
    throw new WebError('WEB_ACCESS_DENIED')
  for (const element of document.querySelectorAll('nav, footer, header, [role="navigation"], [role="doc-toc"], [hidden], [aria-hidden="true"]'))
    element.remove()
  for (const element of document.querySelectorAll('[style]')) {
    if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i.test(element.getAttribute('style')))
      element.remove()
  }
  const controls = document.querySelectorAll('form, select')
  const form = controls.length > 0
  for (const element of controls)
    element.remove()
  const main = document.querySelector('main, [role="main"], article') ?? document.body
  const heading = label(main?.querySelector('h1, h2')?.textContent)
  const message = label((main?.querySelector('p')?.textContent ?? main?.textContent)?.slice(0, 512))
  if (ACCESS_DENIED.test(heading) && (!title || ACCESS_DENIED.test(message) || /^you (?:don't|do not) have permission\b/i.test(message)))
    throw new WebError('WEB_ACCESS_DENIED')
  if (CHALLENGE.test(heading) && (!title || CHALLENGE.test(message) || /^(?:checking your browser|please (?:verify|enable cookies))/i.test(message)))
    throw new WebError('WEB_CHALLENGE')
  if (pageNotFound(title, heading, message))
    throw new WebError('WEB_PAGE_NOT_FOUND')
  const example = (scripts || form) && Boolean(main?.querySelector('pre, samp')?.textContent?.trim())
  const emptyMount = scripts && Boolean(main?.querySelector('#root:empty, #app:empty, #__next:empty, [aria-busy="true"]:empty'))
  return { scripts, form, example, emptyMount }
}

function placeholder(line: string) {
  const text = line.replace(/^(\*\*|_)(.+)\1$/, '$2')
  if (LOADING.test(text) || JAVASCRIPT_PROMPT.test(text) || FORM_PROMPT.test(text) || /^(?:…+|\.{3,})$/.test(text))
    return true
  return text.startsWith('{{') && !text.replaceAll('\\_', '_').replaceAll(TEMPLATE_VARIABLE, '').trim()
}

export function checkHtmlContent(content: string, page: ReturnType<typeof inspectHtml>) {
  if (!content)
    throw new WebError(page.scripts || page.form ? 'WEB_RENDER_REQUIRED' : 'WEB_EMPTY_CONTENT')
  if ((!page.scripts && !page.form) || page.example)
    return
  let prompt = false
  for (const [line] of content.matchAll(/[^\n]+/g)) {
    const text = line.replace(/^#{1,6} /, '')
    if (placeholder(text.trim()))
      prompt = true
    else if (text === line)
      return
  }
  if (prompt || page.form || page.emptyMount)
    throw new WebError('WEB_RENDER_REQUIRED')
}
