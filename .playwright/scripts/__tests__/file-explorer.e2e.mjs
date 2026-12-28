import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { withArtifactPreview } from '../fixtures/artifact-preview.mjs'
import { add } from '../fixtures/context-content-windows.mjs'
import { expect, test } from '../fixtures/electron.mjs'
import { submitLocalSpace } from '../fixtures/space-dialog.mjs'

async function createSpace(app, page, directory, name = '文件树验收', additional = []) {
  await app.evaluate(({ dialog }, roots) => {
    dialog.showOpenDialog = async () => {
      const root = roots.shift()
      return { canceled: !root, filePaths: root ? [root] : [] }
    }
  }, [directory, ...additional])
  const section = page.locator('[data-row-key="section:spaces"]')
  await section.locator('.desktop-task-sidebar__section-heading').hover()
  await section.locator('.desktop-task-sidebar__section-add').click()
  await submitLocalSpace(page, name, directory, additional)
}

for (const terminal of [false, true]) {
  test(`workspace runtime recovery resumes ${terminal ? 'the SSH terminal' : 'WSL files'} after a download failure`, async ({ buddy }, testInfo) => {
    const instance = await buddy.createInstance(terminal ? 'runtime-terminal' : 'runtime-files')
    const folder = path.join(instance.home, 'project')
    await fs.mkdir(folder)
    await fs.writeFile(path.join(folder, 'hello.txt'), 'example')
    const { app, page } = await instance.launch({ storageAuthority: 'sqlite' })
    await createSpace(app, page, folder, '测试工作区')
    const space = await page.evaluate(async () => (await window.lexoraDesktop.localChat.spaces.list()).find(item => item.name === '测试工作区'))
    if (!terminal) {
      const denied = await page.evaluate(space => window.lexoraDesktop.app.workspaceRuntime.access({
        spaceId: space.id,
        directoryId: space.primaryDirectory.id,
        revision: space.primaryDirectory.revision,
        install: 'linux-x64',
      }), space)
      expect(denied).toEqual({ status: 'failed', reason: 'directory' })
    }
    await app.evaluate(({ ipcMain }, { space, terminal }) => {
      const user = { user: 'demo', uid: 1000, home: '/home/demo' }
      if (terminal)
        space.ssh = { ...user, alias: 'dev-server', identity: 'a'.repeat(64) }
      else
        space.wsl = { ...user, distributionId: '38c26eef-e21e-485a-8129-6bbce06f6377', distributionName: 'archlinux' }
      let downloaded = false
      let attempted = false
      for (const [channel, handler] of Object.entries({
        'lexora:buddy:spaces:list': () => [space],
        'lexora:app:workspace-runtime:access': (_, input) => {
          if (input.directoryId !== space.primaryDirectory.id || input.revision !== space.primaryDirectory.revision)
            return { status: 'failed', reason: 'directory' }
          if (input.install === 'linux-x64' && downloaded)
            return { status: 'ready' }
          return terminal ? { status: 'install', target: 'linux-x64', cached: downloaded } : { status: 'update', target: 'linux-x64' }
        },
        'lexora:app:workspace-runtime:manage': async (event, action, id) => {
          if (!attempted) {
            attempted = true
            await new Promise((resolve) => {
              ipcMain.once('fixture:fail-download', resolve)
              event.sender.send('lexora:app:workspace-runtime:progress', { id, percent: 58 })
            })
            return { status: 'failed', reason: 'download' }
          }
          downloaded = action.type === (terminal ? 'import' : 'download') && action.target === 'linux-x64'
          return downloaded ? { status: 'done' } : { status: 'failed', reason: 'download' }
        },
      })) {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, handler)
      }
    }, { space, terminal })
    await page.reload()
    await expect(page.getByText('测试工作区', { exact: true }).first()).toBeVisible()
    const toggle = page.getByTestId('context-panel-toggle')
    if (await toggle.getAttribute('aria-expanded') === 'false')
      await toggle.click()
    if (terminal)
      await add(page, '终端')
    else
      await page.getByTestId('task-context-open-files').click()
    const prompt = page.getByTestId('workspace-runtime-prompt')
    await expect(prompt).toContainText(terminal ? 'dev-server' : 'archlinux')
    await page.getByTestId('task-context-panel').screenshot({ animations: 'disabled', path: testInfo.outputPath('runtime-prompt.png') })
    await prompt.getByRole('button', { name: terminal ? '安装并启动终端' : '更新并加载文件' }).click()
    await expect(prompt).toContainText('58%')
    await app.evaluate(({ ipcMain }) => ipcMain.emit('fixture:fail-download'))
    await expect(prompt.getByRole('alert')).toContainText('下载运行包失败')
    await expect(prompt.getByRole('button', { name: '重试' })).toBeVisible()
    await prompt.getByRole('button', { name: terminal ? '导入本地文件' : '重试' }).click()
    await expect(prompt).toHaveCount(0)
    if (terminal) {
      const surface = page.getByTestId('terminal-surface')
      await expect(surface).toHaveAttribute('data-state', 'ready')
      await surface.locator('textarea').focus()
      await page.keyboard.insertText('exit 0')
      await page.keyboard.press('Enter')
      await expect(surface).toHaveAttribute('data-state', 'exited')
      const restart = surface.getByRole('button', { name: '重启终端' })
      await restart.click()
      await prompt.getByRole('button', { name: '返回终端' }).click()
      await expect(surface).toHaveAttribute('data-state', 'exited')
      await restart.click()
      await prompt.getByRole('button', { name: '安装并启动终端' }).click()
      await expect(surface).toHaveAttribute('data-state', 'ready')
    }
    else {
      await expect(page.getByTestId('context-file-tree').locator('[data-path="hello.txt"]')).toBeVisible()
    }
  })
}

test('directory picker groups complete paths by space and opens the selected binding', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('directory-picker')
  const docs = path.join(instance.home, 'handbook')
  const primary = path.join(instance.home, 'console')
  const workflow = path.join(instance.home, 'services', 'workflow', 'CustomerServiceManagementDashboardResources')
  const web = path.join(instance.home, 'frontend', 'web')
  await Promise.all([docs, primary, workflow, web].map(root => fs.mkdir(root, { recursive: true })))
  await fs.writeFile(path.join(workflow, 'workflow.txt'), 'Additional directory')
  const { app, page } = await instance.launch()
  await createSpace(app, page, docs)
  await createSpace(app, page, primary, '服务项目', [workflow, web])

  const toggle = page.getByTestId('context-panel-toggle')
  if (await toggle.getAttribute('aria-expanded') === 'false')
    await toggle.click()
  const files = page.getByTestId('task-context-open-files')
  const picker = page.getByTestId('file-space-picker')
  const project = picker.getByRole('group', { name: '服务项目' })
  const dialog = page.getByRole('dialog', { name: '选择目录' })
  const additional = project.getByRole('button', { name: /附加目录/ })
  const choice = additional.filter({ hasText: path.basename(workflow) })
  await files.click()
  await expect(picker.getByRole('group')).toHaveCount(1)
  await expect(project.getByRole('button', { name: /主目录/ })).toHaveText(primary)
  await expect(additional).toHaveCount(2)
  await expect(choice).toHaveText(workflow)
  await dialog.screenshot({ animations: 'disabled', path: testInfo.outputPath('directory-task.png') })
  const layout = await choice.evaluate((button) => {
    const label = button.firstElementChild
    return {
      wrapped: label.clientHeight > Number.parseFloat(getComputedStyle(label).lineHeight),
      fits: label.scrollWidth <= label.clientWidth && label.scrollHeight <= label.clientHeight,
    }
  })
  expect(layout).toEqual({ wrapped: true, fits: true })
  await page.keyboard.press('Escape')
  await expect(picker).toBeHidden()

  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { contextPanelMode: 'independent', theme: { id: 'lexora.themes.classic-dark' } } }))
  const desktopWindow = await app.browserWindow(page)
  await desktopWindow.evaluate(window => window.setSize(980, 640))
  await files.click()
  await expect(picker.getByRole('group')).toHaveCount(2)
  await expect(picker.getByRole('button', { name: /文件树验收/ })).toHaveText(docs)
  await dialog.screenshot({ animations: 'disabled', path: testInfo.outputPath('directory-independent.png') })
  await choice.press('Enter')
  await expect(picker).toBeHidden()
  await expect(page.getByTestId('context-file-tree').locator('[data-path="workflow.txt"]')).toBeVisible()
})

