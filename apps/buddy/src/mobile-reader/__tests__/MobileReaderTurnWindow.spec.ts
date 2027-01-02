// @vitest-environment jsdom
import type { LocalRun } from '@buddy-shared/runs/runApi'
import type { useReaderBridge } from '../readerBridge'
import type { ReaderActionInput, ReaderMessage } from '../readerProtocol'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import MobileReader from '../MobileReader.vue'
import { readerActionSchema, readerOutputSchema } from '../readerProtocol'

let bridge: ReturnType<typeof useReaderBridge>
const actions: ReaderActionInput[] = []
vi.mock('../readerBridge', async (getOriginal) => {
  const original = await getOriginal<typeof import('../readerBridge')>()
  return { ...original, useReaderBridge() {
    bridge = original.useReaderBridge()
    return { ...bridge, send: (action: ReaderActionInput) => actions.push(action) }
  } }
})
const cleanups: Array<() => void> = []
afterEach(() => {
  cleanups.splice(0).forEach(fn => fn())
  actions.length = 0
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
const run: LocalRun = { id: 'run', buddyId: 'actor', branchId: 'branch', conversationId: 'task', triggeringMessageId: 'user', status: 'running', startedAt: '2026-11-11T05:00:00Z', completedAt: null, errorCode: null, approvalPolicy: 'manual', executionProfile: 'read_only', modelId: 'model', providerId: 'provider', purpose: 'chat', reasoningLevel: null }
function message(id: string, text: string, role: 'assistant' | 'user'): ReaderMessage {
  return { id, text, role, runId: role === 'user' ? null : run.id, authorId: null, author: 'Lexora', final: true, markdown: false, interrupted: false, truncated: false, showIdentity: false, intermediate: false, toolName: null, toolSummary: '', toolTitle: '', toolError: false, needsDetail: false, loading: false, error: null, notice: null, hasDetail: false, detailResource: null, actionsVisible: false, canEdit: false, canRegenerate: false, canFollowup: false, canCopy: false, resources: [] }
}

function mountReader(height = 600) {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const root = document.createElement('div')
  const app = createApp(MobileReader)
  app.mount(root)
  cleanups.push(() => app.unmount())
  bridge.topic.value = 'branch'
  bridge.turnWindow.value = true
  bridge.runs.value = [run]
  return root
}

it('resolves only visible inline images from their own run, upgrades thumbnails and retries a failed preview', async () => {
  const observers = new Map<Element, (visible: boolean) => void>()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly notify: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(element: Element) { observers.set(element, visible => this.notify([{ isIntersecting: visible }])) }
    disconnect() {}
  })
  const root = mountReader()
  const text = [
    '[![Canvas](artifact-image:canvas)](https://example.invalid/redirect)',
    '![Unrelated](artifact-image:other)',
    '![External](https://example.invalid/remote.png)',
    '![Injected](https://appassets.androidplatform.net/previews/bogus.png)',
    '<img src="https://example.invalid/raw.png">',
    '`![Code](artifact-image:canvas)`',
  ].join('\n\n')
  bridge.entries.value = [
    { id: 'first', continuation: false, messages: [{ ...message('first', text, 'assistant'), markdown: true }] },
    { id: 'last', continuation: true, messages: [message('last', 'Done', 'assistant')] },
  ]
  const body = () => root.querySelector<HTMLElement>('[data-message-id="first"] .message-body')!
  await vi.waitFor(() => expect(body()?.querySelectorAll('.reader-inline-image')).toHaveLength(2))
  expect(body().querySelector('img')).toBeNull()
  expect(body().querySelectorAll('a')).toHaveLength(1)
  expect(body().textContent).toContain('External')
  const thumbnail = `https://appassets.androidplatform.net/artifacts/${'a'.repeat(64)}.png`
  const src = thumbnail.replace('/artifacts/', '/previews/')
  const item = { id: 'artifact:canvas', name: 'canvas.png', revision: 'v1', available: true, image: true, thumbnail, description: 'PNG' }
  bridge.outputs.value = {
    [run.id]: { failed: false, items: [item] },
    another: { failed: false, items: [{ ...item, id: 'artifact:other' }] },
  }
  await nextTick()
  expect(root.querySelectorAll('[data-output-run-id="run"]')).toHaveLength(1)
  expect(body().querySelector('img')?.src).toBe(thumbnail)
  const requests = () => actions.filter(action => action.action === 'artifact-preview')
  expect(requests()).toEqual([])
  body().querySelectorAll('.reader-inline-image').forEach(element => observers.get(element)!(true))
  await nextTick()
  const target = { runId: run.id, resourceId: item.id, revision: item.revision }
  expect(requests()).toEqual([{ action: 'artifact-preview', ...target }])
  bridge.outputs.value = { [run.id]: { failed: false, items: [{ ...item, preview: { status: 'failed' } }] } }
  await vi.waitFor(() => expect(body().querySelector('.inline-error button')).not.toBeNull())
  body().querySelector<HTMLButtonElement>('.inline-error button')!.click()
  expect(requests().at(-1)).toEqual({ action: 'artifact-preview', ...target, retry: true })
  bridge.outputs.value = { [run.id]: { failed: false, items: [{ ...item, preview: { status: 'ready', src } }] } }
  await nextTick()
  expect([...body().querySelectorAll('img')].map(img => img.src)).toEqual([src])
  body().querySelector('img')!.click()
  expect(actions.at(-1)).toEqual({ action: 'artifact', ...target })
  expect(actions.some(action => action.action === 'link')).toBe(false)
  for (const action of [...requests(), actions.at(-1)])
    expect(readerActionSchema.safeParse({ ...action, topic: 'branch' }).success).toBe(true)
  expect(readerOutputSchema.safeParse(bridge.outputs.value[run.id]).success).toBe(true)
  expect(readerOutputSchema.safeParse({ failed: false, items: [{ ...item, preview: { status: 'ready', src: 'https://example.invalid/fake' } }] }).success).toBe(false)
  body().querySelector('img')!.dispatchEvent(new Event('error'))
  await nextTick()
  expect(body().querySelector('img')?.src).toBe(thumbnail)
  expect(body().querySelector('.inline-error')?.textContent).toContain('Canvas')
  bridge.outputs.value = { [run.id]: { failed: false, items: [{ ...item, revision: 'v2', thumbnail: null }] } }
  await nextTick()
  expect(requests().at(-1)).toEqual({ action: 'artifact-preview', ...target, revision: 'v2' })
  expect(body().querySelector('img')).toBeNull()
  bridge.outputs.value = { [run.id]: { failed: false, items: [{ ...item, available: false }] } }
  await nextTick()
  expect(body().querySelector('img')).toBeNull()
  expect(body().querySelector('.inline-open')).toBeNull()
})

