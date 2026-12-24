import type { SessionToolResults } from '../toolResults/SessionToolResults'
import type { WebDocument } from './webContent'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { isTextMaterialBoundary, readTextMaterialPage, TEXT_MATERIAL_READ_MAX_UNITS } from '../../../shared/conversation/textMaterialRead'
import { WebError } from '../../../shared/network/webProtocol'
import { searchSourceUrl } from './webSearchBackends'

const PAGE_UNITS = 3072
const CONTEXT = 384
const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024
const MAX_SECTIONS = 16
const MAX_SEARCH_SOURCES = 4 * 12

interface Section { section: number, title: string, start: number, end: number }
interface Link { ref: string, title: string, url: string, start: number, end: number }
export type WebAcquisition = 'http' | 'render' | 'remote'
interface Provenance { acquisition: WebAcquisition, sourceRef?: string }
interface Snapshot {
  provenance: Provenance & { fetchedAt: string }
  resultId: string
  ownsResult: boolean
  url: string
  title: string
  length: number
  acquisitionIncomplete: boolean
  sections: Section[]
  links: Link[]
}

interface EvidencePage extends Provenance {
  fetchedAt: string
  ok: true
  ref: string
  url: string
  title: string
  content: string
  acquisitionIncomplete: boolean
  outputTruncated: boolean
  totalLength: number
  offset: number
  nextOffset?: number
  found?: boolean
  matchOffset?: number
  links?: { ref: string, title: string, url: string }[]
}

function target(raw: string) {
  if (raw.length > 4096 || !/^https?:\/\/[^\s\\]+$/i.test(raw))
    return
  return searchSourceUrl(raw)
}

function label(text: string, limit: number) {
  const end = isTextMaterialBoundary(text, limit) ? limit : limit - 1
  return Buffer.from(text.slice(0, end)).toString().replace(/[\s\p{Cc}]+/gu, ' ').trim()
}

