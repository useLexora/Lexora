import { once } from 'node:events'
import { createServer } from 'node:http'
import path from 'node:path'
import { expect, test, useSyntheticCredentialStorage } from '../fixtures/electron.mjs'

const taskCount = 10_000
const taskId = index => `history-${String(index).padStart(5, '0')}`
const searchTitle = '历史深处的唯一检索目标'
const viewportSelector = '.desktop-task-history-list .v-vl'

async function settleLayout(viewport) {
  await viewport.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

async function collectTaskIds(viewports) {
  const ids = new Set()
  for (const viewport of await viewports.all()) {
    if (!await viewport.isVisible())
      continue
    const budget = await viewport.evaluate((element) => {
      element.scrollTop = 0
      return Math.ceil(element.scrollHeight / Math.max(1, element.clientHeight * 0.75)) + 2
    })
    for (let step = 0; step < Math.min(budget, 1000); step++) {
      await settleLayout(viewport)
      const state = await viewport.evaluate((element) => {
        const ids = [...element.querySelectorAll('[data-task-id]')].map(row => row.dataset.taskId)
        const bottom = element.scrollTop + element.clientHeight >= element.scrollHeight - 1
        if (!bottom)
          element.scrollTop += element.clientHeight * 0.75
        return { ids, bottom }
      })
      state.ids.forEach(id => ids.add(id))
      if (state.bottom)
        break
      if (step + 1 >= Math.min(budget, 1000))
        throw new Error('History traversal exceeded the bounded visible-page budget')
    }
  }
  return [...ids].sort()
}

async function revealRow(viewport, key) {
  const row = viewport.locator(`[data-row-key="${key}"]`)
  await viewport.evaluate((element, last) => element.scrollTop = last ? element.scrollHeight : 0, key.startsWith('more:'))
  for (let step = 0; step < 40; step++) {
    await settleLayout(viewport)
    if (await row.count()) {
      await row.scrollIntoViewIfNeeded()
      await settleLayout(viewport)
      return row
    }
    const bottom = await viewport.evaluate((element) => {
      if (element.scrollTop + element.clientHeight >= element.scrollHeight - 1)
        return true
      element.scrollTop += element.clientHeight * 0.75
      return false
    })
    if (bottom)
      break
  }
  throw new Error(`History row not found: ${key}`)
}

test('10,000-task history pages ordinary tasks without hiding attention, searches old tasks and bounds virtual mounts', async ({ buddy }, testInfo) => {
  test.setTimeout(180_000)
  const instance = await buddy.createInstance('task-history')
  const { app, page, diagnostics } = await instance.launch()
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.localChat.runtime.getStatus()).status), { timeout: 45000 }).toBe('ready')
  const browserWindow = await app.browserWindow(page)
  await browserWindow.evaluate(window => window.setSize(1280, 800))
  const sections = ['pinned', 'spaces', 'tasks']
  const assertHeadersVisible = async (pinned = true) => {
    const headers = page.locator('.desktop-task-sidebar__section-heading')
    await expect(headers).toHaveText(pinned ? ['置顶', '空间', '任务'] : ['空间', '任务'])
    for (const header of await headers.all())
      await expect(header).toBeInViewport({ ratio: 1 })
  }
  await assertHeadersVisible(false)
  const { spaceIds, markId } = await page.evaluate(async () => {
    const api = window.lexoraDesktop.localChat
    const spaces = []
    for (const name of ['历史验收甲', '历史验收乙'])
      spaces.push(await api.spaces.create({ name, memoryScope: 'space_only', primaryDirectory: null }))
    const mark = await api.taskMarks.create({ name: '历史关注', description: '合成验收标记', color: '#3979d6' })
    return { spaceIds: spaces.map(space => space.id), markId: mark.id }
  })
  const markedIndexes = [9993, 9997, 9998]
  const unreadIndexes = [9990, 9994, 9995]
  const pinnedId = taskId(9996)
  const seed = await app.evaluate(({ app }, input) => {
    if (app.getName() !== 'Lexora Buddy Test')
      throw new Error('History seeding requires an isolated test profile')
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(input.databasePath)
    const startedAt = performance.now()
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE')
      const insertTask = db.prepare('INSERT INTO conversations (id, title, space_id, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      const insertBranch = db.prepare('INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES (?, ?, ?)')
      const insertAttention = db.prepare('INSERT INTO task_attention (conversation_id, mark_id, forced_unread) VALUES (?, ?, ?)')
      for (let index = 0; index < input.taskCount; index++) {
        const id = `history-${String(index).padStart(5, '0')}`
        const timestamp = new Date(Date.UTC(2025, 0, 1) - index * 3_600_000).toISOString()
        const spaceId = index % 3 === 0 ? null : input.spaceIds[index % 3 - 1]
        const title = index === 9999 ? input.searchTitle : `合成历史任务 ${String(index).padStart(5, '0')}`
        insertTask.run(id, index === 0 ? `${title} ${'long-identifier'.repeat(12)}` : title, spaceId, `branch-${id}`, timestamp, timestamp)
        insertBranch.run(`branch-${id}`, id, timestamp)
        if (input.markedIndexes.includes(index) || input.unreadIndexes.includes(index))
          insertAttention.run(id, input.markedIndexes.includes(index) ? input.markId : null, Number(input.unreadIndexes.includes(index)))
      }
      db.exec('COMMIT')
      return { count: Number(db.prepare('SELECT COUNT(*) AS count FROM conversations').get().count), elapsedMs: performance.now() - startedAt }
    }
    finally { db.close() }
  }, { databasePath: path.join(instance.home, 'buddy/buddy.sqlite3'), taskCount, spaceIds, markId, markedIndexes, unreadIndexes, searchTitle })
  expect(seed.count).toBe(taskCount)
  await page.evaluate(({ pinnedId, spaceId }) => window.lexoraDesktop.settings.update({
    desktop: {
      taskSidebarPinnedItems: [{ id: pinnedId, kind: 'conversation' }, { id: spaceId, kind: 'space' }],
      taskSidebar: { collapsed: false, collapsedSections: [], collapsedSpaces: [] },
    },
  }), { pinnedId, spaceId: spaceIds[0] })

  await app.evaluate(({ ipcMain }) => {
    const probe = globalThis.taskHistoryProbe = { calls: [] }
    for (const operation of ['list-history', 'search-history']) {
      const channel = `lexora:buddy:conversations:${operation}`
      const handler = ipcMain._invokeHandlers.get(channel)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (event, input) => {
        const call = { operation, input, elapsedMs: null, ids: [], nextCursor: null }
        probe.calls.push(call)
        const startedAt = performance.now()
        try {
          const result = await handler(event, input)
          call.ids = result.items.map(item => operation === 'search-history' ? item.conversationId : item.conversation.id)
          call.nextCursor = result.nextCursor
          call.indexing = result.indexing
          return result
        }
        catch (error) {
          call.error = String(error)
          throw error
        }
        finally { call.elapsedMs = performance.now() - startedAt }
      })
    }
  })
  await page.addInitScript(() => {
    const metrics = window.taskHistoryMetrics = { maxMountedRows: 0, maxMountedTasks: 0 }
    const sample = () => {
      const history = document.querySelector('.desktop-task-sidebar')
      metrics.maxMountedRows = Math.max(metrics.maxMountedRows, history?.querySelectorAll('[data-row-key]').length ?? 0)
      metrics.maxMountedTasks = Math.max(metrics.maxMountedTasks, history?.querySelectorAll('[data-task-id]').length ?? 0)
    }
    document.addEventListener('DOMContentLoaded', () => {
      new MutationObserver(sample).observe(document.body, { childList: true, subtree: true })
      sample()
    }, { once: true })
  })

  const metrics = { taskCount, seed }
  const calls = () => app.evaluate(() => globalThis.taskHistoryProbe.calls)
  const ordinaryCalls = async spaceId => (await calls()).filter(call => call.input.kind === 'ordinary' && call.input.spaceId === spaceId && call.elapsedMs !== null)
  const expectedIds = new Set([...markedIndexes, ...unreadIndexes, 9996].map(taskId))
  const scopes = [null, ...spaceIds]
  const limits = [8, 3, 3]
  try {
    await page.reload()
    const viewport = page.locator(viewportSelector)
    const sectionViewport = section => page.locator(`.desktop-task-sidebar__${section} .v-vl`)
    const scopeViewport = spaceId => sectionViewport(spaceId === null ? 'tasks' : spaceId === spaceIds[0] ? 'pinned' : 'spaces')
    await expect(viewport).toHaveCount(3)
    for (const [scopeIndex, spaceId] of scopes.entries()) {
      const limit = limits[scopeIndex]
      const ids = Array.from({ length: limit }, (_, index) => taskId(index * 3 + scopeIndex))
      await expect.poll(async () => (await ordinaryCalls(spaceId)).at(-1)?.ids).toEqual(ids)
      ids.forEach(id => expectedIds.add(id))
    }
    await expect.poll(async () => (await calls()).some(call => call.input.kind === 'attention' && call.ids.length === 6)).toBe(true)
    expect(await collectTaskIds(viewport)).toEqual([...expectedIds].sort())

    const appendPage = async (scopeIndex) => {
      const spaceId = scopes[scopeIndex]
      const viewport = scopeViewport(spaceId)
      const previous = await ordinaryCalls(spaceId)
      const key = spaceId === null ? 'more:global' : `more:space:${spaceId}`
      const row = await revealRow(viewport, key)
      const button = row.locator('.desktop-task-history-list__more')
      await expect(button).toHaveText('展开显示')
      const before = await viewport.evaluate((element) => {
        const bounds = element.getBoundingClientRect()
        const anchor = [...element.querySelectorAll('[data-row-kind="task"]')].find(row => row.getBoundingClientRect().top >= bounds.top && row.getBoundingClientRect().bottom <= bounds.bottom)
        return { scrollTop: element.scrollTop, key: anchor?.dataset.rowKey, top: anchor?.getBoundingClientRect().top }
      })
      expect(before.key).toBeTruthy()
      await button.click()
      await expect.poll(async () => (await ordinaryCalls(spaceId)).length).toBe(previous.length + 1)
      const latest = (await ordinaryCalls(spaceId)).at(-1)
      expect(latest.error).toBeUndefined()
      expect(latest.input.limit).toBe(10)
      expect(latest.input.cursor).toBe(previous.at(-1).nextCursor)
      const ids = Array.from({ length: 10 }, (_, index) => taskId((limits[scopeIndex] + index) * 3 + scopeIndex))
      expect(latest.ids).toEqual(ids)
      limits[scopeIndex] += 10
      ids.forEach(id => expectedIds.add(id))
      await settleLayout(viewport)
      const after = await viewport.evaluate((element, key) => ({
        scrollTop: element.scrollTop,
        top: element.querySelector(`[data-row-key="${key}"]`)?.getBoundingClientRect().top,
      }), before.key)
      expect(after.top).toBeDefined()
      expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(2)
      expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2)
    }

    await appendPage(1)
    await appendPage(2)
    for (let pageIndex = 0; pageIndex < 10; pageIndex++)
      await appendPage(0)
    expect(await collectTaskIds(viewport)).toEqual([...expectedIds].sort())
    await expect(page.locator('.desktop-task-history-list').getByText(/收起/)).toHaveCount(0)
    const mounted = await page.evaluate(() => window.taskHistoryMetrics)
    expect(mounted.maxMountedRows).toBeLessThanOrEqual(80)
    expect(mounted.maxMountedTasks).toBeLessThan(expectedIds.size)
    await assertHeadersVisible()
    const offsets = await viewport.evaluateAll(elements => elements.map(element => element.scrollTop))
    await sectionViewport('pinned').evaluate(element => element.scrollTop = 0)
    await settleLayout(sectionViewport('pinned'))
    expect(await viewport.evaluateAll(elements => elements.slice(1).map(element => element.scrollTop))).toEqual(offsets.slice(1))
    await assertHeadersVisible()

    expect(expectedIds.has(taskId(9999))).toBe(false)
    await page.locator('.desktop-task-sidebar__search-trigger').click()
    const search = page.locator('.desktop-task-search-dialog')
    const query = search.getByRole('combobox', { name: '搜索任务历史' })
    await expect(query).toBeFocused()
    expect((await search.boundingBox()).height).toBeLessThan(100)
    await query.fill(searchTitle)
    await expect(search.getByRole('option').locator('mark')).toHaveText(searchTitle, { timeout: 30_000 })
    await expect.poll(async () => (await calls()).filter(call => call.operation === 'search-history' && call.input.query === searchTitle && call.indexing === false).map(call => call.ids), { timeout: 30_000 }).toEqual([[taskId(9999)]])
    await query.fill('合成历史任务')
    await expect(search.getByRole('option')).toHaveCount(20)
    const list = search.getByRole('listbox')
    await expect(list.getByRole('option').first()).toContainText('long-identifier')
    expect(await list.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await query.press('ArrowDown')
    for (const count of [40, 60]) {
      const top = await list.evaluate((element) => {
        element.scrollTop = element.scrollHeight - element.clientHeight - 32
        return element.scrollTop
      })
      expect(top).toBeGreaterThan(0)
      await expect(list.getByRole('option')).toHaveCount(count)
      expect(await list.evaluate(element => element.scrollTop)).toBe(top)
      await expect(list.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true')
    }
    await expect(search.getByRole('button', { name: '更多搜索结果' })).toHaveCount(0)
    await expect(query).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(search).toBeHidden()
    expect(await collectTaskIds(viewport)).toEqual([...expectedIds].sort())
    const finalCalls = await calls()
    expect(finalCalls.filter(call => call.error)).toEqual([])

    const spaceRow = await revealRow(scopeViewport(spaceIds[0]), `space:${spaceIds[0]}`)
    const spaceToggle = spaceRow.getByRole('button', { name: /^历史验收甲/ })
    await expect(spaceToggle).toBeEnabled()
    await spaceToggle.click()
    await expect(spaceToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(spaceToggle).toHaveAccessibleName('历史验收甲 有未读任务')
    expect(await collectTaskIds(viewport)).toEqual([...expectedIds].filter(id => Number(id.slice(-5)) % 3 !== 1).sort())
    await revealRow(scopeViewport(spaceIds[0]), `space:${spaceIds[0]}`)
    await spaceToggle.click()
    await expect(spaceToggle).toHaveAttribute('aria-expanded', 'true')
    await expect(spaceToggle).toHaveAccessibleName('历史验收甲')
    expect(await collectTaskIds(viewport)).toEqual([...expectedIds].sort())

    const taskViewport = sectionViewport('tasks')
    const beforeFold = await taskViewport.evaluate(element => element.scrollTop)
    const globalSection = page.locator('[data-row-key="section:tasks"]')
    const sectionToggle = globalSection.getByRole('button', { name: '任务', exact: true })
    await sectionToggle.click()
    await expect(sectionToggle).toHaveAttribute('aria-expanded', 'false')
    expect(await collectTaskIds(viewport)).toEqual([...expectedIds].filter(id => Number(id.slice(-5)) % 3 !== 0 || id === pinnedId).sort())
    await sectionToggle.click()
    await expect(sectionToggle).toHaveAttribute('aria-expanded', 'true')
    await settleLayout(taskViewport)
    expect(Math.abs(await taskViewport.evaluate(element => element.scrollTop) - beforeFold)).toBeLessThanOrEqual(2)
    await assertHeadersVisible()
    expect(await collectTaskIds(viewport)).toEqual([...expectedIds].sort())
    const beforeNavigation = await viewport.evaluateAll(elements => elements.map(element => element.scrollTop))
    await page.getByRole('button', { name: '自动化', exact: true }).click()
    await expect(taskViewport).toBeHidden()
    await page.getByRole('button', { name: '任务', exact: true }).click()
    await expect(taskViewport).toBeVisible()
    await settleLayout(taskViewport)
    for (const [index, section] of sections.entries())
      await expect.poll(async () => Math.abs(await sectionViewport(section).evaluate(element => element.scrollTop) - beforeNavigation[index])).toBeLessThanOrEqual(2)
    await assertHeadersVisible()
    expect(await collectTaskIds(viewport)).toEqual([...expectedIds].sort())
    expect((await calls()).filter(call => call.input.kind === 'ordinary').length).toBe(finalCalls.filter(call => call.input.kind === 'ordinary').length)

    await page.locator('.desktop-task-sidebar__search-trigger').click()
    await query.fill(searchTitle)
    await search.locator('.desktop-task-search-dialog__result').filter({ hasText: searchTitle }).click()
    await expect(search).toBeHidden()
    await expect(page.locator(`[data-task-id="${taskId(9999)}"].is-active`)).toBeVisible()
    expect(await collectTaskIds(viewport)).toEqual([...expectedIds, taskId(9999)].sort())
    await page.evaluate(({ pinnedId, spaceIds }) => window.lexoraDesktop.settings.update({ desktop: {
      taskSidebarPinnedItems: [{ id: pinnedId, kind: 'conversation' }, ...spaceIds.map(id => ({ id, kind: 'space' }))],
    } }), { pinnedId, spaceIds })
    await expect.poll(() => page.locator('.desktop-task-sidebar__spaces').evaluate(element => element.getBoundingClientRect().height)).toBe(30)
    await assertHeadersVisible()
    expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
  }
  finally {
    metrics.requests = await calls()
    metrics.renderer = await page.evaluate(() => window.taskHistoryMetrics)
    await testInfo.attach('history-metrics', { body: JSON.stringify(metrics, null, 2), contentType: 'application/json' })
  }
})