it.each([180, 600])('uses one latest control for a previous window at height %i, retrying only on intent', async (height) => {
  const root = mountReader(height)
  bridge.runs.value = []
  bridge.entries.value = [{ id: 'found', continuation: false, messages: [message('found', 'Located text', 'user')] }]
  bridge.hasLaterMessages.value = true
  if (height === 600)
    bridge.anchor.value = { topic: 'branch', messageId: 'found', requestId: 'search' }
  bridge.history.value = { available: true, loading: false, error: 'earlier failed' }
  await nextTick()
  const viewport = root.querySelector<HTMLElement>('.reader-viewport')!
  const latest = () => root.querySelector<HTMLButtonElement>('.latest-button')!
  const requests = () => actions.filter(action => action.action === 'latest')
  function pull(dy: number, dx = 0) {
    for (const [type, y] of [['touchstart', 0], ['touchmove', dy], ['touchend', dy]] as const) {
      const point = { identifier: 1, clientY: y, clientX: y ? dx : 0 }
      viewport.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: type === 'touchend' ? [] : [point], changedTouches: [point] }))
    }
  }
  expect(root.querySelectorAll('.latest-button')).toHaveLength(1)
  const control = latest()
  control.click()
  expect(requests()).toHaveLength(1)
  bridge.latestState.value = { loading: true, error: null }
  await nextTick()
  expect(latest()).toBe(control)
  expect(control.disabled).toBe(true)
  expect(control.querySelector('.latest-spinner')).not.toBeNull()
  expect(root.querySelector('.history-progress')).toBeNull()
  pull(100)
  bridge.latestState.value = { loading: false, error: 'offline' }
  await nextTick()
  expect(control.ariaLabel).toContain('offline')
  expect(control.querySelector('.latest-spinner')).toBeNull()
  expect(root.querySelector('[data-message-id="found"]')).not.toBeNull()
  pull(40)
  pull(100, 85)
  viewport.scrollTop = 80
  pull(100)
  viewport.scrollTop = 0
  const selecting = vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: false, toString: () => 'selected' } as Selection)
  pull(100)
  selecting.mockRestore()
  expect(requests()).toHaveLength(1)
  pull(80)
  expect(requests()).toHaveLength(2)
  expect(actions.some(action => action.action === 'older')).toBe(false)
  bridge.hasLaterMessages.value = false
  bridge.anchor.value = null
  bridge.latestState.value = { loading: false, error: null }
  await nextTick()
  expect(latest()).toBeNull()
  pull(100)
  expect(requests()).toHaveLength(2)
})

