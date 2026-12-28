import type { WebResource } from '../../../shared/network/webTransport'
import { Buffer } from 'node:buffer'
import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import { WebError } from '../../../shared/network/webProtocol'
import { requireWebSuccess } from '../../../shared/network/webTransport'
import { htmlMarkdown, prepareHtmlAnchors } from './webHtmlMarkdown'
import { checkHtmlContent, inspectHtml } from './webHtmlStatus'

export interface WebDocument {
  url: string
  title: string
  content: string
  anchorOffsets?: ReadonlyMap<string, number>
  contentType: string
  acquisitionIncomplete: boolean
  warnings: string[]
  handler: 'html' | 'text' | 'pdf' | 'github'
  usage?: { credits: number, cost: null }
}

export function decodeWebText(bytes: Uint8Array, contentType: string): string {
  const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1]
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes)
  }
  catch { return new TextDecoder().decode(bytes) }
}

function parseDocument(html: string) {
  const { document } = parseHTML(html)
  if (document.documentElement?.localName !== 'html')
    return parseHTML(`<html><body>${html}</body></html>`).document
  if (!document.querySelector('body')) {
    const { head, body } = document
    for (const node of Array.from(document.documentElement.childNodes)) {
      if (node !== head && node !== body)
        body.appendChild(node)
    }
  }
  return document
}

export function extractHtml(html: string, url: string, fragments?: readonly string[]): WebDocument {
  const document = parseDocument(html)
  const title = document.title?.trim() || document.querySelector('html > title, body > title')?.textContent?.trim()
  const page = inspectHtml(document, title)
  for (const element of document.querySelectorAll('[href], [src]')) {
    for (const attribute of ['href', 'src']) {
      const raw = element.getAttribute(attribute)
      if (!raw)
        continue
      try {
        const target = new URL(raw, url)
        if (['http:', 'https:'].includes(target.protocol))
          element.setAttribute(attribute, target.href)
        else
          element.removeAttribute(attribute)
      }
      catch { element.removeAttribute(attribute) }
    }
  }
  const anchors = prepareHtmlAnchors(document, url, fragments)
  const main = document.querySelector('main, [role="main"]')
  const article = anchors || main ? undefined : new Readability(document as unknown as ConstructorParameters<typeof Readability>[0], { charThreshold: 120 }).parse()
  const source = anchors ?? main?.innerHTML ?? article?.content ?? document.querySelector('article')?.innerHTML ?? document.body?.innerHTML ?? ''
  const result = htmlMarkdown(source)
  checkHtmlContent(result.content, page)
  return { url, title: article?.title || title || url, ...result, contentType: 'text/markdown', acquisitionIncomplete: false, warnings: [], handler: 'html' }
}

export async function extractWebResource(resource: WebResource, signal: AbortSignal, fragments?: readonly string[]): Promise<WebDocument> {
  requireWebSuccess(resource.status, resource.headers, resource.bytes)
  const type = resource.headers.get('content-type') ?? ''
  const mime = type.split(';')[0]!.trim().toLowerCase()
  const base = { url: resource.url, title: resource.url, acquisitionIncomplete: false, warnings: [] as string[] }
  if (mime === 'application/pdf' || Buffer.from(resource.bytes.subarray(0, 5)).toString() === '%PDF-') {
    const { getDocumentProxy } = await import('unpdf')
    signal.throwIfAborted()
    const pdf = await getDocumentProxy(Uint8Array.from(resource.bytes), { useSystemFonts: false, useWorkerFetch: false }).catch((error: unknown) => {
      signal.throwIfAborted()
      throw new WebError(error instanceof Error && error.name === 'PasswordException' ? 'WEB_ACCESS_DENIED' : 'WEB_UNSUPPORTED_CONTENT')
    })
    const cancel = () => {
      void pdf.loadingTask.destroy()
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const pages: string[] = []
      let length = 0
      for (let pageNumber = 1; pageNumber <= Math.min(pdf.numPages, 200); pageNumber++) {
        signal.throwIfAborted()
        const page = await pdf.getPage(pageNumber)
        const text = await page.getTextContent()
        const content = text.items.flatMap(item => 'str' in item ? [item.str + (item.hasEOL ? '\n' : ' ')] : []).join('').trim()
        length += content.length
        if (length > 4 * 1024 * 1024)
          break
        pages.push(`## Page ${pageNumber}\n\n${content || '[No extractable text on this page]'}`)
      }
      if (!pages.some(page => !page.endsWith('[No extractable text on this page]')))
        throw new WebError('WEB_UNSUPPORTED_CONTENT')
      return { ...base, content: pages.join('\n\n'), contentType: 'text/markdown', handler: 'pdf', acquisitionIncomplete: pages.length < pdf.numPages, warnings: ['PDF text order is best effort; no OCR was performed.'] }
    }
    catch (error) {
      signal.throwIfAborted()
      throw error instanceof WebError ? error : new WebError('WEB_UNSUPPORTED_CONTENT')
    }
    finally {
      signal.removeEventListener('abort', cancel)
      await pdf.loadingTask.destroy()
    }
  }
  const text = decodeWebText(resource.bytes, type)
  if (mime === 'text/html' || mime === 'application/xhtml+xml' || (!mime && /^\s*(?:<!doctype html|<html)/i.test(text)))
    return extractHtml(text, resource.url, fragments)
  if (mime.startsWith('text/') || ['application/json', 'application/xml', 'application/ld+json'].includes(mime)) {
    if (!text.trim())
      throw new WebError('WEB_EMPTY_CONTENT')
    return { ...base, content: text, contentType: mime || 'text/plain', handler: 'text' }
  }
  throw new WebError('WEB_UNSUPPORTED_CONTENT')
}
