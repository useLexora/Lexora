import type {
  RouteRecordRaw,
  RouterHistory,
} from 'vue-router'
import {
  createRouter,
  createWebHashHistory,
} from 'vue-router'
import { desktopPageRoutes } from '@/shared/navigation/desktopPages'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import { desktopPages } from './desktopPages'

const routes: ReadonlyArray<RouteRecordRaw> = [
  {
    path: '/',
    redirect: desktopRouteLocations.tasks(),
  },
  ...desktopPageRoutes(desktopPages),
  {
    path: '/:pathMatch(.*)*',
    redirect: '/tasks',
  },
]

export function createDesktopRouter(history: RouterHistory = createWebHashHistory()) {
  return createRouter({ history, routes })
}
