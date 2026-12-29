import { describe, expect, it } from 'vitest'
import { extractHtml } from '../webContent'

function read(body: string, title = 'Example') {
  return extractHtml(`<html><head><title>${title}</title></head><body><main>${body}</main></body></html>`, 'https://example.org/')
}

const script = '<script src="/app.js"></script>'

describe('scripted html shells', () => {
  it.each([
    '<p>加载中…</p>',
    '<div>正在加载，请稍候...</div>',
    '<p>Loading results...</p>',
    '<h1>Search</h1><p><strong>Loading search results…</strong></p>',
    '<div>{{pageTransitionStateText}}</div>',
    '<p>{{ page_title }} {{ status.text }}</p>',
    '<h1>Dashboard</h1><div id="root"></div>',
    '<div>...</div>',
  ])('requires rendering when the only content is %s', (body) => {
    expect(() => read(body + script)).toThrow('WEB_RENDER_REQUIRED')
  })

  it.each([
    ['<p>OK</p>', 'OK'],
    ['<p>Loading results in batches saves memory.</p>', 'saves memory'],
    ['<p>加载中…</p><p>当前温度：5°C。</p>', '5°C'],
    ['<div>{{pageTransitionStateText}}</div><p>42 results</p>', '42 results'],
    ['<p>Result: {{ value }}</p>', 'Result:'],
    ['<p><code>{{pageTransitionStateText}}</code></p>', '{{pageTransitionStateText}}'],
    ['<pre>{{pageTransitionStateText}}</pre>', '{{pageTransitionStateText}}'],
    ['<pre>Loading results...</pre>', 'Loading results...'],
    ['<p>Ready.</p><div id="root"></div>', 'Ready.'],
  ])('preserves short articles and code examples: %s', (body, expected) => {
    expect(read(body + script).content).toContain(expected)
  })

  it('does not infer a dynamic shell from a static template snippet', () => {
    expect(read('<p>{{pageTransitionStateText}}</p>').content).toBe('{{pageTransitionStateText}}')
  })
})

describe('html error pages served with HTTP success', () => {
  it.each(['<p>Go back home.</p>', '<a href="/">Go back home.</a>'])('rejects a 404 title and heading with only a recovery prompt: %s', (recovery) => {
    expect(() => read(`<h1>404 Not Found</h1>${recovery}`, '404 Not Found')).toThrow('WEB_PAGE_NOT_FOUND')
  })

  it('keeps an HTTP status reference with the same title and heading', () => {
    const result = read('<h1>404 Not Found</h1><p>The HTTP status code means the requested resource was not found.</p>', '404 Not Found')
    expect(result.content).toContain('HTTP status code')
  })

  it.each([
    ['Access Denied', '<h1>Access Denied</h1><p>Request blocked.</p>'],
    ['Example', '<h1>Access Denied</h1><p>You do not have permission to access this resource.</p>'],
  ])('reports %s as refusal, not human verification', (title, body) => {
    expect(() => read(body + script, title)).toThrow('WEB_ACCESS_DENIED')
  })

  it('preserves troubleshooting documentation that mentions an access refusal', () => {
    expect(read('<h1>Access Denied</h1><p>Inspect the HTTP 403 response headers.</p>', 'Troubleshooting').content).toContain('HTTP 403')
  })
})
