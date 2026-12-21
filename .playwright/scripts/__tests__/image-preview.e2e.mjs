import { Buffer } from 'node:buffer'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { silentWave, withArtifactPreview } from '../fixtures/artifact-preview.mjs'
import { detach, members } from '../fixtures/context-content-windows.mjs'
import { expect, test } from '../fixtures/electron.mjs'

const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAFAAAAAwCAIAAAAJh2qgAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAVklEQVR4nO3PgQnAIADAMAVv9GTPkn2xQZdc0M579viT9XXA2wzXGa4zXGe4znCd4TrDdYbrDNcZrjNcZ7jOcJ3hOsN1husM1xmuM1xnuM5wneE6w3UP69UC2Ffb+dkAAAAASUVORK5CYII=', 'base64')
const recovered = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAHgAAABICAIAAACyfKYoAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAvElEQVR4nO3QQQ3AIADAQEjwN1eIQ9VUrDx2p6DpfPYZfG/dDvgLoyNGR4yOGB0xOmJ0xOiI0RGjI0ZHjI4YHTE6YnTE6IjREaMjRkeMjhgdMTpidMToiNERoyNGR4yOGB0xOmJ0xOiI0RGjI0ZHjI4YHTE6YnTE6IjREaMjRkeMjhgdMTpidMToiNERoyNGR4yOGB0xOmJ0xOiI0RGjI0ZHjI4YHTE6YnTE6IjREaMjRkeMjhgdMTpidOQFvTICvdnwlzoAAAAASUVORK5CYII=', 'base64')

async function clipboardImageSize(app) {
  return app.evaluate(async ({ clipboard }) => {
    const item = (await clipboard.read()).find(item => item.types.includes('image/png'))
    if (!item)
      throw new Error('Expected an image on the clipboard')
    const view = new DataView(await (await item.getType('image/png')).arrayBuffer())
    return [view.getUint32(16), view.getUint32(20)]
  })
}

async function inspect(app, url) {
  return app.evaluate(async ({ net }, url) => {
    const response = await net.fetch(url)
    return {
      status: response.status,
      type: response.headers.get('content-type'),
      csp: response.headers.get('content-security-policy'),
      bytes: [...new Uint8Array(await response.arrayBuffer())],
    }
  }, url)
}

