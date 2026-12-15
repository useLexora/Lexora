import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it.each(['index.html', 'image-preview.html'])('%s lets image actions read only approved preview hosts', (page) => {
  const html = readFileSync(new URL(`../../../${page}`, import.meta.url), 'utf8')
  const sources = /connect-src ([^;]+);/.exec(html)?.[1]?.split(/\s+/)
  expect(sources?.sort()).toEqual([
    '\'self\'',
    'lexora-attachment://preview',
    'lexora-attachment://local-preview',
    'lexora-artifact://preview',
    'lexora-artifact://inline-image',
    'lexora-artifact://media',
    'lexora-file://media',
    'lexora-file://task-media',
  ].sort())
})
