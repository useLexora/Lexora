import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { importWorkspaceRuntimeArchive } from '../../../apps/buddy/platform/linuxWorkspace/workspaceRuntimeDownload.ts'
import { add, panel as contextPanel, row, rows } from '../fixtures/context-content-windows.mjs'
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

async function closeTerminal(page, id) {
  const terminal = row(page, id)
  await terminal.getByRole('button', { name: '关闭终端', exact: true }).click()
  const dialog = page.getByRole('dialog').filter({ hasText: '结束终端会话？' })
  await dialog.getByRole('button', { name: '结束会话', exact: true }).click()
  await expect(terminal).toHaveCount(0, { timeout: 20_000 })
}

async function verifyWslTerminal(page, testInfo, guest, space, user) {
  const toggle = page.getByTestId('context-panel-toggle')
  if (await toggle.getAttribute('aria-expanded') === 'false')
    await toggle.click()
  await add(page, '终端')
  const terminal = rows(page).filter({ has: page.getByRole('tab', { selected: true }) })
  await expect(terminal).toHaveAttribute('data-resource-tab', /^terminal:/, { timeout: 30_000 })
  const id = await terminal.getAttribute('data-resource-tab')
  const session = id.slice('terminal:'.length)
  const snapshot = () => page.evaluate(id => window.lexoraDesktop.terminal.snapshot(id), session)
  const screen = async () => (await snapshot())?.data
  const surface = page.getByTestId('terminal-surface')
  async function enter(command) {
    await expect(surface).toHaveAttribute('data-state', 'ready')
    await surface.locator('textarea').focus()
    await page.keyboard.insertText(command)
    await page.keyboard.press('Enter')
  }
  async function readPid(label) {
    const pattern = new RegExp(`${label}=(\\d+);`)
    await expect.poll(screen).toMatch(pattern)
    return (await screen()).match(pattern)[1]
  }
  async function startJob(label) {
    await enter(`sh -c 'printf "%s=%d;\\n" ${label} "$$"; exec sleep 120'${label === 'background' ? ' &' : ''}`)
    const pid = await readPid(label)
    await expect.poll(async () => (await guest('cat', `/proc/${pid}/comm`)).trim()).toBe('sleep')
    return pid
  }
  const expectGone = (...pids) => expect.poll(() => guest('sh', '-c', 'for pid do if [ -d "/proc/$pid" ]; then echo "$pid"; fi; done', 'fixture', ...pids), { timeout: 15_000 }).toBe('')

  await enter(`sh -c 'test -t 0 && test -t 1 && test -t 2 && printf "%s:%s:%s\\n" "$(uname -s)" "$(id -u)" "$(id -un)" && tty && printf "shell=%d;\\n" "$PPID"'`)
  await expect.poll(screen).toContain(`Linux:${space.wsl.uid}:${user}`)
  await expect.poll(screen).toMatch(/\/dev\/pts\/\d+/)
  const shell = await readPid('shell')
  const path = space.primaryDirectory.root
  expect((await guest('readlink', `/proc/${shell}/cwd`)).trim()).toBe(path)
  await enter('cat note.txt > terminal.txt && cat terminal.txt')
  await expect.poll(screen).toContain('桌面已保存')
  expect(await guest('cat', `${path}/terminal.txt`)).toBe('桌面已保存')
  if ((await guest('sh', '-c', 'if command -v git >/dev/null && command -v node >/dev/null; then echo ready; fi')).trim() === 'ready') {
    await enter('git init -q && git add terminal.txt && node -e \'console.log(require("fs").readFileSync("terminal.txt", "utf8").length)\' > count.txt && git ls-files')
    await expect.poll(() => guest('sh', '-c', 'cd "$1" && test -f count.txt && cat count.txt || :', 'fixture', path)).toBe(`${'桌面已保存'.length}\n`)
    expect(await guest('git', '-C', path, 'ls-files')).toBe('terminal.txt\n')
  }
  await page.screenshot({ path: testInfo.outputPath('wsl-terminal.png') })

  const background = await startJob('background')
  const interrupted = await startJob('interrupt')
  await page.keyboard.press('Control+c')
  await expectGone(interrupted)
  const foreground = await startJob('foreground')
  expect((await guest('cat', `/proc/${background}/comm`)).trim()).toBe('sleep')
  await page.screenshot({ path: testInfo.outputPath('wsl-terminal-jobs.png') })
  await closeTerminal(page, id)
  await expect.poll(snapshot).toBeNull()
  await expectGone(shell, foreground, background)
}

