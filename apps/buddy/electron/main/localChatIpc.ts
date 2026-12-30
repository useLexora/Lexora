import type { RegisterLocalChatIpcOptions } from './local-chat/registrar'
import { registerActivityIpc } from './local-chat/activity'
import { registerAutomationsIpc } from './local-chat/automations'
import { registerBuddiesIpc } from './local-chat/buddies'
import { registerComposerIpc } from './local-chat/composer'
import { registerConnectorsIpc } from './local-chat/connectors'
import { registerConversationIpc } from './local-chat/conversation'
import { registerDeliveryIpc } from './local-chat/delivery'
import { registerExecutionsIpc } from './local-chat/executions'
import { registerMessageChannelsIpc } from './local-chat/messageChannels'
import { registerLocalChatNotifications } from './local-chat/notifications'
import { registerPrivateNetworkIpc } from './local-chat/privateNetwork'
import { registerPromptsIpc } from './local-chat/prompts'
import { registerProvidersIpc } from './local-chat/providers'
import { registerQuestionsIpc } from './local-chat/questions'
import { createLocalChatIpcContext } from './local-chat/registrar'
import { registerRuntimeIpc } from './local-chat/runtime'
import { registerSkillsIpc } from './local-chat/skills'
import { registerSpacesIpc } from './local-chat/spaces'
import { registerTaskFilesIpc } from './local-chat/taskFiles'
import { registerTaskMarksIpc } from './local-chat/taskMarks'
import { registerWebIpc } from './local-chat/web'

export type { DesktopRuntimeGateway, RegisterLocalChatIpcOptions } from './local-chat/registrar'

export function registerLocalChatIpc(options: RegisterLocalChatIpcOptions): () => void {
  const context = createLocalChatIpcContext(options)
  registerBuddiesIpc(context)
  registerExecutionsIpc(context)
  registerQuestionsIpc(context)
  registerRuntimeIpc(context)
  registerPrivateNetworkIpc(context)
  registerActivityIpc(context)
  registerAutomationsIpc(context)
  registerPromptsIpc(context)
  registerProvidersIpc(context)
  registerSpacesIpc(context)
  registerSkillsIpc(context)
  registerConnectorsIpc(context)
  registerMessageChannelsIpc(context)
  registerDeliveryIpc(context)
  registerConversationIpc(context)
  registerTaskFilesIpc(context)
  registerTaskMarksIpc(context)
  registerWebIpc(context)
  registerComposerIpc(context)
  const stopNotifications = registerLocalChatNotifications(options)
  return () => {
    stopNotifications()
    context.dispose()
  }
}
