import type { BuddyRuntimeProfile } from '../../../shared/runtime/profile'
import developmentApp from '../../../resources/icons/app-icon-dev.png?asset'
import testApp from '../../../resources/icons/app-icon-test.png?asset'
import stableApp from '../../../resources/icons/app-icon.png?asset'
import stableTrayBadgeAt from '../../../resources/icons/tray-icon-badge-at.png?asset'
import stableTrayBadge from '../../../resources/icons/tray-icon-badge.png?asset'
import trayBlank from '../../../resources/icons/tray-icon-blank.png?asset'
import developmentTrayBadgeAt from '../../../resources/icons/tray-icon-dev-badge-at.png?asset'
import developmentTrayBadge from '../../../resources/icons/tray-icon-dev-badge.png?asset'
import developmentTray from '../../../resources/icons/tray-icon-dev.png?asset'
import testTrayBadgeAt from '../../../resources/icons/tray-icon-test-badge-at.png?asset'
import testTrayBadge from '../../../resources/icons/tray-icon-test-badge.png?asset'
import testTray from '../../../resources/icons/tray-icon-test.png?asset'
import stableTray from '../../../resources/icons/tray-icon.png?asset'

export const desktopIcons: Record<BuddyRuntimeProfile, { app: string, tray: string, trayAttention: string, trayMention: string, trayBlank: string }> = {
  stable: { app: stableApp, tray: stableTray, trayAttention: stableTrayBadge, trayMention: stableTrayBadgeAt, trayBlank },
  development: { app: developmentApp, tray: developmentTray, trayAttention: developmentTrayBadge, trayMention: developmentTrayBadgeAt, trayBlank },
  test: { app: testApp, tray: testTray, trayAttention: testTrayBadge, trayMention: testTrayBadgeAt, trayBlank },
}