it.each(['unsupported', 'empty', 'error', 'disconnect', 'anchor'] as const)('opens a completed legacy reply without losing its %s fallback', async (outcome) => {
  const root = mountReader()
  bridge.turnWindow.value = false
  bridge.runs.value = [{ ...run, status: 'completed' }]
  bridge.canLoadTranscript.value = outcome !== 'unsupported'
  if (outcome === 'anchor')
    bridge.anchor.value = { topic: 'branch', messageId: 'answer', requestId: 'search' }
  bridge.entries.value = [{ id: 'answer', continuation: false, messages: [message('answer', 'Saved reply', 'assistant')] }]
  await nextTick()
  if (outcome !== 'unsupported' && outcome !== 'anchor') {
    expect(root.querySelector('.initial-progress [role=status]')).not.toBeNull()
    expect(root.querySelector('[data-message-id="answer"]')).toBeNull()
    expect(actions).toContainEqual({ action: 'transcript', runId: run.id })
    if (outcome === 'disconnect')
      bridge.canLoadTranscript.value = false
    else
      bridge.transcripts.value = { run: outcome === 'error' ? { events: [], error: 'unavailable' } : { events: [], loaded: true } }
    await nextTick()
  }
  expect(root.querySelector('.initial-progress')).toBeNull()
  expect(root.querySelector('[data-message-id="answer"]')?.textContent).toContain('Saved reply')
  expect(Boolean(root.querySelector('.transcript-retry'))).toBe(outcome === 'error')
})

it('keeps author identity and tool records in the transcript without duplicating the composer phase', async () => {
  const root = mountReader(180)
  const user = { id: 'user', continuation: false, messages: [message('user', 'Build', 'user')] }
  const body = { id: 'body', continuation: false, messages: [{ ...message('body', 'First line', 'assistant'), showIdentity: true, final: false }] }
  bridge.entries.value = [user, body]
  await nextTick()
  expect(root.querySelector('[data-message-id="body"] .message-author')?.textContent?.trim()).toBe('Lexora')
  expect(root.querySelector('[data-message-id="body"] .message-body')?.textContent).toContain('First line')
  expect(root.querySelector('[data-entry-id^="run-status:"]')).toBeNull()

  const activityGroup = { id: 'group', runId: run.id, afterMessageId: 'user', createdAt: run.startedAt, toolCount: 12, reasoningCount: 0, runningReasoningCount: 0, interruptedReasoningCount: 0, failedCount: 4, interruptedCount: 0, runningCount: 1, activeToolName: 'bash', counts: [{ category: 'command' as const, count: 12 }] }
  bridge.entries.value = [user, { id: activityGroup.id, continuation: true, messages: [], activityGroup }]
  await nextTick()
  const group = root.querySelector('[data-activity-id]')!
  const header = group.querySelector('[aria-expanded]')!
  expect(root.querySelector('[data-entry-id="group"] .message-author')?.textContent).toBe('助手')
  expect(header.textContent?.trim()).toBe('运行 12 条命令')
  expect(header.getAttribute('aria-label')).toBe('运行 12 条命令')
  expect(group.textContent).toContain('4 项异常')
  bridge.hasLaterMessages.value = true
  await nextTick()
  expect(root.querySelector('[data-activity-id]')?.textContent).not.toContain('运行中')
  expect(root.querySelector('.run-hint')).toBeNull()
})

