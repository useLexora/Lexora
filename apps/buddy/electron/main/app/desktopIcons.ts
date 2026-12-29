import type { BuddyRuntimeProfile } from '../../../shared/runtime/profile'
import process from 'node:process'
import classic from '../../../resources/icons/app-icon-classic.png?asset'
import developmentApp from '../../../resources/icons/app-icon-dev.png?asset'
import minimal from '../../../resources/icons/app-icon-minimal.png?asset'
import testApp from '../../../resources/icons/app-icon-test.png?asset'
import stableApp from '../../../resources/icons/app-icon.png?asset'
import developmentTray from '../../../resources/icons/tray-icon-dev.png?asset'
import testTray from '../../../resources/icons/tray-icon-test.png?asset'
import windowsTray from '../../../resources/icons/tray-icon.ico?asset&asarUnpack'
import stableTray from '../../../resources/icons/tray-icon.png?asset'

export const appIconPresets = { default: stableApp, classic, minimal }

export const desktopIcons: Record<BuddyRuntimeProfile, { app: string, tray: string }> = {
  stable: { app: stableApp, tray: process.platform === 'win32' ? windowsTray : stableTray },
  development: { app: developmentApp, tray: developmentTray },
  test: { app: testApp, tray: testTray },
}
