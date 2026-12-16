export function chatTranscriptSpeaker(runId: string, rootRunId?: string, buddyId?: string) {
  return buddyId ? `${rootRunId ?? runId}:${buddyId}` : runId
}

export function createChatTranscriptIdentity() {
  const identified = new Set<string>()
  let previous: string | undefined
  let hasAssistantSinceUser = false

  return {
    userInput() {
      hasAssistantSinceUser = false
    },
    isHandoff(speaker: string) {
      return hasAssistantSinceUser && previous !== speaker
    },
    advance(runId: string, speaker: string) {
      const firstInRun = !identified.has(runId)
      const showIdentity = firstInRun || previous !== speaker
      if (firstInRun)
        identified.add(runId)
      previous = speaker
      hasAssistantSinceUser = true
      return { firstInRun, showIdentity }
    },
  }
}