it('keeps one author above leading reasoning as narration, a command and a saved reply arrive', async () => {
  const root = mountReader()
  const author = { id: run.buddyId, name: 'Snapshot' }
  const user = { id: 'user', continuation: false, messages: [message('user', 'Inspect', 'user')] }
  const group = { id: 'thought', runId: run.id, afterMessageId: user.id, createdAt: run.startedAt, toolCount: 0, reasoningCount: 1, runningReasoningCount: 1, interruptedReasoningCount: 0, failedCount: 0, interruptedCount: 0, runningCount: 0, activeToolName: null, counts: [] }
  const thought = { id: group.id, continuation: true, messages: [], activityGroup: group }
  const note = { id: 'note', continuation: false, messages: [{ ...message('note', 'Checking', 'assistant'), authorId: author.id, author: author.name, showIdentity: true, intermediate: true }] }
  const tool = { id: 'command', continuation: true, messages: [], activityGroup: { ...group, id: 'command', afterMessageId: note.id, reasoningCount: 0, runningReasoningCount: 0, toolCount: 1, counts: [{ category: 'command' as const, count: 1 }] } }
  bridge.buddyNames.value = new Map([[author.id, 'Renamed']])
  bridge.runs.value = [{ ...run, executionKind: 'root', pendingAuthor: author }]
  bridge.entries.value = [user, thought]
  await nextTick()
  const header = root.querySelector('[data-entry-id="thought"] .message-author')!
  expect(header.textContent).toBe(author.name)
  expect(header.querySelector('.message-avatar')).not.toBeNull()
  expect(header.nextElementSibling?.textContent?.trim()).toBe('思考')
  expect(root.querySelector('[data-entry-id="thought"]')?.classList.contains('continuation')).toBe(false)
  bridge.runs.value = [run]
  bridge.entries.value = [user, { ...thought, activityGroup: { ...group, runningReasoningCount: 0 } }, note, tool]
  await nextTick()
  expect(root.querySelector('.message-author')).toBe(header)
  expect(root.querySelectorAll('.message-author')).toHaveLength(1)
  expect(root.querySelector('[data-entry-id="note"]')?.classList.contains('continuation')).toBe(true)
  expect(root.textContent).toMatch(/Snapshot[\s\S]*思考[\s\S]*Checking[\s\S]*运行 1 条命令/)
  bridge.runs.value = [{ ...run, status: 'completed' }]
  bridge.entries.value = [...bridge.entries.value, { id: 'final', continuation: true, messages: [{ ...note.messages[0]!, id: 'final', text: 'Result', intermediate: false }] }]
  await nextTick()
  expect(root.querySelectorAll('.message-author')).toHaveLength(1)
  expect(root.querySelector('.message-author')).toBe(header)
  expect(header.textContent).toBe(author.name)
  expect(root.querySelector('[data-message-id="final"]')?.textContent).toContain('Result')
})

it('keeps no-reply outputs on their run through the terminal state and does not duplicate a successful reply', async () => {
  const root = mountReader()
  bridge.entries.value = [{ id: 'user', continuation: false, messages: [{ ...message('user', 'Build', 'user'), branchId: 'base' }] }]
  bridge.branches.value = [
    { id: 'base', conversationId: 'task', createdAt: run.startedAt, forkedFromMessageId: null, parentBranchId: null },
    { id: run.branchId, conversationId: 'task', createdAt: run.startedAt, forkedFromMessageId: 'user', parentBranchId: 'base' },
  ]
  bridge.selectedBranchId.value = run.branchId
  bridge.outputs.value = { [run.id]: { failed: false, items: [{ id: 'artifact:doc', revision: '1', name: 'result.txt', description: 'Text', available: true, image: false, thumbnail: null }] } }
  for (const [status, label] of [['running', null], ['cancelled', '已停止'], ['failed', '失败'], ['completed', '未生成回复']] as const) {
    bridge.runs.value = [{ ...run, status }]
    await nextTick()
    expect(root.querySelector('[data-output-run-id="run"]')?.textContent).toContain('result.txt')
    expect(root.querySelector('[data-entry-id="run-status:run"] [role="status"]')?.textContent ?? null).toBe(label)
    if (status !== 'running')
      expect(root.querySelector('[data-entry-id="run-status:run"] .message-branches')?.textContent).toContain('2/2')
  }
  bridge.entries.value = [...bridge.entries.value, { id: 'answer', continuation: true, messages: [message('answer', 'Output attached', 'assistant')] }]
  await nextTick()
  expect(root.querySelector('[data-entry-id="run-status:run"]')).toBeNull()
  expect(root.querySelector('[data-message-id="answer"] [data-output-run-id="run"]')?.textContent).toContain('result.txt')
})

