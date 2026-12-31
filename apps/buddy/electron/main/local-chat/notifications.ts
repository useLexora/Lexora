import type { BrowserWindow } from 'electron'
import type { RegisterLocalChatIpcOptions } from './registrar'
import { artifactsChanged } from '../../../shared/artifacts/artifactApi'
import { automationNotifications } from '../../../shared/automation/automationApi'
import { buddiesChanged } from '../../../shared/buddies/buddyApi'
import { changesChanged } from '../../../shared/changes/changeApi'
import { connectorNotifications } from '../../../shared/connectors/connectorApi'
import { composerResourcesChanged } from '../../../shared/conversation/composerApi'
import { CONVERSATION_CHANGED, conversationHistoryChanged, conversationSchema, conversationTimelineChanged } from '../../../shared/conversation/conversationApi'
import { deliveryChanged } from '../../../shared/delivery/deliveryApi'
import { executionsChanged } from '../../../shared/executions/executionPresentationApi'
import { webSettingsChanged } from '../../../shared/network/webApi'
import { notificationsChanged } from '../../../shared/notifications/notificationApi'
import { providerNotifications } from '../../../shared/providers/providerApi'
import { userQuestionsChanged } from '../../../shared/questions/userQuestionApi'
import { toPublicRunEvent } from '../../../shared/runs/publicRunEvent'
import { runNotifications } from '../../../shared/runs/runApi'
import { taskMetricsChanged } from '../../../shared/runs/taskMetricsApi'
import { runtimeResponseSchemas } from '../../../shared/runtime/serviceState'
import { skillChangedSchema, skillReviewRequested } from '../../../shared/skills/skillApi'
import { spaceChanged } from '../../../shared/spaces/spaceApi'
import { spaceFilesChanged } from '../../../shared/spaces/spaceFileApi'
import { LOCAL_CHAT_IPC_CHANNELS } from '../../shared/localChatApi'

