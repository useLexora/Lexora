import type { WebDocument } from '../webContent'
import { Buffer } from 'node:buffer'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { SessionToolResults } from '../../toolResults/SessionToolResults'
import { WebEvidence } from '../WebEvidence'

const url = 'https://example.org/article'

function document(content: string, options: Partial<WebDocument> = {}): WebDocument {
  return { url, title: '文章', content, contentType: 'text/markdown', acquisitionIncomplete: false, warnings: [], handler: 'html', ...options }
}

function fixture() {
  const lifetime = new AbortController()
  const run = new AbortController()
  const owner = { branchId: 'main', actorId: 'actor' as string | null, runId: 'run', signal: run.signal }
  const results = new SessionToolResults({ signal: lifetime.signal, getOwner: () => owner })
  onTestFinished(() => lifetime.abort())
  return { lifetime, run, owner, results, evidence: new WebEvidence(results) }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('web evidence', () => {
  it('scopes both kinds of references to one session, branch and actor and rejects late writes', () => {
    const { owner, results, evidence, lifetime } = fixture()
    const writer = evidence.writer()
    const source = writer.source(url)!
    const page = document('正文')
    const { resultId } = results.saveText(page.content)!
    const { ref } = writer.document(page, resultId)!
    expect(ref).toMatch(/^doc:/)
    expect(source).toMatch(/^src:/)
    expect(evidence.read(source)).toBeUndefined()
    expect(evidence.resolveSource(ref)).toBeUndefined()
    expect(evidence.read(resultId.replace('result:', 'doc:'))).toBeUndefined()
    expect(fixture().evidence.read(ref)).toBeUndefined()
    owner.runId = 'later'
    expect(evidence.read(ref)?.content).toBe('正文')
    expect(evidence.resolveSource(source)).toBe(url)
    expect(writer.source(url)).toBeUndefined()
    expect(writer.document(page)).toBeUndefined()
    expect(writer.document(page, resultId)).toBeUndefined()
    owner.actorId = 'peer'
    expect(evidence.read(ref)).toBeUndefined()
    expect(evidence.resolveSource(source)).toBeUndefined()
    expect(evidence.writer().document(page, resultId)).toBeUndefined()
    owner.actorId = 'actor'
    owner.branchId = 'fork'
    expect(evidence.read(ref)).toBeUndefined()
    expect(evidence.read(ref, { section: 99 })).toBeUndefined()
    expect(evidence.read(ref, { offset: 99 })).toBeUndefined()
    expect(evidence.resolveSource(source)).toBeUndefined()
    expect(evidence.writer().document(page, resultId)).toBeUndefined()
    owner.branchId = 'main'
    expect(evidence.read(ref)?.content).toBe('正文')
    lifetime.abort()
    expect(evidence.read(ref)).toBeUndefined()
    expect(evidence.resolveSource(source)).toBeUndefined()
  })

  it('keeps anonymous owners run-local and rejects cancelled or missing writers', () => {
    const { run, owner, evidence } = fixture()
    owner.actorId = null
    const writer = evidence.writer()
    const source = writer.source(url)!
    const { ref } = writer.document(document('private'))!
    owner.runId = 'next'
    expect(evidence.read(ref)).toBeUndefined()
    expect(evidence.resolveSource(source)).toBeUndefined()
    owner.runId = 'run'
    run.abort()
    expect(evidence.read(ref)).toBeUndefined()
    owner.signal = new AbortController().signal
    expect(writer.source(url)).toBeUndefined()
    expect(writer.document(document('late'))).toBeUndefined()
    owner.branchId = ''
    const unowned = evidence.writer()
    owner.branchId = 'main'
    expect(unowned.source(url)).toBeUndefined()
    expect(new WebEvidence().writer().document(document('optional'))).toBeUndefined()
  })

  it('does not extend source or document lifetime, including links derived near expiry', () => {
    vi.useFakeTimers()
    const { results, evidence } = fixture()
    const page = document('[原文](https://example.org/detail)')
    const { resultId } = results.saveText(page.content)!
    const source = evidence.writer().source(url)!
    vi.advanceTimersByTime(29 * 60 * 1000)
    const { ref } = evidence.writer().document(page, resultId)!
    const link = evidence.read(ref)!.links![0]!
    expect(evidence.resolveSource(link.ref)).toBe(link.url)
    vi.advanceTimersByTime(60 * 1000)
    expect(evidence.read(ref)).toBeUndefined()
    expect(evidence.resolveSource(link.ref)).toBeUndefined()
    expect(evidence.resolveSource(source)).toBeUndefined()
    expect(evidence.writer().document(page, resultId)).toBeUndefined()
  })

  it('shares one result slot per search and reuses an existing body even in a full results pool', () => {
    const { results, evidence } = fixture()
    const page = document('正文')
    const { resultId } = results.saveText(page.content)!
    for (let i = 0; i < 254; i++)
      results.saveText('other data')
    const writer = evidence.writer()
    const refs = Array.from({ length: 64 }, (_, index) => writer.source(`${url}/${index}`))
    expect(refs.filter(Boolean)).toHaveLength(48)
    expect(evidence.resolveSource(refs[47]!)).toBe(`${url}/47`)
    const { ref } = writer.document(page, resultId)!
    expect(evidence.read(ref)?.content).toBe(page.content)
    results.revoke(resultId)
    expect(evidence.read(ref)).toBeUndefined()
    expect(writer.document(page, resultId)).toBeUndefined()
  })

  it('finds a literal spanning JSON-limited Chinese pages without splitting a surrogate at the context boundary', () => {
    const { results, evidence } = fixture()
    const prefix = `${'中'.repeat(10536)}😀${'段'.repeat(383)}`
    const literal = '记💡[.*]('
    const text = `${prefix}${literal}${'下一段'.repeat(5000)}${literal}结束`
    const { resultId } = results.saveText(text)!
    expect(results.readText(resultId).text.endsWith('记')).toBe(true)
    const { ref } = evidence.writer().document(document(text, { acquisitionIncomplete: true }), resultId)!
    const page = evidence.read(ref, { find: literal })!
    expect(page).toMatchObject({ ok: true, found: true, matchOffset: prefix.length, acquisitionIncomplete: true })
    expect(page.content).toContain(`段${literal}下一段`)
    expect(page.content.isWellFormed()).toBe(true)
    expect(page.content).toBe(text.slice(page.offset, page.offset + page.content.length))
    expect(page.content.length).toBeLessThan(1024)
    const second = evidence.read(ref, { find: literal, offset: page.nextOffset })!
    expect(second.matchOffset).toBe(text.lastIndexOf(literal))
    expect(second.outputTruncated).toBe(false)
    expect(second.nextOffset).toBeUndefined()
    expect(evidence.read(ref, { find: '^.*$' })).toMatchObject({ ok: true, found: false, content: '', outputTruncated: false })
    expect(() => evidence.read(ref, { find: '' })).toThrow('Invalid web fetch parameters')
    expect(() => evidence.read(ref, { find: '\uD83D' })).toThrow('Invalid web fetch parameters')
  })

  it('reads bounded absolute UTF-16 ranges and excludes fenced headings and adjacent sections', () => {
    const { evidence } = fixture()
    const intro = '# 首页\r\n~~~md\n## 不是真标题\n~~~\n'
    const part = `## 细节 ###\n${'文'.repeat(3061)}😀${'字'.repeat(4000)}末尾\n`
    const last = '## 附录\n内容'
    const { ref, outline } = evidence.writer().document(document(intro + part + last))!
    expect(outline?.map(item => item.title)).toEqual(['首页', '细节', '附录'])
    const first = evidence.read(ref, { section: 2 })!
    expect(first).toMatchObject({ offset: intro.length, outputTruncated: true, acquisitionIncomplete: false })
    expect(first).not.toHaveProperty('outline')
    expect(evidence.read(ref, { offset: 0 })).not.toHaveProperty('outline')
    expect(evidence.read(ref, { find: '细节' })).not.toHaveProperty('outline')
    expect(evidence.read(ref, { find: 'missing' })).not.toHaveProperty('outline')
    let combined = first.content
    let next = first.nextOffset
    while (next !== undefined) {
      const more = evidence.read(ref, { section: 2, offset: next })!
      expect(more.offset).toBe(intro.length + combined.length)
      expect(more.content.isWellFormed()).toBe(true)
      expect(more.content.length).toBeGreaterThan(0)
      combined += more.content
      next = more.nextOffset
    }
    expect(combined).toBe(part)
    expect(evidence.read(ref, { section: 2, find: '附录' })?.found).toBe(false)
    expect(() => evidence.read(ref, { section: 2, offset: 0 })).toThrow('WEB_OFFSET_INVALID')
    expect(() => evidence.read(ref, { section: 4 })).toThrow('WEB_SECTION_INVALID')
    const split = intro.length + part.indexOf('😀') + 1
    expect(() => evidence.read(ref, { offset: split })).toThrow('WEB_OFFSET_INVALID')
    expect(() => evidence.read(ref, { find: '末尾', offset: split })).toThrow('WEB_OFFSET_INVALID')
    expect(() => evidence.read(ref, { offset: -1 })).toThrow('WEB_OFFSET_INVALID')
    const empty = evidence.writer().document(document(''))!
    expect(evidence.read(empty.ref)).toMatchObject({ content: '', outputTruncated: false })
    expect(evidence.read(empty.ref, { find: 'x' })?.found).toBe(false)
  })

  it('issues follow references only for visible public markdown links and invalidates them with their body', () => {
    const { owner, results, evidence } = fixture()
    const writer = evidence.writer()
    const invalid = ['file:///tmp/local', 'javascript:alert', 'http://127.0.0.1/', 'https://a:b@example.org/', '/relative']
    for (const value of invalid)
      expect(writer.source(value)).toBeUndefined()
    const detail = 'https://example.org/detail?lang=zh#%E7%BB%86%E8%8A%82'
    const searchRef = writer.source('https://example.org/detail?lang=zh#细节')!
    expect(evidence.resolveSource(searchRef)).toBe(detail)
    const text = [
      '# 开头',
      ...invalid.map(value => `[not allowed](${value})`),
      '![image](https://example.org/picture)',
      '`[code](https://example.org/inline)`',
      '```md\n[code](https://example.org/code)\n```',
      `[详情](${detail})`,
      '## 后文\n[其他](https://example.org/later)',
    ].join('\n')
    const { resultId } = results.saveText(text)!
    const { ref } = writer.document(document(text), resultId)!
    const links = evidence.read(ref, { section: 1 })!.links!
    expect(links).toEqual([{ ref: expect.stringMatching(/^src:/), title: '详情', url: detail }])
    const source = links[0]!.ref
    expect(evidence.resolveSource(source)).toBe(links[0]!.url)
    owner.branchId = 'fork'
    expect(evidence.resolveSource(source)).toBeUndefined()
    owner.branchId = 'main'
    results.revoke(resultId)
    expect(evidence.resolveSource(source)).toBeUndefined()
  })

  it('caps metadata, links, returned text, document size and retained references', () => {
    const { results, evidence } = fixture()
    const writer = evidence.writer()
    const content = Array.from({ length: 40 }, (_, index) => `# ${index}${'标题'.repeat(200)}\n[链接](https://example.org/${index})\n`).join('')
    const { resultId } = results.saveText(content)!
    const receipt = writer.document(document(content, { title: '😀'.repeat(5000) }), resultId)!
    const page = evidence.read(receipt.ref)!
    expect(page.title.length).toBeLessThanOrEqual(256)
    expect(receipt.outline).toHaveLength(16)
    expect(receipt.outline!.every(item => item.title.length <= 96)).toBe(true)
    expect(page).not.toHaveProperty('outline')
    expect(page.links).toHaveLength(4)
    expect(page.outputTruncated).toBe(true)
    expect(page.nextOffset).toBe(page.content.length)
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(32 * 1024)
    expect(evidence.read(receipt.ref, { section: 16 })!.content).not.toContain('# 16')
    expect(writer.document(document('字'.repeat(1_500_000)))).toBeUndefined()
    for (let i = 0; i < 32; i++)
      writer.document(document(`新文档 ${i}`))
    expect(evidence.read(receipt.ref)).toBeUndefined()
    expect(results.has(resultId)).toBe(true)
  })
})
