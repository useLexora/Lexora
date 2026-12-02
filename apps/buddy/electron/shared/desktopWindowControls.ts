export type DesktopWindowControls = 'windows-overlay' | 'macos-traffic-lights' | 'custom'

export function resolveDesktopWindowControls(platform: NodeJS.Platform): DesktopWindowControls {
  if (platform === 'win32')
    return 'windows-overlay'
  if (platform === 'darwin')
    return 'macos-traffic-lights'
  return 'custom'
}