test('deep search persists across restart and lets the composer reference a nested file by initials', async ({ buddy }) => {
  const instance = await buddy.createInstance('composer-file-search')
  const directory = path.join(instance.home, 'documents')
  const name = 'useChatComposerSuggestions.ts'
  await fs.mkdir(path.join(directory, 'src', 'composer'), { recursive: true })
  await fs.writeFile(path.join(directory, 'src', 'composer', name), 'export {}')
  const { app, page } = await instance.launch()
  await createSpace(app, page, directory)
  const editor = '.desktop-workbench-area__tasks .tiptap:visible'
  const toggle = '.chat-composer-source-picker__deep-search .n-switch'
  await page.locator(editor).fill('@uccs')
  await expect(page.locator(toggle)).toHaveAttribute('aria-checked', 'false')
  await expect(page.getByText('没有匹配的内容', { exact: true })).toBeVisible()
  await page.locator(toggle).click()
  await expect(page.getByRole('option').filter({ hasText: name })).toBeVisible()
  await instance.stop()

  const { page: reopened } = await instance.launch()
  const input = reopened.locator(editor)
  await input.fill('@')
  await expect(reopened.locator(toggle)).toHaveAttribute('aria-checked', 'true')
  await expect(reopened.getByRole('option').filter({ hasText: name })).toHaveCount(0)
  await reopened.keyboard.insertText('uccs')
  await expect(reopened.getByRole('option').filter({ hasText: name })).toBeVisible()
  await reopened.keyboard.press('Enter')
  await expect(input.locator('[data-type="chat-resource-reference"]')).toContainText(name)
})

test('file explorer preserves edits and undo through rename, rejects copy conflicts and watches external changes', async ({ buddy }) => {
  const instance = await buddy.createInstance('file-explorer')
  const directory = path.join(instance.home, 'documents')
  await fs.mkdir(path.join(directory, 'src'), { recursive: true })
  await fs.writeFile(path.join(directory, 'README.md'), 'Original document.\n')
  await Promise.all(Array.from({ length: 251 }, (_, index) => fs.writeFile(path.join(directory, 'src', `${String(index).padStart(3, '0')}.ts`), 'export const value = 1\n')))
  const { app, page, diagnostics } = await instance.launch()
  await createSpace(app, page, directory)
  await page.locator('.desktop-workbench-area__tasks .tiptap').click()
  await page.keyboard.press('Control+Shift+P')
  await page.getByPlaceholder('输入命令名称').fill('文件')
  await page.getByPlaceholder('输入命令名称').press('Enter')
  const tree = page.getByTestId('context-file-tree')
  const row = name => tree.locator(`[data-path="${name}"]`)
  await expect(row('README.md')).toBeVisible()
  await page.getByTestId('context-panel-maximize').click()
  await row('src').click()
  await expect(row('src/000.ts')).toBeVisible()
  await tree.press('End')
  await expect(tree).toHaveAttribute('aria-activedescendant', await row('README.md').getAttribute('id'))
  await tree.press('ArrowUp')
  await expect(row('src/250.ts')).toBeVisible()
  await tree.press('Home')
  await tree.press('ArrowLeft')
  await row('README.md').click()
  await page.getByTestId('document-mode-edit').click()
  let editor = page.getByTestId('workbench-text-editor')
  await expect(editor.locator('.view-lines')).toContainText('Original document.')
  await editor.locator('.view-lines').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText('Unsaved change.\n')
  await expect(page.locator('.file-editor')).toHaveAttribute('data-dirty', 'true')
  async function rename() {
    await row('README.md').click({ button: 'right' })
    await page.locator('.n-dropdown-menu:visible').getByText('重命名', { exact: true }).click()
    const modal = page.locator('.explorer-name-dialog')
    await modal.getByRole('textbox', { name: '名称' }).fill('RENAMED.md')
    await modal.getByRole('button', { name: '确定', exact: true }).click()
  }
  await rename()
  await page.locator('.n-dialog').filter({ hasText: '先保存打开的文件' }).getByRole('button', { name: '取消', exact: true }).click()
  await expect(row('README.md')).toBeVisible()
  expect(await fs.readFile(path.join(directory, 'README.md'), 'utf8')).toBe('Original document.\n')
  await page.locator('.explorer-name-dialog').getByRole('button', { name: '确定', exact: true }).click()
  await page.getByRole('button', { name: '保存并继续', exact: true }).click()
  await expect(row('RENAMED.md')).toBeVisible()
  await expect.poll(() => fs.readFile(path.join(directory, 'RENAMED.md'), 'utf8')).toContain('Unsaved change.')
  await expect.poll(() => fs.access(path.join(directory, 'README.md')).then(() => true, () => false)).toBe(false)
  editor = page.getByTestId('workbench-text-editor')
  await expect(editor.locator('.view-lines')).toContainText('Unsaved change.')
  const beforeUndo = await fs.readFile(path.join(directory, 'RENAMED.md'), 'utf8')
  await editor.locator('.view-lines').click()
  await page.keyboard.press('Control+z')
  await expect(page.locator('.file-editor')).toHaveAttribute('data-dirty', 'true')
  await page.keyboard.press('Control+s')
  await expect(page.locator('.file-editor')).toHaveAttribute('data-dirty', 'false')
  const afterUndo = await fs.readFile(path.join(directory, 'RENAMED.md'), 'utf8')
  expect(afterUndo).not.toBe(beforeUndo)
  await row('RENAMED.md').click()
  await tree.press('Control+c')
  await row('src').click()
  await tree.press('Control+v')
  await expect.poll(() => fs.readFile(path.join(directory, 'src', 'RENAMED.md'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT')
      return null
    throw error
  })).toBe(afterUndo)
  await expect(page.getByRole('button', { name: '新建文件夹', exact: true })).toBeEnabled()
  await tree.press('Control+v')
  await expect(page.getByText('目标已存在或文件已更改，请刷新后重试。', { exact: true })).toBeVisible()
  expect(await fs.readFile(path.join(directory, 'src', 'RENAMED.md'), 'utf8')).toBe(afterUndo)
  await page.getByRole('button', { name: '全部折叠', exact: true }).click()
  await fs.writeFile(path.join(directory, 'external.txt'), 'watched')
  await expect(row('external.txt')).toBeVisible()
  await row('RENAMED.md').click()
  await page.getByTestId('document-mode-edit').click()
  editor = page.getByTestId('workbench-text-editor')
  await expect(editor.locator('.view-lines')).toContainText('Original document.')
  await fs.writeFile(path.join(directory, 'RENAMED.md'), 'Changed outside.\n')
  await expect(editor.locator('.view-lines')).toContainText('Changed outside.')
  await editor.locator('.view-lines').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText('Keep this draft.')
  await expect(page.locator('.file-editor')).toHaveAttribute('data-dirty', 'true')
  await fs.writeFile(path.join(directory, 'RENAMED.md'), 'Second outside change.\n')
  await expect(page.locator('.file-editor__conflict')).toBeVisible()
  await expect(editor.locator('.view-lines')).toContainText('Keep this draft.')
  await row('external.txt').click()
  await tree.press('Delete')
  await page.getByRole('button', { name: '删除', exact: true }).click()
  await expect(row('external.txt')).toHaveCount(0)
  await expect.poll(() => fs.access(path.join(directory, 'external.txt')).then(() => true, () => false)).toBe(false)
  expect(await fs.readFile(path.join(directory, 'src', 'RENAMED.md'), 'utf8')).toBe(afterUndo)
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

function renderChanges(context, root) {
  context.data.observe({ source: 'repository.changes', scope: 'bound' }, ({ value }) => {
    root.replaceChildren()
    if (!value)
      return
    for (const path of ['README.md', ...value.changes.map(item => item.path)]) {
      const button = document.createElement('button')
      button.textContent = path
      button.onclick = async () => {
        button.dataset.opened = String(await context.data.openChange(path))
      }
      root.append(button)
    }
  })
}

async function renderHistory(context, root) {
  const { value, status } = await context.data.read({ source: 'repository.history', scope: 'bound' })
  root.textContent = value ? value.commits.map(commit => commit.summary).join(', ') : `History: ${status}`
}

async function writeRepositoryPlugin(file) {
  const { strToU8, zipSync } = createRequire(new URL('../../../apps/buddy/package.json', import.meta.url))('fflate/node')
  const manifest = {
    schemaVersion: 1,
    id: 'tests.repository',
    name: 'Repository',
    version: '1.0.0',
    apiVersion: 4,
    engines: { lexora: '*' },
    permissions: { data: ['repository.changes', 'repository.history'] },
    contributes: {
      views: [
        { id: 'tests.repository.status', title: 'Status', entry: 'status.js', resource: 'none' },
        { id: 'tests.repository.history', title: 'History', entry: 'history.js', resource: 'none' },
      ],
      launchers: [
        { id: 'tests.repository.changes', title: 'Changes', view: 'tests.repository.status', target: 'files.sidebar' },
        { id: 'tests.repository.graph', title: 'Graph', view: 'tests.repository.history', target: 'resource.header' },
      ],
    },
  }
  await fs.writeFile(file, zipSync({
    'extension.json': strToU8(JSON.stringify(manifest)),
    'status.js': strToU8(`export const render = ${renderChanges.toString()}`),
    'history.js': strToU8(`export const render = ${renderHistory.toString()}`),
  }))
}

async function installRepositoryPlugin(app, page, testInfo) {
  const packagePath = testInfo.outputPath('repository.lexora-extension')
  await writeRepositoryPlugin(packagePath)
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  }, packagePath)
  await page.setViewportSize({ width: 1590, height: 850 })
  const sidebar = page.locator('.desktop-app-sidebar')
  await sidebar.getByRole('button', { name: '插件', exact: true }).click()
  await page.getByTestId('extension-install-options').click()
  await page.getByTestId('extension-install').click()
  await page.getByTestId('extension-confirm-install').click()
  await expect(page.getByTestId('extension-install-review')).toBeHidden()
  await sidebar.getByRole('button', { name: '任务', exact: true }).click()
}

