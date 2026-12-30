import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { test as base, expect, useSyntheticCredentialStorage } from '../fixtures/electron.mjs'
import { startKeyboardProbe, stopRendererTrace } from '../fixtures/renderer-responsiveness.mjs'

const messageCount = 420
const contentTolerance = 3

function markdown(label, sections, rich = true) {
  return Array.from({ length: sections }, (_, section) => {
    const marker = `ANCHOR-${label}-S${String(section).padStart(3, '0')}`
    return [
      `## ${label} 第 ${section + 1} 节`,
      `${marker} ${'这是一段合成的长对话内容，用来检查连续阅读时文字是否跟随滚轮移动，而不会因为高度重算突然跳到别处。'.repeat(section % 4 + 2)}`,
      ...(rich
        ? [
            '- 阅读位置应该保持稳定。\n- 内容继续增长不应把读者带走。',
            section % 3 === 0 ? `\`\`\`typescript\n${Array.from({ length: 8 + section % 12 }, (_, index) => `const result${index} = { section: ${section}, text: "stable-content-${index}" }`).join('\n')}\n\`\`\`` : '> 引用中的文字同样不能改变既有内容的位置。',
            section % 4 === 0 ? '| 字段 | 说明 |\n| --- | --- |\n| 阅读 | 保持原位 |\n| 生成 | 持续输出 |' : '',
          ]
        : []),
      `${marker}-END`,
    ].filter(Boolean).join('\n\n')
  }).join('\n\n')
}

function makeHistory(shape, count = messageCount) {
  const id = `history-${shape}`
  return {
    id,
    title: `History ${shape}`,
    messages: Array.from({ length: count }, (_, index) => ({
      id: `${id}-${index}`,
      role: index % 2 ? 'assistant' : 'user',
      text: index % 2
        ? markdown(`${shape.toUpperCase()}-R${String((index + 1) / 2).padStart(3, '0')}`, shape === 'long' ? index === count - 1 ? 30 : 6 + index % 5 * 3 : 1, shape === 'long')
        : `第 ${Math.floor(index / 2) + 1} 轮合成问题，请解释并保留详细例子。`,
      createdAt: new Date(Date.UTC(2025, 0, 1 + (shape === 'dates' ? Math.floor(index / 60) : 0), 12, 0, shape === 'dates' ? index % 60 : index)).toISOString(),
    })),
  }
}

function pane(page, title) {
  return page.locator('.workbench-pane').filter({ has: page.locator('.workbench-pane-title', { hasText: title }) })
}

function scrollport(owner) {
  return owner.locator('[data-chat-scroll-viewport]')
}

async function installObservations(page) {
  await page.evaluate(() => {
    function contentAnchor(element, target) {
      const view = element.getBoundingClientRect()
      const occurrences = new Map()
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement
        const messageId = parent.closest('[data-message-id]')?.dataset.messageId
        if (!messageId || !parent.closest('.buddy-chat-message__body') || parent.closest('button, time'))
          continue
        const text = node.textContent
        const key = `${messageId}:${text}`
        const occurrence = occurrences.get(key) ?? 0
        occurrences.set(key, occurrence + 1)
        if (target && (messageId !== target.messageId || text !== target.text || occurrence !== target.occurrence))
          continue
        if (!target) {
          const bounds = parent.getBoundingClientRect()
          if (bounds.bottom <= view.top || bounds.top >= view.top + view.height * 0.45)
            continue
        }
        const offsets = target ? [target.offset] : [...text.matchAll(/\S{1,16}/gu)].map(match => match.index)
        for (const offset of offsets) {
          const range = document.createRange()
          range.setStart(node, offset)
          range.setEnd(node, offset + 1)
          const rect = range.getBoundingClientRect()
          const y = rect.top - view.top
          if (rect.height > 0 && (target || (y >= 8 && rect.bottom - view.top < view.height * 0.45))) {
            return { messageId, text, occurrence, offset, y, visible: y >= 0 && rect.bottom <= view.bottom }
          }
        }
      }
      return null
    }

    function scrollbar(element) {
      const style = getComputedStyle(element)
      return {
        overflowing: element.scrollHeight > element.clientHeight + 1,
        gutter: element.offsetWidth - element.clientWidth - element.clientLeft - Number.parseFloat(style.borderRightWidth),
        overflowY: style.overflowY,
        width: style.scrollbarWidth,
        color: style.scrollbarColor,
        thumbFraction: element.clientHeight / element.scrollHeight,
        trackFraction: element.scrollTop / Math.max(1, element.scrollHeight - element.clientHeight),
        top: element.scrollTop,
        height: element.scrollHeight,
        viewport: element.clientHeight,
      }
    }

    function snapshot(element, target = null) {
      return {
        top: element.scrollTop,
        height: element.scrollHeight,
        viewport: element.clientHeight,
        width: element.clientWidth,
        rows: Number(element.querySelector('[data-transcript-row-count]')?.dataset.transcriptRowCount),
        anchor: contentAnchor(element, target),
        detached: Boolean(element.closest('.buddy-chat-transcript-viewport').querySelector('.buddy-chat-return-to-latest')),
        scrollbar: scrollbar(element),
      }
    }

    const state = { snapshot, events: [], samples: [], stop: null, wheelCount: 0, wheelDistance: 0 }
    state.begin = (element, anchor = null) => {
      if (state.stop)
        throw new Error('A transcript observation is already active')
      state.samples = []
      state.wheelCount = 0
      state.wheelDistance = 0
      let frameId
      const wheel = (event) => {
        state.wheelCount++
        state.wheelDistance -= event.deltaY
      }
      element.addEventListener('wheel', wheel, { passive: true })
      function frame() {
        const content = anchor ? contentAnchor(element, anchor) : null
        state.samples.push({
          at: performance.now(),
          focused: document.hasFocus(),
          visibility: document.visibilityState,
          mountedRows: element.querySelectorAll('[data-virtual-row-key]').length,
          nodes: element.querySelectorAll('*').length,
          rows: Number(element.querySelector('[data-transcript-row-count]')?.dataset.transcriptRowCount),
          scrollbar: scrollbar(element),
          ...(anchor ? { anchor: content, wheelDistance: state.wheelDistance, drift: content ? content.y - anchor.y - state.wheelDistance : null } : {}),
        })
        frameId = requestAnimationFrame(frame)
      }
      frame()
      state.stop = () => {
        cancelAnimationFrame(frameId)
        element.removeEventListener('wheel', wheel)
        state.stop = null
        return state.samples
      }
    }
    window.__transcriptHistory = state
    window.lexoraDesktop.localChat.chat.onRunEvent((event) => {
      if (event.type.startsWith('message.'))
        state.events.push(JSON.stringify(event))
    })
  })
}

const test = base.extend({
  historyShape: ['short', { option: true }],
  historyMessageCount: [messageCount, { option: true }],
  history: async ({ buddy, historyShape, historyMessageCount }, use, testInfo) => {
    const instance = await buddy.createInstance(`transcript-${historyShape}`)
    const desktop = await instance.launch()
    const { app, page } = desktop
    const histories = [makeHistory(historyShape, historyMessageCount), makeHistory('other', 4)]
    const report = { shape: historyShape, messageCount: historyMessageCount, comparisons: [], geometry: [], unavailableAnchors: [] }
    try {
      if (historyShape === 'images') {
        const workspace = path.join(instance.home, 'buddy/conversations', histories[0].id, 'workspace')
        await fs.mkdir(workspace, { recursive: true })
        await fs.writeFile(path.join(workspace, 'figure.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="540" height="1340"><rect width="540" height="1340" fill="blue"/></svg>')
        histories[0].messages.at(-1).text = '第一段\n\n![示意图](figure.svg)\n\n最后一段'
      }
      await expect(page.locator('.desktop-shell')).toBeVisible()
      await page.evaluate(() => window.lexoraDesktop.localChat.conversations.list(1))
      await app.evaluate(({ BrowserWindow }, { databasePath, histories }) => {
        BrowserWindow.getAllWindows()[0].setSize(1500, 1000)
        const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
        const db = new DatabaseSync(databasePath)
        try {
          db.exec('BEGIN')
          const insertMessage = db.prepare('INSERT INTO messages (id, conversation_id, branch_id, role, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          for (const { id, title, messages } of histories) {
            const now = new Date().toISOString()
            db.prepare('INSERT INTO conversations (id, title, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, title, `branch-${id}`, now, now)
            db.prepare('INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES (?, ?, ?)').run(`branch-${id}`, id, now)
            for (const message of messages)
              insertMessage.run(message.id, id, `branch-${id}`, message.role, JSON.stringify({ text: message.text }), message.createdAt)
          }
          db.exec('COMMIT')
        }
        finally {
          db.close()
        }
      }, { databasePath: path.join(instance.home, 'buddy/buddy.sqlite3'), histories })
      await page.evaluate(async (ids) => {
        const api = window.lexoraDesktop.localChat
        const { defaultBuddyId } = await api.buddies.list()
        for (const id of ids) {
          await api.conversations.addMember(id, defaultBuddyId)
          await api.conversations.setBuddy(id, defaultBuddyId)
        }
      }, histories.map(history => history.id))
      await page.reload()
      await installObservations(page)
      await use({ ...desktop, instance, report, data: histories[0], shape: historyShape })
    }
    finally {
      if (!page.isClosed()) {
        const unfinished = await page.evaluate(() => window.__transcriptHistory?.stop?.()).catch(() => null)
        if (unfinished)
          report.geometry.push({ name: 'interrupted-observation', samples: unfinished })
      }
      await testInfo.attach('transcript-history', { body: JSON.stringify(report, null, 2), contentType: 'application/json' })
    }
  },
})

test.setTimeout(180000)

async function snapshot(owner, anchor = null) {
  return scrollport(owner).evaluate((element, target) => window.__transcriptHistory.snapshot(element, target), anchor)
}

async function settle(owner) {
  await scrollport(owner).evaluate(element => new Promise((resolve, reject) => {
    let previous = ''
    let steady = 0
    const deadline = performance.now() + 10000
    function frame() {
      const state = window.__transcriptHistory.snapshot(element)
      const current = JSON.stringify([state.top, state.height, state.viewport, state.width, state.rows, state.scrollbar])
      steady = current === previous ? steady + 1 : 0
      previous = current
      if (steady >= 12)
        resolve()
      else if (performance.now() > deadline)
        reject(new Error('Transcript geometry did not settle'))
      else requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  }))
}

async function select(history, shape = history.shape) {
  await history.page.locator(`[data-task-id="history-${shape}"] .desktop-task-sidebar__task`).click()
  const owner = pane(history.page, `History ${shape}`)
  await expect(scrollport(owner)).toBeVisible()
  await expect(owner.locator('[data-transcript-row-count]')).toHaveAttribute('data-transcript-row-count', /^[1-9]\d*$/)
  await settle(owner)
  return owner
}

function requireAnchor(history, name, state) {
  if (!state.anchor?.visible)
    history.report.unavailableAnchors.push({ name, state })
  expect(state.anchor, `${name}: a visible content anchor is required`).not.toBeNull()
  expect(state.anchor.visible, `${name}: the content anchor must be visible`).toBe(true)
  return state.anchor
}

function compare(history, name, before, after, movement = 0) {
  const drift = before.anchor && after.anchor ? after.anchor.y - before.anchor.y - movement : null
  history.report.comparisons.push({ name, movement, drift, before, after })
  const original = requireAnchor(history, `${name}: before`, before)
  const restored = requireAnchor(history, `${name}: after`, after)
  expect(restored.messageId, name).toBe(original.messageId)
  expect([restored.text, restored.occurrence, restored.offset], name).toEqual([original.text, original.occurrence, original.offset])
  expect(Math.abs(drift), `${name}: the same text must retain its viewport coordinate`).toBeLessThan(contentTolerance)
}

async function readerPosition(owner) {
  const before = await snapshot(owner)
  await expect.poll(async () => {
    await scrollport(owner).evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }))
      element.scrollTop = element.clientHeight + 256
    })
    await settle(owner)
    const after = await snapshot(owner)
    expect(after.rows, 'Staging above the pagination threshold must not load history').toBe(before.rows)
    return Math.abs(after.top - after.viewport - 256)
  }, { message: 'Cold measurements must settle above the pagination threshold' }).toBeLessThan(1)
  await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
}

