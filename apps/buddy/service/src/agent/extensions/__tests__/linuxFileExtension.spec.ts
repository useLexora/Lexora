import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { LinuxTextPageReader } from '../../../spaces/linuxTextPage'
import { createLinuxFileExtension, linuxToolOutputBytes } from '../linuxFileExtension'

interface ReadCursor { offset: number, cursor: number }

const contextWindow = 6144
const budget = linuxToolOutputBytes(contextWindow)

async function fixture(initial: string) {
  const files = new Map([['note', initial]])
  const pages = new LinuxTextPageReader()
  const entries = Array.from({ length: 120 }, (_, index) => ({ name: `文件-${index}`, path: `文件-${index}`, kind: 'file' as const, unavailable: false }))
  const extension = createLinuxFileExtension({
    async list(_path, cursor) {
      const start = entries.findIndex(entry => entry.name === cursor) + 1
      return { entries: entries.slice(start), nextCursor: null }
    },
    async textPage(path, options, maxBytes, signal) {
      const bytes = Buffer.from(files.get(path)!)
      return pages.read({ path, identity: 'note', size: bytes.length, read: async (start, length) => bytes.subarray(start, start + length) }, options, maxBytes, signal)
    },
    async grep(path, query) { return { entries: [`${path}:1:${query.pattern}`, 'x'.repeat(3000)], truncated: false } },
    async find(path, query) { return { entries: [`${path}/${query.pattern}`], truncated: true } },
    async edit(path, change) { files.set(path, change(files.get(path)!)) },
    async write(path, text) { files.set(path, text) },
  })
  const tools = new Map<string, ToolDefinition['execute']>()
  const registerTool: ExtensionAPI['registerTool'] = (tool) => {
    tools.set(tool.name, tool.execute as ToolDefinition['execute'])
  }
  await extension.factory({ registerTool } as ExtensionAPI)
  const context = { cwd: 'C:\\host', model: { contextWindow } } as ExtensionToolContext
  async function run(tool: string, input: object, signal?: AbortSignal) {
    const result = await tools.get(tool)!('tool-call', input, signal, undefined, context)
    const block = result.content[0]!
    if (block.type !== 'text')
      throw new Error('Expected text')
    return { text: block.text, details: result.details }
  }
  return { files, entries, run }
}

describe('file tools on Linux', () => {
  it('continues long lines without losing UTF-16 pairs, CRLF separators or following lines', async () => {
    const source = `header\r\n${'a'.repeat(budget - 257)}😀${'长行'.repeat(900)}\r\nnext\nlast`
    const { run } = await fixture(source)
    let full = ''
    let next: ReadCursor | null = { offset: 1, cursor: 0 }
    while (next) {
      const result = await run('read', { path: 'note', ...next, limit: 1 })
      const { textMaterial: page } = result.details as { textMaterial: { range: { start: number, end: number }, next: ReadCursor | null } }
      const body = result.text.slice(0, result.text.lastIndexOf('\n\n[read '))
      expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(budget)
      expect(body).not.toContain('�')
      expect(body.length).toBeGreaterThan(0)
      expect(page.range).toEqual({ start: full.length, end: full.length + body.length, unit: 'utf16' })
      full += body
      next = page.next
    }
    expect(full).toBe(source)
    await expect(run('read', { path: 'note', offset: 2, cursor: budget - 256 })).rejects.toThrow('READ_CURSOR_INSIDE_SURROGATE_PAIR')
    await expect(run('read', { path: 'note', cursor: 10 })).rejects.toThrow('READ_CURSOR_OUT_OF_RANGE')
  })

  it('returns a usable next cursor when the byte limit lands midway through a later line', async () => {
    const source = `first\n${'文'.repeat(1000)}\nlast`
    const { run } = await fixture(source)
    const first = await run('read', { path: 'note', limit: 3 })
    const { textMaterial } = first.details as { textMaterial: { next: { offset: number, cursor: number } } }
    expect(textMaterial.next.offset).toBe(2)
    expect(textMaterial.next.cursor).toBeGreaterThan(0)
    const second = await run('read', { path: 'note', ...textMaterial.next, limit: 3 })
    expect(first.text.split('\n\n[read ')[0]! + second.text.split('\n\n[read ')[0]).toBe(source)
    expect(second.details).toMatchObject({ textMaterial: { complete: true, next: null } })
  })

  it('keeps directory pages complete and marks byte and search result limits separately from empty results', async () => {
    const { run, entries } = await fixture('')
    const names: string[] = []
    let cursor: string | undefined
    do {
      const page = await run('ls', { cursor })
      expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(budget)
      const result = JSON.parse(page.text)
      names.push(...result.entries.map((entry: { name: string }) => entry.name))
      cursor = result.nextCursor
    } while (cursor)
    expect(names).toEqual(entries.map(entry => entry.name))
    const grep = await run('grep', { path: 'nested', pattern: 'needle', literal: true })
    expect(grep.text).toContain('nested:1:needle')
    expect(grep.details).toMatchObject({ truncated: true })
    expect(Buffer.byteLength(grep.text)).toBeLessThanOrEqual(budget)
    expect((await run('find', { path: '/extra', pattern: '*.ts' })).text).toContain('/extra/*.ts\n[Search results truncated')
  })

  it('applies disjoint replacements against one snapshot and preserves BOM, mixed line endings and untouched bytes', async () => {
    const original = '\uFEFFone\r\ntwo\r\nthree\nfour\n'
    const { run, files } = await fixture(original)
    const edits = [{ oldText: 'three', newText: 'THREE' }, { oldText: 'one\ntwo', newText: 'ONE\nTWO' }]
    const result = await run('edit', { path: 'note', edits })
    expect(files.get('note')).toBe('\uFEFFONE\r\nTWO\r\nTHREE\nfour\n')
    expect(result.details).toMatchObject({ patch: expect.stringContaining('+++ note') })
    await run('write', { path: '/extra/linux file', content: 'updated' })
    expect(files.get('/extra/linux file')).toBe('updated')
    await expect(run('write', { path: 'note', content: 'cancelled' }, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    expect(files.get('note')).not.toBe('cancelled')
  })

  it('fails without changing the file for ambiguous, missing and overlapping edit targets', async () => {
    const { run, files } = await fixture('alpha beta alpha')
    for (const values of [['alpha'], ['missing'], ['beta', 'beta alpha'], ['']]) {
      await expect(run('edit', { path: 'note', edits: values.map(oldText => ({ oldText, newText: 'replacement' })) })).rejects.toThrow()
      expect(files.get('note')).toBe('alpha beta alpha')
    }
  })
})