for (const feature of ['search', 'repository']) {
  test(`workspace runtime keeps files usable and resumes ${feature} after an explicit feature update`, async ({ buddy }, testInfo) => {
    const instance = await buddy.createInstance(`runtime-${feature}`)
    const folder = path.join(instance.home, 'project')
    await fs.mkdir(folder)
    await fs.writeFile(path.join(folder, 'hello.txt'), 'example')
    if (feature === 'repository') {
      const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgSign=false', ...args], { cwd: folder })
      git('init', '--quiet', '--initial-branch=main', '--template=')
      git('add', 'hello.txt')
      git('commit', '--quiet', '-m', 'Initial workspace')
    }
    const { app, page } = await instance.launch({ storageAuthority: 'sqlite' })
    await createSpace(app, page, folder, '兼容工作区')
    const space = await page.evaluate(async () => (await window.lexoraDesktop.localChat.spaces.list()).find(item => item.name === '兼容工作区'))
    await app.evaluate(({ ipcMain }, { space, feature }) => {
      space.ssh = { user: 'demo', uid: 1000, home: '/home/demo', alias: 'dev-server', identity: 'a'.repeat(64) }
      const target = 'linux-x64'
      const optionalUpdate = { version: '1.2.1', recommended: '1.2.3', target }
      let installed = feature === 'repository'
      let downloaded = false
      let upgraded = false
      globalThis.runtimeRequests = []
      for (const [channel, handler] of Object.entries({
        'lexora:buddy:spaces:list': () => [space],
        'lexora:app:workspace-runtime:access': (_, input) => {
          if (input.spaceId !== space.id || input.directoryId !== space.primaryDirectory.id || input.revision !== space.primaryDirectory.revision)
            return { status: 'failed', reason: 'directory' }
          globalThis.runtimeRequests.push([input.feature ?? 'base', input.install ?? 'check'])
          if (!installed) {
            if (input.install !== target)
              return { status: 'install', target, cached: true }
            installed = true
          }
          if (input.feature === feature && input.install === target && downloaded)
            upgraded = true
          if (upgraded)
            return { status: 'ready' }
          return input.feature ? { status: 'update', target, feature } : { status: 'ready', optionalUpdate }
        },
        'lexora:app:workspace-runtime:manage': (_, action) => {
          globalThis.runtimeRequests.push([action.type, action.target])
          if (feature === 'search' && globalThis.runtimeRequests.filter(([type]) => type === 'download').length === 1)
            return { status: 'failed', reason: 'download' }
          downloaded = action.type === 'download' && action.target === target
          return downloaded ? { status: 'done' } : { status: 'failed', reason: 'cache' }
        },
      })) {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, handler)
      }
    }, { space, feature })
    await page.reload()
    await expect(page.getByText('兼容工作区', { exact: true }).first()).toBeVisible()
    const toggle = page.getByTestId('context-panel-toggle')
    if (await toggle.getAttribute('aria-expanded') === 'false')
      await toggle.click()
    await page.getByTestId('task-context-open-files').click()
    const panel = page.getByTestId('task-context-panel')
    const prompt = panel.getByTestId('workspace-runtime-prompt')
    const file = panel.getByTestId('context-file-tree').locator('[data-path="hello.txt"]')
    const requests = () => app.evaluate(() => globalThis.runtimeRequests)
    if (feature === 'search')
      await prompt.getByRole('button', { name: '安装并加载文件' }).click()
    await expect(file).toBeVisible()
    await expect(prompt).toHaveCount(0)
    await panel.locator('[data-file-sidebar="runtime"]').click()
    await expect(prompt).toContainText('当前版本 v1.2.1 可以继续使用，也可更新至 v1.2.3')
    await prompt.getByRole('button', { name: '返回文件' }).click()
    await expect(file).toBeVisible()
    expect(await requests()).toEqual(feature === 'search' ? [['base', 'check'], ['base', 'linux-x64']] : [['base', 'check']])
    if (feature === 'repository')
      await installRepositoryPlugin(app, page, testInfo)
    const entry = panel.locator(`[data-file-sidebar="${feature === 'search' ? 'search' : 'tests.repository.changes'}"]`)
    await entry.click()
    await expect(prompt).toContainText(feature === 'search' ? '不支持目录搜索' : '不支持 Git 仓库操作')
    await expect(panel.locator('.directory-search')).toHaveCount(0)
    await expect(page.locator('iframe[data-extension-view]')).toHaveCount(0)
    expect((await requests()).at(-1)).toEqual([feature, 'check'])
    await panel.screenshot({ animations: 'disabled', path: testInfo.outputPath(`runtime-${feature}.png`) })
    if (feature === 'search') {
      await prompt.getByRole('button', { name: '更新并继续' }).click()
      await expect(prompt.getByRole('alert')).toContainText('下载运行包失败')
    }
    await prompt.getByRole('button', { name: '返回文件' }).click()
    await expect(file).toBeVisible()
    if (feature === 'search')
      await entry.click()
    else
      await page.locator('[data-header-launcher="tests.repository.graph"]').click()
    await expect(prompt.getByRole('button', { name: '更新并继续' })).toBeVisible()
    await expect(page.locator('iframe[data-extension-view]')).toHaveCount(0)
    await prompt.getByRole('button', { name: '更新并继续' }).click()
    await expect(prompt).toHaveCount(0)
    expect((await requests()).slice(-3)).toEqual([[feature, 'check'], ['download', 'linux-x64'], [feature, 'linux-x64']])
    if (feature === 'search') {
      const query = panel.getByPlaceholder('搜索文件内容')
      await expect(query).toBeFocused()
      await query.fill('example')
      await expect(panel.locator('[data-result-path="hello.txt"]').first()).toBeVisible()
      await expect(panel.locator('[data-file-sidebar="runtime"]')).toHaveCount(0)
    }
    else {
      await expect(page.frameLocator('iframe[data-extension-view]:visible').locator('body')).toContainText('Initial workspace')
    }
  })
}