it('attributes a returning group only to a proven different public actor, not a sibling or the current buddy', async () => {
  const root = mountReader()
  const said = (runId: string, authorId: string, author: string) => ({ id: runId, continuation: false, messages: [{ ...message(runId, 'Done', 'assistant'), runId, authorId, author }] })
  const group = { id: 'group', runId: run.id, afterMessageId: null, createdAt: run.startedAt, toolCount: 1, reasoningCount: 0, runningReasoningCount: 0, interruptedReasoningCount: 0, failedCount: 0, interruptedCount: 0, runningCount: 0, activeToolName: null, counts: [{ category: 'read' as const, count: 1 }] }
  const activity = { id: group.id, continuation: true, messages: [], activityGroup: group }
  const rootMessage = said(run.id, run.buddyId, 'Root snapshot')
  const child = said('child', 'actor-2', 'Child snapshot')
  const owner = () => root.querySelector('[data-entry-id="group"] .message-author .author-name')?.textContent
  bridge.runs.value = [{ ...run, executionKind: 'root' }]
  bridge.entries.value = [rootMessage, child, activity]
  await nextTick()
  expect(owner()).toBe('Root snapshot')
  bridge.entries.value = [child, rootMessage, activity]
  await nextTick()
  expect(owner()).toBeUndefined()
  bridge.entries.value = [child, activity]
  await nextTick()
  expect(owner()).toBe('主任务的操作')
  bridge.entries.value = [child, { id: 'user', continuation: false, messages: [message('user', 'New input', 'user')] }, activity]
  await nextTick()
  expect(owner()).toBe('助手')
  bridge.entries.value = [child, activity]
  bridge.runs.value = []
  await nextTick()
  expect(owner()).toBe('助手')
  const childGroup = { ...activity, activityGroup: { ...group, runId: 'child' } }
  bridge.entries.value = [child, rootMessage, childGroup]
  await nextTick()
  expect(owner()).toBe('Child snapshot')
  bridge.entries.value = [rootMessage, { ...activity, activityGroup: { ...group, runId: 'unknown' } }]
  await nextTick()
  expect(owner()).toBe('助手')
})

it('identifies distinct runs of the same actor but keeps a same-run steering continuation together', async () => {
  const root = mountReader()
  const reply = (id: string, runId: string) => ({ id, continuation: true, messages: [{ ...message(id, id, 'assistant'), authorId: 'actor', runId, turnRootId: run.id }] })
  bridge.entries.value = [reply('first', run.id), { id: 'steer', continuation: false, messages: [message('steer', 'Also check', 'user')] }, reply('more', run.id), reply('next', 'run-b')]
  await nextTick()
  expect(Array.from(root.querySelectorAll('.message-author'), header => header.closest('[data-entry-id]')?.getAttribute('data-entry-id'))).toEqual(['first', 'next'])
})

it('keeps user editing separate from failed-input recovery and never offers an empty more menu', async () => {
  const root = mountReader()
  const input = { ...message('input', 'My input', 'user'), actionsVisible: true, canEdit: true, canCopy: true }
  for (const recovery of [undefined, true, false]) {
    bridge.entries.value = [{ id: input.id, messages: [{ ...input, returnToComposer: recovery }], continuation: false }]
    await nextTick()
    const footer = root.querySelector<HTMLElement>('.user .message-actions')!
    expect(footer.querySelector('[aria-label="更多消息操作"]')).toBeNull()
    const edit = footer.querySelector<HTMLButtonElement>('[aria-label="编辑消息"]')
    const restore = footer.querySelector<HTMLButtonElement>('.return-to-composer')
    expect(Boolean(edit)).toBe(recovery === undefined)
    expect(Boolean(restore)).toBe(recovery === true)
    const button = edit ?? restore
    if (button) {
      button.click()
      expect(actions.at(-1)).toEqual({ action: 'edit', id: 'input' })
    }
  }
})

