<script setup lang="ts">
import type { BuddyToolPresentation } from '@buddy-shared/runs/runEventPresentation'
import type { ToolFailureCode } from '@buddy-shared/runs/toolFailure'
import type { ChatAgentToolNode } from '../../model/transcript/chatAgentTurn'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { computed, defineAsyncComponent, inject } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { setTerminalCommandDragData } from '../context-panel/terminal/terminalCommandDrag'
import { chatToolPreviewPath } from '../../model/transcript/chatToolDisplay'
import { sessionReferenceNavigationKey } from '../references/sessionReferenceNavigation'
import BuddyChatImageToolDetails from './BuddyChatImageToolDetails.vue'
import BuddyChatToolDiff from './BuddyChatToolDiff.vue'
import BuddyChatToolRead from './BuddyChatToolRead.vue'
import BuddyChatToolSearch from './BuddyChatToolSearch.vue'
import BuddyChatToolToolbar from './BuddyChatToolToolbar.vue'
import { useChatContent } from './chatContentContext'

const props = defineProps<{
  errorCode?: ToolFailureCode
  language: BuddyLocale
  presentation: BuddyToolPresentation
  status: ChatAgentToolNode['status']
  toolName: string
  toolCallId?: string
}>()

const DesktopTerminalTranscript = defineAsyncComponent(() => import('./DesktopTerminalTranscript.vue'))

const { t } = useBuddyI18n(() => props.language)
const actions = useChatContent()
const navigateSession = inject(sessionReferenceNavigationKey, null)
const session = computed(() => props.presentation.card === 'session' ? props.presentation : null)
const filePath = computed(() => chatToolPreviewPath(props))
const canPreview = computed(() => filePath.value !== undefined && actions.canPreviewFile(filePath.value))
const diff = computed(() => props.status !== 'denied' && props.presentation.card === 'diff' ? props.presentation.diff : null)
const terminal = computed(() => props.presentation.card === 'terminal' ? props.presentation : null)

function onTerminalCommandDragStart(event: DragEvent) {
  const command = terminal.value?.command
  if (!command || !event.dataTransfer || actions.presentationOnly) {
    event.preventDefault()
    return
  }
  setTerminalCommandDragData(event.dataTransfer, command)
}
const image = computed(() => props.presentation.card === 'image'
  ? props.presentation
  : null)
const directoryAuthorization = computed(() => (
  props.presentation.card === 'directory-authorization'
    ? props.presentation
    : null
))
const directoryRelation = computed(() => {
  switch (directoryAuthorization.value?.relation) {
    case 'exact': return t('desktop.chat.processToolDirectoryRelationExact')
    case 'ancestor': return t('desktop.chat.processToolDirectoryRelationBroader')
    case 'descendant': return t('desktop.chat.processToolDirectoryRelationNarrower')
    case 'unrelated': return t('desktop.chat.processToolDirectoryRelationUnrelated')
    default: return null
  }
})
const terminalShell = computed(() => terminal.value?.shellDialect ?? (props.toolName === 'powershell' ? 'powershell' : props.toolName === 'bash' ? 'bash' : null))
const terminalOutput = computed(() => props.status === 'denied'
  ? null
  : terminal.value?.output ?? null)
const terminalNotice = computed(() => {
  if (!terminal.value || terminal.value.output)
    return null
  if (props.status === 'completed')
    return t('desktop.chat.processToolNoOutput')
  if (props.status === 'interrupted')
    return t('desktop.chat.processToolIncompleteOutput')
  return null
})
const output = computed(() => {
  const p = props.presentation
  return props.status !== 'denied' && p.card !== 'terminal' && 'output' in p && p.output !== null
    ? { content: p.output, truncated: p.truncated }
    : null
})
</script>

