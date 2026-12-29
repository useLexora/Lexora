import { describe, expect, it } from 'vitest'
import { extractHtml, extractWebResource } from '../webContent'

const url = 'https://example.org/spec'

function page(body: string, title = 'Specification') {
  return `<html><head><title>${title}</title></head><body><main>${body}</main></body></html>`
}

describe('html fragment offsets', () => {
  it('reads preformatted specifications without an explicit body tag, including their fragment offsets', () => {
    const html = '<html><head><title>Standard</title></head><pre>Introduction\n<span id="section-5.2">5.2. Geometry</span>\nThe bounds cover five degrees.</pre></html>'
    const result = extractHtml(html, url, ['#section-5.2'])
    expect(result.content).not.toContain('Standard')
    expect(result.anchorOffsets?.get('#section-5.2')).toBeGreaterThan(0)
    expect(result.content.slice(result.anchorOffsets!.get('#section-5.2'))).toMatch(/^5\.2\. Geometry/)
    expect(extractHtml(html, url).content).toContain('The bounds cover five degrees.')
    expect(extractHtml('<pre>First line\nSecond line</pre>', url).content).toContain('Second line')
  })

  it('keeps facts next to a longer article inside the main landmark without restoring site chrome', () => {
    const html = page(`<div role="navigation">Directory</div>
      <article><p>${'Architectural description of a historic property. '.repeat(30)}</p></article>
      <div class="sidebar"><div>Date of inscription: 1984</div><div>Modified: 2005</div></div>
      <div hidden>Cancelled: 2010</div>`)
    const { content } = extractHtml(html, url)
    expect(content).toContain('Date of inscription: 1984')
    expect(content).toContain('Modified: 2005')
    expect(content).not.toMatch(/Directory|Cancelled/)
  })

  it('locates RFC sections and heading links rather than earlier cross-references', () => {
    const html = page(`
      <nav><a href="#section-9.3.1">9.3.1. GET</a></nav>
      <p>🔎 Refer to <a href="#section-9.3.1">9.3.1. GET</a> or <a href="#name-get">GET</a>.</p>
      <section id="section-9.3.1"><h4 id="name-get"><a class="section-number selfRef" href="#section-9.3.1">9.3.1. </a><a class="section-name selfRef" href="#name-get">GET</a></h4>
      <p>The GET method requests transfer of a current selected representation.</p></section>
      <h4><a class="section-number selfRef" href="#section-9.3.2">9.3.2.</a> HEAD</h4>`)
    const plain = extractHtml(html, url)
    const result = extractHtml(html, url, ['#name-get', '#section-9.3.2', '#section-9.3.1'])
    expect(plain.anchorOffsets).toBeUndefined()
    expect(result.content).toBe(plain.content)
    const start = result.content.indexOf('#### [9.3.1.')
    expect(start).toBeGreaterThan(result.content.indexOf('GET'))
    expect(result.anchorOffsets).toEqual(new Map([
      ['#name-get', start],
      ['#section-9.3.2', result.content.indexOf('#### [9.3.2.')],
      ['#section-9.3.1', start],
    ]))
  })

  it('keeps notes from the target section and preserves row anchors after table formatting', () => {
    const html = page(`<article><h2>Background</h2><p>${'Introductory paragraph. '.repeat(25)}</p>
      <section id="post"><h3>Temporary redirect</h3><p>Read carefully.</p>
        <aside><p>Note: the client may change the method.</p></aside></section>
      <table><tr><th>Method</th></tr><tr id="row"><td>POST</td></tr></table></article>`)
    const result = extractHtml(html, url, ['#post', '#row'])
    expect(result.content.slice(result.anchorOffsets!.get('#post'))).toContain('Note: the client may change the method.')
    expect(result.content.slice(result.anchorOffsets!.get('#row'))).toMatch(/^\| POST \|/)
  })

  it('tracks WHATWG definitions, empty named anchors and encoded identifiers in UTF-16', async () => {
    const html = page(`
      <p>🧭 定义 𝟘 <code>example</code>. See <a href="#example">example</a>.</p>
      <p>Here <dfn id="example"><code>example</code></dfn> is a definition.</p>
      <a name="part:二"></a>
      <h3 id="state+1">状态机</h3><p>First <a name="legacy"></a>second 🐟.</p>`)
    const resource = { url, status: 200, bytes: new TextEncoder().encode(html), headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }) }
    const result = await extractWebResource(resource, new AbortController().signal, ['#example', '#part%3A%E4%BA%8C', '#state+1', '#legacy'])
    const heading = result.content.indexOf('### 状态机')
    expect(heading).toBeGreaterThan(0)
    expect(result.anchorOffsets).toEqual(new Map([
      ['#example', result.content.indexOf('`example` is a definition')],
      ['#part%3A%E4%BA%8C', heading],
      ['#state+1', heading],
      ['#legacy', result.content.indexOf('second 🐟')],
    ]))
  })

  it('falls back to cleaned main content when Readability deletes the requested heading', () => {
    const html = `<html><head><title>Document heading</title></head><body>
      <aside>Unrelated</aside><main><h1 id="heading">Document heading</h1>
      <script>privateCode()</script><form>form content</form><nav>Navigation</nav>
      <p><a href="javascript:alert(1)">unsafe</a> <a href="/index">safe</a></p>
      <p id="last">The last paragraph.</p></main></body></html>`
    const result = extractHtml(html, url, ['#heading', '#last'])
    expect(result.content).toBe('# Document heading\n\nunsafe [safe](https://example.org/index)\n\nThe last paragraph.')
    expect(result.anchorOffsets).toEqual(new Map([['#heading', 0], ['#last', result.content.indexOf('The last')]]))
  })

  it('preserves Markdown tables, escapes and code while locating inline definitions', () => {
    const html = page(`<p>🐚 Header with [brackets], _, * and |.</p>
      <table><tr><th>Label</th><th>Values</th></tr><tr><td>A | B</td><td>Use <dfn id="term">é🌠</dfn> here</td></tr></table>
      <pre><code>const <span id="variable">name</span> = '海';</code></pre>`)
    const result = extractHtml(html, url, ['#term', '#variable'])
    expect(result.content).toBe(extractHtml(html, url).content)
    expect(result.content).toContain('| Label | Values |\n| --- | --- |\n| A \\| B | Use é🌠 here |')
    expect(result.anchorOffsets).toEqual(new Map([['#term', result.content.indexOf('é🌠')], ['#variable', result.content.indexOf('name')]]))
  })

  it('does not infer offsets from duplicate IDs, deleted nodes, attributes or fabricated links', () => {
    const html = page(`
      <h2 id="dup">First</h2><h2 id="dup">Second</h2><nav><span id="removed">Removed</span></nav>
      <h2><a href="#missing">Missing</a></h2><h2><a class="selfRef" href="https://other.example/#missing">Missing</a></h2>
      <p data-anchor="0" data-lexora-anchor="1">missing #removed data-00000000-0000-0000-0000-0000000000000</p>
      <span hidden id="invisible">Secret</span><a id="empty"></a>`)
    const plain = extractHtml(html, url)
    for (const fragments of [['#missing', '#dup', '#removed', '#invisible'], ['#empty', '#readability-page-1', '#%ZZ', '#"], [id]']]) {
      const result = extractHtml(html, url, fragments)
      expect(result.content).toBe(plain.content)
      expect(result.anchorOffsets).toBeUndefined()
    }
  })

  it('keeps leading section content and inline named destinations before later headings', () => {
    const html = page('<section id="part">Introduction<h3>Transition <a name="phase"></a>state</h3><p>Details.</p></section>')
    const result = extractHtml(html, url, ['#part', '#phase'])
    expect(result.content).toContain('Introduction')
    expect(result.anchorOffsets).toEqual(new Map([['#part', result.content.indexOf('Introduction')], ['#phase', result.content.indexOf('state')]]))
  })

  it('never restores hidden content through the original-page fallback', () => {
    const html = page(`<section id="intro"><h1>Specification</h1><p>Visible text.</p></section>
      <p style="color:red; display: none !important" id="hidden">Hidden evidence.</p>
      <p aria-hidden="true" id="secret">Hidden evidence.</p>`)
    const result = extractHtml(html, url, ['#intro', '#hidden', '#secret'])
    expect(result.content).toBe('# Specification\n\nVisible text.')
    expect(result.anchorOffsets).toEqual(new Map([['#intro', 0]]))
  })

  it('keeps original hash aliases, deduplicates requests and does not index unrequested IDs', () => {
    const html = page('<p>Repeated</p><p id="A">Repeated</p><p id="other">Other</p>')
    const result = extractHtml(html, url, ['#A', '#%41', '#A', '#a', '#other'])
    const start = result.content.lastIndexOf('Repeated')
    expect(start).toBeGreaterThan(0)
    expect(result.anchorOffsets).toEqual(new Map([['#A', start], ['#%41', start]]))
  })
})