it('uses the live buddy only on a current public legacy run header without replies', async () => {
  const root = mountReader()
  bridge.turnWindow.value = false
  bridge.entries.value = [{ id: 'user', continuation: false, messages: [message('user', 'Go', 'user')] }]
  const actor = { ...run, buddyId: 'npc-reviewer', executionKind: 'actor_child' as const }
  bridge.buddyNames.value = new Map([[actor.buddyId, 'Reviewer']])
  bridge.selectedBranchId.value = actor.branchId
  bridge.runs.value = [actor]
  const name = () => root.querySelector('.reader-turn .author-name')?.textContent
  const photo = () => root.querySelector('.reader-turn .message-avatar img')?.getAttribute('src')
  await nextTick()
  expect(name()).toBe('Reviewer')
  const liveAvatar = photo()
  expect(liveAvatar).toBeTruthy()
  bridge.runs.value = [{ ...actor, executionKind: 'root', status: 'queued' }]
  bridge.buddyNames.value = new Map([[actor.buddyId, 'Renamed']])
  await nextTick()
  expect(name()).toBe('Renamed')
  bridge.hasLaterMessages.value = true
  await nextTick()
  expect(name()).toBe('助手')
  const neutralAvatar = photo()
  expect(neutralAvatar).toBeTruthy()
  expect(neutralAvatar).not.toBe(liveAvatar)
  bridge.hasLaterMessages.value = false
  bridge.language.value = 'en'
  bridge.runs.value = [{ ...actor, executionKind: undefined }]
  await nextTick()
  expect([name(), photo()]).toEqual(['Assistant', liveAvatar])
  for (const unproven of [{ ...actor, status: 'completed' as const }, { ...actor, branchId: 'other' }]) {
    bridge.runs.value = [unproven]
    await nextTick()
    expect([name(), photo()]).toEqual(['Assistant', neutralAvatar])
  }
})

it('keeps same-run message snapshots authoritative and never borrows a directory or previous author for a missing snapshot', async () => {
  const root = mountReader()
  bridge.turnWindow.value = false
  bridge.runs.value = [{ ...run, buddyId: 'npc-reviewer', executionKind: 'root' }]
  bridge.buddyNames.value = new Map([['npc-reviewer', 'Current reviewer'], ['npc-explorer', 'Current explorer']])
  bridge.transcripts.value = { [run.id]: { loaded: true, events: [
    { runId: run.id, createdAt: run.startedAt, sequence: 1, type: 'message.completed', payload: { messageId: 'final', phase: 'final_answer', content: { text: 'Done' } } },
  ] } }
  const unknown = { ...message('note', 'Progress', 'assistant'), author: '助手', showIdentity: true }
  const saved = { ...message('final', 'Done', 'assistant'), authorId: 'npc-explorer', author: 'Explorer then', showIdentity: true }
  const row = (reply: ReaderMessage) => ({ id: reply.id, continuation: false, messages: [reply] })
  const name = () => root.querySelector('.reader-turn .author-name')?.textContent
  const photo = () => root.querySelector('.reader-turn .message-avatar img')?.getAttribute('src')
  bridge.entries.value = [row(unknown), row(saved)]
  await nextTick()
  expect(name()).toBe('Explorer then')
  const savedAvatar = photo()
  bridge.entries.value = [row({ ...saved, runId: 'previous' }), row(unknown)]
  await nextTick()
  expect(name()).toBe('助手')
  expect(photo()).not.toBe(savedAvatar)
  bridge.turnWindow.value = true
  await nextTick()
  expect(root.querySelector('[data-message-id="note"] .author-name')?.textContent).toBe('助手')
  expect(root.querySelector('[data-message-id="final"] .author-name')?.textContent).toBe('Explorer then')
})