export function registerLocalChatNotifications(options: RegisterLocalChatIpcOptions): () => void {
  let notificationRevision = 0
  const notifyCenter = (change?: 'recovery' | void) => sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.notificationsChanged, {
    revision: ++notificationRevision,
    ...(change === 'recovery' ? { recoveryChanged: true } : {}),
  })
  const inboxSubscription = options.notificationInbox?.onChanged(notifyCenter)
  const stopChannelChanges = options.messageChannels?.subscribeChanged(() => sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.messageChannelsChanged, {}))
  const stopStateSubscription = options.runtime.onStateChange((state) => {
    const parsed = runtimeResponseSchemas.runtimeState.safeParse(state)
    if (parsed.success)
      sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.runtimeStateChanged, parsed.data)
  })
  const stopNotificationSubscription = options.runtime.onNotification((notification) => {
    if (notification.method === artifactsChanged.method || notification.method === changesChanged.method) {
      const contract = notification.method === artifactsChanged.method ? artifactsChanged : changesChanged
      const event = contract.params.safeParse(notification.params)
      if (event.success)
        sendToRenderer(options.getWindow(), contract === artifactsChanged ? LOCAL_CHAT_IPC_CHANNELS.artifactsChanged : LOCAL_CHAT_IPC_CHANNELS.changesChanged, event.data)
      return
    }
    if (notification.method === deliveryChanged.method) {
      const change = deliveryChanged.params.safeParse(notification.params)
      if (change.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.deliveryChanged, change.data.kind)
      return
    }
    if (notification.method === taskMetricsChanged.method) {
      const event = taskMetricsChanged.params.safeParse(notification.params)
      if (event.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.runsMetricsChanged, event.data)
      return
    }
    if (notification.method === userQuestionsChanged.method) {
      const event = userQuestionsChanged.params.safeParse(notification.params)
      if (event.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.questionsChanged, event.data)
      return
    }
    if (notification.method === executionsChanged.method) {
      const event = executionsChanged.params.safeParse(notification.params)
      if (event.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.executionsChanged, event.data)
      return
    }
    if (notification.method === buddiesChanged.method) {
      const event = buddiesChanged.params.safeParse(notification.params)
      if (event.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.buddiesChanged, event.data)
      return
    }
    if (notification.method === spaceFilesChanged.method) {
      const event = spaceFilesChanged.params.safeParse(notification.params)
      if (event.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.spaceFilesChanged, event.data)
      return
    }
    if (notification.method === spaceChanged.method) {
      const event = spaceChanged.params.safeParse(notification.params)
      if (event.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.spacesChanged, event.data)
      return
    }
    if (notification.method === notificationsChanged.method) {
      const result = notificationsChanged.params.safeParse(notification.params)
      if (result.success)
        notifyCenter()
      return
    }
    if (notification.method === composerResourcesChanged.method) {
      const result = composerResourcesChanged.params.safeParse(notification.params)
      if (result.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.composerResourcesChanged, result.data)
      return
    }
    if (notification.method === webSettingsChanged.method) {
      const changed = webSettingsChanged.params.safeParse(notification.params)
      if (changed.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.webSettingsChanged, changed.data)
      return
    }
    if (notification.method === conversationHistoryChanged.method) {
      const result = conversationHistoryChanged.params.safeParse(notification.params)
      if (result.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.conversationsHistoryChanged, result.data)
      return
    }
    if (notification.method === conversationTimelineChanged.method) {
      const result = conversationTimelineChanged.params.safeParse(notification.params)
      if (result.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.conversationsTimelineChanged, result.data)
      return
    }
    if (notification.method === CONVERSATION_CHANGED) {
      const result = conversationSchema.safeParse(notification.params)
      if (result.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.conversationsChanged, result.data)
      return
    }
    if (notification.method === connectorNotifications.changed.method) {
      const result = connectorNotifications.changed.params.safeParse(notification.params)
      if (result.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.connectorsChanged, result.data)
      return
    }
    if (notification.method === 'skills.changed') {
      const result = skillChangedSchema.safeParse(notification.params)
      if (result.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.skillsChanged, result.data)
      return
    }
    if (notification.method === skillReviewRequested.method) {
      const result = skillReviewRequested.params.safeParse(notification.params)
      if (result.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.skillsReviewRequested, result.data)
      return
    }
    if (notification.method === runNotifications.event.method) {
      const event = runNotifications.event.params.safeParse(notification.params)
      if (event.success) {
        sendToRenderer(
          options.getWindow(),
          LOCAL_CHAT_IPC_CHANNELS.runEvent,
          toPublicRunEvent(event.data),
        )
      }
      return
    }
    if (notification.method === automationNotifications.changed.method) {
      const changed = automationNotifications.changed.params.safeParse(notification.params)
      if (changed.success) {
        sendToRenderer(
          options.getWindow(),
          LOCAL_CHAT_IPC_CHANNELS.automationChanged,
          changed.data.automationId,
        )
      }
      return
    }
    if (notification.method === providerNotifications.changed.method) {
      const changed = providerNotifications.changed.params.safeParse(notification.params)
      if (changed.success)
        sendToRenderer(options.getWindow(), LOCAL_CHAT_IPC_CHANNELS.providersChanged, changed.data)
      return
    }
    if (notification.method === providerNotifications.authChallenge.method) {
      const challenge = providerNotifications.authChallenge.params.safeParse(notification.params)
      if (challenge.success) {
        sendToRenderer(
          options.getWindow(),
          LOCAL_CHAT_IPC_CHANNELS.providerAuthChallenge,
          challenge.data,
        )
      }
    }
  })
  return () => {
    inboxSubscription?.dispose()
    stopChannelChanges?.()
    stopNotificationSubscription()
    stopStateSubscription()
  }
}

function sendToRenderer(window: BrowserWindow | null, channel: string, payload: unknown): void {
  if (!window || window.isDestroyed() || window.webContents.isDestroyed())
    return
  window.webContents.send(channel, payload)
}
