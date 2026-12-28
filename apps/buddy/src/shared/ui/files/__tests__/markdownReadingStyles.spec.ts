import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const readingStyles = readFileSync(new URL('../markdownReading.scss', import.meta.url), 'utf8')
const viewerSource = readFileSync(new URL('../../markdown/ChatMarkdownBody.vue', import.meta.url), 'utf8')

describe('markdown italic styles', () => {
  it('allows synthetic italic inside emphasis in both reading renderers', () => {
    expect(readingStyles).toContain('em {\n      font-synthesis: style;')
    expect(viewerSource).toContain(':deep(em) {\n  font-synthesis: style;')
  })
})
