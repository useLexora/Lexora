import type { TaskAttentionColor, TaskAttentionColorToken, TaskAttentionMessageType, TaskAttentionPreferences } from '@buddy-electron/shared/desktopApi'
import type { TaskResultStatus } from '@buddy-shared/conversation/taskMarkApi'
import { TASK_ATTENTION_COLOR_TOKENS } from '@buddy-electron/shared/desktopApi'

/**
 * Theme-aware palette tokens. Status entries read the `-text` variant because it stays legible on every theme
 * canvas: light themes keep the dark status hue, dark themes get the bright one, so the tinted row and the
 * settings swatch remain visible instead of sinking into a dark surface.
 */
export const TASK_ATTENTION_COLOR_VARIABLES: Record<TaskAttentionColorToken, string> = {
  success: '--buddy-status-success-text',
  warning: '--buddy-status-warning-text',
  danger: '--buddy-status-danger-text',
  violet: '--buddy-data-violet',
  cyan: '--buddy-data-cyan',
}

export function isTaskAttentionColorToken(color: string): color is TaskAttentionColorToken {
  return (TASK_ATTENTION_COLOR_TOKENS as readonly string[]).includes(color)
}

export function taskAttentionColor(color: TaskAttentionColor): string {
  return isTaskAttentionColorToken(color)
    ? `var(${TASK_ATTENTION_COLOR_VARIABLES[color]})`
    : color
}

export const TASK_ATTENTION_LIGHTNESS_STOPS = ['lightest', 'light', 'standard', 'dark', 'deepest'] as const
export type TaskAttentionLightnessStop = typeof TASK_ATTENTION_LIGHTNESS_STOPS[number]

export const TASK_ATTENTION_CUSTOM_PALETTE_IDS = ['red', 'orange', 'amber', 'gold', 'green', 'teal', 'blue', 'violet', 'pink', 'silver', 'white', 'black'] as const
export type TaskAttentionCustomPaletteId = typeof TASK_ATTENTION_CUSTOM_PALETTE_IDS[number]

export interface TaskAttentionCustomPaletteRow {
  id: TaskAttentionCustomPaletteId
  /** Lightest → deepest, one entry per TASK_ATTENTION_LIGHTNESS_STOPS column. */
  colors: readonly string[]
  /** Metallic families get a diagonal highlight sheen on the picker cell; the stored colour itself stays flat. */
  metal?: boolean
}

/**
 * Heatmap matrix for custom pulse colours, laid out vertically: one hue family per row, lightness left to right.
 * Chromatic rows stay in the default status colours' lightness and saturation band. Gold, silver, white and black
 * carry wider, hue-shifted metallic ranges; white stays almost invisible on a light canvas, so it suits dark themes.
 */
export const TASK_ATTENTION_CUSTOM_PALETTE: readonly TaskAttentionCustomPaletteRow[] = [
  { id: 'red', colors: ['#c58681', '#bd6b65', '#b5514a', '#9e443d', '#873631'] },
  { id: 'orange', colors: ['#c58e5e', '#bf7b40', '#a76a35', '#8d582a', '#744720'] },
  { id: 'amber', colors: ['#bd9b61', '#b48c46', '#9c783a', '#84652e', '#6c5123'] },
  { id: 'gold', colors: ['#f1e7b1', '#eed677', '#e1b833', '#ba8e26', '#855e23'], metal: true },
  { id: 'green', colors: ['#55b481', '#43a370', '#368c5e', '#2b734d', '#1f5b3b'] },
  { id: 'teal', colors: ['#6aacb4', '#50a1aa', '#428c94', '#36767d', '#296066'] },
  { id: 'blue', colors: ['#7194c1', '#5580b9', '#426ea9', '#365d91', '#2a4c7a'] },
  { id: 'violet', colors: ['#9e8eb8', '#8f7bb2', '#7b62a7', '#6a5095', '#584181'] },
  { id: 'pink', colors: ['#c185a3', '#ba6d94', '#b25382', '#9d4370', '#87365e'] },
  { id: 'silver', colors: ['#dae2e7', '#b1bdc9', '#8794a1', '#606e80', '#434e60'], metal: true },
  { id: 'white', colors: ['#fbfaf9', '#f4f3f1', '#edece8', '#e6e4e0', '#dfddd8'], metal: true },
  { id: 'black', colors: ['#52616f', '#454e59', '#363c44', '#272a30', '#17181c'], metal: true },
]

function standardHueColor(id: TaskAttentionCustomPaletteId): string {
  return TASK_ATTENTION_CUSTOM_PALETTE.find(row => row.id === id)!.colors[2]!
}

/** Hue ring behind the custom-palette trigger, one stop per chromatic family. */
export const TASK_ATTENTION_PALETTE_WHEEL: readonly string[] = [
  'red',
  'orange',
  'amber',
  'gold',
  'green',
  'teal',
  'blue',
  'violet',
  'pink',
  'red',
].map(id => standardHueColor(id as TaskAttentionCustomPaletteId))

export interface TaskAttentionState {
  activity: string
  /** The mark state still has something unread on this row. */
  unread?: boolean
  /** Set only while the latest root result is unseen, so manually marked unread tasks without a fresh result stay quiet. */
  resultStatus?: TaskResultStatus | null
}

/**
 * States a row can pulse for, most urgent first. A task that is waiting for the user right now outranks a
 * result that is merely unread, and a failed result outranks a completed one when both would apply.
 */
function attentionKinds(state: TaskAttentionState): TaskAttentionMessageType[] {
  const kinds: TaskAttentionMessageType[] = []
  if (state.activity === 'awaiting_approval')
    kinds.push('approval')
  else if (state.activity === 'awaiting_answer')
    kinds.push('answer')
  if (state.unread) {
    if (state.resultStatus === 'failed')
      kinds.push('unread_failed')
    else if (state.resultStatus === 'completed')
      kinds.push('unread_completed')
  }
  return kinds
}

export function resolveTaskAttentionKind(state: TaskAttentionState, preferences: TaskAttentionPreferences): TaskAttentionMessageType | null {
  return attentionKinds(state).find(kind => preferences[kind].enabled) ?? null
}

const ATTENTION_KIND_PRIORITY: readonly TaskAttentionMessageType[] = ['approval', 'answer', 'unread_failed', 'unread_completed']

/**
 * Pulse kinds each space row should show for the tasks folded into it. Only enabled kinds count, duplicates collapse,
 * and the result keeps the same urgency order rows use, so the first entry is always the primary colour.
 */
export function collectSpaceAttentionKinds(
  tasks: ReadonlyArray<{ id: string, spaceId: string | null }>,
  state: (taskId: string) => TaskAttentionState,
  preferences: TaskAttentionPreferences,
): ReadonlyMap<string, readonly TaskAttentionMessageType[]> {
  if (!preferences.spaceMerge)
    return new Map()
  const bySpace = new Map<string, Set<TaskAttentionMessageType>>()
  for (const task of tasks) {
    if (!task.spaceId)
      continue
    const kinds = attentionKinds(state(task.id)).filter(kind => preferences[kind].enabled)
    if (!kinds.length)
      continue
    const kindsForSpace = bySpace.get(task.spaceId) ?? new Set<TaskAttentionMessageType>()
    for (const kind of kinds)
      kindsForSpace.add(kind)
    bySpace.set(task.spaceId, kindsForSpace)
  }
  return new Map([...bySpace].map(([spaceId, kinds]) => [spaceId, ATTENTION_KIND_PRIORITY.filter(kind => kinds.has(kind))] as const))
}