async function beginObservation(owner, anchor = null) {
  await scrollport(owner).evaluate((element, target) => window.__transcriptHistory.begin(element, target), anchor)
}

async function endObservation(history, name) {
  const samples = await history.page.evaluate(() => window.__transcriptHistory.stop())
  const intervals = samples.slice(1).map((sample, index) => sample.at - samples[index].at).sort((a, b) => a - b)
  const heightSteps = samples.slice(1).map((sample, index) => Math.abs(sample.scrollbar.height - samples[index].scrollbar.height))
  const summary = {
    name,
    frames: samples.length,
    frameP95Ms: intervals[Math.floor(intervals.length * 0.95)] ?? null,
    maxFrameMs: Math.max(0, ...intervals),
    framesOver50Ms: intervals.filter(interval => interval > 50).length,
    maxMountedRows: Math.max(0, ...samples.map(sample => sample.mountedRows)),
    maxNodes: Math.max(0, ...samples.map(sample => sample.nodes)),
    heightCorrections: heightSteps.filter(delta => delta > 1).length,
    heightTravel: heightSteps.reduce((total, delta) => total + delta, 0),
    maxHeightStep: Math.max(0, ...heightSteps),
    maxTrackFractionStep: Math.max(0, ...samples.slice(1).map((sample, index) => Math.abs(sample.scrollbar.trackFraction - samples[index].scrollbar.trackFraction))),
    overflowingFrames: samples.filter(sample => sample.scrollbar.overflowing).length,
    missingGutters: samples.filter(sample => sample.scrollbar.overflowing && sample.scrollbar.gutter <= 0).length,
    gutterVariation: samples.length ? Math.max(...samples.map(sample => sample.scrollbar.gutter)) - Math.min(...samples.map(sample => sample.scrollbar.gutter)) : null,
    samples,
  }
  history.report.geometry.push(summary)
  return summary
}

function expectScrollbar(summary) {
  expect(summary.frames, `${summary.name}: frame observation must run`).toBeGreaterThan(0)
  expect(summary.overflowingFrames, `${summary.name}: native scrolling must remain available`).toBe(summary.frames)
  expect(summary.missingGutters, `${summary.name}: overflowing content must have a native scrollbar gutter`).toBe(0)
  expect(summary.gutterVariation, `${summary.name}: the native gutter must not change the content width`).toBeLessThan(1)
  expect(summary.samples.every(sample => ['auto', 'scroll'].includes(sample.scrollbar.overflowY))).toBe(true)
}

async function prepend(history, owner, name) {
  await readerPosition(owner)
  const initial = await snapshot(owner)
  await scrollport(owner).hover({ position: { x: 64, y: 120 } })
  await beginObservation(owner)
  let result
  let geometry
  try {
    for (let step = 0; step < 35; step++) {
      const before = await snapshot(owner)
      const anchor = requireAnchor(history, `${name}: wheel ${step}`, before)
      const delta = 120
      expect(before.top, 'Pagination must happen before the scrollport reaches its top').toBeGreaterThan(delta)
      const previousWheels = await history.page.evaluate(() => window.__transcriptHistory.wheelCount)
      await history.page.mouse.wheel(0, -delta)
      await expect.poll(() => history.page.evaluate(() => window.__transcriptHistory.wheelCount)).toBeGreaterThan(previousWheels)
      await settle(owner)
      const after = await snapshot(owner, anchor)
      compare(history, `${name}: wheel ${step}`, before, after, delta)
      if (after.rows > initial.rows) {
        result = { before, after }
        break
      }
    }
  }
  finally {
    geometry = await endObservation(history, name)
  }
  expectScrollbar(geometry)
  expect(result, `${name}: a history page must actually be prepended`).toBeDefined()
  await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
  return result
}

async function observeOpening(history, { anchor = null, bottomGap = 0 } = {}) {
  const textId = !anchor && history.shape !== 'images' ? history.data.messages.at(-1).id : null
  await history.page.evaluate(({ target, textId }) => {
    const previous = document.querySelector('[data-chat-scroll-viewport]')
    const samples = []
    let frameId
    function frame() {
      const view = document.querySelector('[data-chat-scroll-viewport]')
      if (view && view !== previous && view.clientHeight) {
        const visible = view.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        const text = textId && view.querySelector(`[data-message-id="${textId}"] .buddy-chat-message__body`)
        if (visible || text) {
          const image = view.querySelector('img[alt="示意图"]')
          samples.push({
            visible,
            gap: view.scrollHeight - view.clientHeight - view.scrollTop,
            imageHeight: image?.getBoundingClientRect().height,
            y: target ? window.__transcriptHistory.snapshot(view, target).anchor?.y : (text || image)?.getBoundingClientRect().top,
          })
        }
      }
      frameId = requestAnimationFrame(frame)
    }
    frame()
    window.__transcriptHistory.stop = () => {
      cancelAnimationFrame(frameId)
      window.__transcriptHistory.stop = null
      return samples
    }
  }, { target: anchor, textId })
  const owner = await select(history)
  const frames = await history.page.evaluate(() => window.__transcriptHistory.stop())
  history.report.geometry.push({ name: 'opening', targetY: anchor?.y, samples: frames })
  expect(frames.length).toBeGreaterThan(1)
  for (const frame of frames) {
    if (!anchor) {
      expect(Math.abs(frame.gap - bottomGap)).toBeLessThanOrEqual(1)
      if (textId)
        expect(frame.visible, 'A settled text reply should be readable in its first mounted frame').toBe(true)
      else
        expect(frame.imageHeight).toBeGreaterThan(1000)
    }
    expect(frame.y, 'The opening frame must contain the expected text or illustration').toBeDefined()
    expect(Math.abs(frame.y - (anchor?.y ?? frames.at(-1).y))).toBeLessThanOrEqual(contentTolerance)
  }
  return owner
}

async function restore(history, owner, name, whileAway = async () => {}) {
  const before = await snapshot(owner)
  const anchor = requireAnchor(history, name, before)
  await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
  await select(history, 'other')
  await whileAway()
  owner = await observeOpening(history, { anchor })
  const after = await snapshot(owner, anchor)
  compare(history, name, before, after)
  await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
  return owner
}

async function latest(owner) {
  const button = owner.getByRole('button', { name: '回到最新', exact: true })
  if (await button.isVisible())
    await button.click()
  await settle(owner)
  await expect(button).toHaveCount(0)
  const state = await snapshot(owner)
  expect(state.height - state.viewport - state.top).toBeLessThan(5)
}

test('keeps the tail and nearby reading position stable from the first frame back from settings', async ({ history }) => {
  const { page } = history
  const owner = await select(history)
  const nav = page.locator('.desktop-app-sidebar')
  if (!await page.getByTestId('task-context-panel').isVisible())
    await page.getByTestId('context-panel-toggle').click()
  await expect(page.getByTestId('task-context-panel')).toBeVisible()
  await latest(owner)

  for (const detached of [false, true]) {
    if (detached) {
      await scrollport(owner).hover({ position: { x: 120, y: 150 } })
      await page.mouse.wheel(0, -12)
      await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
      await settle(owner)
    }
    const name = detached ? 'settings-reading' : 'settings-tail'
    const before = await snapshot(owner)
    const anchor = requireAnchor(history, name, before)
    await nav.getByRole('button', { name: '设置', exact: true }).click()
    await expect(scrollport(owner)).toBeHidden()
    await beginObservation(owner, anchor)
    await nav.getByRole('button', { name: '任务', exact: true }).click()
    await expect(scrollport(owner)).toBeVisible()
    await settle(owner)
    const { samples } = await endObservation(history, name)
    const visible = samples.filter(frame => frame.scrollbar.viewport)
    expect(visible.length).toBeGreaterThan(1)
    for (const frame of visible) {
      expect(frame.scrollbar.viewport, name).toBe(before.viewport)
      expect(frame.anchor?.visible, name).toBe(true)
      expect(Math.abs(frame.drift), name).toBeLessThan(contentTolerance)
    }
    expect((await snapshot(owner)).detached).toBe(detached)
  }
})