test('creates a WSL space through the desktop and preserves its binding across reconnect and restart', async ({ buddy }, testInfo) => {
  const distro = process.env.LEXORA_TEST_WSL_DISTRIBUTION
  const archive = process.env.LEXORA_TEST_WSL_ARCHIVE
  test.skip(process.platform !== 'win32' || !distro || !archive, 'Requires a Windows test distribution and its Linux x64 runtime archive')
  test.setTimeout(480_000)
  const instance = await buddy.createInstance('wsl-space')
  const launch = { storageAuthority: 'sqlite', readinessTimeout: 180_000 }
  const version = JSON.parse(await readFile(new URL('../../../apps/buddy/buddy.version.json', import.meta.url), 'utf8')).workspaceRuntimeVersion
  await importWorkspaceRuntimeArchive({
    version,
    target: 'linux-x64',
    archive,
    developmentDirectory: process.env.LEXORA_TEST_EXECUTABLE_PATH ? undefined : dirname(archive),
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
    await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { contextPanelMode: 'task' } }))
    await editor.fill('保留这份草稿')
    await guest('mv', '--', path, `${path}-moved`)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.getByRole('button', { name: '重新连接', exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(editor).toContainText('保留这份草稿')
    await page.screenshot({ path: testInfo.outputPath('wsl-disconnected.png') })
    if (await panel.getAttribute('aria-expanded') === 'false')
      await panel.click()
    await contextPanel(page).getByRole('button', { name: '终端', exact: true }).click()
    await expect(page.getByText(/WSL 工作目录已变化或无法访问/)).toBeVisible({ timeout: 30_000 })
    await expect(rows(page)).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('wsl-terminal-directory.png') })
    await guest('mv', '--', `${path}-moved`, path)
    await page.getByRole('button', { name: '重新连接', exact: true }).click()
    await expect(page.getByRole('button', { name: '重新连接', exact: true })).toBeHidden()
    await expect(editor).toContainText('保留这份草稿')
    expect(await page.evaluate(({ space, path }) => window.lexoraDesktop.app.wsl.checkBinding({ expected: { ...space.wsl, uid: space.wsl.uid + 1 }, path }), { space, path })).toBe('identity')
    const draftTab = await add(page, '终端')
    const draftTerminal = draftTab.slice('terminal:'.length)
    await page.evaluate(id => window.lexoraDesktop.terminal.write(id, 'pwd -P\r'), draftTerminal)
    await expect.poll(() => page.evaluate(async id => (await window.lexoraDesktop.terminal.snapshot(id))?.data, draftTerminal)).toContain(path)
    await closeTerminal(page, draftTab)
    await expect(editor).toContainText('保留这份草稿')
    await page.evaluate(async (baseUrl) => {
      const api = window.lexoraDesktop.localChat.providers
      await api.upsertCustom({ id: 'wsl-fixture', displayName: 'WSL fixture', api: 'openai-completions', authentication: 'none', baseUrl, enabled: true, models: [{ id: 'wsl-fixture', name: 'WSL fixture', input: ['text'], reasoning: false, contextWindow: 32000, maxTokens: 1024 }] })
      await api.setDefaultModel({ providerId: 'wsl-fixture', modelId: 'wsl-fixture', reasoning: null })
    }, `http://127.0.0.1:${server.address().port}/v1`)
    await page.reload()
    await editor.fill('读取 note.txt。')
    await expect(selector).toContainText('WSL')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect.poll(() => requests.flatMap(item => item.messages.filter(msg => msg.role === 'tool').map(msg => JSON.stringify(msg.content))).join(' '), { timeout: 90_000 }).toContain('桌面已保存')
    const names = requests[0].tools.map(tool => tool.function.name)
    expect(names).toContain('lexora_host_shell')
    expect(names).not.toContain('powershell')
    const system = requests[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n')
    expect(system).toContain(`<cwd>\n${path}\n</cwd>`)
    expect(system).toContain(distro)
    await expect(page.getByText('WSL read complete.', { exact: true }).first()).toBeVisible()
    await expect(selector).toHaveCount(0)
    await test.step('Run commands, interrupt and close the WSL task terminal', () => verifyWslTerminal(page, testInfo, guest, space, user))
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
    await expect.soft(guest('rm', '-rf', '--', folder), 'Temporary WSL directory cleanup').resolves.toBe('')
  }
})
