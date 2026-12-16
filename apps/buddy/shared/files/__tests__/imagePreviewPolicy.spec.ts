import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it.each(['index.html', 'image-preview.html'])('%s lets image actions read only approved preview hosts', (page) => {
  const html = readFileSync(new URL(`../../../${page}`, import.meta.url), 'utf8')
  const sources = /connect-src ([^;]+);/.exec(html)?.[1]?.split(/\s+/)
  expect(sources?.sort()).toEqual((page === 'image-preview.html'
    ? ['\'self\'']
    : [
        '\'self\'',
        'lexora-attachment://preview',
        'lexora-attachment://local-preview',
        'lexora-artifact://preview',
        'lexora-attachment://opened-image',
        'lexora-artifact://media',
      ]).sort())
  if (page === 'image-preview.html')
    expect(/img-src ([^;]+);/.exec(html)?.[1]).toBe('\'self\' data: lexora-attachment://opened-image')
})
