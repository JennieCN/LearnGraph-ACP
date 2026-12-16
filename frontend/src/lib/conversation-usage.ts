import type { UnknownRecord } from '@/types/common'
import type { Message } from '@/types/sessions'

export function usageNumber(record: UnknownRecord, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function traceDurationMs(trace: UnknownRecord): number | undefined {
  return usageNumber(trace, 'generation_duration_ms') ?? usageNumber(trace, 'duration_ms')
}

function isCompletedAssistantStatus(status: Message['status'] | undefined): boolean {
  return !status || status === 'completed'
}

/** Current visible versions only; never add retry overlays or cached stream estimates twice. */
export function conversationUsage(messages: readonly Message[]) {
  let rounds = 0, steps = 0, tools = 0
  let input: number | undefined, output: number | undefined, duration: number | undefined
  let cached = 0, cacheInput = 0
  const assistantMessages: Message[] = []
  for (const message of messages) {
    if (message.role === 'user') rounds += 1
    if (message.role !== 'assistant') continue
    assistantMessages.push(message)
    const trace = (message.provider_trace && typeof message.provider_trace === 'object'
      ? message.provider_trace
      : {}) as UnknownRecord
    const parts = Array.isArray(message.parts) ? message.parts : []
    const toolRounds = usageNumber(trace, 'agent_tool_rounds')
    const messageTools = usageNumber(trace, 'agent_tool_calls') ?? parts.filter(part => part.type === 'tool_call').length
    const agentStepParts = parts.filter(part => part.type === 'agent_step').length
    const effectiveToolRounds =
      toolRounds !== undefined && (toolRounds > 0 || (messageTools === 0 && agentStepParts === 0))
        ? toolRounds
        : (agentStepParts > 0 ? agentStepParts : messageTools)
    steps += effectiveToolRounds + 1
    tools += messageTools
    const messageInput = usageNumber(trace, 'input_tokens')
    const messageOutput = usageNumber(trace, 'output_tokens')
    const messageDuration = traceDurationMs(trace)
    if (messageInput !== undefined) input = (input ?? 0) + messageInput
    if (messageOutput !== undefined) output = (output ?? 0) + messageOutput
    if (messageDuration !== undefined) duration = (duration ?? 0) + messageDuration
    const messageCached = usageNumber(trace, 'cached_input_tokens')
    const messageCacheWrite = usageNumber(trace, 'cache_creation_input_tokens')
    const hasCacheActivity = (messageCached ?? 0) > 0 || (messageCacheWrite ?? 0) > 0
    // Only include inputs for which the provider actually reports cache activity.
    if (messageInput !== undefined && messageCached !== undefined && hasCacheActivity) {
      cacheInput += messageInput
      cached += Math.min(messageCached, messageInput)
    }
  }

  let firstToken: number | undefined
  let tokensPerSecond: number | undefined

  const latestAssistant = assistantMessages[assistantMessages.length - 1]
  if (latestAssistant?.status === 'streaming') {
    const liveTrace = (latestAssistant.provider_trace && typeof latestAssistant.provider_trace === 'object'
      ? latestAssistant.provider_trace
      : {}) as UnknownRecord
    const liveFirstToken = usageNumber(liveTrace, 'first_token_ms')
    if (liveFirstToken !== undefined && liveFirstToken > 0) {
      firstToken = liveFirstToken
    }
    const liveTps = usageNumber(liveTrace, 'tokens_per_second')
    const liveOutput = usageNumber(liveTrace, 'output_tokens')
    const liveDuration = traceDurationMs(liveTrace)
    if (liveTps !== undefined && liveTps > 0) {
      tokensPerSecond = liveTps
    } else if (liveOutput !== undefined && liveOutput > 0 && liveDuration !== undefined && liveDuration > 0) {
      tokensPerSecond = liveOutput / liveDuration * 1000
    }
  }

  if (tokensPerSecond === undefined) {
    for (let index = assistantMessages.length - 1; index >= 0; index -= 1) {
      const candidate = assistantMessages[index]
      if (!isCompletedAssistantStatus(candidate.status)) continue
      const trace = (candidate.provider_trace && typeof candidate.provider_trace === 'object'
        ? candidate.provider_trace
        : {}) as UnknownRecord
      const candidateOutput = usageNumber(trace, 'output_tokens')
      const candidateDuration = traceDurationMs(trace)
      if (candidateOutput !== undefined && candidateOutput > 0 && candidateDuration !== undefined && candidateDuration > 0) {
        tokensPerSecond = candidateOutput / candidateDuration * 1000
        break
      }
    }
  }

  if (tokensPerSecond === undefined) {
    for (let index = assistantMessages.length - 1; index >= 0; index -= 1) {
      const candidate = assistantMessages[index]
      if (!isCompletedAssistantStatus(candidate.status)) continue
      const trace = (candidate.provider_trace && typeof candidate.provider_trace === 'object'
        ? candidate.provider_trace
        : {}) as UnknownRecord
      const candidateOutput = usageNumber(trace, 'output_tokens')
      const candidateDuration = traceDurationMs(trace)
      if (candidateOutput === 0 && candidateDuration !== undefined && candidateDuration > 0) {
        tokensPerSecond = 0
        break
      }
    }
  }

  if (firstToken === undefined) {
    for (let index = assistantMessages.length - 1; index >= 0; index -= 1) {
      const candidate = assistantMessages[index]
      const trace = (candidate.provider_trace && typeof candidate.provider_trace === 'object'
        ? candidate.provider_trace
        : {}) as UnknownRecord
      const candidateFirstToken = usageNumber(trace, 'first_token_ms')
      if (candidateFirstToken !== undefined && candidateFirstToken > 0) {
        firstToken = candidateFirstToken
        break
      }
    }
  }

  return {
    rounds, steps, tools, input, output, duration,
    cacheHit: cacheInput > 0 ? Math.round(cached / cacheInput * 100) : undefined,
    firstToken,
    tokensPerSecond,
  }
}

export function shortTokens(tokens: number | undefined): string {
  if (tokens === undefined) return '—'
  if (tokens >= 10_000) return `${Number((tokens / 10_000).toFixed(1))}万`
  if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(1))}千`
  return String(Math.round(tokens))
}

export function shortDuration(ms: number | undefined): string {
  if (ms === undefined) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${Number((ms / 1000).toFixed(1))}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${seconds % 60}s`
  return `${Math.floor(seconds / 3600)}h${Math.floor(seconds % 3600 / 60)}m`
}