function indexDocument({ content, contentType, handler }: WebDocument) {
  const headings: { title: string, start: number }[] = []
  const links: Link[] = []
  const markdown = contentType === 'text/markdown' && handler !== 'pdf'
  let fence = ''
  let candidates = 0
  const tokens = /^ {0,3}(#{1,6}(?=[ \t])|`{3,}|~{3,})([^\r\n]*)|`[^`\r\n]*`|(?<![!\\])\[([^[\]\\`\r\n]{1,120})\]\((https?:\/\/[^\s\\()<>`]{1,1024})\)/gim
  for (const match of content.matchAll(tokens)) {
    if (headings.length > MAX_SECTIONS && (!markdown || links.length >= 32 || candidates >= 64))
      break
    const [raw, marker, heading, title, href] = match
    const start = match.index
    if (fence) {
      if (marker?.startsWith(fence) && !heading!.trim())
        fence = ''
    }
    else if (marker?.startsWith('#')) {
      if (headings.length <= MAX_SECTIONS) {
        const name = label(heading!, 96).replace(/ +#+$/, '')
        if (name)
          headings.push({ title: name, start })
      }
    }
    else if (marker) {
      fence = marker
    }
    else if (markdown && href && links.length < 32 && candidates++ < 64) {
      const url = target(href)
      if (url && url.length <= 1024)
        links.push({ ref: `src:${randomUUID()}`, title: label(title!, 96), url, start, end: start + raw.length })
    }
  }
  const sections = headings.slice(0, MAX_SECTIONS).map((heading, index) => ({
    ...heading,
    section: index + 1,
    end: headings[index + 1]?.start ?? content.length,
  }))
  return { sections, links }
}

function outline(sections: Section[]) {
  return sections.length ? { outline: sections.map(({ section, title }) => ({ section, title })) } : {}
}

function findText(results: SessionToolResults, resultId: string, offset: number, end: number, find: string) {
  let tail = ''
  while (offset < end) {
    const page = results.readText(resultId, offset, Math.min(end - offset, TEXT_MATERIAL_READ_MAX_UNITS))
    const text = tail + page.text
    const index = text.indexOf(find)
    if (index >= 0) {
      const start = Math.max(0, index - CONTEXT)
      const base = offset - tail.length
      return { matchOffset: base + index, offset: base + (isTextMaterialBoundary(text, start) ? start : start + 1) }
    }
    if (page.range.end <= offset || page.range.end >= end)
      break
    const overlap = Math.max(0, text.length - find.length - CONTEXT)
    tail = text.slice(isTextMaterialBoundary(text, overlap) ? overlap : overlap - 1)
    offset = page.range.end
  }
}

export class WebEvidence {
  readonly #results?: SessionToolResults
  readonly #sources = new Map<string, Map<string, string>>()
  readonly #documents = new Map<string, Snapshot>()

  constructor(results?: SessionToolResults) {
    this.#results = results
  }

  writer() {
    const results = this.#results
    const writer = results?.writer()
    let searchId: string | undefined
    return {
      source: (url: string) => {
        const value = target(url)
        if (!value || !results || !writer?.isCurrent())
          return
        if (!searchId) {
          if (this.#sources.size >= 16) {
            const oldest = this.#sources.keys().next().value!
            this.#sources.delete(oldest)
            results.revoke(oldest)
          }
          searchId = writer.saveText(value)?.resultId
          if (!searchId)
            return
          this.#sources.set(searchId, new Map())
        }
        const sources = this.#sources.get(searchId)
        if (!sources || sources.size >= MAX_SEARCH_SOURCES || !results.has(searchId))
          return
        const ref = `src:${randomUUID()}`
        sources.set(ref, value)
        return ref
      },
      document: (document: WebDocument, existingResultId?: string, origin: Provenance = { acquisition: 'http' }) => {
        const url = target(document.url)
        const { content, acquisitionIncomplete } = document
        if (!results || !writer?.isCurrent() || !url || content.length > MAX_DOCUMENT_BYTES || Buffer.byteLength(content) > MAX_DOCUMENT_BYTES)
          return
        const resultId = existingResultId ?? writer.saveText(content)?.resultId
        if (!resultId)
          return
        if (existingResultId !== undefined) {
          try {
            const body = results.describe(resultId)
            if (body.kind !== 'text' || body.length !== content.length)
              return
          }
          catch { return }
        }
        const ref = `doc:${randomUUID()}`
        const index = indexDocument(document)
        const { acquisition, sourceRef } = origin
        const provenance = { acquisition, ...(sourceRef && { sourceRef }), fetchedAt: new Date().toISOString() }
        this.#documents.set(ref, { resultId, provenance, ownsResult: existingResultId === undefined, url, title: label(document.title, 256), length: content.length, acquisitionIncomplete, ...index })
        if (this.#documents.size > 32) {
          const [oldest, snapshot] = this.#documents.entries().next().value!
          this.#documents.delete(oldest)
          if (snapshot.ownsResult)
            results.revoke(snapshot.resultId)
        }
        return { ref, ...provenance, ...outline(index.sections) }
      },
    }
  }

  resolveSource(ref: string) {
    const results = this.#results
    if (!results || !ref.startsWith('src:'))
      return
    for (const [resultId, sources] of this.#sources) {
      const url = sources.get(ref)
      if (url && results.has(resultId))
        return url
    }
    for (const document of this.#documents.values()) {
      const link = document.links.find(link => link.ref === ref)
      if (link && results.has(document.resultId))
        return link.url
    }
  }

  read(ref: string, options: { find?: string, section?: number, offset?: number } = {}, pageBytes?: number): EvidencePage | undefined {
    const results = this.#results
    const document = this.#documents.get(ref)
    if (!results || !document || !results.has(document.resultId))
      return
    const { resultId, url, title, length, acquisitionIncomplete, sections } = document
    const { find, section } = options
    const part = section === undefined ? undefined : sections[section - 1]
    if (section !== undefined && !part)
      throw new WebError('WEB_SECTION_INVALID')
    if (find !== undefined && (!find.length || find.length > 256 || !find.isWellFormed()))
      throw new Error('Invalid web fetch parameters')
    const start = part?.start ?? 0
    const end = part?.end ?? length
    const offset = options.offset ?? start
    if (!Number.isSafeInteger(offset) || offset < start || offset > end)
      throw new WebError('WEB_OFFSET_INVALID')
    const base = {
      ok: true as const,
      ref,
      ...document.provenance,
      url,
      title,
      acquisitionIncomplete,
      totalLength: length,
    }
    try {
      const hit = find ? findText(results, resultId, offset, end, find) : undefined
      if (find && !hit)
        return { ...base, offset, found: false, content: '', outputTruncated: false }
      const from = hit ? hit.offset : offset
      const until = hit ? Math.min(end, hit.matchOffset + find!.length + CONTEXT) : Math.min(end, from + PAGE_UNITS)
      const text = from === until ? '' : results.readText(resultId, from, until - from).text
      const content = pageBytes !== undefined && Buffer.byteLength(text) > pageBytes ? readTextMaterialPage(text, { maxBytes: pageBytes }).text : text
      const next = hit ? hit.matchOffset + find!.length : from + content.length
      const outputTruncated = from + content.length < end || (!!hit && content.includes(find!, next - from))
      const links = document.links.filter(link => link.start >= from && link.end <= from + content.length)
        .slice(0, 4)
        .map(({ ref, title, url }) => ({ ref, title, url }))
      return {
        ...base,
        content,
        offset: from,
        ...(hit && { found: true, matchOffset: hit.matchOffset }),
        ...(links.length && { links }),
        outputTruncated,
        ...(outputTruncated && { nextOffset: next }),
      }
    }
    catch (error) {
      if (error instanceof Error && error.message.startsWith('TEXT_READ_OFFSET_'))
        throw new WebError('WEB_OFFSET_INVALID')
      if (!(error instanceof Error) || !error.message.startsWith('TOOL_RESULT_'))
        throw error
    }
  }
}