describe('html failure classification', () => {
  it.each([
    ['404', '<h1>Sorry</h1><p>We could not find that page.</p><script>redraw()</script>'],
    ['National Ocean Service: Page Not Found: 404 Page', '<p>Choose another page from our website.</p>'],
    ['404 - Page Not Found', '<p>Go back.</p>'],
    ['404 Not Found', '<p>The requested URL was not found on this server.</p>'],
  ])('rejects a soft 404 for %s', (title, body) => {
    expect(() => extractHtml(page(body, title), url)).toThrow('WEB_PAGE_NOT_FOUND')
  })

  it.each([
    ['Client Challenge', '<p>Checking your browser before accessing this service.</p><script>check()</script>'],
    ['Just a moment...', '<p>Enable JavaScript.</p>'],
    ['News', '<h1>Client Challenge</h1><script>check()</script>'],
    ['Verification', '<form id="challenge-form">Enter the captcha.</form>'],
  ])('rejects challenge pages before attempting rendering for %s', (title, body) => {
    expect(() => extractHtml(page(body, title), url)).toThrow('WEB_CHALLENGE')
  })

  it.each([
    '<h1>Monthly Report</h1><p>Use the form below to select a year and month to view a monthly global climate report from the current year or to retrieve an archived report from a previous year.</p><form><select><option>January</option></select></form><script>load()</script>',
    '<div id="root"></div><script src="app.js"></script>',
    '<p>Loading...</p><script>load()</script>',
    '<h2>Loading…</h2><script>load()</script>',
    '<form><select name="month"></select></form>',
  ])('requests optional rendering for a script or selection shell: %s', (body) => {
    expect(() => extractHtml(page(body), url)).toThrow('WEB_RENDER_REQUIRED')
  })

  it.each([
    ['HTTP 404 Not Found - HTTP | MDN', '<h1>404 Not Found</h1><p>HTTP status 404 indicates that the server cannot find the resource.</p>'],
    ['Understanding 404 Page Not Found', '<p>A template can say: We could not find that page.</p>'],
    ['Client Challenge API', '<h2>Client Challenge</h2><p>Use a captcha to verify you are human.</p><script>highlight()</script>'],
    ['Quick reference', '<p>GET is safe.</p><script src="metrics.js"></script>'],
    ['Report', '<p>Use the form below to select a month.</p><form><select></select></form><p>Ocean temperatures rose 0.5°C.</p><script>metrics()</script>'],
  ])('accepts genuine content for %s', (title, body) => {
    expect(extractHtml(page(body, title), url).content).not.toBe('')
  })

  it('keeps login and empty-page handling distinct from dynamic shells', () => {
    expect(() => extractHtml(page('<form><input type="password"></form><script>login()</script>'), url)).toThrow('WEB_ACCESS_DENIED')
    expect(() => extractHtml(page(''), url)).toThrow('WEB_EMPTY_CONTENT')
  })
})
