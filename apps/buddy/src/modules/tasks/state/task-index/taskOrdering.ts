import type { LocalConversationSummary } from '@buddy-shared/conversation/conversationApi'

export interface SidebarTaskOrderingInput {
  autoSortByActivity?: boolean
  markedTaskIds: ReadonlySet<string>
  unreadTaskIds: ReadonlySet<string>
  taskOrder?: Readonly<Record<string, readonly string[]>>
  tasks: ReadonlyArray<LocalConversationSummary>
}

export interface SidebarTaskOrdering {
  globalTasks: LocalConversationSummary[]
  tasksBySpace: Map<string, LocalConversationSummary[]>
}

export function orderSidebarTasks(input: SidebarTaskOrderingInput): SidebarTaskOrdering {
  // Automatic mode always follows conversation activity and pulse priority; manual positions only apply in manual mode.
  const autoSort = input.autoSortByActivity !== false
  // Manual mode keeps manual positions and freezes unranked tasks in creation order, ignoring activity, marks and unread state.
  const manualOrder = autoSort ? undefined : input.taskOrder
  const compareTasks = autoSort
    ? (left: LocalConversationSummary, right: LocalConversationSummary) => (
        Number(input.markedTaskIds.has(right.id)) - Number(input.markedTaskIds.has(left.id))
        || Number(input.unreadTaskIds.has(right.id)) - Number(input.unreadTaskIds.has(left.id))
        || right.lastActivityAt.localeCompare(left.lastActivityAt)
      )
    : (left: LocalConversationSummary, right: LocalConversationSummary) => (
        (left.createdAt || '').localeCompare(right.createdAt || '') || left.id.localeCompare(right.id)
      )
  const globalTasks = sortByManualOrder(
    input.tasks.filter(task => task.spaceId === null),
    manualOrder?.tasks,
    compareTasks,
  )
  const tasksBySpace = new Map<string, LocalConversationSummary[]>()
  for (const task of input.tasks) {
    if (!task.spaceId)
      continue
    const tasks = tasksBySpace.get(task.spaceId) ?? []
    tasks.push(task)
    tasksBySpace.set(task.spaceId, tasks)
  }
  for (const [spaceId, tasks] of tasksBySpace)
    tasksBySpace.set(spaceId, sortByManualOrder(tasks, manualOrder?.[`space:${spaceId}`], compareTasks))
  return { globalTasks, tasksBySpace }
}

export function sidebarTaskOrderSnapshot(ordering: SidebarTaskOrdering): Record<string, string[]> {
  return {
    tasks: ordering.globalTasks.map(task => task.id),
    ...Object.fromEntries([...ordering.tasksBySpace.entries()].map(([spaceId, tasks]) => [`space:${spaceId}`, tasks.map(task => task.id)])),
  }
}

export function sortByManualOrder<T extends { id: string }>(
  items: ReadonlyArray<T>,
  order: readonly string[] | undefined,
  fallback: (left: T, right: T) => number,
): T[] {
  if (!order?.length)
    return [...items].sort(fallback)
  const rank = new Map(order.map((id, index) => [id, index]))
  return [...items].sort((left, right) => {
    const leftRank = rank.get(left.id)
    const rightRank = rank.get(right.id)
    if (leftRank !== undefined && rightRank !== undefined)
      return leftRank - rightRank
    if (leftRank !== undefined)
      return -1
    if (rightRank !== undefined)
      return 1
    return fallback(left, right)
  })
}
