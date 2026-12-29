// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { findChatSearchRanges } from '../useChatSearchHighlight'

function matches(html: string, query: string) {
  const body = document.createElement('div')
  body.innerHTML = html
  return findChatSearchRanges(body, query).map(range => range.toString())
}

describe('chat search ranges', () => {
  it('locates literal text across inline tokens without changing UTF-16 offsets', () => {
    expect(matches('<p>İ🔎 [A<strong>+</strong>b] 和 [a+b]</p>', '[a+b]')).toEqual(['[A+b]', '[a+b]'])
    expect(matches('<pre><span>读取</span><span>文件</span></pre>', '读取文件')).toEqual(['读取文件'])
  })

  it('excludes controls, line numbers and hidden text without joining separate blocks', () => {
    const html = '<p>读</p><p>取</p><button>读取</button><span class="line-number">读取</span><span hidden>读取</span>'
    expect(matches(html, '读取')).toEqual([])
    expect(matches('<p>读<button>复制</button>取</p>', '读取')).toEqual([])
    expect(matches('<p>读<br><span>取</span></p>', '读取')).toEqual([])
    expect(matches('<p>读取</p>', ' ')).toEqual([])
  })

  it('bounds highlight allocations for a frequent term in a long message', () => {
    expect(matches('a'.repeat(100_000), 'A')).toHaveLength(200)
    expect(matches('<p>a</p>'.repeat(240), 'A')).toHaveLength(200)
    const body = document.createElement('div')
    body.textContent = 'a'.repeat(100_000)
    const last = findChatSearchRanges(body, 'A', 99_800)
    expect(last).toHaveLength(200)
    expect(last.at(-1)?.startOffset).toBe(99_999)
  })
})