<template>
  <div class="buddy-chat-tool-details grid gap-[var(--buddy-chat-gap-block)] min-w-0" :class="`is-${status}`">
    <button
      v-if="session?.sessionId && navigateSession && status !== 'denied'"
      class="block max-w-full overflow-hidden py-[4px] px-0 border-0 bg-transparent text-accent-text text-ellipsis whitespace-nowrap text-start cursor-pointer text-[length:var(--buddy-chat-caption-font-size)]" type="button"
      :title="session.title ?? undefined" @click="navigateSession(session.sessionId)"
    >
      {{ t('desktop.chat.processToolSourceTask') }}{{ session.title ? ` · ${session.title}` : '' }}
    </button>
    <BuddyChatImageToolDetails
      v-if="image"
      :language="language"
      :presentation="image"
      :tool-call-id="toolCallId"
    />
    <section
      v-if="directoryAuthorization"
      class="buddy-chat-tool-details__section buddy-chat-directory-authorization"
    >
      <dl>
        <div v-if="directoryAuthorization.requestedRoot">
          <dt>{{ t('desktop.chat.processToolDirectoryRequestedRoot') }}</dt>
          <dd><code>{{ directoryAuthorization.requestedRoot }}</code></dd>
        </div>
        <div v-if="directoryAuthorization.selectedRoot">
          <dt>{{ t('desktop.chat.processToolDirectorySelectedRoot') }}</dt>
          <dd><code>{{ directoryAuthorization.selectedRoot }}</code></dd>
        </div>
        <div v-if="directoryRelation">
          <dt>{{ t('desktop.chat.processToolDirectoryScopeRelation') }}</dt>
          <dd>{{ directoryRelation }}</dd>
        </div>
        <div v-if="directoryAuthorization.requestSatisfied !== null">
          <dt>{{ t('desktop.chat.processToolDirectoryRequestSatisfied') }}</dt>
          <dd>
            {{ t(directoryAuthorization.requestSatisfied
              ? 'desktop.approval.directory.satisfied'
              : 'desktop.approval.directory.unsatisfied') }}
          </dd>
        </div>
        <div v-if="directoryAuthorization.coveredDirectoryCount > 0">
          <dt>{{ t('desktop.chat.processToolDirectoryExpanded') }}</dt>
          <dd>
            {{ t('desktop.chat.processToolDirectoryCoveredCount', {
              count: directoryAuthorization.coveredDirectoryCount,
            }) }}
          </dd>
        </div>
      </dl>
    </section>
    <section
      v-if="terminal"
      class="buddy-chat-terminal-card min-w-0 overflow-hidden rounded-micro bg-subtle"
      :draggable="!actions.presentationOnly"
      :title="actions.presentationOnly ? undefined : t('desktop.terminal.dragCommandHint')"
      data-testid="chat-terminal-command-drag"
      @dragstart="onTerminalCommandDragStart"
    >
      <BuddyChatToolToolbar
        :language="language" :title="t('desktop.chat.processToolCommand')"
        :copy-text="terminal.command" :copy-label="t('desktop.chat.processToolCopyCommand')"
      />
      <component
        :is="actions.terminalRenderer ?? DesktopTerminalTranscript"
        :command="terminal.command"
        :output="terminalOutput"
        :shell="terminalShell"
      />
      <p v-if="terminalNotice" class="m-0 text-muted text-[length:var(--buddy-chat-caption-font-size)] leading-[var(--buddy-chat-code-line-height)] pt-[0.45rem] pr-[0.625rem] pb-[0.55rem] pl-[0.625rem]">
        {{ terminalNotice }}
      </p>
      <small v-if="terminal.truncated" class="block text-muted pt-0 pr-3 pb-[0.65rem] pl-3">
        {{ t('desktop.chat.processToolTruncated') }}
      </small>
    </section>
    <BuddyChatToolDiff v-if="diff" :diff="diff" :language="language" :file-path="filePath" />
    <section
      v-if="output || (canPreview && !diff)"
      class="buddy-chat-tool-details__section is-output"
    >
      <BuddyChatToolToolbar
        :language="language" :title="!diff && filePath ? filePath : t('desktop.chat.processToolOutput')"
        :copy-text="output?.content" :file-path="diff ? undefined : filePath"
      >
        <small v-if="output?.truncated" class="buddy-chat-tool-details__truncated flex-none">{{ t('desktop.chat.processToolTruncated') }}</small>
      </BuddyChatToolToolbar>
      <template v-if="output">
        <BuddyChatToolRead
          v-if="presentation.card === 'read' && status !== 'failed' && status !== 'interrupted'"
          :output="output.content" :line-start="presentation.lineStart" :native="toolName === 'read'"
        />
        <BuddyChatToolSearch
          v-else-if="presentation.card === 'search' && status !== 'failed' && status !== 'interrupted'"
          :output="output.content" :tool-name="toolName" :language="language"
        />
        <pre v-else><code>{{ output.content }}</code></pre>
      </template>
    </section>
  </div>
</template>

<style scoped lang="scss">
.buddy-chat-tool-details {
  margin: 4px 0 8px;
  margin-inline-start: var(--buddy-chat-activity-indent);
}

.buddy-chat-tool-details__section {
  min-width: 0;
  overflow: hidden;
  border: 0;
  border-radius: var(--buddy-radius-micro);
  background: var(--buddy-surface-raised);

  &.is-output {
    background: var(--buddy-surface-subtle);
  }

}

.buddy-chat-tool-details__truncated {
  font-size: inherit;
}

.buddy-chat-directory-authorization {
  padding: 0.65rem 0.7rem;

  dl {
    display: grid;
    gap: 0.45rem;
    margin: 0;
  }

  dl > div {
    display: grid;
    grid-template-columns: minmax(6rem, 0.3fr) minmax(0, 1fr);
    gap: 0.6rem;
  }

  dt,
  dd {
    margin: 0;
    font-size: var(--buddy-chat-caption-font-size);
    line-height: var(--buddy-chat-caption-line-height);
  }

  dt {
    color: var(--buddy-text-secondary);
  }

  dd {
    min-width: 0;
    color: var(--buddy-text-primary);
    overflow-wrap: anywhere;
  }

  code {
    color: var(--buddy-chat-code-color);
    font-family: var(--buddy-font-mono);
    font-size: var(--buddy-chat-code-font-size);
  }
}

.buddy-chat-tool-details__section pre {
  max-height: 15rem;
  margin: 0;
  overflow: auto;
  color: var(--buddy-chat-code-color);
  font-family: var(--buddy-font-mono);
  font-size: var(--buddy-chat-code-font-size);
  line-height: var(--buddy-chat-code-line-height);
  padding: 0.625rem 0.75rem;
  tab-size: 2;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
