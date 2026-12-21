import type { DesktopPageContribution } from '@/shared/navigation/desktopPages'
import { translateBuddy } from '@/i18n/buddyMessages'
import { DESKTOP_ROUTE_NAMES, desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import ConnectionsIcon from './widgets/ConnectionsIcon.vue'

export const connectionsPage: DesktopPageContribution = {
  id: 'lexora.connections',
  title: language => translateBuddy(language, 'desktop.navigation.connections'),
  icon: { kind: 'component', component: ConnectionsIcon },
  order: 26,
  location: desktopRouteLocations.connections(),
  routes: [{ path: '/connections', name: DESKTOP_ROUTE_NAMES.connections, component: () => import('./pages/DesktopConnectionsView.vue') }],
}