async function expectSearchHighlight(page, messageId, text, count) {
  await expect.poll(() => page.evaluate(() => {
    const range = CSS.highlights.get('buddy-search-current')?.values().next().value
    const row = range?.startContainer.parentElement?.closest('[data-message-id]')
    const port = row?.closest('[data-chat-scroll-viewport]')
    const rect = range?.getClientRects()[0]
    if (!rect || !port)
      return null
    const viewport = port.getBoundingClientRect()
    const delta = (rect.top + rect.bottom - viewport.top - viewport.bottom) / 2
    const target = Math.max(0, Math.min(port.scrollHeight - port.clientHeight, port.scrollTop + delta))
    if (Math.abs(target - port.scrollTop) > 2)
      return { offCenter: target - port.scrollTop }
    return [row.dataset.messageId, range.toString(), CSS.highlights.get('buddy-search-match')?.size ?? 0]
  })).toEqual([messageId, text, count])
  await expect(page.locator('.is-outline-highlighted')).toHaveCount(0)
}

test('history search filters tasks, reveals the exact older message and keeps drafts and the default branch intact', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('history-search')
  const { app, page, diagnostics } = await instance.launch()
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.localChat.runtime.getStatus()).status), { timeout: 45_000 }).toBe('ready')
  const space = await page.evaluate(() => window.lexoraDesktop.localChat.spaces.create({ name: '检索分组', memoryScope: 'space_only', primaryDirectory: null }))
  await app.evaluate(({ app }, { databasePath, spaceId }) => {
    if (app.getName() !== 'Lexora Buddy Test')
      throw new Error('History seeding requires an isolated test profile')
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(databasePath)
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE')
      const at = index => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
      const task = db.prepare('INSERT INTO conversations (id, title, space_id, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      const branch = db.prepare('INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES (?, ?, ?)')
      const message = db.prepare('INSERT INTO messages (id, conversation_id, branch_id, role, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      task.run('history-search', '春季版本发布复盘 [A+B]', spaceId, 'current-branch', at(0), at(81))
      task.run('title-only', '[A+B] 会议记录', null, 'title-branch', at(0), at(0))
      branch.run('title-branch', 'title-only', at(0))
      branch.run('current-branch', 'history-search', at(0))
      branch.run('past-branch', 'history-search', at(0))
      message.run('current-message', 'history-search', 'current-branch', 'user', JSON.stringify({ text: '正在整理的笔记' }), at(81))
      const notes = Array.from({ length: 480 }, (_, i) => `第 ${i + 1} 批 · 已同步客户端配置，等待下一轮指标回传。`)
      const input = [
        ...notes,
        '',
        '今晚要上线新版本，我把各批次的状态和发布要求放在一起了。',
        '除了观察客户端指标，也要给客服和运维留出应急时间。',
        '计划先在小范围验证，确认没有异常后再覆盖全部用户。',
        '',
        '以下是今晚需要逐项确认的发布条件：',
        '',
        '01  上线前先备份配置，确认上一版本的安装包可以正常下载。',
        '02  先对内部用户开放，观察崩溃率、登录成功率和启动耗时。',
        '03  第一次放量控制在 5%，确认无异常后再逐步扩大覆盖范围。',
        '04  如果晚高峰出现异常，回滚窗口应该预留多长时间？',
        '05  新旧版本并存时，还需要确认本地数据能否正常打开。',
        '06  客服需要一份简短的用户说明，避免出现技术术语。',
        '',
        '请按风险优先级整理成一份可以直接执行的方案。',
      ].join('\n')
      const reply = [
        ...notes,
        '## 分批发布与故障恢复',
        '先小范围验证，再决定是否扩大覆盖。每次放量后至少观察 15 分钟，异常时暂停下一批。',
        '### 01　发布前检查',
        '- 保留上一版安装包和配置快照。\n- 用一台测试设备验证升级与恢复流程。\n- 确认值班负责人和通知渠道。',
        '### 02　异常处理',
        '首批用户遇到问题时，先暂停下一批发布，保存当时的监控快照，再核对客户端版本。',
        '建议为本次发布预留 30 分钟的回滚窗口。登录失败率或崩溃率连续两次超过基线，就停止放量。',
        '### 03　恢复后验证',
        '优先复查登录、启动和数据读取，再核对异常报告。确认核心指标恢复后，由值班负责人通知团队。',
        '| 检查项 | 验收方式 | 负责人 |\n| --- | --- | --- |\n| 账号登录 | 新老账号各验证一次 | 测试 |\n| 历史数据 | 打开升级前保存的任务 | 客户端 |\n| 稳定性 | 对照发布前的监控基线 | 运维 |',
        ...notes.slice(0, 48),
        '### 04　收尾与交接',
        '最后一批恢复后，先核对现场记录和客服反馈，再决定是否关闭应急通道。',
        '在回滚窗口结束前，保留旧版本的下载入口，并确认已升级用户的数据仍能正常访问。',
        '确认恢复稳定后，将旧版本的安装包、配置快照和故障记录一起归档。',
        '#### 交接清单',
        '- 记录实际恢复时间和受影响的客户端版本。\n- 通知客服更新说明，并跟进未解决的反馈。\n- 约定次日复查时间和负责人。',
        ...notes.slice(48),
      ].join('\n\n')
      const samples = new Map([[2, '之前的提问 [a+b]'], [3, '回复中也提到 [A+B]'], [60, input], [61, reply]])
      for (let i = 0; i < 80; i++) {
        const text = samples.get(i) ?? `复盘记录第 ${i} 项`
        message.run(`past-${i}`, 'history-search', 'past-branch', i % 2 ? 'assistant' : 'user', JSON.stringify({ text }), at(i + 1))
      }
      db.exec('COMMIT')
    }
    finally { db.close() }
  }, { databasePath: path.join(instance.home, 'buddy/buddy.sqlite3'), spaceId: space.id })
  await page.reload()
  await page.locator('[data-task-id="history-search"]').click()
  await expect(page.locator('[data-message-id="current-message"]')).toBeInViewport()
  const editor = page.locator('.desktop-chat-composer__prosemirror:visible')
  await editor.fill('当前分支未发送的草稿')
  const open = page.getByRole('button', { name: '搜索任务历史', exact: true })
  const dialog = page.locator('.desktop-task-search-dialog')
  const query = dialog.getByRole('combobox', { name: '搜索任务历史' })
  const results = dialog.getByRole('option')
  await open.click()
  await expect(query).toBeFocused()
  await query.fill('检索分组')
  await expect(dialog.getByText('未找到匹配的任务或消息')).toBeVisible()
  await query.fill('[A+B]')
  await expect(results).toHaveCount(2)
  await query.press('ArrowDown')
  await expect(results.nth(1)).toHaveAttribute('aria-selected', 'true')
  await query.press('ArrowUp')
  await expect(results.first()).toHaveAttribute('aria-selected', 'true')
  await dialog.getByTestId('task-search-space-filter').click()
  await page.locator('.n-base-select-menu:visible').getByText('检索分组', { exact: true }).click()
  await expect(results).toHaveCount(1)
  await expect(results.locator('mark')).toHaveText(['[A+B]', '[a+b]'])
  await expect(results).toContainText('2 条匹配消息')
  await expect(results).toContainText('检索分组')
  await expect(results).toContainText('之前的提问')
  await expect(results.locator('time')).toHaveAttribute('datetime', '2026-01-01T00:00:03.000Z')
  await expect(query).toBeFocused()
  await testInfo.attach('history-search-results', { body: await dialog.screenshot(), contentType: 'image/png' })
  await query.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(page.locator('[data-message-id="past-2"]')).toBeInViewport()
  await expectSearchHighlight(page, 'past-2', '[a+b]', 0)
  await expect(page.locator('[data-message-id="past-79"]')).not.toBeInViewport()
  await expect(editor).toHaveText('')
  expect(await page.evaluate(async () => (await window.lexoraDesktop.localChat.conversations.get('history-search')).activeBranchId)).toBe('current-branch')
  const browserWindow = await app.browserWindow(page)
  await browserWindow.evaluate(window => window.setSize(1280, 920))
  const bar = page.getByRole('search', { name: '在当前对话中查找' })
  const find = bar.getByRole('textbox')
  const count = bar.getByRole('status')
  const next = bar.getByRole('button', { name: /下一个匹配项/ })
  const previous = bar.getByRole('button', { name: /上一个匹配项/ })
  const content = page.locator('.desktop-chat-page__content:visible')
  const capture = async name => testInfo.attach(name, { body: await content.screenshot({ animations: 'disabled' }), contentType: 'image/png' })
  await editor.focus()
  await page.keyboard.press('ControlOrMeta+f')
  await expect(find).toBeFocused()
  await expect(dialog).toBeHidden()
  await find.fill('正在整理的笔记')
  await expect(count).toHaveText('0/0')
  await expect(next).toBeDisabled()
  await find.fill('回滚窗口')
  await expect(count).toHaveText('1/3')
  await expectSearchHighlight(page, 'past-60', '回滚窗口', 0)
  await expect(page.locator('[data-message-id="past-60"] .buddy-chat-user-bubble__toggle')).toHaveAttribute('aria-expanded', 'true')
  await expect(bar).toBeInViewport({ ratio: 1 })
  const barBox = await bar.boundingBox()
  expect(barBox.y + barBox.height).toBeLessThanOrEqual((await content.locator('[data-chat-scroll-viewport]').boundingBox()).y)
  await capture('conversation-input')
  await find.press('Enter')
  await expect(count).toHaveText('2/3')
  await expectSearchHighlight(page, 'past-61', '回滚窗口', 1)
  await expect(find).toBeFocused()
  const scrollport = content.locator('[data-chat-scroll-viewport]')
  const position = await scrollport.evaluate(element => element.scrollTop)
  await expect(dialog).toBeHidden()
  await capture('conversation-reply-first')
  const first = await page.evaluateHandle(() => CSS.highlights.get('buddy-search-current').values().next().value)
  await next.click()
  await expect(count).toHaveText('3/3')
  await expect.poll(() => first.evaluate(range => CSS.highlights.get('buddy-search-match')?.has(range))).toBe(true)
  await first.dispose()
  await expectSearchHighlight(page, 'past-61', '回滚窗口', 1)
  await expect(find).toBeFocused()
  expect(await scrollport.evaluate((element, start) => (element.scrollTop - start) / element.clientHeight, position)).toBeGreaterThan(2)
  await capture('conversation-reply-next')
  await previous.click()
  await expect(count).toHaveText('2/3')
  await expectSearchHighlight(page, 'past-61', '回滚窗口', 1)
  expect(await scrollport.evaluate(element => element.scrollTop)).toBeCloseTo(position, 0)
  await find.press('Shift+Enter')
  await expect(count).toHaveText('1/3')
  await expectSearchHighlight(page, 'past-60', '回滚窗口', 0)
  await find.press('Shift+F3')
  await expect(count).toHaveText('3/3')
  await expectSearchHighlight(page, 'past-61', '回滚窗口', 1)
  await page.evaluate(() => window.lexoraDesktop.themes.request({ action: 'preference', preference: { id: 'lexora.themes.classic-dark' } }))
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme', 'dark')
  await expectSearchHighlight(page, 'past-61', '回滚窗口', 1)
  await capture('conversation-reply-dark')
  await find.press('F3')
  await expect(count).toHaveText('1/3')
  await expectSearchHighlight(page, 'past-60', '回滚窗口', 0)
  await find.fill('已同步客户端配置')
  await expect(count).toHaveText('1/1440')
  await expectSearchHighlight(page, 'past-60', '已同步客户端配置', 199)
  await find.press('ControlOrMeta+Shift+g')
  await expect(count).toHaveText('1440/1440')
  await expectSearchHighlight(page, 'past-61', '已同步客户端配置', 159)
  await find.press('ControlOrMeta+g')
  await expect(count).toHaveText('1/1440')
  await expectSearchHighlight(page, 'past-60', '已同步客户端配置', 199)
  await find.fill('')
  await expect(count).toHaveText('')
  await expect(next).toBeDisabled()
  await find.fill('回滚窗口')
  await expect(count).toHaveText('1/3')
  await expectSearchHighlight(page, 'past-60', '回滚窗口', 0)
  await editor.focus()
  await page.keyboard.press('ControlOrMeta+f')
  await expect(find).toBeFocused()
  await expect(find).toHaveValue('回滚窗口')
  expect(await find.evaluate(element => element.selectionEnd - element.selectionStart)).toBe(4)
  await find.press('Shift+Enter')
  await expect(count).toHaveText('3/3')
  await expectSearchHighlight(page, 'past-61', '回滚窗口', 1)
  await find.press('Escape')
  await expect(bar).toBeHidden()
  await editor.focus()
  await page.keyboard.press('ControlOrMeta+f')
  await find.fill('回滚窗口')
  await expect(count).toHaveText('3/3')
  await expectSearchHighlight(page, 'past-61', '回滚窗口', 1)
  await find.fill('旧版本')
  await expect(count).toHaveText('2/3')
  await expectSearchHighlight(page, 'past-61', '旧版本', 1)
  const before = await scrollport.evaluate(element => element.scrollTop)
  await find.press('Enter')
  await expect(count).toHaveText('3/3')
  await expectSearchHighlight(page, 'past-61', '旧版本', 1)
  expect(await scrollport.evaluate(element => element.scrollTop)).toBeGreaterThan(before)
  await find.press('Escape')
  await expect(bar).toBeHidden()
  expect(await page.evaluate(() => CSS.highlights.has('buddy-search-current') || CSS.highlights.has('buddy-search-match'))).toBe(false)
  await browserWindow.evaluate(window => window.setSize(...window.getMinimumSize()))
  await open.click()
  await expect(query).toHaveValue('')
  await expect(dialog.getByTestId('task-search-space-filter')).toContainText('所有空间')
  await query.fill('正在整理的笔记')
  await expect(results).toHaveCount(1)
  await expect(dialog).toBeInViewport({ ratio: 1 })
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
  await testInfo.attach('history-search-dark', { body: await dialog.screenshot(), contentType: 'image/png' })
  await results.click()
  await expect(page.locator('[data-message-id="current-message"]')).toBeInViewport()
  await expect(editor).toHaveText('当前分支未发送的草稿')
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('marked tasks beyond the space quota remain visible and expanded history survives first send and mark changes', async ({ buddy }) => {
  const markedCount = 7
  const seededCount = 32
  const instance = await buddy.createInstance('task-history-quota')
  const desktop = await instance.launch()
  const { app, page, diagnostics } = desktop
  await useSyntheticCredentialStorage(desktop)
  const reply = '历史回归测试回复。'
  await using provider = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    request.resume()
    const chunk = { id: 'history-reply', model: 'history-model', object: 'chat.completion.chunk', created: 1 }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })}\n\n`)
    response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
    response.end('data: [DONE]\n\n')
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  await page.evaluate(async (baseUrl) => {
    const providers = window.lexoraDesktop.localChat.providers
    const id = 'history-model'
    await providers.upsertCustom({ id, displayName: 'History fixture', api: 'openai-completions', baseUrl, enabled: true, models: [{ id, name: 'History fixture', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }] })
    const stop = providers.onAuthChallenge((challenge) => {
      if (challenge.providerId === id && challenge.type === 'secret')
        void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
    })
    await providers.login(id, 'api_key').finally(stop)
    await providers.setDefaultModel({ providerId: id, modelId: id, reasoning: null })
  }, `http://127.0.0.1:${provider.address().port}/v1`)
  const browserWindow = await app.browserWindow(page)
  await browserWindow.evaluate(window => window.setSize(1280, 800))
  const { spaceId, markId } = await page.evaluate(async () => {
    const api = window.lexoraDesktop.localChat
    const space = await api.spaces.create({ name: '标记计数验收', memoryScope: 'space_only', primaryDirectory: null })
    const mark = await api.taskMarks.create({ name: '重要', description: '合成验收标记', color: '#3979d6' })
    return { spaceId: space.id, markId: mark.id }
  })
  await app.evaluate(({ app }, { databasePath, spaceId, markId, markedCount, seededCount }) => {
    if (app.getName() !== 'Lexora Buddy Test')
      throw new Error('History seeding requires an isolated test profile')
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(databasePath)
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE')
      const insertTask = db.prepare('INSERT INTO conversations (id, title, space_id, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      const insertBranch = db.prepare('INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES (?, ?, ?)')
      const insertMark = db.prepare('INSERT INTO task_attention (conversation_id, mark_id) VALUES (?, ?)')
      for (let index = 0; index < seededCount; index++) {
        const id = `quota-${index}`
        const marked = index >= 10 && index < 10 + markedCount
        const timestamp = new Date(Date.UTC(2025, 0, 1) - index * 3_600_000).toISOString()
        insertTask.run(id, `${marked ? '标记任务' : '普通任务'} ${index + 1}`, spaceId, `branch-${id}`, timestamp, timestamp)
        insertBranch.run(`branch-${id}`, id, timestamp)
        if (marked)
          insertMark.run(id, markId)
      }
      db.exec('COMMIT')
    }
    finally { db.close() }
  }, { databasePath: path.join(instance.home, 'buddy/buddy.sqlite3'), spaceId, markId, markedCount, seededCount })
  await page.reload()
  const sidebar = page.locator('.desktop-task-sidebar')
  const viewport = sidebar.locator('.desktop-task-sidebar__spaces .v-vl')
  const markedIds = Array.from({ length: markedCount }, (_, index) => `quota-${10 + index}`)
  const ordinaryIds = Array.from({ length: seededCount }, (_, index) => index)
    .filter(index => index < 10 || index >= 10 + markedCount)
    .map(index => `quota-${index}`)
  const initialOrdinary = Math.max(0, 5 - markedCount)
  await expect.poll(() => collectTaskIds(viewport)).toEqual([...markedIds, ...ordinaryIds.slice(0, initialOrdinary)].sort())
  await expect(sidebar.locator('.desktop-task-sidebar__pinned')).toHaveCount(0)
  await expect(sidebar.locator('.desktop-task-sidebar__section-heading')).toHaveText(['空间', '任务'])

  await page.evaluate(id => window.lexoraDesktop.settings.update({ desktop: { taskSidebarPinnedItems: [{ id, kind: 'space' }] } }), spaceId)
  const pinned = sidebar.locator('.desktop-task-sidebar__pinned')
  await expect(pinned).toBeVisible()
  await pinned.locator('.desktop-task-sidebar__section-toggle').click()
  await expect(pinned.locator('.desktop-task-sidebar__section-toggle')).toHaveAttribute('aria-expanded', 'false')
  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { taskSidebarPinnedItems: [] } }))
  await expect(pinned).toHaveCount(0)
  await expect.poll(() => collectTaskIds(viewport)).toEqual([...markedIds, ...ordinaryIds.slice(0, initialOrdinary)].sort())

  const loadMore = async () => {
    const more = await revealRow(viewport, `more:space:${spaceId}`)
    await more.getByRole('button', { name: '展开显示', exact: true }).click()
  }
  const expectSpaceIds = ids => expect.poll(() => collectTaskIds(viewport)).toEqual([...ids].sort())
  await loadMore()
  const expanded = [...markedIds, ...ordinaryIds.slice(0, initialOrdinary + 10)]
  await expectSpaceIds(expanded)

  const spaceRow = await revealRow(viewport, `space:${spaceId}`)
  await spaceRow.getByRole('button', { name: '标记计数验收', exact: true }).click({ button: 'right' })
  const menu = page.locator('.n-dropdown-menu:visible')
  await menu.getByText('新任务', { exact: true }).click()
  await page.locator('.desktop-chat-composer__prosemirror:visible').fill('在展开的空间中首次发送。')
  await expectSpaceIds(expanded)
  await page.getByRole('button', { name: '发送消息', exact: true }).click()
  await expect(page.locator('.desktop-workbench-area__tasks').getByText(reply, { exact: true })).toBeVisible()
  const [created] = await page.evaluate(() => window.lexoraDesktop.localChat.conversations.list(1))
  expect(created.spaceId).toBe(spaceId)
  expect(created.id).not.toMatch(/^quota-/)
  const afterSend = [...expanded, created.id]
  await expectSpaceIds(afterSend)

  const previousTask = await revealRow(viewport, `conversation:${ordinaryIds[0]}`)
  await previousTask.locator('.desktop-task-sidebar__task').click()
  await expect(previousTask.locator('[data-task-id]')).toHaveClass(/is-active/)
  await expectSpaceIds(afterSend)

  const changeMark = async (id, label, expectedMarkId) => {
    const row = await revealRow(viewport, `conversation:${id}`)
    await row.locator('[data-task-id]').click({ button: 'right' })
    await menu.getByText('标记', { exact: true }).hover()
    await menu.getByText(label, { exact: true }).click()
    await expect(menu).toHaveCount(0)
    await expect.poll(() => page.evaluate(async id => (await window.lexoraDesktop.localChat.taskMarks.states([id]))[0]?.markId, id)).toBe(expectedMarkId)
    await expectSpaceIds(afterSend)
  }
  await changeMark(ordinaryIds[9], '重要', markId)
  await changeMark(markedIds.at(-1), '移除标记', null)

  await loadMore()
  await expectSpaceIds([...afterSend, ...ordinaryIds.slice(initialOrdinary + 10, initialOrdinary + 20)])
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})
