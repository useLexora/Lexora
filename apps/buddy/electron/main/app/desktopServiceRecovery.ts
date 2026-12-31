import type { BrowserWindow } from 'electron'
import type { StartupDiagnostic } from '../../../platform/service/privateStartupRecord'
import type { RecoveryPresentation } from './desktopRecoveryPage'
import type { ServiceStartupFailure } from './desktopServiceFailure'
import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { clipboard, shell } from 'electron'
import { readCoreStartupRecord } from '../../../platform/service/privateStartupRecord'
import { translateDesktopNative } from '../desktopNativeI18n'
import { ApplicationLogReader } from '../diagnostics/ApplicationLogReader'
import { saveApplicationDiagnosticBundle } from '../diagnostics/saveApplicationDiagnosticBundle'
import { showRecoveryWindow } from './DesktopRecoveryWindow'
import { serviceStartupFailureText } from './desktopServiceFailure'

export interface LauncherRecovery {
  parentOperationId: string
  activeRoot?: string
  resolveRoot?: () => string
  buildId?: string
  serviceInstanceId?: string
  hostLaunchId?: string
  outcome?: StartupDiagnostic['outcome']
  retry?: () => void
}

// The foreground launcher has no DesktopEnvironment or current application log.
// Resolve the failed Host only on export, never by taking the latest log on disk.
async function exportFailure(context: LauncherRecovery, failure: ServiceStartupFailure, window: BrowserWindow) {
  const { buildId, parentOperationId } = context
  let activeRoot = context.activeRoot
  try {
    activeRoot ??= context.resolveRoot?.()
  }
  catch { /* Storage may be the failing component. */ }
  const core = activeRoot && buildId ? await readCoreStartupRecord(activeRoot, buildId, context) : undefined
  const hostLaunchId = context.hostLaunchId ?? core?.hostLaunchId
  const reader = activeRoot && hostLaunchId ? new ApplicationLogReader(join(activeRoot, 'logs'), hostLaunchId, homedir()) : undefined
  return saveApplicationDiagnosticBundle(reader, { launch: hostLaunchId ?? parentOperationId }, window, {
    parentOperationId,
    hostLaunchId,
    stage: failure.stage,
    outcome: context.outcome ?? 'failed',
    failure: { code: failure.code, cause: failure.causeCode, sqliteCode: failure.sqliteCode },
    core,
  })
}

export async function showLauncherRecovery(context: LauncherRecovery, failure: ServiceStartupFailure, language: 'zh-CN' | 'en-US') {
  const t = (key: Parameters<typeof translateDesktopNative>[1]) => translateDesktopNative(language, key)
  const text = serviceStartupFailureText(failure, language)
  const logs = context.activeRoot && join(context.activeRoot, 'logs')
  const actions: RecoveryPresentation['recovery']['actions'] = [
    { action: 'export_diagnostics', label: t('exportDiagnostics') },
    { action: 'copy_details', label: t('copyDiagnosticDetails') },
    { action: 'quit', label: t('serviceStartupClose') },
  ]
  if (context.retry)
    actions.push({ action: 'retry', label: t('serviceRecoveryRetry') })
  if (logs)
    actions.push({ action: 'open_logs', label: t('openLogs') })
  if (text.localPath)
    actions.push({ action: 'show_directory', label: t('openAffectedDirectory') })
  await showRecoveryWindow({
    title: 'Lexora',
    message: text.message,
    recovery: {
      reason: text.reason,
      notice: t('serviceRecoveryIsolation'),
      privacy: t('startupDiagnosticPrivacy'),
      fields: [
        { label: t('startupErrorCode'), value: text.effective },
        ...(text.localPath ? [{ label: t('serviceStartupPath'), value: text.localPath, localOnly: true }] : []),
      ],
      actions,
      moreActionsLabel: t('moreActions'),
      copyDetails: text.copyDetails,
    },
  }, t('serviceRecoveryChecking'), async (action, active, window) => {
    try {
      switch (action) {
        case 'retry':
          if (!active() || !context.retry)
            return { done: false }
          context.retry()
          return { done: true }
        case 'copy_details':
          clipboard.writeText(text.copyDetails)
          return { done: false, message: t('diagnosticDetailsCopied') }
        case 'export_diagnostics': {
          const result = await exportFailure(context, failure, window)
          return { done: false, message: result.status === 'saved' ? t('diagnosticExportSaved') : undefined }
        }
        case 'open_logs':
          if (!logs || !(await lstat(logs)).isDirectory() || await shell.openPath(logs))
            return { done: false, message: t('directoryOpenFailed') }
          return { done: false }
        case 'show_directory':
          if (text.localPath)
            shell.showItemInFolder(text.localPath)
          return { done: false }
        case 'quit':
          return { done: true }
      }
    }
    catch {
      return { done: false, message: t(action === 'retry' ? 'restartFailed' : action === 'open_logs' || action === 'show_directory' ? 'directoryOpenFailed' : 'diagnosticActionFailed') }
    }
  })
}
