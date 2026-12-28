import type { BuddyRuntimeProfile } from '../../shared/runtime/profile'
import type { LexoraConfig } from '../shared/desktopApi'
import { Menu, Tray } from 'electron'
import { translateDesktopNative } from './desktopNativeI18n'
import { createDesktopBlankTrayImage, createDesktopTrayImage } from './trayIcon'

export interface CreateDesktopTrayOptions {
  appName: string
  iconPath: string
  attentionIconPath?: string
  mentionIconPath?: string
  blankIconPath?: string
  profile: BuddyRuntimeProfile
  language: LexoraConfig['desktop']['language']
  onOpenDesktop: () => void
  onQuit: () => void
  onRestart: () => void
}

export interface DesktopTrayController {
  destroy: () => void
  setAttention: (count: number, mention?: boolean) => void
  setLanguage: (language: LexoraConfig['desktop']['language']) => void
}

export function createDesktopTray(options: CreateDesktopTrayOptions): DesktopTrayController {
  const normalImage = createDesktopTrayImage(options.iconPath, options.profile)
  const attentionImage = options.attentionIconPath
    ? createDesktopTrayImage(options.attentionIconPath, options.profile)
    : normalImage
  const mentionImage = options.mentionIconPath
    ? createDesktopTrayImage(options.mentionIconPath, options.profile)
    : attentionImage
  const tray = new Tray(normalImage)
  const blankImage = createDesktopBlankTrayImage(options.blankIconPath)
  let language = options.language
  let attentionCount = 0
  let mentionAttention = false
  let blinkOn = false
  let blinkTimer: ReturnType<typeof setInterval> | undefined

  // DingTalk blinks the whole badged icon: icon+dot on, transparent off, every 600ms; the normal icon returns only when stopped.
  const render = () => {
    const badge = mentionAttention ? mentionImage : attentionImage
    const image = attentionCount <= 0 || badge === normalImage
      ? normalImage
      : blinkOn ? badge : blankImage
    tray.setImage(image)
    tray.setToolTip(attentionCount > 0 ? `${options.appName} · ${attentionCount}` : options.appName)
  }

  const stopBlink = () => {
    if (blinkTimer) {
      clearInterval(blinkTimer)
      blinkTimer = undefined
    }
    blinkOn = false
  }

  const setAttention = (count: number, mention = false) => {
    const next = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
    attentionCount = next
    mentionAttention = mention
    if (next <= 0) {
      stopBlink()
      render()
      return
    }
    if (!blinkTimer) {
      blinkOn = true
      blinkTimer = setInterval(() => {
        blinkOn = !blinkOn
        render()
      }, 600)
    }
    render()
  }

  const rebuildMenu = () => {
    tray.setContextMenu(Menu.buildFromTemplate([
      {
        label: translateDesktopNative(language, 'open'),
        click: options.onOpenDesktop,
      },
      { type: 'separator' },
      {
        label: translateDesktopNative(language, 'restart'),
        click: options.onRestart,
      },
      { type: 'separator' },
      {
        label: translateDesktopNative(language, 'quit'),
        click: options.onQuit,
      },
    ]))
  }

  tray.setToolTip(options.appName)
  tray.on('click', options.onOpenDesktop)
  rebuildMenu()

  return {
    destroy() {
      stopBlink()
      tray.destroy()
    },
    setAttention,
    setLanguage(nextLanguage) {
      language = nextLanguage
      rebuildMenu()
    },
  }
}
