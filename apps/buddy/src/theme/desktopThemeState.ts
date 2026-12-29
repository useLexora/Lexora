import type { ThemeSnapshot } from '@buddy-shared/theme/themeApi'
import { fallbackTheme } from '@buddy-shared/theme/resolveTheme'
import { DEFAULT_THEME_PREFERENCE } from '@buddy-shared/theme/themePreferences'
import { shallowReadonly, shallowRef } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { revealDesktopTheme } from './themeEclipse'

interface ThemeSelection {
  id: string
  anchor: DOMRect | undefined
  applied?: Promise<void>
}

const current = shallowRef<ThemeSnapshot>({ revision: -1, preference: DEFAULT_THEME_PREFERENCE, active: fallbackTheme('light'), themes: [], unavailable: null, preview: false })
export const desktopThemeSnapshot = shallowReadonly(current)

let selection: ThemeSelection | undefined
let latestRevision = -1

export async function selectDesktopTheme(id: string, anchor: DOMRect | undefined) {
  const request: ThemeSelection = { id, anchor }
  selection = request
  try {
    const snapshot = await requireDesktopApi().themes.request({ action: 'preference', preference: { id } })
    receiveTheme(snapshot as ThemeSnapshot)
    await request.applied
  }
  finally {
    if (selection === request)
      selection = undefined
  }
}

function receiveTheme(snapshot: ThemeSnapshot) {
  if (snapshot.revision <= latestRevision)
    return
  latestRevision = snapshot.revision
  const apply = () => {
    if (snapshot.revision !== latestRevision)
      return
    const root = document.documentElement
    for (const name of Object.keys(current.value.active.variables)) {
      if (!(name in snapshot.active.variables))
        root.style.removeProperty(name)
    }
    for (const [name, value] of Object.entries(snapshot.active.variables))
      root.style.setProperty(name, value)
    root.style.colorScheme = snapshot.active.descriptor.appearance
    root.style.backgroundColor = snapshot.active.colors.canvas
    root.dataset.buddyTheme = snapshot.active.descriptor.appearance
    root.dataset.buddyThemeId = snapshot.active.descriptor.id
    current.value = snapshot
  }
  const previous = current.value
  const appearance = snapshot.active.descriptor.appearance
  if (selection?.anchor && selection.id === snapshot.preference.id && previous.preference.id !== selection.id
    && !previous.preview && !snapshot.preview && !snapshot.unavailable && previous.active.descriptor.appearance !== appearance) {
    selection.applied = revealDesktopTheme(selection.anchor, appearance === 'dark', apply)
    return
  }
  apply()
}

export function initializeDesktopTheme(): () => void {
  const api = requireDesktopApi().themes
  receiveTheme(api.initial)
  const stop = api.onDidChange(receiveTheme)
  void api.request({ action: 'active' }).then(value => receiveTheme(value as ThemeSnapshot))
  return stop
}