test.describe('opening long history', () => {
  test.use({ historyShape: 'long', historyMessageCount: 1200 })

  test('opens a long Markdown reply immediately with only the latest window mounted', async ({ history }) => {
    await select(history, 'other')
    const owner = await observeOpening(history)
    const state = await snapshot(owner)
    expect(state.rows).toBeLessThan(history.data.messages.length)
    expect(await owner.locator('[data-virtual-row-key]').count()).toBeLessThan(state.rows)
  })
})

test.describe('opening image history', () => {
  test.use({ historyShape: 'images' })

  test('shows the final illustration at its settled position from the first visible frame and restores reading inside it', async ({ history }) => {
    await select(history, 'other')
    const owner = await observeOpening(history)
    await scrollport(owner).hover({ position: { x: 120, y: 150 } })
    await history.page.mouse.wheel(0, -160)
    await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
    await settle(owner)
    const state = await snapshot(owner)
    const bottomGap = state.height - state.viewport - state.top
    expect(bottomGap).toBeGreaterThan(100)
    await select(history, 'other')
    await observeOpening(history, { bottomGap })
  })
})

for (const shape of ['short', 'long']) {
  test.describe(`${shape} transcript history`, () => {
    test.use({ historyShape: shape })

    test('preserves visible text and native scrollbar gutters through three consecutive prepends', async ({ history }) => {
      const owner = await select(history)
      for (let page = 0; page < 3; page++)
        await prepend(history, owner, `prepend-${page + 1}`)
      expect(history.report.unavailableAnchors).toEqual([])
    })

    test('restores the same content coordinate after switching away from an older page', async ({ history }) => {
      let owner = await select(history)
      const initialHead = messageCount - ((await snapshot(owner)).rows - 1)
      await prepend(history, owner, 'load-older-reading')
      await readerPosition(owner)
      const state = await snapshot(owner)
      const anchor = requireAnchor(history, 'older-page-reading', state)
      expect(Number(anchor.messageId.split('-').at(-1))).toBeLessThan(initialHead)
      owner = await restore(history, owner, 'completed-reader-switch')
      await restore(history, owner, 'completed-reader-switch-repeat')
    })
  })
}

test('native scrollbar dragging and ArrowUp/PageUp preserve explicit reading and tail intent', async ({ history }) => {
  const owner = await select(history)
  await latest(owner)
  const geometry = await scrollport(owner).evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const state = window.__transcriptHistory.snapshot(element)
    return {
      ...state.scrollbar,
      x: rect.left + element.clientLeft + element.clientWidth + state.scrollbar.gutter / 2,
      bottom: rect.top + element.clientTop + element.clientHeight,
    }
  })
  history.report.nativeDrag = geometry
  expect(geometry.overflowing).toBe(true)
  expect(geometry.gutter, 'The interaction must target an actual native scrollbar gutter').toBeGreaterThan(0)
  const start = { x: geometry.x, y: geometry.bottom - 6 }
  await history.page.mouse.move(start.x, start.y)
  await history.page.mouse.down()
  try {
    await history.page.mouse.move(start.x, start.y - geometry.viewport * 0.25, { steps: 12 })
    await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
    const dragging = await snapshot(owner)
    history.report.nativeDrag.inProgress = dragging
    expect(dragging.top).toBeLessThan(geometry.top - geometry.viewport)
    await settle(owner)
    await history.page.mouse.move(start.x, geometry.bottom - 1, { steps: 12 })
  }
  finally {
    await history.page.mouse.up()
  }
  await settle(owner)
  await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toHaveCount(0)
  await expect(owner.getByText('ANCHOR-SHORT-R210-S000-END', { exact: true })).toBeInViewport()

  await history.page.mouse.move(start.x, start.y)
  await history.page.mouse.down()
  try {
    await history.page.mouse.move(start.x, start.y - 12, { steps: 4 })
    await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
  }
  finally {
    await history.page.mouse.up()
  }
  await settle(owner)
  const reading = await snapshot(owner)
  const anchor = requireAnchor(history, 'native-released-reading', reading)
  await settle(owner)
  compare(history, 'native-released-reading', reading, await snapshot(owner, anchor))
  await restore(history, owner, 'native-released-reader-switch')
  await latest(owner)

  await scrollport(owner).focus()
  await expect(scrollport(owner)).toBeFocused()
  const beforeArrow = await snapshot(owner)
  const arrowAnchor = requireAnchor(history, 'native-arrow-up', beforeArrow)
  await history.page.keyboard.press('ArrowUp')
  await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
  await settle(owner)
  const afterArrow = await snapshot(owner, arrowAnchor)
  const arrowDistance = beforeArrow.top - afterArrow.top
  expect(arrowDistance, 'ArrowUp must move to earlier content').toBeGreaterThan(0)
  compare(history, 'native-arrow-up', beforeArrow, afterArrow, arrowDistance)

  const beforePage = await snapshot(owner)
  const pageAnchor = requireAnchor(history, 'native-page-up: before', beforePage)
  await history.page.keyboard.press('PageUp')
  await settle(owner)
  const afterPage = await snapshot(owner)
  const earlier = requireAnchor(history, 'native-page-up: after', afterPage)
  history.report.comparisons.push({ name: 'native-page-up', before: beforePage, after: afterPage })
  expect(afterPage.top).toBeLessThan(beforePage.top - beforePage.viewport / 2)
  expect(Number(earlier.messageId.split('-').at(-1))).toBeLessThan(Number(pageAnchor.messageId.split('-').at(-1)))
  await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
})

test.describe('dated transcript history', () => {
  test.use({ historyShape: 'dates' })

  test('keeps the content coordinate when prepending moves existing day separators and adds earlier dates', async ({ history }) => {
    const owner = await select(history)
    function suffix(rows) {
      const candidates = []
      for (let index = 0; index < history.data.messages.length; index += 2) {
        const messages = history.data.messages.slice(index)
        const days = new Set(messages.map(message => message.createdAt.slice(0, 10)))
        if (messages.length + days.size === rows)
          candidates.push({ first: messages[0], messages: messages.length, days: days.size })
      }
      expect(candidates, 'The loaded date groups must match a unique fixture suffix').toHaveLength(1)
      return candidates[0]
    }
    const before = suffix((await snapshot(owner)).rows)
    const page = await prepend(history, owner, 'date-boundary-prepend')
    const after = suffix(page.after.rows)
    expect(after.messages).toBeGreaterThan(before.messages)
    expect(after.days).toBeGreaterThan(before.days)
    const originalHeadIndex = history.data.messages.findIndex(message => message.id === before.first.id)
    expect(history.data.messages[originalHeadIndex - 2].createdAt.slice(0, 10)).toBe(before.first.createdAt.slice(0, 10))
    history.report.dateGroups = { before, after }
  })
})

