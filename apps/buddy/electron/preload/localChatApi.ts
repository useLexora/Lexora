import type { LocalChatApi } from '../shared/localChatApi'
import { createActivityApi } from './local-chat/activity'
import { createAutomationsApi } from './local-chat/automations'
import { createBuddiesApi } from './local-chat/buddies'
import { createComposerApi } from './local-chat/composer'
import { createConnectorsApi } from './local-chat/connectors'
import { createConversationApi } from './local-chat/conversation'
import { createDeliveryApi } from './local-chat/delivery'
import { createDraftRecoveryApi } from './local-chat/draftRecovery'
import { createExecutionsApi } from './local-chat/executions'
import { createMessageChannelsApi } from './local-chat/messageChannels'
import { createPrivateNetworkApi } from './local-chat/privateNetwork'
import { createPromptsApi } from './local-chat/prompts'
import { createProvidersApi } from './local-chat/providers'
import { createQuestionsApi } from './local-chat/questions'
import { createRuntimeApi } from './local-chat/runtime'
import { createSkillsApi } from './local-chat/skills'
import { createSpacesApi } from './local-chat/spaces'
import { createTaskFilesApi } from './local-chat/taskFiles'
import { createTaskMarksApi } from './local-chat/taskMarks'
import { createWebApi } from './local-chat/web'

export function createLocalChatApi(): LocalChatApi {
  return Object.freeze({
    ...createBuddiesApi(),
    ...createDraftRecoveryApi(),
    ...createExecutionsApi(),
    ...createQuestionsApi(),
    ...createActivityApi(),
    ...createAutomationsApi(),
    ...createRuntimeApi(),
    ...createPrivateNetworkApi(),
    ...createPromptsApi(),
    ...createProvidersApi(),
    ...createSpacesApi(),
    ...createSkillsApi(),
    ...createConnectorsApi(),
    ...createMessageChannelsApi(),
    ...createDeliveryApi(),
    ...createConversationApi(),
    ...createTaskFilesApi(),
    ...createTaskMarksApi(),
    ...createWebApi(),
    ...createComposerApi(),
  })
}
