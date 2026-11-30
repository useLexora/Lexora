export type DesktopWindowControls = 'windows-overlay' | 'custom'

export function resolveDesktopWindowControls(platform: NodeJS.Platform): DesktopWindowControls {
  return platform === 'win32' ? 'windows-overlay' : 'custom'
}