it('keeps the old transcript mixed narration selectable and its distinct result footer usable', async () => {
  const root = mountReader()
  bridge.turnWindow.value = false
  bridge.runs.value = [{ ...run, status: 'completed' }]
  bridge.entries.value = [{ id: 'same', continuation: false, messages: [{ ...message('same', 'The answer', 'assistant'), actionsVisible: true, canCopy: true, canFollowup: true }] }]
  bridge.transcripts.value = { [run.id]: { loaded: true, events: [
    { runId: run.id, createdAt: run.startedAt, sequence: 1, type: 'message.delta', payload: { messageId: 'same', contentIndex: 0, phase: 'commentary', delta: 'Checking' } },
    { runId: run.id, createdAt: run.startedAt, sequence: 2, type: 'message.completed', payload: { messageId: 'same', phase: 'final_answer', content: { text: 'The answer' } } },
  ] } }
  await nextTick()
  const note = root.querySelector('.reader-turn .reader-narration')!
  expect(note.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))).toBe(true)
  expect(actions.some(action => action.action === 'message')).toBe(false)
  const result = root.querySelector('[data-message-id="same"]')!
  expect(result.textContent).toContain('The answer')
  result.querySelector<HTMLButtonElement>('[aria-label="更多消息操作"]')!.click()
  expect(actions.at(-1)).toMatchObject({ action: 'message', id: 'same' })
})

it('shows private thinking as a summary and keeps public narration read-only after completion', async () => {
  const root = mountReader()
  const group = { id: 'group:first', runId: run.id, afterMessageId: 'input', createdAt: run.startedAt, toolCount: 200, reasoningCount: 1, runningReasoningCount: 0, interruptedReasoningCount: 0, failedCount: 1, interruptedCount: 0, runningCount: 1, activeToolName: 'bash', counts: [{ category: 'command' as const, count: 200 }] }
  bridge.entries.value = [
    { id: 'user', continuation: false, messages: [message('user', 'Build the APK', 'user')] },
    { id: 'first', continuation: false, messages: [{ ...message('first', 'I found the signing issue.', 'assistant'), intermediate: true }] },
    { id: group.id, continuation: true, messages: [], activityGroup: { ...group, toolCount: 0, failedCount: 0, runningCount: 0, runningReasoningCount: 1, activeToolName: null, counts: [] } },
  ]
  await nextTick()
  expect(root.querySelector('[data-activity-id]')?.textContent?.trim()).toBe('思考')
  expect(root.querySelector('[data-activity-id] button')).toBeNull()
  bridge.entries.value = [...bridge.entries.value.slice(0, 2), { ...bridge.entries.value[2]!, activityGroup: group }]
  await nextTick()
  expect(actions.filter(action => action.action !== 'outputs')).toEqual([])
  bridge.runs.value = [{ ...run, status: 'completed', completedAt: run.startedAt }]
  bridge.entries.value = [...bridge.entries.value.slice(0, 2), { ...bridge.entries.value[2]!, activityGroup: { ...group, activeToolName: null, runningCount: 0 } }, { id: 'result', continuation: true, messages: [{ ...message('result', 'APK ready', 'assistant'), actionsVisible: true, canRegenerate: true, canFollowup: true, canCopy: true, commentary: { text: 'Build succeeded.', range: { revision: `c:${'a'.repeat(64)}`, start: 0, end: 16, total: 16 } } }] }]
  await nextTick()
  expect(root.textContent).toMatch(/I found the signing issue\.[\s\S]*Build succeeded\.[\s\S]*APK ready/)
  const commentary = root.querySelector<HTMLElement>('[data-message-id="result"] .reader-narration')!
  expect(commentary.querySelector('button')).toBeNull()
  for (const note of [root.querySelector<HTMLElement>('[data-message-id="first"] .message-body')!, commentary]) {
    const press = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    note.dispatchEvent(press)
    expect(press.defaultPrevented).toBe(false)
  }
  expect(actions.filter(action => action.action !== 'outputs')).toEqual([])
  const footer = root.querySelector<HTMLElement>('[data-message-id="result"] .message-actions')!
  expect(Array.from(footer.querySelectorAll('button'), button => button.ariaLabel)).toEqual(['复制消息', '更多消息操作'])
  footer.querySelector<HTMLButtonElement>('[aria-label="更多消息操作"]')!.click()
  expect(actions.at(-1)).toMatchObject({ action: 'message', id: 'result' })
})