test('skill image resources decode through their scoped URL and deny reads after source removal', async ({ buddy }) => {
  const instance = await buddy.createInstance('skill-image-stream')
  const source = path.join(instance.home, 'buddy', 'agent', 'skills', 'image-guide')
  await fs.mkdir(source, { recursive: true })
  await fs.writeFile(path.join(source, 'SKILL.md'), '---\nname: image-guide\ndescription: Image resource preview fixture\n---\n\nImage resource preview.\n')
  await fs.writeFile(path.join(source, 'preview.png'), original)
  const { app, page, diagnostics } = await instance.launch()
  await page.locator('.desktop-app-sidebar').getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('link', { name: 'Skills', exact: true }).click()
  const row = page.locator('[data-skill-name="image-guide"]')
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: /image-guide/ }).click()
  await page.locator('.skill-detail__tabs').getByText('文件', { exact: true }).click()
  await page.locator('.skill-files [data-path="preview.png"]').click()
  const image = page.locator('.skill-files__image img')
  await expect.poll(() => image.evaluate(element => element.naturalWidth)).toBe(80)
  const url = await image.getAttribute('src')
  expect(url).toMatch(/^lexora-file:\/\/skill-preview\//)
  expect(await inspect(app, url)).toMatchObject({ status: 200, type: 'image/png', bytes: [...original] })
  await image.click()
  const viewer = page.locator('.buddy-image-viewer:visible')
  const copy = viewer.getByRole('button', { name: '复制图片', exact: true })
  await expect(copy).toBeEnabled()
  await copy.click()
  await expect(viewer.locator('[role=status]')).toHaveText('图片已复制')
  const opened = await viewer.locator('.viewer-canvas img').getAttribute('src')
  await fs.rm(source, { recursive: true })
  expect(await inspect(app, url)).toMatchObject({ status: 404, bytes: [] })
  await expect(viewer).toBeHidden()
  await expect.poll(async () => (await inspect(app, opened)).status).toBe(404)
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('images use scoped streams in both views and recover from decode failure without Base64 IPC', async ({ buddy }) => {
  await withArtifactPreview(buddy, {
    label: 'image-streams',
    async prepare(directory) {
      await fs.writeFile(path.join(directory, 'sample 图片.png'), original)
      await fs.writeFile(path.join(directory, 'broken.png'), Buffer.from([137, 80, 78, 71, 0]))
      return ['sample 图片.png', 'broken.png']
    },
  }, async ({ app, page, directory, output }) => {
    const card = output('sample 图片.png')
    await expect.poll(() => card.locator('img').evaluate(image => image.naturalWidth)).toBe(80)
    await card.hover()
    await card.locator('.buddy-artifact-collection__open').click()
    const artifactImage = page.locator('.desktop-artifact-context-surface:visible .desktop-artifact-context-surface__preview-trigger img')
    await expect.poll(() => artifactImage.evaluate(image => image.naturalWidth)).toBe(80)
    const artifactUrl = await artifactImage.getAttribute('src')
    expect(artifactUrl).toMatch(/^lexora-artifact:\/\/preview\//)
    const artifactResponse = await inspect(app, artifactUrl)
    expect(artifactResponse).toMatchObject({ status: 200, type: 'image/png', bytes: [...original] })
    expect(artifactResponse.csp).toContain('default-src \'none\'')

    await card.hover()
    await card.locator('.buddy-artifact-collection__more').click()
    await page.locator('.n-dropdown-menu:visible').getByText('在文件中定位', { exact: true }).click()
    await expect(page.locator('.n-dropdown-menu:visible')).toHaveCount(0)
    const surface = page.locator('.file-preview:visible')
    const image = surface.locator('img')
    await expect.poll(() => image.evaluate(element => element.naturalWidth)).toBe(80)
    const fileUrl = await image.getAttribute('src')
    expect(fileUrl).toMatch(/^lexora-file:\/\/media\//)
    const metadata = await page.evaluate(async (src) => {
      const query = new URL(src).searchParams
      return window.lexoraDesktop.localChat.spaces.readFile({
        spaceId: query.get('spaceId'),
        directoryId: query.get('directoryId'),
        revision: Number(query.get('revision')),
        path: query.get('path'),
      })
    }, fileUrl)
    expect(metadata).toMatchObject({ kind: 'image', text: null, sizeBytes: original.length, imageUrl: expect.stringMatching(/^lexora-file:/) })
    expect((await inspect(app, fileUrl)).bytes).toEqual([...original])

    await output('broken.png').hover()
    await output('broken.png').locator('.buddy-artifact-collection__more').click()
    await page.locator('.n-dropdown-menu:visible').getByText('在文件中定位', { exact: true }).click()
    await expect(surface.getByRole('alert')).toBeVisible()
    await fs.writeFile(path.join(directory, 'broken.png'), recovered)
    await surface.locator('.file-preview__retry').click()
    await expect.poll(() => surface.locator('img').evaluate(element => element.naturalWidth)).toBe(120)
    await expect(surface.getByRole('alert')).toHaveCount(0)

    await page.evaluate(async (src) => {
      const spaceId = new URL(src).searchParams.get('spaceId')
      await window.lexoraDesktop.localChat.spaces.update({ spaceId, name: '文件产物验收', memoryScope: 'space_only', primaryDirectory: null })
    }, fileUrl)
    expect(await inspect(app, fileUrl)).toMatchObject({ status: 404, bytes: [] })
    // Published artifacts retain their own read grant after the directory is unbound.
    expect(await inspect(app, artifactUrl)).toMatchObject({ status: 200, type: 'image/png', bytes: [...original] })
  })
})

test('the viewer copies and saves the displayed snapshot even after a file is replaced', async ({ buddy }) => {
  await withArtifactPreview(buddy, {
    label: 'image-snapshot',
    async prepare(directory) {
      await fs.writeFile(path.join(directory, 'photo.png'), original)
      return ['photo.png']
    },
  }, async ({ app, page, directory, output }) => {
    const card = output('photo.png')
    await card.hover()
    await card.locator('.buddy-artifact-collection__open').click()
    const image = page.locator('.desktop-artifact-context-surface:visible .desktop-artifact-context-surface__preview-trigger img')
    await expect.poll(() => image.evaluate(element => element.naturalWidth)).toBe(80)
    await image.click()
    const viewer = page.locator('.buddy-image-viewer:visible')
    const button = name => viewer.getByRole('button', { name, exact: true })
    const status = viewer.locator('[role=status]')
    await expect(button('复制图片')).toBeEnabled()
    await expect(viewer.locator('header')).toContainText('photo.png')
    const src = await viewer.locator('.viewer-canvas img').getAttribute('src')
    expect(src).toMatch(/^lexora-attachment:\/\/opened-image\//)
    await fs.writeFile(path.join(directory, 'photo.png'), recovered)
    const target = path.join(directory, 'saved.png')
    await app.evaluate(async ({ clipboard, dialog }, filePath) => {
      await clipboard.clear()
      let cancel = true
      dialog.showSaveDialog = async () => {
        if (cancel) {
          cancel = false
          return { canceled: true }
        }
        return { canceled: false, filePath }
      }
    }, target)
    await button('复制图片').click()
    await expect(status).toHaveText('图片已复制')
    expect(await clipboardImageSize(app)).toEqual([80, 48])
    await button('保存原图').click()
    await expect(button('保存原图')).toBeEnabled()
    await expect(status).toBeEmpty()
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' })
    await button('保存原图').click()
    await expect(status).toHaveText('已保存原图')
    expect(await fs.readFile(target)).toEqual(original)
    await button('关闭大图').click()
    await expect(viewer).toBeHidden()
    await expect.poll(async () => (await inspect(app, src)).status).toBe(404)
    await card.hover()
    await card.locator('.buddy-artifact-collection__more').click()
    await page.locator('.n-dropdown-menu:visible').getByText('在文件中定位', { exact: true }).click()
    const file = page.locator('.file-preview:visible img').first()
    await expect.poll(() => file.evaluate(element => element.naturalWidth)).toBe(120)
    await file.click()
    await expect(button('保存原图')).toBeEnabled()
    await fs.unlink(path.join(directory, 'photo.png'))
    await button('保存原图').click()
    await expect(status).toHaveText('已保存原图')
    expect(await fs.readFile(target)).toEqual(recovered)
    await page.keyboard.press('Escape')
    await expect(viewer).toBeHidden()
  })
})

test('unbinding a directory preserves the open image and published replies without granting new file reads', async ({ buddy }) => {
  let published
  await withArtifactPreview(buddy, {
    label: 'chat-image-actions',
    markdown(requests) {
      const result = requests.at(-1).messages.filter(message => message.role === 'tool')
      const reference = JSON.stringify(result).match(/artifact-image:[\w-]+/)?.[0]
      return `![Task](task.png)\n\n![Inline](${reference})\n\n![History](cover.png)\n\n<p><img src="${encodeURI(published)}" alt="Absolute"></p>`
    },
    async prepare(directory) {
      published = path.join(directory, 'cover.png')
      await fs.writeFile(published, original)
      await fs.writeFile(path.join(directory, 'task.png'), recovered)
      await fs.writeFile(path.join(directory, 'tone.wav'), silentWave(1))
      return ['cover.png']
    },
  }, async ({ app, page, directory }) => {
    const viewer = page.locator('.buddy-image-viewer:visible')
    const button = name => viewer.getByRole('button', { name, exact: true })
    const status = viewer.locator('[role=status]')
    for (const alt of ['Task', 'Inline']) {
      const image = page.locator(`img[alt="${alt}"]`).first()
      await expect.poll(() => image.evaluate(element => element.naturalWidth)).toBe(alt === 'Task' ? 120 : 80)
      const url = await image.getAttribute('src')
      if (alt === 'Task') {
        const audio = new URL(url)
        audio.searchParams.set('path', audio.searchParams.get('path').replace('task.png', 'tone.wav'))
        expect((await inspect(app, audio.href)).type).toMatch(/^audio\//)
        expect(await page.evaluate(async src => fetch(src).then(() => true, () => false), audio.href)).toBe(false)
        expect(await page.evaluate(async src => window.lexoraDesktop.imagePreview.open(crypto.randomUUID(), src).then(() => true, () => false), audio.href)).toBe(false)
      }
      const target = path.join(directory, `${alt}.png`)
      await app.evaluate(({ dialog }, { filePath, name }) => {
        dialog.showSaveDialog = async (_, options) => ({ canceled: options.defaultPath !== name, filePath })
      }, { filePath: target, name: alt === 'Task' ? 'task.png' : 'cover.png' })
      await image.focus()
      await image.press('Enter')
      await expect(button('复制图片')).toBeEnabled()
      await expect(viewer.locator('header')).toContainText(alt)
      if (alt === 'Task') {
        await page.evaluate(async () => {
          const spaces = window.lexoraDesktop.localChat.spaces
          const space = (await spaces.list()).find(space => space.name === '文件产物验收')
          await spaces.update({ spaceId: space.id, name: space.name, memoryScope: space.memoryScope, primaryDirectory: null })
        })
        expect(await inspect(app, url)).toMatchObject({ status: 403, bytes: [] })
      }
      await button('引用').click()
      if (alt === 'Task') {
        await expect(status).toHaveText(/引用失败/)
        await expect(page.locator('.desktop-chat-composer-wrap [data-resource-card]')).toHaveCount(0)
      }
      else {
        await expect(button('已引用')).toBeDisabled()
        await expect(page.locator('.desktop-chat-composer-wrap [data-resource-card]')).toContainText('cover.png')
      }
      await page.keyboard.press('ControlOrMeta+c')
      await expect(status).toHaveText('图片已复制')
      await button('保存原图').click()
      await expect(status).toHaveText('已保存原图')
      expect(await fs.readFile(target)).toEqual(alt === 'Task' ? recovered : original)
      await button('关闭大图').click()
      await expect(viewer).toBeHidden()
    }
    await page.reload()
    for (const alt of ['Inline', 'History', 'Absolute']) {
      const image = page.locator(`img[alt="${alt}"]`).first()
      await expect(image).toHaveAttribute('src', /^lexora-artifact:\/\/inline-image\//)
      await expect.poll(() => image.evaluate(element => element.naturalWidth)).toBe(80)
      expect((await inspect(app, await image.getAttribute('src'))).bytes).toEqual([...original])
    }
    await fs.unlink(published)
    await page.locator('img[alt="History"]').first().click()
    await expect(viewer.getByRole('alert')).toBeVisible()
    await fs.writeFile(published, recovered)
    await button('重试').click()
    await expect(button('复制图片')).toBeEnabled()
    await expect(viewer.locator('header')).toContainText('120 × 72')
  })
})

test('a chat image temporarily hides the local HTML view without moving or reloading it', async ({ buddy }) => {
  await withArtifactPreview(buddy, {
    label: 'image-over-browser',
    markdown: '![Picture](picture.png)',
    async prepare(directory) {
      await fs.writeFile(path.join(directory, 'picture.png'), original)
      await fs.writeFile(path.join(directory, 'page.html'), '<!doctype html><title>Local preview</title><input>')
      return ['page.html']
    },
  }, async ({ app, page, directory, output }) => {
    const url = pathToFileURL(path.join(directory, 'page.html')).href
    const owner = await app.browserWindow(page)
    await output('page.html').locator('.buddy-artifact-collection__trigger').click()
    await expect(page.getByTestId('browser-address').filter({ visible: true })).toHaveValue(url)
    const browser = () => owner.evaluate(async (win, url) => {
      for (const clip of win.contentView.children) {
        const guest = clip.children.find(view => view.webContents?.getURL() === url)?.webContents
        if (guest && !guest.isLoading())
          return { id: guest.id, visible: clip.getVisible(), document: await guest.executeJavaScript('performance.timeOrigin') }
      }
      return null
    }, url)
    await expect.poll(browser).toMatchObject({ visible: true })
    const initial = await browser()
    const viewer = page.locator('.buddy-image-viewer:visible')
    for (const method of ['button', 'escape']) {
      await page.getByAltText('Picture', { exact: true }).first().click()
      await expect(viewer.getByRole('button', { name: '复制图片', exact: true })).toBeEnabled()
      await expect.poll(browser).toEqual({ ...initial, visible: false })
      if (method === 'button')
        await viewer.getByRole('button', { name: '关闭大图', exact: true }).click()
      else
        await page.keyboard.press('Escape')
      await expect(viewer).toBeHidden()
      await expect.poll(browser).toEqual(initial)
    }
  })
})

test('detached and main viewers keep independent snapshots and offer PNG export only for SVG', async ({ buddy }, testInfo) => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"><rect width="40" height="20" fill="red"/></svg>'
  await withArtifactPreview(buddy, {
    label: 'image-windows',
    markdown: '![Main](other.png)',
    async prepare(directory) {
      await fs.writeFile(path.join(directory, 'detached.svg'), svg)
      await fs.writeFile(path.join(directory, 'other.png'), original)
      return ['detached.svg']
    },
  }, async ({ app, page, directory, output }) => {
    const card = output('detached.svg')
    await card.hover()
    await card.locator('.buddy-artifact-collection__open').click()
    const trigger = '.desktop-artifact-context-surface:visible .desktop-artifact-context-surface__preview-trigger img'
    await expect(page.locator(trigger)).toBeVisible()
    const [id] = await members(page)
    const { child, windowId } = await detach({ app }, page, id)
    await child.locator(trigger).click()
    const detached = child.locator('.buddy-image-viewer:visible')
    const main = page.locator('.buddy-image-viewer:visible')
    const copy = viewer => viewer.getByRole('button', { name: '复制图片', exact: true })
    await expect(copy(detached)).toBeEnabled()
    const src = await detached.locator('.viewer-canvas img').getAttribute('src')
    await page.locator('img[alt="Main"]').first().click()
    await expect(copy(main)).toBeEnabled()
    await expect(main.getByRole('button', { name: '导出 PNG' })).toHaveCount(0)
    await expect(detached.getByRole('button', { name: '导出 PNG' })).toBeEnabled()
    await testInfo.attach('main-png-toolbar', { body: await main.locator('header').screenshot(), contentType: 'image/png' })
    await testInfo.attach('detached-svg', { body: await child.screenshot(), contentType: 'image/png' })
    await copy(detached).click()
    await expect(detached.locator('[role=status]')).toHaveText('图片已复制')
    const [width, height] = await clipboardImageSize(app)
    expect(width).toBe(2 * height)
    await app.evaluate(({ dialog }, { windowId, directory }) => {
      const { join } = process.getBuiltinModule('node:path')
      dialog.showSaveDialog = async (parent, options) => ({ canceled: parent.id !== windowId, filePath: join(directory, `saved-${options.defaultPath}`) })
    }, { windowId, directory })
    await detached.getByRole('button', { name: '保存原图' }).click()
    await expect(detached.locator('[role=status]')).toHaveText('已保存原图')
    expect(await fs.readFile(path.join(directory, 'saved-detached.svg'), 'utf8')).toBe(svg)
    await detached.getByRole('button', { name: '导出 PNG' }).click()
    await expect(detached.locator('[role=status]')).toHaveText('已导出 PNG')
    const png = await fs.readFile(path.join(directory, 'saved-detached.png'))
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([width, height])
    await detached.getByRole('button', { name: '关闭大图' }).click()
    await expect.poll(async () => (await inspect(app, src)).status).toBe(404)
    await copy(main).click()
    await expect(main.locator('[role=status]')).toHaveText('图片已复制')
    await main.getByRole('button', { name: '引用', exact: true }).click()
    await expect(main.getByRole('button', { name: '已引用' })).toBeDisabled()
    await expect(page.locator('.desktop-chat-composer-wrap [data-resource-card]')).toContainText('other.png')
  })
})

test('chat opens a cancellable preview before remote bytes arrive and preserves the original GIF', async ({ buddy }, testInfo) => {
  const gif = Buffer.from('474946383961010001008000000080e9e84b2521ff0b4e45545343415045322e30030100000021f904000a0000002c000000000100010000020244010021f904000a0000002c00000000010001000002024c01003b', 'hex')
  const url = 'https://93.184.216.34/cover.gif'
  await withArtifactPreview(buddy, {
    label: 'remote-image-actions',
    markdown: `![Motion](${url})\n\n<p><img src="${url}" alt="HTML"></p>`,
    async prepare(directory) {
      await fs.writeFile(path.join(directory, 'local.png'), original)
      return ['local.png']
    },
  }, async ({ app, page, directory }) => {
    const triggers = page.getByRole('button', { name: '加载此图 · 93.184.216.34' })
    await expect(triggers).toHaveCount(2)
    await expect(page.locator('img[src^="https://93.184.216.34"]')).toHaveCount(0)
    // Intercept only the test address at the HTTP transport, below the real
    // URL policy, preview session, renderer and save handler. No CORS headers.
    const request = await app.evaluateHandle(({ app, dialog }, { directory, bytes }) => {
      const { createRequire } = process.getBuiltinModule('node:module')
      const { join } = process.getBuiltinModule('node:path')
      const { Buffer } = process.getBuiltinModule('node:buffer')
      const { MockAgent, ProxyAgent } = createRequire(join(app.getAppPath(), 'package.json'))('undici')
      const mock = new MockAgent()
      mock.disableNetConnect()
      const pool = mock.get('https://93.184.216.34')
      const headers = { 'content-type': 'image/gif' }
      const pending = Promise.withResolvers()
      let started = false
      pool.intercept({ path: '/cover.gif' }).reply(200, () => {
        started = true
        return pending.promise
      }, { headers })
      pool.intercept({ path: '/cover.gif' }).reply(200, Buffer.from(bytes), { headers }).times(2)
      const dispatch = ProxyAgent.prototype.dispatch
      ProxyAgent.prototype.dispatch = function (options, handler) {
        if (new URL(options.origin).hostname === '93.184.216.34')
          return mock.dispatch(options, handler)
        return dispatch.call(this, options, handler)
      }
      dialog.showSaveDialog = async (_, options) => ({ canceled: false, filePath: join(directory, options.defaultPath) })
      return { started: () => started, finish: () => pending.resolve(Buffer.from(bytes)) }
    }, { directory, bytes: [...gif] })
    const viewer = page.locator('.buddy-image-viewer:visible')
    const button = name => viewer.getByRole('button', { name, exact: true })
    await triggers.first().click()
    await expect.poll(() => request.evaluate(handle => handle.started())).toBe(true)
    await expect(viewer.getByRole('status', { name: /加载/ })).toBeVisible()
    await expect(button('复制图片')).toBeDisabled()
    await testInfo.attach('pending-image', { body: await page.screenshot(), contentType: 'image/png' })
    await page.keyboard.press('Escape')
    await expect(viewer).toBeHidden()
    await request.evaluate(handle => handle.finish())
    await request.dispose()
    for (const [index, alt] of ['Motion', 'HTML'].entries()) {
      await triggers.nth(index).click()
      await expect(button('复制图片')).toBeEnabled()
      await expect(button('导出 PNG')).toHaveCount(0)
      await expect(viewer.locator('header')).toContainText(alt)
      await button('复制图片').click()
      await expect(viewer.locator('[role=status]')).toHaveText('图片已复制')
      await button('保存原图').click()
      await expect(viewer.locator('[role=status]')).toHaveText('已保存原图')
      expect(await fs.readFile(path.join(directory, 'cover.gif'))).toEqual(gif)
      if (index === 0) {
        await button('引用').click()
        await expect(button('已引用')).toBeDisabled()
        const snapshot = page.locator('.desktop-chat-composer-wrap [data-resource-card] img[alt="cover.gif"]')
        await expect(snapshot).toHaveAttribute('src', /^lexora-attachment:\/\/preview\//)
        expect((await inspect(app, await snapshot.getAttribute('src'))).bytes).toEqual([...gif])
      }
      await button('关闭大图').click()
      await expect(viewer).toBeHidden()
    }
  })
})