async function localStream() {
  let response
  const server = createServer(async (request, reply) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      reply.writeHead(404).end()
      return
    }
    request.resume()
    await once(request, 'end')
    if (response) {
      reply.writeHead(409).end('Only one synthetic stream is expected')
      return
    }
    response = reply
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    send({ role: 'assistant', content: markdown('STREAM', 24) })
  })
  function send(delta, done = false) {
    if (!response || response.destroyed || response.writableEnded)
      throw new Error('The synthetic streaming response is unavailable')
    response.write(`data: ${JSON.stringify({ id: 'transcript-stream', model: 'transcript-fixture', object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason: done ? 'stop' : null }] })}\n\n`)
    if (done)
      response.end('data: [DONE]\n\n')
  }
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    append: (text, done = false) => send({ content: text }, done),
    close: async () => {
      response?.end()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function configureProvider(history, baseUrl, protocol = 'openai-completions') {
  await useSyntheticCredentialStorage(history)
  await history.page.evaluate(async ({ baseUrl, protocol }) => {
    const api = window.lexoraDesktop.localChat.providers
    await api.upsertCustom({ id: 'transcript-fixture', displayName: 'Transcript fixture', api: protocol, baseUrl, enabled: true, models: [{ id: 'transcript-fixture', name: 'Transcript fixture', input: ['text'], reasoning: false, contextWindow: 1000000, maxTokens: 65536 }] })
    const stop = api.onAuthChallenge((challenge) => {
      if (challenge.providerId === 'transcript-fixture' && challenge.type === 'secret')
        void api.respondToAuth(challenge.challengeId, 'offline-fixture-key')
    })
    try {
      await api.login('transcript-fixture', 'api_key')
    }
    finally {
      stop()
    }
    await api.setDefaultModel({ providerId: 'transcript-fixture', modelId: 'transcript-fixture', reasoning: null })
  }, { baseUrl, protocol })
}

async function waitForChunk(history, marker) {
  await expect.poll(() => history.page.evaluate(marker => window.__transcriptHistory.events.some(event => event.includes(marker)), marker), { timeout: 15000 }).toBe(true)
}

async function localResponses(maxRequests = 1) {
  let response
  let requests = 0
  let sequence = 0
  function send(type, fields) {
    const data = { type, sequence_number: sequence++, ...fields }
    response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  const server = createServer(async (request, reply) => {
    if (request.method !== 'POST' || request.url !== '/v1/responses') {
      reply.writeHead(404).end()
      return
    }
    request.resume()
    await once(request, 'end')
    if (++requests > maxRequests) {
      reply.writeHead(409).end()
      return
    }
    response = reply
    reply.writeHead(200, { 'content-type': 'text/event-stream' })
    sequence = 0
    send('response.created', { response: { id: `resp_${requests}`, status: 'in_progress' } })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    get requests() { return requests },
    send,
    start: (index, item) => send('response.output_item.added', { output_index: index, item: { ...item, status: 'in_progress' } }),
    append: (index, item, delta) => send('response.output_text.delta', { output_index: index, item_id: item.id, content_index: 0, delta }),
    end: (index, item) => send('response.output_item.done', { output_index: index, item: { ...item, status: 'completed' } }),
    complete(items) {
      send('response.completed', { response: { id: `resp_${requests}`, status: 'completed', output: items.map(item => ({ ...item, status: 'completed' })) } })
      response.end()
    },
    async close() {
      response?.end()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

function responseText(id, phase, text = '') {
  return { id, type: 'message', role: 'assistant', phase, content: text ? [{ type: 'output_text', text, annotations: [] }] : [] }
}

test('keeps same-message commentary above a growing answer table across an in-flight renderer reload', async ({ buddy }, testInfo) => {
  const lead = '先说明核对方法，再按阶段列出结果。'
  const first = '| 阶段 | 核对项 |\n| --- | --- |\n| 初始 | 范围 |'
  const extra = '\n| 复核 | 边界 |\n| 收尾 | 验收 |'
  const leadItem = responseText('msg_commentary', 'commentary', lead)
  const finalItem = responseText('msg_final_answer', 'final_answer', first + extra)
  const stream = await localResponses()
  const evidence = { checkpoints: [] }
  try {
    const instance = await buddy.createInstance('mixed-phases')
    const desktop = await instance.launch({ storageAuthority: 'sqlite' })
    const { page } = desktop
    await configureProvider(desktop, stream.baseUrl, 'openai-responses')
    await page.reload()
    const editor = page.locator('.desktop-chat-composer__prosemirror:visible')
    await expect(editor).toBeVisible()
    evidence.window = await desktop.app.evaluate(({ app }) => ({ name: app.getName(), profile: process.env.LEXORA_BUDDY_PROFILE, display: process.env.DISPLAY }))
    const viewport = page.locator('[data-chat-scroll-viewport]:visible')
    const commentary = viewport.getByText(lead, { exact: true })
    const table = viewport.getByRole('table')
    const stop = page.getByRole('button', { name: '停止运行', exact: true })
    async function observe() {
      await page.evaluate(() => {
        window.__mixedPhaseEvents = []
        window.lexoraDesktop.localChat.chat.onRunEvent((event) => {
          if (event.type.startsWith('message.'))
            window.__mixedPhaseEvents.push(event)
        })
      })
    }
    async function check(name, rows, running) {
      await expect(table).toHaveCount(1)
      await expect(table.getByRole('row')).toHaveCount(rows + 1)
      await expect(table.getByRole('row')).toHaveText(['阶段核对项', '初始范围', '复核边界', '收尾验收'].slice(0, rows + 1), { useInnerText: false })
      await expect(commentary).toHaveCount(1)
      await expect(commentary).toBeInViewport()
      await expect(table).toBeInViewport()
      if (running)
        await expect(stop).toBeVisible()
      else
        await expect(stop).toHaveCount(0)
      const [leadBox, tableBox] = await Promise.all([commentary.boundingBox(), table.boundingBox()])
      const navigation = await page.evaluate(() => ({ origin: performance.timeOrigin, type: performance.getEntriesByType('navigation')[0].type }))
      const status = await page.evaluate(id => window.lexoraDesktop.localChat.runs.get(id).then(run => run.status), evidence.runId)
      expect(status).toBe(running ? 'running' : 'completed')
      evidence.checkpoints.push({ name, rows, navigation, leadBox, tableBox, status })
      const file = testInfo.outputPath(`${name}.png`)
      await page.screenshot({ path: file, animations: 'disabled' })
      await testInfo.attach(name, { path: file, contentType: 'image/png' })
      expect.soft(leadBox.y + leadBox.height, `${name}: commentary bottom must not overlap or follow the table`).toBeLessThanOrEqual(tableBox.y)
    }
    await observe()
    await editor.fill('请按阶段整理核对项。')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect.poll(() => stream.requests, { timeout: 45000 }).toBe(1)
    stream.start(0, { ...leadItem, content: [] })
    stream.append(0, leadItem, lead)
    stream.end(0, leadItem)
    await expect(commentary).toBeVisible({ timeout: 45000 })
    stream.start(1, { ...finalItem, content: [] })
    stream.append(1, finalItem, first)
    await expect(table.getByText('范围', { exact: true })).toBeVisible()
    const live = await page.evaluate(() => window.__mixedPhaseEvents)
    const closedLead = live.find(event => event.type === 'message.block.completed' && event.payload.phase === 'commentary' && event.payload.content === lead)
    const firstDelta = live.find(event => event.type === 'message.delta' && event.payload.phase === 'final_answer')
    expect(closedLead).toBeDefined()
    expect(firstDelta).toBeDefined()
    expect(firstDelta.runId).toBe(closedLead.runId)
    expect(firstDelta.payload.messageId).toBe(closedLead.payload.messageId)
    expect(firstDelta.sequence).toBeGreaterThan(closedLead.sequence)
    Object.assign(evidence, { runId: firstDelta.runId, messageId: firstDelta.payload.messageId, closedLead, firstDelta })
    await check('01-stream-before-reload', 1, true)
    await page.addInitScript((lead) => {
      if (window !== window.top)
        return
      function frame() {
        const viewport = document.querySelector('[data-chat-scroll-viewport]')
        const table = viewport?.querySelector('table')
        if (!table?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || table.closest('[inert]')) {
          requestAnimationFrame(frame)
          return
        }
        const hasCommentary = [...viewport.querySelectorAll('*')].some(element => element.textContent === lead && element.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
        window.__firstAnswerFrame = { hasCommentary, tableY: table.getBoundingClientRect().y }
      }
      requestAnimationFrame(frame)
    }, lead)
    await page.reload()
    await check('02-stream-after-reload', 1, true)
    evidence.firstAnswerFrame = await page.evaluate(() => window.__firstAnswerFrame)
    expect(evidence.firstAnswerFrame?.hasCommentary).toBe(true)
    expect(Math.abs(evidence.firstAnswerFrame.tableY - evidence.checkpoints[1].tableBox.y)).toBeLessThanOrEqual(1)
    expect(evidence.checkpoints[1].navigation.type).toBe('reload')
    expect(evidence.checkpoints[1].navigation.origin).toBeGreaterThan(evidence.checkpoints[0].navigation.origin)
    await observe()
    stream.append(1, finalItem, extra)
    await check('03-stream-after-growth', 3, true)
    evidence.growth = await page.evaluate(() => window.__mixedPhaseEvents.find(event => event.type === 'message.delta' && event.payload.phase === 'final_answer'))
    expect(evidence.growth).toMatchObject({ runId: evidence.runId, payload: { delta: extra, messageId: evidence.messageId } })
    stream.end(1, finalItem)
    stream.complete([leadItem, finalItem])
    await expect(stop).toHaveCount(0, { timeout: 45000 })
    await check('04-answer-completed', 3, false)
    evidence.answers = await page.evaluate(async (id) => {
      const api = window.lexoraDesktop.localChat
      const { conversationId } = await api.runs.get(id)
      const { items } = await api.conversations.listMessages({ conversationId })
      return items.filter(message => message.role === 'assistant').map(message => ({ id: message.id, text: message.content.text }))
    }, evidence.runId)
    expect(evidence.answers).toEqual([{ id: evidence.messageId, text: first + extra }])
    expect(stream.requests).toBe(1)
    expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
  }
  finally {
    await stream.close()
    const file = testInfo.outputPath('mixed-phase-order.json')
    await fs.writeFile(file, JSON.stringify(evidence, null, 2))
    await testInfo.attach('mixed-phase-order', { path: file, contentType: 'application/json' })
  }
})

test('withdraws a reclassified answer while tool arguments are still generating', async ({ buddy }, testInfo) => {
  const chunks = ['我理解错了方向。', '现在按 cli', '-example 项目的语境，先查找“', '宿主”在这个项目里', '指的是什么、配置在哪里。']
  const full = chunks.join('')
  const answer = '只读工具目录已核对。'
  const summary = '只读核对当前工具目录。'
  const reasoning = { type: 'reasoning', id: 'rs_context', summary: [{ type: 'summary_text', text: summary }] }
  const draft = responseText('msg_reclassified', 'final_answer')
  const lead = responseText(draft.id, 'commentary', full)
  const tool = { type: 'function_call', id: 'fc_lookup', call_id: 'call_lookup', name: 'lexora_tool_search', arguments: '{"namespace":"lexora_reference"}' }
  const result = responseText('msg_result', 'final_answer', answer)
  const stream = await localResponses(2)
  const evidence = { checkpoints: [] }
  let page
  try {
    const instance = await buddy.createInstance('reclassified-answer')
    const desktop = await instance.launch({ storageAuthority: 'sqlite' })
    page = desktop.page
    await configureProvider(desktop, stream.baseUrl, 'openai-responses')
    await page.reload()
    const editor = page.locator('.desktop-chat-composer__prosemirror:visible')
    await expect(editor).toBeVisible()
    await page.evaluate(() => {
      window.__reclassification = []
      window.lexoraDesktop.localChat.chat.onRunEvent((event) => {
        if (event.type.startsWith('message.') || event.type.startsWith('tool.') || event.type === 'run.progress' || event.type === 'run.completed')
          window.__reclassification.push(event)
      })
    })
    const events = () => page.evaluate(() => window.__reclassification)
    const viewport = page.locator('[data-chat-scroll-viewport]:visible')
    const body = viewport.locator('.is-assistant .buddy-chat-message__body')
    const narration = viewport.locator('.buddy-chat-narration-body')
    const stop = page.getByRole('button', { name: '停止运行', exact: true })
    async function checkpoint(name) {
      const file = testInfo.outputPath(`${name}.png`)
      await page.screenshot({ path: file, animations: 'disabled' })
      await testInfo.attach(name, { path: file, contentType: 'image/png' })
      evidence.checkpoints.push({ name, body: await body.allTextContents(), narration: await narration.allTextContents(), sequence: (await events()).at(-1).sequence })
    }
    async function expectOnlyNarration() {
      await expect(narration).toHaveText([full])
      await expect(narration).toBeInViewport()
      await expect(viewport.getByText(chunks[0])).toHaveCount(1)
      await expect(body.filter({ hasText: chunks[0] })).toHaveCount(0)
    }
    await editor.fill('请只读核对工具目录。')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect.poll(() => stream.requests, { timeout: 45000 }).toBe(1)
    stream.start(0, { ...reasoning, summary: [] })
    stream.send('response.reasoning_summary_text.delta', { item_id: reasoning.id, output_index: 0, summary_index: 0, delta: summary })
    stream.end(0, reasoning)
    stream.start(1, draft)
    let expected = ''
    for (const chunk of chunks) {
      stream.append(1, draft, chunk)
      expected += chunk
      await expect(body).toHaveText([expected])
    }
    const deltas = (await events()).filter(e => e.type === 'message.delta')
    const { runId, payload: { messageId } } = deltas[0]
    expect(deltas.map(e => [e.runId, e.payload.messageId, e.payload.contentIndex, e.payload.phase, e.payload.delta]))
      .toEqual(chunks.map(chunk => [runId, messageId, 1, 'final_answer', chunk]))
    await expect(narration).toHaveCount(0)
    stream.end(1, lead)
    await expectOnlyNarration()
    const closed = (await events()).find(e => e.type === 'message.block.completed' && e.payload.kind === 'text')
    expect(closed).toMatchObject({ runId, payload: { messageId, contentIndex: 1, phase: 'commentary', content: full } })
    expect(closed.sequence).toBeGreaterThan(deltas.at(-1).sequence)
    stream.start(2, { ...tool, arguments: '' })
    const args = delta => stream.send('response.function_call_arguments.delta', { item_id: tool.id, output_index: 2, delta })
    args(tool.arguments.slice(0, -2))
    await expect.poll(async () => (await events()).find(e => e.type === 'run.progress' && e.payload.phase === 'tool_input_generating')).toMatchObject({ runId, payload: { toolName: tool.name } })
    await expect(page.getByText('正在生成参数', { exact: true }).first()).toBeVisible()
    await expect(stop).toBeVisible()
    await expectOnlyNarration()
    await expect(body).toHaveCount(0)
    const pending = await events()
    const generating = pending.find(e => e.type === 'run.progress' && e.payload.phase === 'tool_input_generating')
    expect(generating.sequence).toBeGreaterThan(closed.sequence)
    expect(pending.some(e => e.type === 'message.completed' || e.type === 'tool.started')).toBe(false)
    await checkpoint('01-tool-arguments-generating')
    args(tool.arguments.slice(-2))
    stream.end(2, tool)
    stream.complete([reasoning, lead, tool])
    await expect.poll(() => stream.requests, { timeout: 45000 }).toBe(2)
    const afterTool = await events()
    const completed = afterTool.find(e => e.type === 'message.completed' && e.payload.messageId === messageId)
    expect(completed).toMatchObject({ runId, payload: { phase: 'commentary', stopReason: 'tool_use', content: { text: full } } })
    expect(completed.sequence).toBeGreaterThan(generating.sequence)
    expect(afterTool.find(e => e.type === 'tool.completed')).toMatchObject({ runId, payload: { toolName: tool.name, isError: false } })
    await expectOnlyNarration()
    stream.start(0, { ...result, content: [] })
    stream.append(0, result, answer)
    stream.end(0, result)
    stream.complete([result])
    await expect(stop).toHaveCount(0, { timeout: 45000 })
    await expect(body).toHaveText([answer])
    await expectOnlyNarration()
    expect(await page.evaluate(id => window.lexoraDesktop.localChat.runs.get(id).then(run => run.status), runId)).toBe('completed')
    expect(stream.requests).toBe(2)
    await checkpoint('02-tool-turn-completed')
  }
  finally {
    await stream.close()
    evidence.events = await page?.evaluate(() => window.__reclassification).catch(() => [])
    const file = testInfo.outputPath('reclassified-answer.json')
    await fs.writeFile(file, JSON.stringify(evidence, null, 2))
    await testInfo.attach('reclassified-answer', { path: file, contentType: 'application/json' })
  }
})

test('keeps text fixed while following successive tool calls and settling the reply', async ({ history }) => {
  const stream = await localResponses(4)
  try {
    await configureProvider(history, stream.baseUrl, 'openai-responses')
    const owner = await select(history)
    const view = scrollport(owner)
    const activity = view.locator('.buddy-chat-run-activity')
    const group = view.locator('.buddy-chat-activity-group').last()
    await owner.locator('.desktop-chat-composer__prosemirror').fill('分三步核对结果。')
    await owner.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect.poll(() => stream.requests).toBe(1)

    async function observe(name) {
      await settle(owner)
      const state = await snapshot(owner)
      expect(state.detached).toBe(false)
      await beginObservation(owner, requireAnchor(history, name, state))
    }
    async function expectStable(name) {
      await settle(owner)
      const { samples } = await endObservation(history, name)
      expect(samples.every(sample => sample.anchor?.visible)).toBe(true)
      expect(Math.max(...samples.map(sample => Math.abs(sample.drift)))).toBeLessThan(contentTolerance)
      expect(Math.max(...samples.map(({ scrollbar }) => scrollbar.height - scrollbar.top - scrollbar.viewport))).toBeLessThan(contentTolerance)
    }

    const summary = '继续核对最后一项。'
    const reasoning = { type: 'reasoning', id: 'rs_check', summary: [{ type: 'summary_text', text: summary }] }
    for (let index = 1; index <= 3; index++) {
      const outputIndex = index === 3 ? 1 : 0
      if (outputIndex) {
        stream.start(0, { ...reasoning, summary: [] })
        stream.send('response.reasoning_summary_text.delta', { item_id: reasoning.id, output_index: 0, summary_index: 0, delta: summary })
        await expect(activity).toContainText('正在思考')
        await expect(group.locator('.buddy-chat-activity-group__header')).toContainText('思考')
        await expect(group.locator('.buddy-chat-tool, .buddy-chat-reasoning-entry__header')).toHaveCount(0)
        await settle(owner)
        const header = await group.locator('.buddy-chat-activity-group__header').boundingBox()
        const footer = await activity.getByRole('status').boundingBox()
        const gap = footer.y - header.y - header.height
        expect(gap).toBeGreaterThanOrEqual(0)
        expect(gap).toBeLessThan(header.height)
        stream.end(0, reasoning)
      }
      const tool = { type: 'function_call', id: `fc_${index}`, call_id: `call_${index}`, name: 'codemode', arguments: JSON.stringify({ code: `text(${index})` }) }
      stream.start(outputIndex, { ...tool, arguments: '' })
      const append = delta => stream.send('response.function_call_arguments.delta', { item_id: tool.id, output_index: outputIndex, delta })
      append(tool.arguments.slice(0, -2))
      await expect(activity).toContainText('正在生成参数')
      const progress = group.locator('.buddy-chat-tool.is-tool_input_generating')
      await expect(progress).toBeVisible()
      if (index === 2) {
        const header = group.locator('.buddy-chat-activity-group__header')
        await expect(header).toHaveAttribute('aria-expanded', 'false')
        const box = await header.boundingBox()
        expect((await progress.boundingBox()).y).toBeGreaterThanOrEqual(box.y + box.height)
        await observe('tool transitions')
      }
      append(tool.arguments.slice(-2))
      stream.end(outputIndex, tool)
      await expect(activity).toContainText('待执行')
      stream.complete(outputIndex ? [reasoning, tool] : [tool])
      await expect.poll(() => stream.requests).toBe(index + 1)
      if (index > 1) {
        await expect(group.locator('.buddy-chat-tool')).toHaveCount(0)
        await expect(activity).toBeVisible()
        await settle(owner)
      }
    }
    const chunks = ['核对', ' ', '完成', ' ', '🦊', ...Array.from({ length: 300 }, (_, i) => `${String(i).padStart(3, '0')}甲`)]
    const result = responseText('msg_result', 'final_answer', chunks.join(''))
    const reply = view.locator('.is-assistant .buddy-chat-message__body').last()
    stream.start(0, { ...result, content: [] })
    stream.append(0, result, chunks[0])
    await expect(reply).toHaveText(chunks[0])
    await expect(group.locator('.buddy-chat-tool')).toHaveCount(0)
    await expectStable('tool transitions')
    for (const chunk of chunks.slice(1))
      stream.append(0, result, chunk)
    await expect.poll(() => reply.textContent()).toBe(chunks.join(''))
    await observe('reply completion')
    stream.end(0, result)
    stream.complete([result])
    await expect(activity).toHaveCount(0)
    await expectStable('reply completion')
    expect(await reply.textContent()).toBe(chunks.join(''))
    await group.locator('.buddy-chat-activity-group__header').click()
    await expect(group.locator('.buddy-chat-tool.is-completed')).toHaveCount(3)
    await expect(group.locator('.buddy-chat-reasoning-entry__header')).toHaveText('思考')
  }
  finally {
    await stream.close()
  }
})

for (const scenario of ['exact', 'one pixel short', 'clamped', 'background append', 'following']) {
  test(`background tool collapse preserves scroll intent: ${scenario}`, async ({ history }, testInfo) => {
    const { page, app } = history
    const stream = await localResponses(3)
    const following = scenario === 'following'
    const appendInBackground = following || scenario === 'background append'
    const minimize = process.platform === 'win32' && (appendInBackground || scenario === 'exact')
    try {
      await configureProvider(history, stream.baseUrl, 'openai-responses')
      const owner = await select(history)
      const view = scrollport(owner)
      const latest = owner.getByRole('button', { name: '回到最新', exact: true })
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false })
      const main = await app.browserWindow(page)
      await main.evaluate(win => win.focus())
      await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
      await owner.locator('.desktop-chat-composer__prosemirror').fill('分批核对这些记录。')
      await owner.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect.poll(() => stream.requests).toBe(1)

      function prepareTool(id, index) {
        const item = { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name: 'codemode', arguments: JSON.stringify({ code: `text(${id})` }) }
        stream.start(index, { ...item, arguments: '' })
        const append = delta => stream.send('response.function_call_arguments.delta', { item_id: item.id, output_index: index, delta })
        append(item.arguments.slice(0, -2))
        return () => {
          append(item.arguments.slice(-2))
          stream.end(index, item)
          return item
        }
      }
      stream.complete([prepareTool(1, 0)()])
      await expect.poll(() => stream.requests).toBe(2)
      const second = prepareTool(2, 0)
      const tools = view.locator('.buddy-chat-activity-group').last().locator('.buddy-chat-tool')
      await expect(tools).toHaveCount(1)
      await expect(tools.first()).toHaveClass(/is-tool_input_generating/)
      await settle(owner)
      const single = await snapshot(owner)
      const batch = [second(), prepareTool(3, 1)()]
      const fourth = prepareTool(4, 2)
      await expect(tools).toHaveCount(3)
      await settle(owner)
      const expanded = await snapshot(owner)
      const shrink = expanded.height - single.height
      expect(shrink).toBeGreaterThan(12)
      const distance = following ? 0 : scenario === 'clamped' ? 12 : shrink + Number(scenario === 'one pixel short')
      if (distance) {
        await view.hover()
        await page.mouse.wheel(0, -distance)
        await expect(latest).toBeVisible()
        await settle(owner)
      }
      const before = await snapshot(owner)
      expect(before.height - before.viewport - before.top).toBe(distance)
      const anchor = requireAnchor(history, 'before tool collapse', before)
      await beginObservation(owner, anchor)
      const reference = await app.evaluateHandle(async ({ BrowserWindow }) => {
        const other = new BrowserWindow({ width: 460, height: 320, show: false, webPreferences: { sandbox: true } })
        await other.loadURL('about:blank')
        other.show()
        other.focus()
        return other
      })
      if (minimize) {
        await main.evaluate(win => win.minimize())
        await expect.poll(() => main.evaluate(win => win.isMinimized())).toBe(true)
      }
      await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false)
      stream.complete([...batch, fourth()])
      await expect.poll(() => stream.requests).toBe(3)
      const lead = '核对完成。\n\n后台记录 1。\n\n后台记录 2。\n\n后台记录 3。'
      const more = Array.from({ length: 6 }, (_, i) => `\n\n追加记录 ${i + 1}。`).join('')
      const result = responseText('msg_result', 'final_answer', lead + more)
      function startAnswer() {
        stream.start(0, { ...result, content: [] })
        stream.append(0, result, lead)
      }
      if (appendInBackground) {
        startAnswer()
        await waitForChunk(history, '后台记录 3。')
      }
      const background = await page.evaluate(() => ({ visibility: document.visibilityState, frames: window.__transcriptHistory.samples.length }))
      await reference.evaluate(win => win.destroy())
      await main.evaluate((win) => {
        if (win.isMinimized())
          win.restore()
        win.focus()
      })
      await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
      await expect(tools).toHaveCount(0)
      if (appendInBackground)
        await expect(view).toContainText('后台记录 3。')
      await settle(owner)
      const resumed = await snapshot(owner, anchor)
      if (!appendInBackground) {
        expect(resumed.height).toBe(single.height)
        expect(resumed.height - resumed.viewport - resumed.top).toBe(Number(scenario === 'one pixel short'))
        expect(resumed.detached).toBe(true)
        compare(history, 'passive shrink', before, resumed, Math.max(0, shrink - distance))
        if (scenario === 'clamped') {
          await page.mouse.wheel(0, 80)
          await expect(latest).toHaveCount(0)
        }
        startAnswer()
      }
      stream.append(0, result, more)
      await expect(view).toContainText('追加记录 6。')
      await settle(owner)
      const after = await snapshot(owner, anchor)
      const { samples } = await endObservation(history, 'tool collapse and answer growth')
      expect(after.height).toBeGreaterThan(resumed.height)
      if (following || scenario === 'clamped') {
        expect(after.detached).toBe(false)
        expect(after.height - after.viewport - after.top).toBeLessThan(2)
      }
      else {
        compare(history, 'growth after passive shrink', before, after)
        expect(samples.every(sample => sample.anchor?.visible && Math.abs(sample.drift) < contentTolerance && !sample.wheelDistance)).toBe(true)
        await expect(latest).toBeVisible()
        await view.focus()
        await page.keyboard.press('End')
        await expect(latest).toHaveCount(0)
        await settle(owner)
        const returned = await snapshot(owner)
        expect(returned.height - returned.viewport - returned.top).toBeLessThan(2)
      }
      const firstResumedFrame = samples.slice(background.frames).find(frame => frame.focused && frame.visibility === 'visible')
      expect(firstResumedFrame).toBeDefined()
      await testInfo.attach('background reading', { contentType: 'application/json', body: JSON.stringify({ scenario, minimize, shrink, distance, before, background, firstResumedFrame, resumed, after }) })
      stream.end(0, result)
      stream.complete([result])
      await expect(view.locator('.buddy-chat-run-activity')).toHaveCount(0)
    }
    finally {
      await stream.close()
    }
  })
}

test.describe('long transcript reading', () => {
  test.use({ historyShape: 'long' })

  test('keeps file opening responsive during long transcript streaming', async ({ history }, testInfo) => {
    const stream = await localStream()
    const { page, instance } = history
    const samples = []
    const diagnosticsEnabled = process.env.LEXORA_TEST_FILE_DIAGNOSTICS === '1'
    let timer
    let session
    let stopInput
    let cleanupFailure
    try {
      await configureProvider(history, stream.baseUrl)
      const owner = await select(history)
      const directory = path.join(instance.home, 'documents')
      await fs.mkdir(directory, { recursive: true })
      const names = ['sample-a.ts', 'sample-b.ts', 'sample-c.ts']
      const text = Array.from({ length: 80 }, (_, index) => `export const entry${index} = { label: 'responsive editor ${index}', enabled: true }`).join('\n')
      for (const name of names)
        await fs.writeFile(path.join(directory, name), `// ${name}\n${text}`)
      await history.app.evaluate(({ dialog }, directory) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] })
      }, directory)
      await page.evaluate(async (id) => {
        const api = window.lexoraDesktop.localChat
        const root = await api.spaces.selectDirectory()
        const space = await api.spaces.create({ name: 'Streaming files', memoryScope: 'space_only', primaryDirectory: { id: null, root } })
        await api.conversations.moveToSpace(id, space.id)
      }, history.data.id)
      await owner.locator('.desktop-chat-composer__prosemirror').fill('请继续合成长篇说明。')
      await owner.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect(owner).toContainText('ANCHOR-STREAM-S023-END', { timeout: 45000 })
      await expect(owner.getByRole('button', { name: '停止运行', exact: true })).toBeVisible()
      await owner.locator('.desktop-chat-composer__prosemirror').click()
      await page.keyboard.press('Control+Shift+P')
      await page.getByPlaceholder('输入命令名称').fill('文件')
      await page.getByPlaceholder('输入命令名称').press('Enter')
      const tree = page.getByTestId('context-file-tree')
      await expect(tree.locator('[data-path="sample-a.ts"]')).toBeVisible()
      await history.app.context().tracing.stop()
      await history.app.context().tracing.start({ screenshots: false, snapshots: false })
      await page.evaluate(() => {
        window.__filePerformance = { tasks: [], frames: [], inputs: [], animationFrames: [], active: false, editors: new WeakSet(), editorInstances: 0 }
        document.addEventListener('keydown', (event) => {
          const state = window.__filePerformance
          if (event.key !== 'F24' || !state.active)
            return
          event.preventDefault()
          const input = { at: performance.now(), timestamp: event.timeStamp, trusted: event.isTrusted }
          input.delayMs = input.at - input.timestamp
          state.inputs.push(input)
          requestAnimationFrame(() => input.nextFrameMs = performance.now() - input.timestamp)
        }, true)
        if (PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
          new PerformanceObserver((list) => {
            if (window.__filePerformance.active)
              window.__filePerformance.animationFrames.push(...list.getEntries().map(entry => entry.toJSON()))
          }).observe({ type: 'long-animation-frame' })
        }
        document.addEventListener('click', (event) => {
          if (window.__filePerformance.active && event.target.closest('[data-path]'))
            window.__filePerformance.clickedAt = performance.now()
        }, true)
        new MutationObserver(() => {
          const state = window.__filePerformance
          if (!state.active || !state.clickedAt || state.domReadyAt)
            return
          const created = [...document.querySelectorAll('.monaco-editor .view-lines')].find(element => !state.previous.has(element) && element.textContent.replace(/\s+/g, ' ').includes(state.name))
          if (created) {
            state.domReadyAt = performance.now()
            requestAnimationFrame(() => requestAnimationFrame(() => state.paintedAt = performance.now()))
          }
        }).observe(document.body, { subtree: true, childList: true, characterData: true })
        new PerformanceObserver((list) => {
          if (window.__filePerformance.active)
            window.__filePerformance.tasks.push(...list.getEntries().map(entry => ({ start: entry.startTime, duration: entry.duration })))
        }).observe({ type: 'longtask' })
        let previous = performance.now()
        function frame(now) {
          if (window.__filePerformance.active)
            window.__filePerformance.frames.push(now - previous)
          previous = now
          requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      })
      session = await page.context().newCDPSession(page)
      await session.send('Performance.enable')
      if (diagnosticsEnabled) {
        await session.send('Profiler.enable')
        await session.send('Profiler.start')
        await session.send('Tracing.start', { categories: 'toplevel,devtools.timeline,blink.user_timing,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.invalidationTracking', transferMode: 'ReturnAsStream' })
      }
      let chunks = 0
      timer = setInterval(() => stream.append(`\n\nLIVE-${++chunks} ${'持续生成时文件编辑器应保持可操作。'.repeat(4)}\n\n`), 50)
      for (const name of [...names, ...names, ...names]) {
        await page.evaluate(name => Object.assign(window.__filePerformance, { name, startedAt: performance.now(), tasks: [], frames: [], inputs: [], animationFrames: [], active: true, clickedAt: null, domReadyAt: null, paintedAt: null, previous: new Set(document.querySelectorAll('.monaco-editor .view-lines')) }), name)
        const before = (await session.send('Performance.getMetrics')).metrics
        const started = performance.now()
        stopInput = startKeyboardProbe(session)
        await tree.locator(`[data-path="${name}"]`).click()
        const editor = page.getByTestId('workbench-text-editor').filter({ visible: true })
        await expect(editor.locator('.view-lines')).toContainText(name)
        const readyMs = performance.now() - started
        await page.waitForFunction(() => !!window.__filePerformance.paintedAt)
        await stopInput()
        stopInput = undefined
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const observation = await editor.evaluate((element) => {
          const state = window.__filePerformance
          state.active = false
          state.endedAt = performance.now()
          const editor = element.querySelector('.monaco-editor').parentElement
          if (!state.editors.has(editor)) {
            state.editors.add(editor)
            state.editorInstances++
          }
          return state
        })
        const after = (await session.send('Performance.getMetrics')).metrics
        const metrics = ['LayoutCount', 'LayoutDuration', 'RecalcStyleDuration', 'ScriptDuration', 'TaskDuration']
        samples.push({ name, window: { start: observation.startedAt, click: observation.clickedAt, domReady: observation.domReadyAt, doubleRaf: observation.paintedAt, end: observation.endedAt }, inputs: observation.inputs, animationFrames: observation.animationFrames, editorInstances: observation.editorInstances, readyMs, domReadyMs: observation.domReadyAt - observation.clickedAt, paintedMs: observation.paintedAt - observation.clickedAt, maxFrameMs: Math.max(0, ...observation.frames), longTasks: observation.tasks, ...Object.fromEntries(metrics.map(key => [key, after.find(item => item.name === key).value - before.find(item => item.name === key).value])) })
        if (diagnosticsEnabled && samples.length === 1) {
          const { profile } = await session.send('Profiler.stop')
          const profilePath = testInfo.outputPath('file-opening-cpu.json')
          await fs.writeFile(profilePath, JSON.stringify(profile))
          await testInfo.attach('file-opening-cpu', { path: profilePath, contentType: 'application/json' })
          const tracePath = testInfo.outputPath('file-opening-trace.json')
          await stopRendererTrace(session, tracePath)
          await testInfo.attach('file-opening-trace', { path: tracePath, contentType: 'application/json' })
        }
      }
      clearInterval(timer)
      timer = undefined
      await expect(owner.getByRole('button', { name: '停止运行', exact: true })).toBeVisible()
      stream.append('\n\nFILE-STREAM-COMPLETED', true)
      await expect(owner.getByRole('button', { name: '停止运行', exact: true })).toHaveCount(0, { timeout: 45000 })
      await testInfo.attach('file-opening', { body: await page.screenshot(), contentType: 'image/png' })
      const editor = page.getByTestId('workbench-text-editor').filter({ visible: true })
      await page.getByTestId('document-mode-edit').filter({ visible: true }).click()
      await editor.locator('.view-lines').click()
      await page.keyboard.press('Control+End')
      await page.keyboard.insertText('\n// Preserved edit\n')
      await tree.locator('[data-path="sample-a.ts"]').click()
      await expect(editor.locator('.view-lines')).toContainText('sample-a.ts')
      await tree.locator('[data-path="sample-c.ts"]').click()
      await expect(editor.locator('.view-lines')).toContainText('Preserved edit')
      const readBackup = () => page.evaluate(async () => (await window.lexoraDesktop.workbench.read())?.backups.find(backup => backup.resource.data.path === 'sample-c.ts')?.text)
      await expect.poll(readBackup).toContain('Preserved edit')
      const edited = await readBackup()
      await editor.locator('.view-lines').click()
      await page.keyboard.press('Control+z')
      await expect.poll(readBackup).not.toBe(edited)
      await page.keyboard.press('Control+y')
      await expect.poll(readBackup).toBe(edited)
      await page.keyboard.press('Control+s')
      await expect.poll(() => fs.readFile(path.join(directory, names.at(-1)), 'utf8')).toBe(edited)
      for (const width of [1200, 1500]) {
        await history.app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 1000), width)
        await expect.poll(() => editor.evaluate((element) => {
          const surface = element.getBoundingClientRect()
          const content = element.querySelector('.monaco-editor').getBoundingClientRect()
          return Math.max(Math.abs(surface.width - content.width), Math.abs(surface.height - content.height))
        })).toBeLessThan(2)
      }
      expect(samples.at(-1).editorInstances).toBe(1)
      expect(samples.every(sample => sample.inputs.length > 0 && sample.inputs.every(input => input.trusted && input.delayMs >= -2))).toBe(true)
      expect(samples.every(sample => sample.domReadyMs > 0 && sample.paintedMs >= sample.domReadyMs)).toBe(true)
      expect(Math.max(...samples.flatMap(sample => sample.longTasks.map(task => task.duration)), 0)).toBeLessThan(1000)
      expect(history.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
    }
    finally {
      clearInterval(timer)
      const probe = await Promise.allSettled([stopInput?.()])
      const cleanup = await Promise.allSettled([
        (async () => {
          const summaryPath = testInfo.outputPath('file-opening-performance.json')
          await fs.writeFile(summaryPath, JSON.stringify({ messageCount: history.data.messages.length, diagnosticsEnabled, snapshotsEnabled: false, samples }, null, 2))
          await testInfo.attach('file-opening-performance', { path: summaryPath, contentType: 'application/json' })
        })(),
        session?.detach(),
        stream.close(),
      ])
      cleanupFailure = [...probe, ...cleanup].find(result => result.status === 'rejected')
    }
    if (cleanupFailure)
      throw cleanupFailure.reason
  })

  test('retains detached reading through streaming task switches, continuous upward wheels and completion', async ({ history }) => {
    const stream = await localStream()
    try {
      await configureProvider(history, stream.baseUrl)
      let owner = await select(history)
      await owner.locator('.desktop-chat-composer__prosemirror').fill('请继续合成长篇说明。')
      await owner.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect(owner).toContainText('ANCHOR-STREAM-S023-END', { timeout: 45000 })
      await expect(owner.getByRole('button', { name: '停止运行', exact: true })).toBeVisible()
      await latest(owner)
      await scrollport(owner).hover({ position: { x: 64, y: 120 } })
      const before = await snapshot(owner)
      const anchor = requireAnchor(history, 'streaming-wheel-race', before)
      await beginObservation(owner, anchor)
      try {
        for (let step = 0; step < 24; step++) {
          const marker = `ANCHOR-RACE-${step}`
          stream.append(`\n\n${marker} ${'持续生成与上滚同时进行。'.repeat(12)}\n\n`)
          await history.page.mouse.wheel(0, -12)
          await expect.poll(() => history.page.evaluate(() => window.__transcriptHistory.wheelCount)).toBe(step + 1)
          await waitForChunk(history, marker)
        }
        await settle(owner)
        const after = await snapshot(owner, anchor)
        compare(history, 'streaming-wheel-race', before, after, 24 * 12)
        await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
      }
      finally {
        const geometry = await endObservation(history, 'streaming-wheel-race')
        expect(geometry.samples.filter(sample => sample.drift === null), 'Every frame must retain the observed text').toEqual([])
        expect(Math.max(0, ...geometry.samples.map(sample => Math.abs(sample.drift ?? 0))), 'Streaming must not counteract continuous upward input').toBeLessThan(48)
      }
      owner = await restore(history, owner, 'streaming-reader-switch-idle')
      owner = await restore(history, owner, 'streaming-reader-switch-growing', async () => {
        stream.append(`\n\n${markdown('AWAY', 2)}\n\n`)
        await waitForChunk(history, 'ANCHOR-AWAY-S001-END')
      })
      const reading = await snapshot(owner)
      const finalAnchor = requireAnchor(history, 'streaming-completion', reading)
      stream.append('\n\nANCHOR-FINAL-END', true)
      await expect(owner.getByRole('button', { name: '停止运行', exact: true })).toHaveCount(0, { timeout: 45000 })
      await settle(owner)
      compare(history, 'streaming-completion', reading, await snapshot(owner, finalAnchor))
      await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
      await latest(owner)
      await expect(owner.getByText('ANCHOR-FINAL-END', { exact: true })).toBeInViewport()
    }
    finally {
      await stream.close()
    }
  })

  test('restores detached reading after streaming completes in another task without replaying the old anchor', async ({ history }) => {
    const stream = await localStream()
    try {
      await configureProvider(history, stream.baseUrl)
      let owner = await select(history)
      await owner.locator('.desktop-chat-composer__prosemirror').fill('请生成用于后台完成恢复验收的长篇说明。')
      await owner.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect(owner).toContainText('ANCHOR-STREAM-S023-END', { timeout: 45000 })
      await expect(owner.getByRole('button', { name: '停止运行', exact: true })).toBeVisible()
      await latest(owner)
      await scrollport(owner).hover({ position: { x: 64, y: 120 } })
      await history.page.mouse.wheel(0, -240)
      await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
      await settle(owner)
      const reading = await snapshot(owner)
      const anchor = requireAnchor(history, 'background-completion-reading', reading)
      await expect(owner.locator(`[data-message-id="${anchor.messageId}"]`)).toContainText('ANCHOR-STREAM-S023-END')
      const running = await history.page.evaluate(async (conversationId) => {
        const runs = await window.lexoraDesktop.localChat.runs.list({ conversationId, limit: 10 })
        return runs.filter(run => run.status === 'running')
      }, history.data.id)
      expect(running, 'The synthetic stream must have one active run before switching tasks').toHaveLength(1)
      owner = await restore(history, owner, 'stream-completed-while-away', async () => {
        stream.append('\n\nANCHOR-AWAY-FINAL-END', true)
        await expect.poll(async () => {
          const run = await history.page.evaluate(runId => window.lexoraDesktop.localChat.runs.get(runId), running[0].id)
          history.report.backgroundCompletion = { runId: run.id, status: run.status }
          return run.status
        }, { timeout: 45000 }).toBe('completed')
        await expect(scrollport(pane(history.page, 'History other'))).toBeVisible()
      })
      await expect(owner.getByRole('button', { name: '停止运行', exact: true })).toHaveCount(0)
      const restored = await snapshot(owner)
      const restoredAnchor = requireAnchor(history, 'completed-new-reading-position', restored)
      await scrollport(owner).hover({ position: { x: 64, y: 120 } })
      await history.page.mouse.wheel(0, -120)
      await expect.poll(async () => (await snapshot(owner)).top).toBeLessThan(restored.top)
      await settle(owner)
      compare(history, 'completed-new-reading-position', restored, await snapshot(owner, restoredAnchor), 120)
      owner = await restore(history, owner, 'completed-new-position-switch')
      await expect(owner.getByRole('button', { name: '停止运行', exact: true })).toHaveCount(0)
    }
    finally {
      await stream.close()
    }
  })

  test('keeps text fixed when completion adds an identity header at the exact row start', async ({ history }) => {
    const stream = await localStream()
    try {
      await configureProvider(history, stream.baseUrl)
      const owner = await select(history)
      await owner.locator('.desktop-chat-composer__prosemirror').fill('请生成用于行首阅读验收的长篇说明。')
      await owner.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect(owner).toContainText('ANCHOR-STREAM-S023-END', { timeout: 45000 })
      await latest(owner)
      const initial = requireAnchor(history, 'row-start-source', await snapshot(owner))
      await scrollport(owner).evaluate((element, messageId) => {
        const row = element.querySelector(`[data-message-id="${messageId}"]`)?.closest('[data-virtual-row-key]')
        if (!row)
          throw new Error('The streamed message row must be mounted')
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }))
        element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top
      }, initial.messageId)
      await settle(owner)
      const before = await snapshot(owner)
      const anchor = requireAnchor(history, 'row-start-completion', before)
      const rowY = await owner.locator(`[data-message-id="${initial.messageId}"]`).evaluate((message) => {
        const row = message.closest('[data-virtual-row-key]')
        const viewport = message.closest('[data-chat-scroll-viewport]')
        return row.getBoundingClientRect().top - viewport.getBoundingClientRect().top
      })
      expect(Math.abs(rowY)).toBeLessThan(1)
      stream.append('\n\nANCHOR-ROW-START-FINAL-END', true)
      await expect(owner.getByRole('button', { name: '停止运行', exact: true })).toHaveCount(0, { timeout: 45000 })
      await settle(owner)
      compare(history, 'row-start-completion', before, await snapshot(owner, anchor))
      await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
    }
    finally {
      await stream.close()
    }
  })

  test('restores a reachable reading position when a completed long reply becomes shorter in a wider window', async ({ history }) => {
    let owner = await select(history)
    await history.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 1000))
    await latest(owner)
    await scrollport(owner).evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }))
      element.scrollTop -= 120
    })
    await settle(owner)
    const before = await snapshot(owner)
    requireAnchor(history, 'deep-narrow-reading', before)
    await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
    const messageId = `history-long-${messageCount - 1}`
    const oldHeight = await owner.locator(`[data-message-id="${messageId}"]`).evaluate(element => element.getBoundingClientRect().height)
    await select(history, 'other')
    await history.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1500, 1000))
    owner = await select(history)
    const message = owner.locator(`[data-message-id="${messageId}"]`)
    await expect(message).toBeInViewport()
    const newHeight = await message.evaluate(element => element.getBoundingClientRect().height)
    expect(newHeight).toBeLessThan(oldHeight - before.viewport)
    const after = await snapshot(owner)
    expect(requireAnchor(history, 'deep-wide-reading', after).messageId).toBe(messageId)
    expect(after.top).toBeLessThanOrEqual(after.height - after.viewport)
    await expect(message.getByText('ANCHOR-LONG-R210-S029-END', { exact: true })).toBeInViewport()
    history.report.comparisons.push({ name: 'deep-reading-width-clamp', before, after, oldHeight, newHeight })
  })

  test('preserves visible content and tail intent through window width and height changes', async ({ history }) => {
    const owner = await select(history)
    const lastMessage = owner.locator(`[data-message-id="history-long-${messageCount - 1}"]`)
    await expect(lastMessage).toBeVisible()
    await scrollport(owner).evaluate((element, messageId) => {
      const heading = element.querySelector(`[data-message-id="${messageId}"] h2`)
      if (!heading)
        throw new Error('The final Markdown heading is not mounted')
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }))
      element.scrollTop += heading.getBoundingClientRect().top - element.getBoundingClientRect().top - 80
    }, `history-long-${messageCount - 1}`)
    await settle(owner)
    async function bodyLayout() {
      return lastMessage.evaluate((message) => {
        const body = message.querySelector('.buddy-chat-message__body')
        const paragraph = body?.querySelector('p')
        const viewport = message.closest('[data-chat-scroll-viewport]')
        if (!body || !paragraph || !viewport)
          throw new Error('The target Markdown paragraph and scrollport must be mounted')
        const lines = new Set()
        const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const range = document.createRange()
          range.selectNodeContents(node)
          for (const rect of range.getClientRects()) {
            if (rect.width > 0 && rect.height > 0)
              lines.add(Math.round(rect.top))
          }
        }
        const bodyRect = body.getBoundingClientRect()
        const paragraphRect = paragraph.getBoundingClientRect()
        return {
          messageId: message.dataset.messageId,
          bodyWidth: bodyRect.width,
          bodyHeight: bodyRect.height,
          bodyY: bodyRect.top - viewport.getBoundingClientRect().top,
          paragraphText: paragraph.textContent,
          paragraphWidth: paragraphRect.width,
          paragraphHeight: paragraphRect.height,
          paragraphLines: lines.size,
        }
      })
    }
    const before = await snapshot(owner)
    const anchor = requireAnchor(history, 'resize-reading', before)
    const initialLayout = await bodyLayout()
    expect(initialLayout.paragraphLines).toBeGreaterThan(0)
    let previous = before
    let previousLayout = initialLayout
    await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
    for (const [width, height] of [[1500, 760], [980, 760], [980, 1000], [1500, 1000]]) {
      await history.app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height])
      await settle(owner)
      const after = await snapshot(owner)
      const layout = await bodyLayout()
      history.report.comparisons.push({ name: `body-reflow-${width}-${height}`, before: previousLayout, after: layout, state: after })
      const currentAnchor = requireAnchor(history, `reader-resize-${width}-${height}`, after)
      expect(currentAnchor.messageId).toBe(`history-long-${messageCount - 1}`)
      await expect(lastMessage).toBeInViewport()
      await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
      expect(after.height - after.viewport - after.top, 'Resizing while reading must not jump to the tail').toBeGreaterThan(after.viewport)
      expect(layout.paragraphText).toBe(initialLayout.paragraphText)
      if (Math.abs(after.width - previous.width) < 1) {
        compare(history, `reader-height-resize-${width}-${height}`, previous, await snapshot(owner, previous.anchor))
        expect(Math.abs(layout.paragraphWidth - previousLayout.paragraphWidth)).toBeLessThan(1)
        expect(layout.paragraphLines).toBe(previousLayout.paragraphLines)
        expect(Math.abs(after.viewport - previous.viewport)).toBeGreaterThan(100)
      }
      else if (width === 980) {
        expect(layout.paragraphWidth).toBeLessThan(previousLayout.paragraphWidth - 100)
        expect(layout.paragraphLines, 'The narrower window must actually reflow the same paragraph').toBeGreaterThan(previousLayout.paragraphLines)
        expect(layout.bodyHeight).toBeGreaterThan(previousLayout.bodyHeight)
      }
      else {
        expect(layout.paragraphWidth).toBeGreaterThan(previousLayout.paragraphWidth + 100)
        expect(layout.paragraphLines).toBe(initialLayout.paragraphLines)
      }
      previous = after
      previousLayout = layout
    }
    compare(history, 'reader-width-round-trip', before, await snapshot(owner, anchor))
    await latest(owner)
    for (const [width, height] of [[980, 760], [1500, 1000]]) {
      await history.app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height])
      await settle(owner)
      await expect(owner.getByRole('button', { name: '回到最新', exact: true })).toHaveCount(0)
      await expect(lastMessage.getByText('ANCHOR-LONG-R210-S029-END', { exact: true })).toBeInViewport()
      const state = await snapshot(owner)
      history.report.comparisons.push({ name: `tail-resize-${width}-${height}`, state })
      expect(state.height - state.viewport - state.top).toBeLessThan(5)
    }
  })
})
