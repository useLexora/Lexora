import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { importWorkspaceRuntimeArchive } from '../../../apps/buddy/platform/wsl/workspaceRuntimeDownload.ts'
import { expect, test } from '../fixtures/electron.mjs'

const execute = promisify(execFile)

async function openWslSpaceForm(page, distro) {
  const sections = page.locator('.desktop-task-sidebar__spaces')
  await sections.locator('.desktop-task-sidebar__section-heading').hover()
  await sections.locator('.desktop-task-sidebar__section-add').click()
  const dialog = page.locator('.desktop-space-dialog')
  await expect(dialog.getByRole('button', { name: '本机', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await dialog.getByRole('button', { name: 'WSL', exact: true }).click()
  const chooser = dialog.locator('.desktop-space-dialog__distro')
  await expect(dialog.getByRole('button', { name: '选择目录', exact: true })).toBeEnabled()
  await chooser.click()
  await page.getByRole('option', { name: distro, exact: true }).click()
  await expect(dialog.locator('.wsl-browser')).toHaveCount(0)
  return dialog
}

test('recovers a WSL folder picker with a local runtime and reuses it offline after restart', async ({ buddy }, testInfo) => {
  const distro = process.env.LEXORA_TEST_WSL_DISTRIBUTION
  const archive = process.env.LEXORA_TEST_WSL_ARCHIVE
  test.skip(process.platform !== 'win32' || !distro || !archive || process.env.LEXORA_TEST_EXECUTABLE_PATH, 'Requires a Windows development build with a WSL distribution and matching runtime')
  test.setTimeout(180_000)
  const instance = await buddy.createInstance('wsl-offline')
  const options = { storageAuthority: 'sqlite', readinessTimeout: 90_000 }
  let { app, page } = await instance.launch(options)
  await page.evaluate(() => window.lexoraDesktop.settings.update({ proxy: { mode: 'custom', server: 'http://127.0.0.1:1' } }))
  const dialog = await openWslSpaceForm(page, distro)
  const local = dialog.getByRole('button', { name: '选择本地包…', exact: true })
  const chooseDirectory = dialog.getByRole('button', { name: '选择目录', exact: true })
  async function chooseFile(path) {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: !path, filePaths: path ? [path] : [] })
    }, path)
  }
  await dialog.getByLabel('空间名', { exact: true }).fill('离线项目')
  await page.screenshot({ path: testInfo.outputPath('wsl-local-entry.png') })
  await chooseFile(null)
  await local.click()
  await expect(chooseDirectory).toBeVisible()
  await expect(dialog.getByLabel('空间名', { exact: true })).toHaveValue('离线项目')

  const damaged = join(instance.home, '损坏的运行包.tar.gz')
  await writeFile(damaged, 'incomplete')
  await chooseFile(damaged)
  await local.click()
  await expect(dialog.getByRole('alert')).toContainText('安装包可能已损坏')
  await chooseFile(null)
  await local.click()
  await expect(local).toBeEnabled()
  await expect(dialog.getByRole('alert')).toContainText('安装包可能已损坏')
  const retry = dialog.getByRole('button', { name: '重试', exact: true })
  const actionStyle = control => control.evaluate((element) => {
    const { color, fontSize } = getComputedStyle(element)
    return { color, fontSize, height: element.getBoundingClientRect().height }
  })
  await expect.poll(() => actionStyle(retry)).toEqual(await actionStyle(local))
  await page.screenshot({ path: testInfo.outputPath('wsl-local-recovery.png') })

  await app.evaluate(({ session }) => {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.github.com/*'] }, (_details, done) => {
      setTimeout(done, 8_000, { cancel: true })
    })
  })
  await local.focus()
  await page.keyboard.press('Tab')
  await expect(retry).toBeFocused()
  await retry.press('Enter')
  await expect(dialog.getByRole('status')).toHaveText('正在准备 WSL 文件服务…', { timeout: 15_000 })
  await expect(local).toBeEnabled()
  await page.screenshot({ path: testInfo.outputPath('wsl-preparation.png') })
  const selected = join(instance.home, '文件服务.tar.gz')
  await copyFile(archive, selected)
  await chooseFile(selected)
  await local.click()
  await expect(dialog.getByRole('button', { name: '使用此目录' })).toBeEnabled({ timeout: 60_000 })
  await rm(selected)

  await instance.stop()
  ;({ app, page } = await instance.launch(options))
  await page.locator('.desktop-app-sidebar').getByRole('button', { name: '设置', exact: true }).click()
  await page.locator('.desktop-settings-sidebar').getByRole('link', { name: '运行时', exact: true }).click()
  await page.getByRole('button', { name: `在 ${distro} 中准备文件服务`, exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: '已就绪' })).toBeVisible({ timeout: 45_000 })
  await chooseFile(archive)
  await page.getByRole('button', { name: `为 ${distro} 选择本地包`, exact: true }).click()
  await expect(page.getByRole('button', { name: `在 ${distro} 中准备文件服务`, exact: true })).toBeEnabled()
  await expect(page.getByRole('status').filter({ hasText: '已就绪' })).toBeVisible()
})

test('creates a WSL space through the desktop and preserves its binding across reconnect and restart', async ({ buddy }, testInfo) => {
  const distro = process.env.LEXORA_TEST_WSL_DISTRIBUTION
  const archive = process.env.LEXORA_TEST_WSL_ARCHIVE
  test.skip(process.platform !== 'win32' || !distro || !archive, 'Requires a Windows test distribution and its Linux x64 runtime archive')
  test.setTimeout(480_000)
  const instance = await buddy.createInstance('wsl-space')
  const launch = { storageAuthority: 'sqlite', readinessTimeout: 180_000 }
  const version = JSON.parse(await readFile(new URL('../../../apps/buddy/buddy.version.json', import.meta.url), 'utf8')).version
  await importWorkspaceRuntimeArchive({
    version,
    target: 'linux-x64',
    archive,
    checksumDirectory: dirname(archive),
    directory: join(instance.home, 'cache', 'workspace-runtime'),
    signal: AbortSignal.timeout(30_000),
  })
  const guest = async (...args) => (await execute('wsl.exe', ['-d', distro, '--cd', '~', '--exec', ...args], { timeout: 30_000 })).stdout
  const project = `lexora-space-test-${randomUUID()}`
  const home = (await guest('pwd')).trim()
  const folder = `${home}/${project}`
  const path = `${folder}/atlas`
  const requests = []
  const server = createServer(async (request, response) => {
    if (request.url !== '/v1/chat/completions' || request.method !== 'POST') {
      response.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const chunk of request)
      chunks.push(chunk)
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push(input)
    const toolOutput = input.messages.findLast(message => message.role === 'tool')
    const reply = toolOutput ? { content: 'WSL read complete.' } : { tool_calls: [{ index: 0, id: 'wsl-read-1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'note.txt' }) } }] }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const envelope = { id: `wsl-${requests.length}`, model: 'wsl-fixture', object: 'chat.completion.chunk', created: 1 }
    for (const [delta, finish] of [[{ role: 'assistant', ...reply }, null], [{}, toolOutput ? 'stop' : 'tool_calls']])
      response.write(`data: ${JSON.stringify({ ...envelope, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
    response.end('data: [DONE]\n\n')
  })
  await guest('mkdir', '-p', path)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    await guest('sh', '-c', 'printf "%s" "$2" > "$1"', 'fixture', `${path}/note.txt`, '来自 Ubuntu')
    let { page } = await instance.launch(launch)
    const dialog = await openWslSpaceForm(page, distro)
    await dialog.getByRole('button', { name: '选择目录', exact: true }).click()
    await dialog.getByRole('button', { name: `打开 ${project}`, exact: true }).click({ timeout: 90_000 })
    await dialog.getByRole('button', { name: 'atlas', exact: true }).click()
    await dialog.getByRole('button', { name: '使用此目录', exact: true }).click()
    const name = dialog.getByLabel('空间名', { exact: true })
    const directory = dialog.getByLabel('工作目录', { exact: true })
    await expect(name).toHaveValue('atlas')
    const user = (await guest('id', '-un')).trim()
    await expect(dialog.getByText('发行版', { exact: true }).locator('..').getByText(user, { exact: true })).toBeVisible()
    await expect(directory).toHaveValue(path)
    await page.screenshot({ path: testInfo.outputPath('wsl-create.png') })
    await dialog.getByRole('button', { name: '更改目录', exact: true }).click()
    await dialog.getByRole('button', { name: '打开 atlas', exact: true }).click()
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await expect(directory).toHaveValue(path)
    const advanced = dialog.getByRole('button', { name: '高级', exact: true })
    const original = await directory.elementHandle()
    await advanced.click()
    await expect(advanced).toHaveAttribute('aria-expanded', 'true')
    await expect(name).toHaveValue('atlas')
    expect(await directory.evaluate((el, previous) => el === previous, original)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('wsl-advanced.png') })
    await advanced.click()
    await dialog.getByRole('button', { name: '创建空间', exact: true }).click()
    await expect(dialog).toBeHidden()
    const space = (await page.evaluate(() => window.lexoraDesktop.localChat.spaces.list())).find(item => item.name === 'atlas')
    expect(space.primaryDirectory.root).toBe(path)
    expect(space.wsl).toMatchObject({ distributionName: distro, home })
    const target = { spaceId: space.id, directoryId: space.primaryDirectory.id, revision: space.primaryDirectory.revision, path: 'note.txt' }
    await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { contextPanelMode: 'independent' } }))
    const panel = page.getByTestId('context-panel-toggle')
    if (await panel.getAttribute('aria-expanded') === 'false')
      await panel.click()
    await page.getByTestId('task-context-open-files').click()
    const picker = page.getByTestId('file-space-picker')
    const tree = page.getByTestId('context-file-tree')
    await expect(picker.or(tree).first()).toBeVisible()
    if (await picker.isVisible())
      await picker.getByRole('button', { name: /atlas/ }).click()
    await tree.locator('[data-path="note.txt"]').click()
    await page.getByTestId('document-mode-edit').click()
    const fileEditor = page.getByTestId('workbench-text-editor').locator('.view-lines')
    await expect(fileEditor).toContainText('来自 Ubuntu')
    await fileEditor.click()
    await page.keyboard.press('Control+a')
    await page.keyboard.insertText('桌面已保存')
    await expect(page.locator('.file-editor')).toHaveAttribute('data-dirty', 'true')
    await page.keyboard.press('Control+s')
    await expect(page.locator('.file-editor')).toHaveAttribute('data-dirty', 'false')
    await expect(fileEditor).toContainText('桌面已保存')
    await page.screenshot({ path: testInfo.outputPath('wsl-file.png') })
    await panel.click()
    const found = await page.evaluate(async id => (await window.lexoraDesktop.localChat.spaces.searchFiles(id, 'note')).map(file => file.relativePath), space.id)
    expect(found).toEqual(['note.txt'])
    expect(await guest('cat', `${path}/note.txt`)).toBe('桌面已保存')
    const selector = page.locator('.desktop-task-space-selector__trigger')
    await selector.click()
    await page.locator('.desktop-task-space-selector__create').click()
    await expect(dialog.getByRole('button', { name: 'WSL', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await dialog.getByRole('button', { name: '选择目录', exact: true }).click()
    await expect(dialog.getByRole('button', { name: 'atlas', exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await expect(dialog.getByLabel('工作目录', { exact: true })).toHaveValue('')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await selector.click()
    await page.locator('.desktop-task-space-selector__space').filter({ hasText: 'atlas' }).click()
    await expect(selector).toContainText('WSL')
    const editor = page.locator('.desktop-chat-composer__prosemirror:visible').last()
    await editor.fill('保留这份草稿')
    await guest('chmod', '000', path)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.getByRole('button', { name: '重新连接', exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(editor).toContainText('保留这份草稿')
    await page.screenshot({ path: testInfo.outputPath('wsl-disconnected.png') })
    await guest('chmod', '700', path)
    await page.getByRole('button', { name: '重新连接', exact: true }).click()
    await expect(page.getByRole('button', { name: '重新连接', exact: true })).toBeHidden()
    await expect(editor).toContainText('保留这份草稿')
    expect(await page.evaluate(({ space, path }) => window.lexoraDesktop.app.wsl.checkBinding({ expected: { ...space.wsl, uid: space.wsl.uid + 1 }, path }), { space, path })).toBe('identity')
    await page.evaluate(async (baseUrl) => {
      const api = window.lexoraDesktop.localChat.providers
      await api.upsertCustom({ id: 'wsl-fixture', displayName: 'WSL fixture', api: 'openai-completions', authentication: 'none', baseUrl, enabled: true, models: [{ id: 'wsl-fixture', name: 'WSL fixture', input: ['text'], reasoning: false, contextWindow: 32000, maxTokens: 1024 }] })
      await api.setDefaultModel({ providerId: 'wsl-fixture', modelId: 'wsl-fixture', reasoning: null })
    }, `http://127.0.0.1:${server.address().port}/v1`)
    await page.reload()
    await editor.fill('读取 note.txt。')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect.poll(() => requests.flatMap(item => item.messages.filter(msg => msg.role === 'tool').map(msg => JSON.stringify(msg.content))).join(' '), { timeout: 90_000 }).toContain('桌面已保存')
    const names = requests[0].tools.map(tool => tool.function.name)
    expect(names).toContain('lexora_host_shell')
    expect(names).not.toContain('powershell')
    const system = requests[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n')
    expect(system).toContain(`<cwd>\n${path}\n</cwd>`)
    expect(system).toContain(distro)
    await expect(page.getByText('WSL read complete.', { exact: true }).first()).toBeVisible()
    await instance.stop()
    ;({ page } = await instance.launch(launch))
    const restored = await page.evaluate(async (target) => {
      const api = window.lexoraDesktop.localChat.spaces
      const spaces = await api.list()
      return { space: spaces.find(space => space.id === target.spaceId), document: await api.readDocument(target) }
    }, target)
    expect(restored.space.wsl).toEqual(space.wsl)
    expect(restored.document.text).toBe('桌面已保存')
  }
  finally {
    server.closeAllConnections()
    server.close()
    await guest('chmod', '700', path).catch(() => {})
    await expect.soft(guest('rm', '-rf', '--', folder), 'Temporary WSL directory cleanup').resolves.toBe('')
  }
})