test('chat opens bound files in one directory, and an installed extension can only open listed changes', async ({ buddy }, testInfo) => {
  await withArtifactPreview(buddy, {
    label: 'git-workbench',
    markdown: '[Settings](settings.ts#L3)\n\n[Model](model.ts)\n\nSee [Notes](README.md) for details.',
    async prepare(directory) {
      const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgSign=false', ...args], { cwd: directory })
      await fs.writeFile(path.join(directory, 'README.md'), '# Notes\n')
      await fs.writeFile(path.join(directory, 'settings.ts'), 'export const wrap = true\n\nexport const preview = false\n')
      git('init', '--quiet', '--initial-branch=main', '--template=')
      git('add', 'README.md', 'settings.ts')
      git('commit', '--quiet', '-m', 'Start workspace')
      git('switch', '--quiet', '-c', 'model')
      await fs.writeFile(path.join(directory, 'model.ts'), 'export const version = 1\n')
      git('add', 'model.ts')
      git('commit', '--quiet', '-m', 'Add model')
      git('switch', '--quiet', 'main')
      git('merge', '--no-ff', '--quiet', 'model', '-m', 'Merge model')
      await fs.appendFile(path.join(directory, 'model.ts'), 'export const editable = true\n')
      await fs.mkdir(path.join(directory, 'src', 'models'), { recursive: true })
      await fs.writeFile(path.join(directory, 'src', 'models', 'user.ts'), 'export const id = 1\n')
      git('add', 'src')
      await fs.writeFile(path.join(directory, 'src', 'models', 'account.ts'), 'export const name = "account"\n')
      return ['README.md']
    },
  }, async ({ app, page, directory }) => {
    const link = name => page.locator('.buddy-chat-markdown a').filter({ hasText: name })
    const tabs = page.locator('[data-file-tab]')
    await page.locator('.buddy-chat-markdown a').filter({ hasText: /^(?:Settings|Model)$/ }).evaluateAll(links => links.forEach(link => link.click()))
    await expect(tabs).toHaveCount(2)
    await link('Notes').click()
    await expect(tabs).toHaveCount(3)
    await expect(tabs.last()).toHaveAttribute('data-file-tab', 'README.md')
    await expect(page.locator('.desktop-artifact-context-surface:visible')).toHaveCount(0)
    await link('Settings').click()
    await expect(tabs.first()).toHaveAttribute('data-file-tab', 'settings.ts')
    await expect(tabs.first().getByRole('tab')).toHaveAttribute('aria-selected', 'true')
    await page.getByTestId('task-context-panel').screenshot({ path: testInfo.outputPath('chat-files.png') })
    await expect(tabs).toHaveCount(3)
    await page.getByTestId('context-panel-maximize').click()
    const index = path.join(directory, '.git', 'index')
    const before = await fs.readFile(index)
    const changes = page.locator('[data-file-sidebar="tests.repository.changes"]')
    const graphAction = page.locator('[data-header-launcher="tests.repository.graph"]')
    await expect(changes).toHaveCount(0)
    await expect(graphAction).toHaveCount(0)
    await installRepositoryPlugin(app, page, testInfo)
    if (await page.getByTestId('context-panel-maximize').getAttribute('aria-pressed') === 'false')
      await page.getByTestId('context-panel-maximize').click()
    await changes.click()
    const frame = page.frameLocator('iframe[data-extension-view]:visible')
    const unchanged = frame.getByRole('button', { name: 'README.md', exact: true })
    await unchanged.click()
    await expect(unchanged).toHaveAttribute('data-opened', 'false')
    await expect(tabs.first().getByRole('tab')).toHaveAttribute('aria-selected', 'true')
    await fs.writeFile(path.join(directory, 'fresh.ts'), 'export const fresh = 1')
    await expect(frame.getByRole('button', { name: 'fresh.ts', exact: true })).toBeVisible()
    await frame.getByRole('button', { name: 'model.ts', exact: true }).click()
    await expect(page.locator('[data-file-tab="model.ts"] [role=tab]')).toHaveAttribute('aria-selected', 'true')
    await graphAction.click()
    const graph = frame.getByText('Merge model', { exact: false })
    await expect(graph).toBeVisible()
    expect(await fs.readFile(index)).toEqual(before)
    await page.evaluate(() => window.lexoraDesktop.extensions.enable('tests.repository', false))
    await expect(graphAction).toHaveCount(0)
    await expect(graph).toHaveCount(0)
    await expect(page.locator('.file-workbench')).toBeVisible()
    await expect(changes).toHaveCount(0)
    await page.evaluate(() => window.lexoraDesktop.extensions.enable('tests.repository', true))
    await expect(changes).toBeVisible()
    await expect(graphAction).toBeVisible()
    await page.evaluate(() => window.lexoraDesktop.extensions.uninstall('tests.repository'))
    await expect(graphAction).toHaveCount(0)
    await expect(changes).toHaveCount(0)
  })
})

