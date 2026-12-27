// @vitest-environment jsdom
import type { ChatAgentPanelNode, ChatAgentToolNode, ChatAgentTurn, ChatAgentTurnNode } from '../../../model/transcript/chatAgentTurn'
import { DEFAULT_DESKTOP_CHAT_PREFERENCES } from '@buddy-electron/shared/desktopApi'
import { NMessageProvider } from 'naive-ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { useProvideDesktopUi } from '@/shared/ui/desktopUiContext'
import { projectExtensionActionTool } from '../../../model/transcript/chatTranscriptActivities'
import BuddyChatAgentTurn from '../BuddyChatAgentTurn.vue'
import BuddyChatRunActivity from '../BuddyChatRunActivity.vue'
import { useProvideChatContent } from '../chatContentContext'

vi.mock('../BuddyChatActionToolbar.vue', () => ({ default: { render: () => null } }))
const cleanups: (() => void)[] = []
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { value: () => {}, configurable: true })
})
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  vi.useRealTimers()
})

describe('activity disclosure', () => {
  it('preserves panel disclosure across mixed actors, appended records and turn completion, with bottom collapse returning focus', async () => {
    const first = panel('first')
    const { root, turn } = mountTurn([first])
    expect(root.querySelector('.buddy-chat-panel-group__header')).toBeNull()
    expect(root.querySelector('[data-testid="context-panel-operation"]')?.textContent).toBe('你 · 已展开资源面板')
    turn.value = { ...turn.value, nodes: [first, panel('second', 'harness', 'close')] }
    await nextTick()
    const header = root.querySelector<HTMLButtonElement>('.buddy-chat-panel-group__header')!
    expect(header.textContent).toBe('你与系统 · 资源面板操作 2 次')
    expect(header.getAttribute('aria-expanded')).toBe('false')
    header.click()
    await nextTick()
    turn.value = { ...turn.value, nodes: [...turn.value.nodes, panel('third')] }
    await nextTick()
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect([...root.querySelectorAll('[data-testid="context-panel-operation"]')].map(element => element.textContent?.trim())).toEqual(['你 · 已展开资源面板', '系统 · 已收起资源面板', '你 · 已展开资源面板'])
    header.click()
    await nextTick()
    turn.value = { ...turn.value, nodes: [...turn.value.nodes, ...Array.from({ length: 6 }, (_, index) => panel(`extra:${index}`, 'harness', index % 2 ? 'open' : 'close'))], status: 'completed', completedAt: '2026-09-09T00:00:10Z' }
    await nextTick()
    expect(header.textContent).toBe('你与系统 · 资源面板操作 9 次')
    expect(header.getAttribute('aria-expanded')).toBe('false')
    await vi.waitFor(() => expect(root.querySelector('[data-testid="context-panel-operation"]')).toBeNull())
    header.click()
    await nextTick()
    expect(root.querySelectorAll('[data-testid="context-panel-operation"]')).toHaveLength(9)
    root.querySelector<HTMLButtonElement>('.buddy-chat-panel-group__collapse')!.click()
    await nextTick()
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(header)
  })

  it('shows finite and unlimited retries with a live deadline and uninterrupted total duration', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-09T00:00:18Z'))
    const { root, turn } = mountTurn([])
    const retry = { attempt: 2, maxAttempts: 5, retryAt: '2026-09-09T00:00:25Z' }
    turn.value = { ...turn.value, progress: { phase: 'model_requesting', toolName: null, retry } }
    await nextTick()
    const status = () => root.querySelector('.buddy-chat-run-activity')!
    expect(status().textContent).toContain('7 秒后重试')
    expect(status().textContent).toMatch(/重试 2\s*\/\s*5/)
    expect(status().textContent).toContain('已用 18s')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(status().textContent).toContain('4 秒后重试')
    expect(status().textContent).toContain('已用 21s')
    turn.value = { ...turn.value, progress: { phase: 'model_requesting', toolName: null, retry: { ...retry, maxAttempts: 'unlimited' } } }
    await nextTick()
    expect(status().querySelector('[aria-label="不限次数"]')).not.toBeNull()
    await vi.advanceTimersByTimeAsync(4_000)
    expect(status().textContent).toContain('正在重试')
    expect(status().textContent).toContain('已用 25s')
    expect(status().textContent).not.toContain('0 秒后')
    turn.value = { ...turn.value, progress: { phase: 'model_streaming', toolName: null } }
    await nextTick()
    expect(status().textContent).toContain('正在处理')
    expect(status().textContent).not.toContain('重试')
    turn.value = { ...turn.value, status: 'cancelled', completedAt: '2026-09-09T00:00:25Z', progress: null }
    await nextTick()
    expect(root.querySelector('.buddy-chat-run-activity')).toBeNull()
  })

  it('keeps the same long-call row visible while its group is closed and never previews a draft', async () => {
    const history = readTool('prior', 'completed')
    const input: ChatAgentToolNode = {
      id: 'tool:draft',
      kind: 'tool',
      toolCallId: 'draft',
      toolName: 'write',
      progressPlacement: 'inline',
      status: 'tool_input_generating',
      toolInput: { toolCallId: 'draft', argumentChars: 6 },
      isError: false,
      description: null,
      presentation: { card: 'generic', description: null, argumentNames: [], output: null, truncated: false },
    }
    const { root, turn, stopping } = mountTurn([history, input])
    const row = root.querySelector('[data-tool-call-id="draft"]')!
    expect(root.querySelector('.buddy-chat-activity-group__header')?.getAttribute('aria-expanded')).toBe('false')
    expect(root.querySelector('[data-tool-call-id="prior"]')).toBeNull()
    const groupHeader = root.querySelector<HTMLButtonElement>('.buddy-chat-activity-group__header')!
    expect(groupHeader.textContent).toContain('1 项待调用')
    expect(groupHeader.textContent).not.toContain('创建')
    expect(row.textContent).toContain('写入文件')
    expect(row.textContent).toContain('正在生成参数 · 6 字符')
    const update = async (node: ChatAgentToolNode) => {
      turn.value = { ...turn.value, nodes: [history, node], progress: node.toolInput ? { phase: node.status === 'tool_input_ready' ? 'tool_input_ready' : 'tool_input_generating', toolName: 'write', toolInput: node.toolInput } : null }
      await nextTick()
      expect(root.querySelector('[data-tool-call-id="draft"]')).toBe(row)
      expect(root.querySelectorAll('[data-tool-call-id="draft"]')).toHaveLength(1)
    }
    const ready = { ...input, status: 'tool_input_ready' as const, toolInput: { toolCallId: 'draft', target: 'docs/new.md', argumentChars: 1234 } }
    await update(ready)
    expect(row.textContent).toContain('docs/new.md')
    expect(row.textContent).toContain('待执行 · 1,234 字符')
    expect(row.querySelector('button')?.disabled).toBe(true)
    const footer = root.querySelector('.buddy-chat-run-activity')!
    expect(footer.textContent).toMatch(/待执行\s*已用/)
    expect(footer.textContent).not.toMatch(/docs\/new\.md|字符/)
    stopping.value = true
    await nextTick()
    expect(root.querySelector('.buddy-chat-run-activity')?.textContent).toContain('正在停止')
    stopping.value = false
    await update({ ...input, status: 'preparing', toolInput: undefined, presentation: { card: 'diff', operation: 'created', path: 'docs/new.md', firstChangedLine: null, diff: null, description: null, output: null, truncated: false } })
    expect(row.textContent).toContain('准备执行')
    expect(row.textContent).not.toContain('字符')

    const next = { ...input, id: 'tool:next', toolCallId: 'next', toolInput: { toolCallId: 'next', argumentChars: 32 } }
    turn.value = { ...turn.value, nodes: [history, ready, next] }
    await nextTick()
    expect(groupHeader.textContent).toContain('2 项待调用')
    expect(root.querySelector('[data-tool-call-id="draft"]')).toBe(row)
    const latest = root.querySelector('[data-tool-call-id="next"]')!
    expect(latest.textContent).toContain('32 字符')
    const done = { ...next, toolInput: undefined, status: 'completed' as const }
    turn.value = { ...turn.value, nodes: [history, { ...ready, status: 'completed', toolInput: undefined }, done], progress: { phase: 'model_requesting', toolName: null } }
    await vi.waitFor(() => expect(root.querySelector('.buddy-chat-tool')).toBeNull())
    expect(footer.textContent).toContain('等待模型响应')
    groupHeader.click()
    await nextTick()
    expect(root.querySelectorAll('.buddy-chat-tool.is-completed')).toHaveLength(3)
    expect(root.querySelector('[data-tool-call-id="next"]')?.textContent).not.toContain('32 字符')
  })

  it('shows only live tools below a collapsed summary and keeps thinking in the footer until expanded', async () => {
    const edit: ChatAgentToolNode = {
      ...readTool('edit', 'completed'),
      toolName: 'edit',
      progressPlacement: 'inline',
      presentation: { card: 'diff', operation: 'edited', path: 'src/Row.vue', firstChangedLine: 1, diff: '+1 value', description: null, output: null, truncated: false },
    }
    const thought: ChatAgentTurnNode = { id: 'check', kind: 'reasoning', messageId: 'reply', contentIndex: 0, status: 'running', text: 'Check the changes' }
    const command = (id: string, status: ChatAgentToolNode['status']): ChatAgentToolNode => ({
      ...readTool(id, status),
      toolName: 'bash',
      presentation: { card: 'terminal', command: `pnpm ${id}`, cwd: '.', description: null, output: null, exitCode: null, signal: null, truncated: false },
    })
    const prior = readTool('prior', 'completed')
    const history = [prior, edit]
    const { root, turn } = mountTurn([prior, { ...edit, status: 'running' }])
    const header = root.querySelector<HTMLButtonElement>('.buddy-chat-activity-group__header')!
    const visibleTools = () => [...root.querySelectorAll<HTMLElement>('[data-tool-call-id]')].map(row => row.dataset.toolCallId)
    expect(visibleTools()).toEqual(['edit'])
    turn.value = { ...turn.value, nodes: [...history, thought] }
    await vi.waitFor(() => expect(visibleTools()).toEqual([]))
    expect(header.textContent).toContain('思考')
    expect(root.querySelector('.buddy-chat-reasoning-entry__header')).toBeNull()
    expect(root.querySelector('.buddy-chat-run-activity')?.textContent).toContain('正在思考')
    header.click()
    await nextTick()
    expect(root.querySelector('.buddy-chat-reasoning-entry__header')?.textContent).toBe('正在思考')
    header.click()
    await vi.waitFor(() => expect(root.querySelector('.buddy-chat-reasoning-entry__header')).toBeNull())
    const steps: ChatAgentTurnNode[] = [...history, { ...thought, status: 'completed' }]
    const checks = [...steps, command('test', 'running')]
    turn.value = { ...turn.value, nodes: [...checks, command('lint', 'running')] }
    await nextTick()
    expect(visibleTools()).toEqual(['test', 'lint'])
    turn.value = { ...turn.value, nodes: [...checks, command('lint', 'completed')] }
    await nextTick()
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(visibleTools()).toEqual(['test'])
    expect(root.querySelector('.buddy-chat-tool')?.textContent).toMatch(/运行命令.*pnpm test.*运行中/)
    turn.value = { ...turn.value, nodes: [...steps, command('test', 'completed'), command('lint', 'completed')], progress: { phase: 'model_requesting', toolName: null } }
    await vi.waitFor(() => expect(visibleTools()).toEqual([]))
    header.click()
    await nextTick()
    expect(visibleTools()).toEqual(['prior', 'edit', 'test', 'lint'])
  })

  it('stops a closed group header from animating when newer text appears below while keeping member running state visible', async () => {
    const command = (id: string, status: ChatAgentToolNode['status']): ChatAgentToolNode => ({
      ...readTool(id, status),
      toolName: 'bash',
      presentation: { card: 'terminal', command: `pnpm ${id}`, cwd: '.', description: null, output: null, exitCode: null, signal: null, truncated: false },
    })
    const { root, turn } = mountTurn([command('unit', 'running'), command('build', 'completed')])
    const header = root.querySelector<HTMLButtonElement>('.buddy-chat-activity-group__header')!
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(header.querySelector('.buddy-chat-activity-spinner')).not.toBeNull()
    expect(header.getAttribute('aria-label')).toContain('运行中')

    const narration: ChatAgentTurnNode = { id: 'narration', kind: 'text', messageId: 'progress', phase: 'commentary', text: '第一批命令核对完毕，下面继续处理剩余文件。' }
    turn.value = { ...turn.value, nodes: [...turn.value.nodes, narration] }
    await nextTick()

    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(header.textContent?.trim()).toBe('运行 2 条命令')
    expect(header.getAttribute('aria-label')).not.toContain('运行中')
    expect(header.querySelector('.buddy-chat-activity-spinner')).toBeNull()
    expect(header.querySelector('.buddy-shimmer-text--continuous')).toBeNull()
    expect(header.closest('.buddy-chat-activity-group')?.classList.contains('is-active')).toBe(false)
    expect(root.textContent).toContain('第一批命令核对完毕')

    header.click()
    await nextTick()
    const runningRow = root.querySelector<HTMLElement>('[data-tool-call-id="unit"]')!
    expect(runningRow.textContent).toContain('运行中')
    expect(runningRow.querySelector('.buddy-chat-activity-spinner')).not.toBeNull()

    header.click()
    await nextTick()
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(header.querySelector('.buddy-chat-activity-spinner')).toBeNull()

    turn.value = { ...turn.value, nodes: [...turn.value.nodes, command('lint', 'completed'), command('next', 'running')] }
    await nextTick()
    const headers = root.querySelectorAll<HTMLButtonElement>('.buddy-chat-activity-group__header')
    expect(headers).toHaveLength(2)
    expect(headers[0]!.querySelector('.buddy-chat-activity-spinner')).toBeNull()
    expect(headers[1]!.querySelector('.buddy-chat-activity-spinner')).not.toBeNull()
  })

  it('keeps execution, approval, issues and stopping distinct through tool and model progress', async () => {
    const first = readTool('one', 'preparing')
    const second = readTool('two', 'failed')
    const { root, turn, stopping } = mountTurn([{ id: 'thought', contentIndex: 0, kind: 'reasoning', messageId: 'reply', status: 'completed', text: 'Checking output' }, first, second])
    const header = () => root.querySelector<HTMLButtonElement>('.buddy-chat-activity-group__header')!
    const status = () => root.querySelector('.buddy-chat-run-activity')!
    header().click()
    await nextTick()
    expect(root.querySelector('.buddy-chat-activity-group__issues')?.textContent).toContain('1 项异常')
    expect(root.querySelector('[data-tool-call-id="one"]')?.textContent).toContain('准备')
    turn.value = { ...turn.value, nodes: [turn.value.nodes[0]!, { ...first, status: 'running' }, second] }
    await nextTick()
    expect(header().getAttribute('aria-label')).toContain('运行中')
    expect(root.querySelector('[data-tool-call-id="one"]')?.textContent).toContain('运行中')
    turn.value = { ...turn.value, nodes: [turn.value.nodes[0]!, { ...first, status: 'completed' }, second], progress: { phase: 'model_requesting', toolName: null } }
    await nextTick()
    expect(status().textContent).toContain('等待模型响应')
    expect(header().getAttribute('aria-expanded')).toBe('true')
    const pending = readTool('three', 'awaiting_approval')
    turn.value = { ...turn.value, nodes: [turn.value.nodes[0]!, { ...first, status: 'running' }, second, pending], progress: { phase: 'awaiting_approval', toolName: 'read' } }
    await nextTick()
    expect(root.querySelector('[data-tool-call-id="three"]')?.textContent).toContain('等待批准')
    expect(root.querySelector('.buddy-chat-activity-group__approval')?.textContent).toContain('1 项待批准')
    expect(root.querySelector('.buddy-chat-activity-group__issues')?.textContent).toContain('1 项异常')
    expect(status().textContent).toContain('有操作待批准')
    stopping.value = true
    await nextTick()
    expect(status().textContent).toContain('正在停止')
    stopping.value = false
    turn.value = { ...turn.value, nodes: [...turn.value.nodes.slice(0, 3), { ...pending, status: 'completed' }], progress: { phase: 'tool_executing', toolName: 'read' } }
    await nextTick()
    expect(status().textContent).toContain('正在执行')
    expect(status().textContent).not.toContain('待批准')
  })

  it('keeps a manually closed reasoning row closed as more blocks arrive and interruption settles it', async () => {
    const thought: ChatAgentTurnNode = { id: 'thought', contentIndex: 0, kind: 'reasoning', messageId: 'reply', status: 'completed', text: 'First thought' }
    const { root, turn } = mountTurn([thought])
    const header = () => root.querySelector<HTMLButtonElement>('.buddy-chat-reasoning-entry__header')!
    header().click()
    await nextTick()
    header().click()
    await nextTick()
    const following: ChatAgentTurnNode = { ...thought, id: 'following', contentIndex: 1, text: 'Following thought' }
    const active: ChatAgentTurnNode = { ...thought, id: 'active', contentIndex: 2, status: 'running', text: '' }
    turn.value = { ...turn.value, nodes: [thought, following, active] }
    await nextTick()
    expect(header().getAttribute('aria-expanded')).toBe('false')
    expect(header().textContent).toContain('正在思考')
    turn.value = { ...turn.value, nodes: [...turn.value.nodes, readTool('boundary', 'running')] }
    await nextTick()
    const group = root.querySelector<HTMLButtonElement>('.buddy-chat-activity-group__header')!
    expect(group.getAttribute('aria-expanded')).toBe('false')
    turn.value = { ...turn.value, status: 'cancelled', nodes: [thought, following, { ...active, status: 'interrupted', text: 'Partial thought' }, readTool('boundary', 'cancelled')] }
    await nextTick()
    expect(group.getAttribute('aria-expanded')).toBe('false')
    group.click()
    await nextTick()
    expect(header().getAttribute('aria-expanded')).toBe('false')
    expect(header().textContent).toContain('已中断')
    await vi.waitFor(() => expect(root.querySelector('.buddy-chat-reasoning-entry__body')).toBeNull())
    header().click()
    await nextTick()
    expect(root.querySelector('.buddy-chat-reasoning-entry__body')?.textContent).toContain('Partial thought')
  })

  it('keeps a manually closed tool closed when more calls form a group', async () => {
    const node = readTool('one', 'running')
    const { root, turn } = mountTurn([node])
    const header = root.querySelector<HTMLButtonElement>('.buddy-chat-tool__header')!
    header.click()
    await nextTick()
    header.click()
    await nextTick()
    turn.value = { ...turn.value, nodes: [node, readTool('next', 'running')] }
    await nextTick()
    expect(root.querySelector('.buddy-chat-activity-group__header')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('discloses long thoughts independently without truncation and retains the reader choice through group changes', async () => {
    const text = `The beginning\n\n${'Reasoning detail. '.repeat(5_000)}\n\nThe end`
    const thought: ChatAgentTurnNode = { id: 'long-thought', contentIndex: 0, kind: 'reasoning', messageId: 'reply', status: 'completed', text }
    const interrupted: ChatAgentTurnNode = { id: 'interrupted-thought', contentIndex: 0, kind: 'reasoning', messageId: 'reply', status: 'interrupted', text: 'Partial reasoning' }
    const { root, turn } = mountTurn([thought, readTool('one', 'completed'), interrupted], 'completed')
    const group = () => root.querySelector<HTMLButtonElement>('.buddy-chat-activity-group__header')!
    group().click()
    await nextTick()
    const headings = () => [...root.querySelectorAll<HTMLButtonElement>('.buddy-chat-reasoning-entry__header')]
    expect(headings().map(header => header.textContent)).toEqual(['思考', '思考已中断'])
    headings()[0]!.click()
    await nextTick()
    expect(root.querySelector('.buddy-chat-reasoning-entry__body')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(text.replace(/\s+/g, ' ').trim())
    group().click()
    await nextTick()
    await vi.waitFor(() => expect(root.querySelector('.buddy-chat-reasoning-entry__body')).toBeNull())
    group().click()
    await nextTick()
    expect(headings().map(header => header.getAttribute('aria-expanded'))).toEqual(['true', 'false'])
    root.querySelector<HTMLButtonElement>('.buddy-chat-reasoning-entry__collapse')!.click()
    await nextTick()
    expect(document.activeElement).toBe(headings()[0])
    turn.value = { ...turn.value, nodes: [...turn.value.nodes, readTool('two', 'completed')] }
    await nextTick()
    expect(headings().map(header => header.getAttribute('aria-expanded'))).toEqual(['false', 'false'])
    await vi.waitFor(() => expect(root.querySelector('.buddy-chat-reasoning-entry__body')).toBeNull())
  })

  it('renders allowed HTML in model narration without loading remote images', async () => {
    const text = 'Review <kbd>complete</kbd>. <img src="https://example.com/tracker.png">'
    const { root } = mountTurn([{ id: 'narration', kind: 'text', messageId: 'narration', text }], 'completed')
    const body = root.querySelector('.buddy-chat-narration-body')!
    await vi.waitFor(() => expect(body.querySelector('kbd')?.textContent).toBe('complete'))
    expect(body.querySelector('[role="status"]')?.textContent).toBe('外链图片')
    expect(body.querySelector('img')).toBeNull()
  })

  it('retains open output through leading reasoning, group collapse and model completion', async () => {
    const node = readTool('one', 'running')
    const { root, turn } = mountTurn([node])
    expect(root.querySelector('.buddy-chat-tool-details')).toBeNull()
    const toolHeader = root.querySelector<HTMLButtonElement>('.buddy-chat-tool__header')!
    expect(toolHeader.getAttribute('aria-label')).toContain('src/Row.vue')
    toolHeader.click()
    await nextTick()
    const leading: ChatAgentTurnNode = { id: 'leading', contentIndex: 0, kind: 'reasoning', messageId: 'reply', status: 'completed', text: 'Checking the returned file' }
    turn.value = { ...turn.value, nodes: [leading, { ...node, status: 'completed' }, readTool('two', 'completed')], progress: { phase: 'model_responding', toolName: null } }
    await nextTick()
    const group = () => root.querySelector<HTMLButtonElement>('.buddy-chat-activity-group__header')!
    expect(group().getAttribute('aria-expanded')).toBe('true')
    expect([...root.querySelectorAll('[data-tool-call-id]')].map(element => element.getAttribute('data-tool-call-id'))).toEqual(['one', 'two'])
    expect(root.querySelectorAll('.buddy-chat-tool-details')).toHaveLength(1)
    expect(root.querySelector('[data-tool-detail-id="one"]')?.textContent).toContain('File output')
    expect(root.querySelector('.buddy-chat-run-activity')?.textContent).toContain('正在回复')
    group().click()
    await nextTick()
    await vi.waitFor(() => expect(root.querySelector('.buddy-chat-tool-details')).toBeNull())
    group().click()
    await nextTick()
    expect(root.querySelector('[data-tool-call-id="one"] button')?.getAttribute('aria-expanded')).toBe('true')
    expect(root.querySelector('[data-tool-detail-id="one"]')?.textContent).toContain('File output')
    turn.value = { ...turn.value, status: 'completed', completedAt: '2026-09-09T00:00:10Z', progress: null }
    await nextTick()
    expect(root.querySelector('.buddy-chat-run-activity')).toBeNull()
    expect(root.querySelector('[data-tool-detail-id="one"]')?.textContent).toContain('File output')
    turn.value = { ...turn.value, nodes: [...turn.value.nodes, ...Array.from({ length: 10 }, (_, index) => readTool(`extra:${index}`, 'completed'))] }
    await nextTick()
    root.querySelector<HTMLButtonElement>('.buddy-chat-activity-group__collapse')!.click()
    await nextTick()
    expect(group().getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(group())
    await vi.waitFor(() => expect(root.querySelector('.buddy-chat-tool')).toBeNull())
  })

  it('cycles extension and denied tool issues with accessible details and keyboard focus', async () => {
    const failed = projectExtensionActionTool({ kind: 'extension-action', id: 'naming', conversationId: 'conversation', branchId: 'branch', sourceMessageId: 'question', extensionId: 'tests.title', extensionName: 'Title', actionId: 'tests.title.generate', title: '重新生成标题', trigger: 'task:input:committed', status: 'failed', message: '模型不可用', createdAt: '2026-09-09T00:00:01Z', completedAt: '2026-09-09T00:00:02Z' })
    const { root } = mountTurn([failed, readTool('ok', 'completed'), readTool('denied', 'denied')])
    const issue = root.querySelector<HTMLButtonElement>('.buddy-chat-activity-group__issues')!
    expect(issue.textContent).toContain('2 项异常')
    expect(root.querySelector('.buddy-chat-tool-details')).toBeNull()
    issue.click()
    await nextTick()
    await nextTick()
    expect(document.activeElement).toBe(root.querySelector('[data-action-id="naming"] button'))
    expect(root.querySelector('[data-action-detail-id="naming"]')?.textContent).toContain('模型不可用')
    issue.click()
    await nextTick()
    await nextTick()
    expect(document.activeElement).toBe(root.querySelector('[data-tool-call-id="denied"]'))
    expect(root.querySelector('[data-tool-detail-id="denied"]')).toBeNull()
    issue.click()
    await nextTick()
    await nextTick()
    expect(document.activeElement).toBe(root.querySelector('[data-action-id="naming"] button'))
    expect(root.querySelector('[data-action-detail-id="naming"]')?.textContent).toContain('模型不可用')
  })

  it('discloses web sources through the host without rendering model output; keeps legacy text separate', async () => {
    const base = { card: 'web', operation: 'search', target: 'topic', provider: 'google', description: null, truncated: false, output: null } as const
    const url = 'https://docs.example.com/start'
    const search: ChatAgentToolNode = {
      ...readTool('search', 'completed'),
      toolName: 'lexora_web_search',
      presentation: { ...base, truncated: true, output: 'hidden model JSON', result: { partial: false, items: [{
        operation: 'search',
        ok: true,
        query: 'topic',
        provider: 'google',
        quality: 'strong',
        attempted: [{ provider: 'official', code: null, quality: 'weak', reason: 'navigation' }, { provider: 'bing', code: 'WEB_TIMEOUT' }],
        sourcesTruncated: true,
        sources: [{ url, title: 'Guide', snippet: 'Introduction' }],
      }] } },
    }
    const excerpt = '<a href="https://other.example.org">Click here</a> [Go](https://other.example.org)'
    const page = { operation: 'fetch', ok: true, title: 'Guide', url, mode: 'snapshot', provider: 'local', acquisitionIncomplete: true, outputTruncated: true } as const
    const fetch: ChatAgentToolNode = {
      ...readTool('snapshot', 'completed'),
      toolName: 'lexora_web_fetch',
      presentation: {
        ...base,
        operation: 'fetch',
        target: 'doc:1 · src:2 · src:3',
        result: { partial: true, items: [
          { ...page, sectionCount: 2, excerpt },
          { ...page, url: 'https://example.org/', found: false },
          { ...page, ok: false, title: 'src:3', url: null, mode: 'render', code: 'WEB_NETWORK_ERROR' },
        ] },
      },
    }
    const legacy: ChatAgentToolNode = { ...readTool('legacy', 'completed'), toolName: search.toolName, presentation: { ...base, output: '<a href="javascript:alert(1)">old text</a>' } }
    const { root, links } = mountTurn([search, fetch, legacy])
    root.querySelector<HTMLButtonElement>('.buddy-chat-activity-group__header')!.click()
    await nextTick()
    const button = (id: string) => root.querySelector<HTMLButtonElement>(`[data-tool-call-id="${id}"] button`)!
    expect(button('search').getAttribute('aria-label')).toBe('搜索网页 · topic')
    expect(button('search').querySelector('.buddy-chat-tool__status')).toBeNull()
    expect(root.querySelector('.buddy-chat-activity-group__issues')?.textContent).toContain('1 项异常')
    expect(root.querySelector('a')).toBeNull()
    button('search').click()
    await nextTick()
    const details = root.querySelector('[data-tool-detail-id="search"]')!
    expect(details.textContent).toMatch(/Guide.*docs\.example\.com.*Introduction/)
    expect(details.textContent).not.toContain('hidden model JSON')
    expect(details.textContent).not.toMatch(/站点检索|弱候选|bing|google|超时/)
    expect(details.textContent).not.toMatch(/已核实|已验证|strong/)
    expect(details.textContent?.match(/仅展示部分结果/g)).toHaveLength(1)
    expect(links).toEqual([])
    details.querySelector('a')!.click()
    expect(links).toEqual([url])
    button('snapshot').click()
    await nextTick()
    expect(button('snapshot').getAttribute('aria-label')).toBe('读取网页 · Guide · docs.example.com, example.org · 部分失败')
    const snapshot = root.querySelector('[data-tool-detail-id="snapshot"]')!
    expect(snapshot.textContent).toContain('仅获取部分内容')
    expect(snapshot.textContent).not.toMatch(/已读快照|目录 2 节|输出已截断|网页摘录|WEB_NETWORK_ERROR|local/)
    expect(snapshot.textContent).toContain('未找到匹配内容')
    expect(snapshot.textContent).toContain('网络连接失败')
    expect(snapshot.querySelector('blockquote')?.textContent).toContain(excerpt)
    expect(snapshot.querySelector('blockquote a')).toBeNull()
    expect(root.textContent).not.toMatch(/src:|doc:/)
    button('legacy').click()
    await nextTick()
    expect(root.querySelector('[data-tool-detail-id="legacy"] pre')?.textContent).toContain('old text')
    expect(root.querySelector('[data-tool-detail-id="legacy"] a')).toBeNull()
  })

  it('distinguishes a selected weak candidate, a missed fragment with readable text, and fetch failures', async () => {
    const base = { card: 'web', target: 'example.org', provider: null, description: null, truncated: false, output: null } as const
    const url = 'https://example.org/#missing'
    const weak: ChatAgentToolNode = {
      ...readTool('weak', 'completed'),
      toolName: 'lexora_web_search',
      presentation: { ...base, operation: 'search', result: { partial: false, items: [{
        operation: 'search',
        ok: true,
        query: 'topic',
        provider: 'official',
        quality: 'weak',
        reason: 'repeated',
        attempted: [{ provider: 'google', code: null, quality: 'weak', reason: 'off_topic' }, { provider: 'bing', code: 'WEB_EMPTY_CONTENT' }],
        sources: [{ title: 'Guide', url }],
      }] } },
    }
    const page = { operation: 'fetch', provider: 'tavily', mode: 'remote', outputTruncated: false, acquisitionIncomplete: false } as const
    const fragment: ChatAgentToolNode = {
      ...readTool('fragment', 'completed'),
      toolName: 'lexora_web_fetch',
      presentation: { ...base, operation: 'fetch', result: { partial: false, items: [{
        ...page,
        ok: true,
        title: 'Guide',
        url,
        anchorFound: false,
        excerpt: 'Page introduction',
        attempted: [{ provider: 'local', code: 'WEB_EMPTY_CONTENT' }],
      }] } },
    }
    const codes = ['WEB_SECTION_INVALID', 'WEB_OFFSET_INVALID', 'WEB_PAGE_NOT_FOUND', 'WEB_PAGE_SHELL'] as const
    const failures: ChatAgentToolNode = {
      ...readTool('errors', 'failed'),
      toolName: 'lexora_web_fetch',
      presentation: { ...base, operation: 'fetch', result: { partial: false, items: codes.map(code => ({ ...page, ok: false, title: '', url: null, code })) } },
    }
    const { root } = mountTurn([weak, fragment, failures])
    root.querySelector<HTMLButtonElement>('.buddy-chat-activity-group__header')!.click()
    await nextTick()
    const button = (id: string) => root.querySelector<HTMLButtonElement>(`[data-tool-call-id="${id}"] button`)!
    expect(button('weak').querySelector('.buddy-chat-tool__status')).toBeNull()
    expect(root.querySelector('.buddy-chat-activity-group__issues')?.textContent).toContain('1 项异常')
    button('weak').click()
    await nextTick()
    const weakDetails = root.querySelector('[data-tool-detail-id="weak"]')!
    expect(weakDetails.textContent).toContain('搜索重复')
    expect(weakDetails.textContent).not.toMatch(/弱候选|站点检索|google|bing/)
    expect(button('fragment').getAttribute('aria-label')).toBe('读取网页 · Guide · example.org')
    button('fragment').click()
    await nextTick()
    const detail = root.querySelector('[data-tool-detail-id="fragment"]')!
    expect(detail.textContent).not.toMatch(/local|tavily|未获取到可读正文/)
    expect(detail.textContent).toContain('有 1 个指定片段未找到')
    expect(detail.textContent).not.toContain('未找到匹配内容')
    expect(detail.querySelector('blockquote')?.textContent).toContain('Page introduction')
    button('errors').click()
    await nextTick()
    const errors = root.querySelector('[data-tool-detail-id="errors"]')?.textContent
    expect(errors).not.toContain('WEB_')
    for (const label of ['章节无效', '续读位置无效', '找不到该网页', '仅加载了网页框架'])
      expect(errors).toContain(label)
  })

  it('groups fragments by page, deduplicates title-prefixed excerpts and keeps query variants and links distinct', async () => {
    const page = { operation: 'fetch', ok: true, title: 'Guide', mode: 'http', provider: 'local', acquisitionIncomplete: false, outputTruncated: false } as const
    const url = 'https://docs.example.org/article?v=1'
    const urls = [`${url}#start`, `${url}#missing`, `${url}#end`, 'https://docs.example.org/article?v=2']
    const { root } = mountTurn([{
      ...readTool('fragments', 'completed'),
      toolName: 'lexora_web_fetch',
      presentation: {
        card: 'web',
        operation: 'fetch',
        target: 'docs.example.org',
        provider: null,
        description: null,
        truncated: false,
        output: null,
        result: { partial: false, items: [
          { ...page, url: urls[0]!, excerpt: 'First', anchorFound: true },
          { ...page, url: urls[1]!, excerpt: '# Guide First', anchorFound: false },
          { ...page, url: urls[2]!, excerpt: 'Second', anchorFound: true },
          { ...page, title: 'Updates', url: urls[3]!, excerpt: 'First' },
        ] },
      },
    }])
    const header = root.querySelector<HTMLButtonElement>('.buddy-chat-tool__header')!
    expect(header.getAttribute('aria-label')).toBe('读取网页 · Guide, Updates · docs.example.org')
    header.click()
    await nextTick()
    const detail = root.querySelector('[data-tool-detail-id="fragments"]')!
    expect([...detail.querySelectorAll('blockquote')].map(node => node.textContent)).toEqual(['First', 'Second', 'First'])
    expect([...detail.querySelectorAll('a')].map(node => node.href)).toEqual([urls[0], urls[2], urls[3]])
    expect(detail.textContent?.match(/Guide/g)).toHaveLength(1)
    expect(detail.textContent?.match(/有 1 个指定片段未找到/g)).toHaveLength(1)
  })

  it('shows three search sources initially without treating more available sources as an error', async () => {
    const sources = Array.from({ length: 5 }, (_, index) => ({ title: `Result ${index}`, url: `https://example.org/${index}` }))
    const { root } = mountTurn([{
      ...readTool('results', 'completed'),
      toolName: 'lexora_web_search',
      presentation: {
        card: 'web',
        operation: 'search',
        target: 'topic · example.org',
        provider: null,
        description: null,
        truncated: false,
        output: null,
        result: { partial: false, items: [{ operation: 'search', ok: true, query: 'topic', provider: 'google', sources }] },
      },
    }])
    const header = root.querySelector<HTMLButtonElement>('.buddy-chat-tool__header')!
    expect(header.querySelector('.buddy-chat-tool__summary')?.textContent).toBe('topic')
    expect(header.querySelector('.buddy-chat-tool__context')?.textContent).toBe('example.org')
    header.click()
    await nextTick()
    const detail = root.querySelector('[data-tool-detail-id="results"]')!
    const more = detail.querySelector('button')!
    expect(detail.querySelectorAll('a')).toHaveLength(3)
    expect(more.textContent).toContain('显示其余 2 条')
    more.click()
    await nextTick()
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(detail.querySelectorAll('a')).toHaveLength(5)
    more.click()
    await nextTick()
    expect(detail.querySelectorAll('a')).toHaveLength(3)
  })

  it('keeps details usable when a disclosure is reopened before its leave transition finishes', async () => {
    const { root } = mountTurn([readTool('one', 'completed'), readTool('two', 'completed')])
    const header = root.querySelector<HTMLButtonElement>('.buddy-chat-activity-group__header')!
    header.click()
    await nextTick()
    root.querySelector<HTMLButtonElement>('.buddy-chat-tool__header')!.click()
    await nextTick()
    header.click()
    await nextTick()
    header.click()
    await nextTick()
    await vi.waitFor(() => {
      expect(root.querySelectorAll('.buddy-chat-tool')).toHaveLength(2)
      expect(root.querySelectorAll('.buddy-chat-tool-details')).toHaveLength(1)
      expect(root.querySelector('.buddy-chat-activity-group__content')?.hasAttribute('inert')).toBe(false)
    })
    expect(root.querySelector('.buddy-chat-tool__header')?.getAttribute('aria-expanded')).toBe('true')
  })
})

describe('current status and historical activity', () => {
  it('disables empty thoughts and retains open merged reasoning through grouping and interruption', async () => {
    const thought: ChatAgentTurnNode = { id: 'thought', kind: 'reasoning', messageId: 'reply', contentIndex: 0, status: 'running', text: '' }
    const { root, turn } = mountTurn([thought])
    const header = () => root.querySelector<HTMLButtonElement>('.buddy-chat-reasoning-entry__header')!
    expect(header().disabled).toBe(true)
    expect(header().textContent).toBe('正在思考')
    expect(root.querySelector('.buddy-chat-reasoning-entry__body')).toBeNull()
    turn.value = { ...turn.value, nodes: [{ ...thought, text: 'Checking the layout' }] }
    await nextTick()
    expect(header().disabled).toBe(false)
    header().click()
    await nextTick()
    const first: ChatAgentTurnNode = { ...thought, status: 'completed', text: 'Checking the layout' }
    const following: ChatAgentTurnNode = { ...thought, id: 'following', contentIndex: 1, text: 'More detail' }
    turn.value = { ...turn.value, nodes: [first, following, readTool('one', 'running')] }
    await nextTick()
    expect(root.querySelectorAll('.buddy-chat-reasoning-entry__header')).toHaveLength(1)
    expect(root.querySelector('.buddy-chat-reasoning-entry__body')?.textContent).toContain('More detail')
    expect(root.querySelector('.buddy-chat-reasoning-entry__body')?.textContent?.split('Checking the layout')).toHaveLength(2)
    expect(root.querySelector('.buddy-chat-activity-group__header')?.getAttribute('aria-expanded')).toBe('true')
    turn.value = { ...turn.value, status: 'cancelled', nodes: [first, { ...following, status: 'interrupted' }, readTool('one', 'cancelled')] }
    await nextTick()
    expect(root.querySelector('.buddy-chat-reasoning-entry__body')?.textContent).toContain('More detail')
    expect(header().textContent).toBe('思考已中断')
    expect(root.querySelector('.buddy-chat-run-activity')).toBeNull()
  })

  it('keeps compaction boundaries and completed token counts while model progress continues', async () => {
    const history = [readTool('one', 'completed'), readTool('two', 'completed')]
    const { root, turn } = mountTurn(history)
    const compaction: ChatAgentTurnNode = { id: 'compact', kind: 'compaction', status: 'running', tokensBefore: null, estimatedTokensAfter: null }
    turn.value = { ...turn.value, nodes: [...history, compaction] }
    await nextTick()
    expect(root.querySelector('.buddy-chat-compaction')).toBeNull()
    expect(root.querySelector('.buddy-chat-run-activity')?.textContent).toContain('正在整理上下文')
    turn.value = { ...turn.value, nodes: [...history, { ...compaction, status: 'completed', tokensBefore: 4000, estimatedTokensAfter: 2000 }, readTool('after', 'completed')], progress: { phase: 'model_requesting', toolName: null } }
    await nextTick()
    expect(root.querySelectorAll('.buddy-chat-activity-group')).toHaveLength(2)
    expect(root.querySelector('.buddy-chat-compaction')?.textContent).toContain('上下文已整理')
    expect(root.querySelector('.buddy-chat-compaction')?.textContent).toContain('4,000 → 2,000 tokens')
    expect(root.querySelector('.buddy-chat-run-activity')?.textContent).toContain('等待模型响应')
  })
})

function panel(id: string, actor: ChatAgentPanelNode['actor'] = 'user', action: ChatAgentPanelNode['action'] = 'open'): ChatAgentPanelNode {
  return { id: `panel:${id}`, kind: 'panel', actor, action, status: 'completed' }
}

function mountTurn(nodes: ChatAgentTurnNode[], status: ChatAgentTurn['status'] = 'running') {
  const turn = shallowRef<ChatAgentTurn>({ branchId: 'branch', runId: 'run', completedAt: null, finalMessageId: null, nodes, processMessageIds: [], progress: null, reasoningLevel: null, startedAt: '2026-09-09T00:00:00Z', status, triggeringMessageId: 'question', usage: null })
  const stopping = shallowRef(false)
  const links: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    setup: () => {
      useProvideDesktopUi({
        userName: shallowRef(''),
        language: shallowRef('zh-CN'),
        isDark: shallowRef(false),
        appSidebarCollapsed: shallowRef(false),
        chat: shallowRef({ ...DEFAULT_DESKTOP_CHAT_PREFERENCES, permissionMode: 'policy_approval' }),
      })
      useProvideChatContent({ openWebLink: url => links.push(url), canPreviewFile: () => false, previewFile: () => {}, writeClipboardText: async () => {} })
      return () => h(NMessageProvider, null, { default: () => [
        h(BuddyChatAgentTurn, { language: 'zh-CN', turn: turn.value, awaitingOutput: true }),
        h(BuddyChatRunActivity, { language: 'zh-CN', turn: turn.value, stopping: stopping.value }),
      ] })
    },
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })
  return { root, turn, stopping, links }
}

function readTool(id: string, status: ChatAgentToolNode['status']): ChatAgentToolNode & { presentation: Extract<ChatAgentToolNode['presentation'], { card: 'read' }> } {
  return { id: `tool:${id}`, toolCallId: id, toolName: 'read', kind: 'tool', status, isError: false, description: null, presentation: { card: 'read', path: 'src/Row.vue', lineStart: 1, language: 'vue', description: null, output: 'File output', truncated: false } }
}