test('file tabs keep documents and only open a separate resource tab on request', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('file-tabs')
  const directory = path.join(instance.home, 'Lexora')
  const source = path.join(directory, 'src')
  await fs.mkdir(source, { recursive: true })
  await fs.writeFile(path.join(directory, 'README.md'), '# Lexora\n')
  await fs.writeFile(path.join(directory, 'preview.md'), '# Preview from tree\n')
  await fs.writeFile(path.join(directory, 'settings.ts'), 'export const wrap = true\n')
  await fs.writeFile(path.join(source, 'settings.ts'), 'export const app = "Lexora"\n\nexport function openFile(path: string) {\n  return { path, preview: false }\n}\n')
  const { app, page, diagnostics } = await instance.launch()
  await createSpace(app, page, directory)
  await page.locator('.desktop-workbench-area__tasks .tiptap').click()
  await page.keyboard.press('Control+Shift+P')
  await page.getByPlaceholder('输入命令名称').fill('文件')
  await page.getByPlaceholder('输入命令名称').press('Enter')
  const area = page.locator('.file-workbench')
  const row = name => area.locator(`[data-path="${name}"]`)
  const tabs = area.locator('[data-file-tab]')
  await row('README.md').click()
  await expect(tabs).toHaveCount(1)
  await page.setViewportSize({ width: 1590, height: 850 })
  await row('settings.ts').click()
  await expect(tabs).toHaveCount(2)
  await row('README.md').click()
  await expect(tabs).toHaveCount(2)
  await expect(tabs.first().getByRole('tab')).toHaveAttribute('aria-selected', 'true')
  await page.getByTestId('context-panel-maximize').click()
  const external = page.locator('.desktop-task-context-panel__tab-select')
  await expect(external).toHaveCount(1)
  await row('preview.md').click({ button: 'right' })
  const preview = page.locator('.n-dropdown-menu:visible').getByText('在新标签页中预览', { exact: true })
  await expect(preview).toBeVisible()
  await page.locator('.n-dropdown-menu:visible').screenshot({ path: testInfo.outputPath('tree-menu.png'), animations: 'disabled' })
  await preview.click()
  await expect(external).toHaveCount(2)
  await expect(external.last()).toContainText('preview.md')
  await expect(page.getByRole('heading', { name: 'Preview from tree' })).toBeVisible()
  await external.last().click({ button: 'middle' })
  await expect(external).toHaveCount(1)
  await expect(tabs).toHaveCount(2)
  await expect(tabs.first().getByRole('tab')).toHaveAttribute('aria-selected', 'true')
  for (let i = 0; i < 2; i++) {
    await tabs.last().click({ button: 'right' })
    const menu = page.locator('.n-dropdown-menu:visible')
    await expect(menu).toBeVisible()
    await expect(tabs.last().getByRole('tab')).not.toBeFocused()
    if (i === 0)
      await menu.screenshot({ path: testInfo.outputPath('tab-menu.png'), animations: 'disabled' })
    await preview.click()
    await expect(external).toHaveCount(2)
    await expect(external.last()).toHaveAttribute('aria-selected', 'true')
    await expect(external.last()).toContainText('settings.ts')
    await expect(page.getByTestId('workbench-text-editor').locator('.view-lines')).toContainText('const wrap')
    await external.first().click()
    await expect(tabs).toHaveCount(2)
    await expect(tabs.first().getByRole('tab')).toHaveAttribute('aria-selected', 'true')
  }
  await external.last().click({ button: 'middle' })
  await expect(external).toHaveCount(1)
  await area.locator('[data-file-sidebar="search"]').click()
  const query = area.getByPlaceholder('搜索文件内容')
  await query.fill('openFile')
  const result = area.locator('[data-result-path="src/settings.ts"]')
  await expect(result).toContainText('openFile')
  await result.click()
  await expect(tabs).toHaveCount(3)
  const editor = page.getByTestId('workbench-text-editor').filter({ visible: true })
  await expect(editor.locator('.view-lines')).toContainText('openFile')
  await expect(editor.locator('.selected-text').first()).toBeAttached()
  await area.screenshot({ path: testInfo.outputPath('file-search.png') })
  await area.locator('[data-file-sidebar="files"]').click()
  await expect(row('src/settings.ts')).toHaveAttribute('aria-selected', 'true')
  if (await page.getByTestId('context-panel-maximize').getAttribute('aria-pressed') === 'false')
    await page.getByTestId('context-panel-maximize').click()
  await page.getByTestId('task-context-panel').screenshot({ path: testInfo.outputPath('file-tabs.png') })
  await tabs.last().getByRole('tab').press('ArrowLeft')
  await expect(tabs.nth(1).getByRole('tab')).toHaveAttribute('aria-selected', 'true')
  await expect(tabs.nth(1).getByRole('tab')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(tabs.last().getByRole('tab')).toHaveAttribute('aria-selected', 'true')
  await expect(editor.locator('.view-lines')).toContainText('openFile')
  await area.getByRole('button', { name: '在文件中查找' }).click()
  const widget = editor.locator('.find-widget.visible')
  await expect(widget).toBeVisible()
  const input = await widget.locator('.find-part .monaco-inputbox').boundingBox()
  const close = await widget.locator('.codicon-widget-close').boundingBox()
  expect(Math.abs(input.y + input.height / 2 - close.y - close.height / 2)).toBeLessThan(1)
  await widget.screenshot({ path: testInfo.outputPath('file-find.png') })
  const word = widget.locator('.codicon-whole-word').first()
  await word.hover()
  await expect(page.locator('.monaco-hover:visible')).toContainText('全字匹配')
  expect(await word.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
  })).toBe(true)
  await page.keyboard.press('Escape')
  await editor.locator('.view-lines').click()
  await page.keyboard.press('Control+p')
  const names = area.getByPlaceholder('按文件名搜索')
  await names.fill('src/settings')
  await expect(result).toHaveCount(1)
  await names.press('Enter')
  await expect(tabs).toHaveCount(3)
  await editor.locator('.view-lines').click()
  await page.keyboard.press('Control+w')
  await expect(tabs).toHaveCount(2)
  await expect(tabs.last()).toHaveAttribute('data-file-tab', 'settings.ts')
  await instance.stop()
  const { page: restored } = await instance.launch()
  const toggle = restored.getByTestId('context-panel-toggle')
  if (await toggle.getAttribute('aria-expanded') === 'false')
    await toggle.click()
  await expect(restored.locator('[data-file-tab]')).toHaveCount(2)
  await expect(restored.locator('[data-file-tab="settings.ts"] [role=tab]')).toHaveAttribute('aria-selected', 'true')
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('file breadcrumbs navigate headings and declarations and closing tabs keeps the pointer stable', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('file-outline')
  const directory = path.join(instance.home, 'project')
  await fs.mkdir(directory)
  const files = {
    'README.md': `# Lexora\n\n## Usage\n\n~~~md\n## Example\n~~~\n\n${'Example paragraph.\n\n'.repeat(45)}### Documents\n\n${'Read more.\n\n'.repeat(40)}`,
    'index.js': 'const hint = "function notCode() {}"\nexport class Manager {\n  openFile() {}\n}\nexport const start = () => 42\n',
    'Library.java': 'class Library {\n  // void hidden() {}\n  String text = "class Fake {}";\n  public void run() { if (true) { load(); } }\n}\n',
    'notes.txt': 'Not an outline',
    'editor.settings.ts': 'export interface EditorSettings {\n  theme: string\n}\n',
  }
  for (const [name, text] of Object.entries(files))
    await fs.writeFile(path.join(directory, name), text)
  const { app, page, diagnostics } = await instance.launch()
  await page.setViewportSize({ width: 1590, height: 850 })
  await createSpace(app, page, directory)
  await page.locator('.desktop-workbench-area__tasks .tiptap').click()
  await page.keyboard.press('Control+Shift+P')
  await page.getByPlaceholder('输入命令名称').fill('文件')
  await page.getByPlaceholder('输入命令名称').press('Enter')
  const area = page.locator('.file-workbench')
  const row = name => area.locator(`[data-path="${name}"]`)
  const tabs = area.locator('[data-file-tab]')
  const outline = area.getByRole('button', { name: '文件大纲' })
  const symbols = page.locator('.file-outline [role=treeitem]')
  const editor = page.getByTestId('workbench-text-editor').filter({ visible: true })
  await row('README.md').click()
  if (await page.getByTestId('context-panel-maximize').getAttribute('aria-pressed') === 'false')
    await page.getByTestId('context-panel-maximize').click()
  await expect(area.locator('.file-tabs').getByTestId('document-mode-source')).toBeVisible()
  await tabs.first().getByRole('tab').press('Control+Shift+O')
  await expect(symbols).toHaveCount(3)
  await expect(page.getByRole('tree', { name: '文件大纲' })).toBeFocused()
  await expect(symbols.last()).toHaveText(/Documents99/)
  await symbols.nth(1).getByRole('button').click()
  await expect(symbols).toHaveCount(2)
  await symbols.nth(1).getByRole('button').click()
  await page.screenshot({ path: testInfo.outputPath('file-outline.png') })
  const preview = area.locator('.desktop-document-content__markdown')
  await symbols.last().click()
  await expect(preview.getByRole('heading', { name: 'Documents' })).toBeInViewport()
  await expect(editor).toHaveCount(0)
  const contents = area.getByRole('button', { name: '显示目录' })
  await contents.click()
  await expect(symbols.last()).toHaveAttribute('aria-current', 'location')
  await page.getByRole('button', { name: '固定大纲' }).click()
  await expect(area.getByRole('button', { name: '取消固定' })).toBeVisible()
  const pinned = area.locator('.file-outline--pinned')
  const handle = pinned.getByText('文件大纲', { exact: true })
  const start = await handle.boundingBox()
  const bounds = await preview.boundingBox()
  await handle.hover()
  await page.mouse.down()
  await page.mouse.move(bounds.x + bounds.width + 80, bounds.y + 220, { steps: 5 })
  await page.mouse.up()
  await expect.poll(async () => (await handle.boundingBox()).x).toBeGreaterThan(start.x)
  const moved = await pinned.boundingBox()
  expect(moved.x + moved.width).toBeLessThanOrEqual(bounds.x + bounds.width)
  const slider = pinned.getByRole('slider', { name: '透明度' })
  const opaque = await pinned.evaluate(el => getComputedStyle(el).backgroundColor)
  await slider.press('ArrowLeft')
  await expect(pinned).not.toHaveCSS('background-color', opaque)
  await expect(pinned).toHaveCSS('opacity', '1')
  await contents.click()
  await expect(pinned).toHaveCount(0)
  await contents.click()
  await expect(slider).toHaveValue('0.95')
  await expect.poll(() => pinned.boundingBox()).toEqual(moved)
  await page.setViewportSize({ width: 1260, height: 850 })
  await expect.poll(async () => (await pinned.boundingBox()).width).toBeLessThan(moved.width)
  await page.setViewportSize({ width: 1590, height: 850 })
  await expect.poll(async () => (await pinned.boundingBox()).width).toBe(moved.width)
  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { theme: { id: 'lexora.themes.classic-dark' } } }))
  const modes = area.locator('.file-tabs')
  await modes.getByTestId('document-mode-source').click()
  await expect(editor.locator('.view-lines')).toContainText('Documents')
  await expect(symbols.last()).toHaveAttribute('aria-current', 'location')
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('file-outline-pinned.png') })
  await modes.getByTestId('document-mode-preview').click()
  await symbols.nth(1).click()
  await expect(preview.getByRole('heading', { name: 'Usage' })).toBeInViewport()
  await modes.getByTestId('document-mode-edit').click()
  await expect(editor.locator('.view-lines')).toContainText('Usage')
  await symbols.last().click()
  await expect(editor.locator('.selected-text').first()).toBeAttached()
  await contents.click()
  await expect(symbols).toHaveCount(0)
  for (const [name, label, count] of [['index.js', 'openFile', 4], ['Library.java', 'run', 2], ['editor.settings.ts', 'theme', 2]]) {
    await row(name).click()
    await expect(editor.locator('.view-lines')).toContainText(label)
    await outline.click()
    await expect(symbols).toHaveCount(count)
    await symbols.filter({ hasText: label }).click()
    await expect(editor.locator('.selected-text').first()).toBeAttached()
  }
  await row('notes.txt').click()
  await expect(outline).toHaveCount(0)
  const close = tabs.first().locator('.file-tab__close')
  const before = await close.boundingBox()
  await close.hover()
  expect(await close.boundingBox()).toEqual(before)
  await close.click()
  await expect(tabs).toHaveCount(4)
  expect((await close.boundingBox()).x).toBeCloseTo(before.x, 0)
  await page.mouse.click(before.x + before.width / 2, before.y + before.height / 2)
  await expect(tabs).toHaveCount(3)
  await expect(tabs.first()).toHaveAttribute('data-file-tab', 'Library.java')
  await expect(tabs.last().getByRole('tab')).toHaveAttribute('aria-selected', 'true')
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('directory search previews scoped edits and rejects stale results', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('directory-search')
  const directory = path.join(instance.home, 'project')
  await fs.mkdir(directory, { recursive: true })
  const source = path.join(directory, 'demo.ts')
  const others = path.join(directory, 'other.ts')
  await fs.writeFile(path.join(directory, '.gitignore'), 'ignored.ts\n')
  await fs.writeFile(path.join(directory, 'ignored.ts'), 'api9')
  await fs.writeFile(path.join(directory, 'demo.md'), 'api8')
  await fs.writeFile(source, '💡\r\n中 API5 api7 otherapi6\r\n')
  await fs.writeFile(others, 'api1')
  const { app, page, diagnostics } = await instance.launch()
  await createSpace(app, page, directory)
  await page.locator('.desktop-workbench-area__tasks .tiptap').click()
  await page.keyboard.press('Control+Shift+P')
  await page.getByPlaceholder('输入命令名称').fill('文件')
  await page.getByPlaceholder('输入命令名称').press('Enter')
  const area = page.locator('.file-workbench')
  await area.locator('[data-path="demo.ts"]').click()
  await page.getByTestId('context-panel-maximize').click()
  await area.locator('[data-file-sidebar=search]').click()
  const search = area.locator('.directory-search')
  const action = name => search.getByRole('button', { name, exact: true })
  const query = search.getByPlaceholder('搜索文件内容')
  const results = search.locator('[data-result-path]')
  await query.fill('api')
  await expect(results).toHaveCount(5)
  await action('正则表达式').click()
  await query.fill('api(\\d)')
  await action('全字匹配').click()
  await expect(results).toHaveCount(4)
  await action('搜索范围').click()
  const include = search.getByRole('textbox', { name: '包含文件' })
  await include.fill('*.ts')
  await include.press('Enter')
  await include.fill('')
  await include.press('ArrowUp')
  await expect(include).toHaveValue('*.ts')
  await expect(results).toHaveCount(3)
  await action('使用忽略规则').click()
  await expect(results).toHaveCount(4)
  await search.getByRole('textbox', { name: '排除文件' }).fill('ignored.*')
  await expect(results).toHaveCount(3)
  await action('仅搜索已打开的文件').click()
  await expect(results).toHaveCount(2)
  await action('替换').click()
  await search.getByPlaceholder('替换', { exact: true }).fill('server$1')
  await action('保留大小写').click()
  await expect(results.first().locator('ins')).toHaveText('SERVER5')
  await expect(results.last().locator('ins')).toHaveText('server7')
  await search.screenshot({ path: testInfo.outputPath('advanced-search.png') })
  await action('全部折叠').click()
  await expect(results).toHaveCount(0)
  await action('全部展开').click()
  await results.first().hover()
  await search.locator('.match-row').filter({ hasText: 'SERVER5' }).getByRole('button', { name: '替换', exact: true }).click()
  await expect.poll(() => fs.readFile(source, 'utf8')).toBe('💡\r\n中 SERVER5 api7 otherapi6\r\n')
  await expect(results).toHaveCount(1)
  await action('仅搜索已打开的文件').click()
  await expect(results).toHaveCount(2)
  await action('全部替换').click()
  await expect(search).toContainText('替换 2 个文件中的 2 处匹配')
  await fs.writeFile(others, 'external')
  await action('确认替换').click()
  await expect(page.getByText(/已跳过 1 个文件/)).toBeVisible()
  expect(await fs.readFile(source, 'utf8')).toBe('💡\r\n中 SERVER5 server7 otherapi6\r\n')
  expect(await fs.readFile(others, 'utf8')).toBe('external')
  expect(await fs.readFile(path.join(directory, 'ignored.ts'), 'utf8')).toBe('api9')
  await expect(search).toContainText('无匹配项')
  const editor = area.getByTestId('workbench-text-editor')
  await area.getByTestId('document-mode-edit').click()
  const autoSave = area.getByRole('switch', { name: '自动保存', exact: true })
  if (await autoSave.isChecked())
    await autoSave.click()
  await expect(editor.locator('.view-lines')).toContainText('SERVER5')
  await editor.locator('.view-lines').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText('Pending draft')
  await expect(area.locator('.file-editor')).toHaveAttribute('data-dirty', 'true')
  await query.fill('server7')
  await search.getByPlaceholder('替换', { exact: true }).fill('updated')
  await expect(results.locator('ins')).toHaveText('updated')
  await action('全部替换').click()
  await action('确认替换').click()
  await expect(page.getByText(/已跳过 1 个文件.*demo\.ts/)).toBeVisible()
  await expect(editor.locator('.view-lines')).toContainText('Pending draft')
  expect(await fs.readFile(source, 'utf8')).toBe('💡\r\n中 SERVER5 server7 otherapi6\r\n')
  await area.locator('[data-file-tab="demo.ts"]').click({ button: 'right' })
  await page.locator('.n-dropdown-menu:visible').getByText('在新标签页中预览', { exact: true }).click()
  await expect(page.getByTestId('workbench-text-editor').filter({ visible: true }).locator('.view-lines')).toContainText('Pending draft')
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('file editor distinguishes external deletion and recovers without losing unsaved edits', async ({ buddy }) => {
  const instance = await buddy.createInstance('file-missing-recovery')
  const directory = path.join(instance.home, 'documents')
  const source = path.join(directory, 'README.md')
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(source, 'Original document.\n')
  const { app, page, diagnostics } = await instance.launch()
  await createSpace(app, page, directory)
  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { contextPanelMode: 'independent' } }))
  const toggle = page.getByTestId('context-panel-toggle')
  if (await toggle.getAttribute('aria-expanded') === 'false')
    await toggle.click()
  await page.getByTestId('task-context-open-files').click()
  await page.getByTestId('file-space-picker').getByRole('button', { name: /文件树验收/ }).click()
  await page.getByTestId('context-file-tree').locator('[data-path="README.md"]').click()
  await page.getByTestId('document-mode-edit').click()
  const editor = page.getByTestId('workbench-text-editor')
  await expect(editor.locator('.view-lines')).toContainText('Original document.')
  await editor.locator('.view-lines').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText('Keep this draft.')
  await expect(page.locator('.file-editor')).toHaveAttribute('data-dirty', 'true')
  await fs.rm(source)
  await expect(page.locator('.file-editor__error')).toContainText('文件已被移动或删除')
  await expect(editor.locator('.view-lines')).toContainText('Keep this draft.')
  await expect(page.locator('.file-editor')).toHaveAttribute('data-dirty', 'true')
  await fs.writeFile(source, 'Restored outside.\n')
  await expect(page.locator('.file-editor__error')).toHaveCount(0)
  await expect(page.locator('.file-editor__conflict')).toContainText('Restored outside.')
  await expect(editor.locator('.view-lines')).toContainText('Keep this draft.')
  await expect(page.locator('.file-editor')).toHaveAttribute('data-dirty', 'true')
  expect(await fs.readFile(source, 'utf8')).toBe('Restored outside.\n')
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('copy path uses native clipboard text independently from file copy and cut', async ({ buddy }) => {
  const instance = await buddy.createInstance('file-copy-path')
  const directory = path.join(instance.home, process.platform === 'win32' ? 'documents' : 'documents\\draft')
  await Promise.all(['资料', 'copied', 'moved'].map(name => fs.mkdir(path.join(directory, name), { recursive: true })))
  const name = '合同 草稿.txt'
  const source = path.join(directory, '资料', name)
  await fs.writeFile(source, 'clipboard contract')
  const { app, page, diagnostics } = await instance.launch()
  await createSpace(app, page, directory)
  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { contextPanelMode: 'independent' } }))
  const toggle = page.getByTestId('context-panel-toggle')
  if (await toggle.getAttribute('aria-expanded') === 'false')
    await toggle.click()
  await page.getByTestId('task-context-open-files').click()
  await page.getByTestId('file-space-picker').getByRole('button', { name: /文件树验收/ }).click()
  const tree = page.getByTestId('context-file-tree')
  const row = name => tree.locator(`[data-path="${name}"]`)
  await expect(page.getByTestId('task-context-panel').getByRole('tab', { name: path.basename(directory), exact: true })).toBeVisible()
  await row('资料').click()
  await expect(row(`资料/${name}`)).toBeVisible()
  async function command(target, label) {
    await row(target).click({ button: 'right' })
    const menu = page.locator('.n-dropdown-menu:visible')
    await menu.getByText(label, { exact: true }).click()
    await expect(menu).toBeHidden()
  }
  const readClipboard = () => app.evaluate(({ clipboard }) => clipboard.readText())
  await app.evaluate(({ clipboard }) => clipboard.writeText('preserve existing text'))
  await command(`资料/${name}`, '复制')
  expect(await readClipboard()).toBe('preserve existing text')
  await command(`资料/${name}`, '复制路径')
  await expect.poll(readClipboard).toBe(source)
  await command('资料', '复制路径')
  await expect.poll(readClipboard).toBe(path.join(directory, '资料'))
  await command('copied', '粘贴')
  await expect.poll(() => fs.readFile(path.join(directory, 'copied', name), 'utf8')).toBe('clipboard contract')
  expect(await fs.readFile(source, 'utf8')).toBe('clipboard contract')
  await command(`资料/${name}`, '剪切')
  expect(await readClipboard()).toBe(path.join(directory, '资料'))
  await command('copied', '复制路径')
  await command('moved', '粘贴')
  await expect.poll(() => fs.readFile(path.join(directory, 'moved', name), 'utf8')).toBe('clipboard contract')
  await expect.poll(() => fs.access(source).then(() => true, () => false)).toBe(false)
  expect(await readClipboard()).toBe(path.join(directory, 'copied'))
  const target = await page.evaluate(async () => {
    const spaces = await window.lexoraDesktop.localChat.spaces.list()
    const space = spaces.find(space => space.name === '文件树验收')
    return { spaceId: space.id, directoryId: space.primaryDirectory.id, revision: space.primaryDirectory.revision, path: 'copied/合同 草稿.txt' }
  })
  await app.evaluate(({ clipboard }) => clipboard.writeText('unchanged on denied path'))
  for (const input of [{ ...target, revision: target.revision + 1 }, { ...target, path: '../outside.txt' }]) {
    await expect(page.evaluate(input => window.lexoraDesktop.localChat.spaces.copyFilePath(input), input)).rejects.toThrow()
    expect(await readClipboard()).toBe('unchanged on denied path')
  }
  await page.evaluate(spaceId => window.lexoraDesktop.localChat.spaces.delete(spaceId), target.spaceId)
  await expect(page.evaluate(input => window.lexoraDesktop.localChat.spaces.copyFilePath(input), target)).rejects.toThrow()
  expect(await readClipboard()).toBe('unchanged on denied path')
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('file loading stays local while directories and documents arrive independently', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('file-loading')
  const directory = path.join(instance.home, 'documents')
  await fs.mkdir(path.join(directory, 'src'), { recursive: true })
  await fs.writeFile(path.join(directory, 'README.md'), 'Available while the folder loads.\n')
  await fs.writeFile(path.join(directory, 'src', 'index.ts'), 'export const ready = true\n')
  const { app, page, diagnostics } = await instance.launch()
  await page.setViewportSize({ width: 1440, height: 960 })
  await createSpace(app, page, directory)
  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { contextPanelMode: 'independent' } }))
  await app.evaluate(({ ipcMain }) => {
    const list = 'lexora:buddy:space-files:list'
    const read = 'lexora:buddy:spaces:document:read'
    globalThis.fileLoadingGates = new Map([
      [`${list}:`, Promise.withResolvers()],
      [`${list}:src`, Promise.withResolvers()],
      [`${read}:README.md`, Promise.withResolvers()],
    ])
    for (const channel of [list, read]) {
      const original = ipcMain._invokeHandlers.get(channel)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (event, input) => {
        await globalThis.fileLoadingGates.get(`${channel}:${input.path}`)?.promise
        return original(event, input)
      })
    }
  })
  const toggle = page.getByTestId('context-panel-toggle')
  if (await toggle.getAttribute('aria-expanded') === 'false')
    await toggle.click()
  await page.getByTestId('task-context-open-files').click()
  await page.getByTestId('file-space-picker').getByRole('button', { name: /文件树验收/ }).click()
  const fileTabs = page.getByTestId('task-context-panel').getByRole('tab', { name: path.basename(directory), exact: true })
  await expect(fileTabs).toHaveAttribute('aria-selected', 'true')
  const tree = page.getByTestId('context-file-tree')
  const placeholder = page.locator('.workspace-explorer .desktop-file-loading__placeholder')
  await expect(tree).toHaveAttribute('aria-busy', 'true')
  await expect(placeholder).toBeVisible()
  await app.evaluate(() => globalThis.fileLoadingGates.get('lexora:buddy:space-files:list:').resolve())
  const src = tree.locator('[data-path="src"]')
  const readme = tree.locator('[data-path="README.md"]')
  await expect(readme).toBeVisible()
  await expect(placeholder).toHaveCount(0)
  await testInfo.attach('directory-tab', { body: await page.getByTestId('task-context-panel').screenshot(), contentType: 'image/png' })
  await src.click()
  await expect(src).toHaveAttribute('aria-busy', 'true')
  await expect(src.locator('.is-loading, .explorer-loading')).toBeVisible()
  await expect(readme).toBeVisible()
  await readme.click()
  await expect(page.locator('.desktop-file-loading__placeholder')).toBeVisible()
  await app.evaluate(() => globalThis.fileLoadingGates.get('lexora:buddy:spaces:document:read:README.md').resolve())
  await expect(page.locator('.file-editor')).toContainText('Available while the folder loads.')
  await expect(src).toHaveAttribute('aria-busy', 'true')
  await src.click()
  await page.getByTestId('context-add-tab').click()
  await page.getByRole('menuitem', { name: '文件', exact: true }).click()
  await page.getByTestId('file-space-picker').getByRole('button', { name: /文件树验收/ }).click()
  await expect(src).not.toHaveAttribute('aria-busy', 'true')
  await src.click()
  await expect(src).toHaveAttribute('aria-busy', 'true')
  await app.evaluate(() => globalThis.fileLoadingGates.get('lexora:buddy:space-files:list:src').resolve())
  await expect(tree.locator('[data-path="src/index.ts"]')).toBeVisible()
  await expect(fileTabs).toHaveCount(2)
  await fileTabs.first().click()
  await expect(src).not.toHaveAttribute('aria-busy', 'true')
  await expect(tree.locator('[data-path="src/index.ts"]')).toHaveCount(0)
  await src.click()
  await expect(tree.locator('[data-path="src/index.ts"]')).toBeVisible()
  await fs.writeFile(path.join(directory, 'src', 'external.ts'), 'export const external = true\n')
  await expect(tree.locator('[data-path="src/external.ts"]')).toBeVisible()
  await expect(page.locator('.file-editor')).toContainText('Available while the folder loads.')
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('markdown links open relative to the source document and reuse its file tabs', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('markdown-links')
  const directory = path.join(instance.home, 'documents')
  const specs = path.join(directory, 'specs')
  await fs.mkdir(path.join(specs, '0001-jobnet-picker'), { recursive: true })
  await fs.writeFile(path.join(specs, 'template.md'), '# Template\n\n[F-0001](0001-jobnet-picker/spec.md)\n\n[Plan](./计划%20A.md?raw=1#detail)\n\n[Outside](../../outside.md)')
  await fs.writeFile(path.join(specs, '0001-jobnet-picker', 'spec.md'), '# Jobnet picker\n\n[Back](../template.md)')
  await fs.writeFile(path.join(specs, '计划 A.md'), '# Plan A\n\n[Implementation](../picker.ts#L101)')
  await fs.writeFile(path.join(directory, 'picker.ts'), `${'\n'.repeat(100)}export const picker = true\n`)
  const { app, page, diagnostics } = await instance.launch()
  await createSpace(app, page, directory)
  const toggle = page.getByTestId('context-panel-toggle')
  if (await toggle.getAttribute('aria-expanded') === 'false')
    await toggle.click()
  await page.getByTestId('task-context-open-files').click()
  const tree = page.getByTestId('context-file-tree')
  await tree.locator('[data-path="specs"]').click()
  await tree.locator('[data-path="specs/template.md"]').click()
  await page.getByTestId('context-panel-maximize').click()
  const preview = page.locator('.desktop-document-content__markdown:visible')
  const tabs = page.locator('[data-file-tab]')
  const link = text => preview.getByRole('link').filter({ hasText: text })
  await link('F-0001').click()
  await expect(preview.getByRole('heading', { name: 'Jobnet picker' })).toBeVisible()
  await expect(tabs).toHaveCount(2)
  await expect(tabs.last()).toHaveAttribute('data-file-tab', 'specs/0001-jobnet-picker/spec.md')
  await page.getByTestId('task-context-panel').screenshot({ path: testInfo.outputPath('markdown-link.png') })
  await link('Back').press('Enter')
  await expect(preview.getByRole('heading', { name: 'Template' })).toBeVisible()
  await expect(tabs.first().getByRole('tab')).toHaveAttribute('aria-selected', 'true')
  await link('Outside').click()
  await expect(page.getByText('无法打开此文件链接，请检查路径和目录权限。')).toBeVisible()
  await expect(tabs).toHaveCount(2)
  await link('Plan').click()
  await expect(preview.getByRole('heading', { name: 'Plan A' })).toBeVisible()
  await expect(tabs.last()).toHaveAttribute('data-file-tab', 'specs/计划 A.md')
  await link('Implementation').click()
  await expect(tabs.last()).toHaveAttribute('data-file-tab', 'picker.ts')
  await expect(page.getByTestId('workbench-text-editor').locator('.view-lines')).toContainText('export const picker')
  await expect(page.locator('.desktop-task-context-panel__tab-select')).toHaveCount(1)
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('markdown preview resolves document images and retries failed media in place', async ({ buddy }) => {
  const instance = await buddy.createInstance('markdown-images')
  const directory = path.join(instance.home, 'documents')
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="64"><rect width="96" height="64" fill="#4f80c0"/></svg>'
  await fs.mkdir(path.join(directory, 'guides'), { recursive: true })
  await fs.mkdir(path.join(directory, '截图'))
  await fs.writeFile(path.join(directory, '截图', 'a b.svg'), svg)
  await fs.writeFile(path.join(directory, '截图', 'later.svg'), 'invalid image')
  await fs.writeFile(path.join(directory, 'guides', 'readme.md'), '# Image guide\n\n![Diagram](../截图/a%20b.svg)\n\n![Later](../截图/later.svg)')
  const { app, page, diagnostics } = await instance.launch()
  await createSpace(app, page, directory)
  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { contextPanelMode: 'independent' } }))
  const toggle = page.getByTestId('context-panel-toggle')
  if (await toggle.getAttribute('aria-expanded') === 'false')
    await toggle.click()
  await page.getByTestId('task-context-open-files').click()
  await page.getByTestId('file-space-picker').getByRole('button', { name: /文件树验收/ }).click()
  const tree = page.getByTestId('context-file-tree')
  await tree.locator('[data-path="guides"]').click()
  await tree.locator('[data-path="guides/readme.md"]').click()
  await page.getByTestId('document-mode-preview').click()
  const preview = page.locator('.desktop-document-content__markdown:visible')
  await expect(preview.getByRole('heading', { name: 'Image guide' })).toBeVisible()
  await expect.poll(() => preview.getByAltText('Diagram').evaluate(element => element.naturalWidth)).toBe(96)
  const error = preview.getByRole('status').filter({ hasText: '图片加载失败' })
  await expect(error).toBeVisible()
  await expect(preview.getByAltText('Later')).toHaveCount(0)
  await fs.writeFile(path.join(directory, '截图', 'later.svg'), svg)
  await error.getByRole('button', { name: '重试', exact: true }).click()
  await expect.poll(() => preview.getByAltText('Later').evaluate(element => element.naturalWidth)).toBe(96)
  await expect(preview.getByRole('status')).toHaveCount(0)
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})
