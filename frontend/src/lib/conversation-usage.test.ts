import { describe, expect, it } from 'vitest'
import { conversationUsage, shortDuration, shortTokens } from './conversation-usage'
import type { Message } from '@/types/sessions'

const message = (
  role: string,
  provider_trace = {},
  parts: Message['parts'] = [],
  status?: Message['status'],
): Message => ({ role, provider_trace, parts, ...(status ? { status } : {}) }) as Message

describe('conversation usage', () => {
  it('counts user turns and model invocations, without double counting tool parts and trace totals', () => {
    const stats = conversationUsage([
      message('user'), message('assistant', { agent_tool_rounds: 2, agent_tool_calls: 3 }, [{ type: 'tool_call' }] as Message['parts']),
      message('user'), message('assistant'),
    ])
    expect(stats).toMatchObject({ rounds: 2, steps: 4, tools: 3 })
  })

  it('falls back to tool call or agent step counts when agent_tool_rounds is missing', () => {
    const toolParts = Array.from({ length: 12 }, (_, idx) => ({ id: `t-${idx}`, type: 'tool_call' })) as Message['parts']
    const stats = conversationUsage([
      message('user'),
      message('assistant', {}, toolParts, 'completed'),
      message('user'),
      message('assistant', { agent_tool_rounds: 0, agent_tool_calls: 5 }, [], 'completed'),
      message('user'),
      message('assistant', {}, [{ type: 'agent_step' }, { type: 'agent_step' }, { type: 'tool_call' }, { type: 'tool_call' }, { type: 'tool_call' }] as Message['parts'], 'completed'),
    ])
    expect(stats).toMatchObject({ rounds: 3, steps: (12 + 1) + (5 + 1) + (2 + 1), tools: 20 })
  })

  it('weights cache hits by reported input and falls back to the latest completed performance metrics', () => {
    const stats = conversationUsage([
      message('assistant', { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 40, generation_duration_ms: 2000, first_token_ms: 100 }, [], 'completed'),
      message('assistant', { input_tokens: 9000, cached_input_tokens: 9000, output_tokens: 80, generation_duration_ms: 1000, first_token_ms: 200 }, [], 'completed'),
      message('assistant', { input_tokens: 5000 }, [], 'interrupted'),
    ])
    expect(stats).toMatchObject({ input: 15000, output: 120, duration: 3000, cacheHit: 95 })
    expect(stats.firstToken).toBe(200)
    expect(stats.tokensPerSecond).toBe(80)
  })

  it('ignores failed or interrupted trailing messages when computing tokensPerSecond and TTFT', () => {
    const stats = conversationUsage([
      message('user'),
      message('assistant', { output_tokens: 150, generation_duration_ms: 3000, first_token_ms: 320 }, [], 'completed'),
      message('user'),
      message('assistant', { output_tokens: 5, generation_duration_ms: 5000 }, [], 'failed'),
      message('user'),
      message('assistant', {}, [], 'interrupted'),
    ])
    expect(stats.firstToken).toBe(320)
    expect(stats.tokensPerSecond).toBe(50)
  })

  it('uses live streaming metrics when present and falls back otherwise', () => {
    const streamingWithLive = conversationUsage([
      message('assistant', { output_tokens: 100, generation_duration_ms: 2000, first_token_ms: 400 }, [], 'completed'),
      message('assistant', { output_tokens: 60, generation_duration_ms: 1000, first_token_ms: 180 }, [], 'streaming'),
    ])
    expect(streamingWithLive.firstToken).toBe(180)
    expect(streamingWithLive.tokensPerSecond).toBe(60)

    const streamingPartial = conversationUsage([
      message('assistant', { output_tokens: 100, generation_duration_ms: 2000, first_token_ms: 400 }, [], 'completed'),
      message('assistant', { first_token_ms: 150 }, [], 'streaming'),
    ])
    expect(streamingPartial.firstToken).toBe(150)
    expect(streamingPartial.tokensPerSecond).toBe(50)

    const streamingEmpty = conversationUsage([
      message('assistant', { output_tokens: 100, generation_duration_ms: 2000, first_token_ms: 400 }, [], 'completed'),
      message('assistant', {}, [], 'streaming'),
    ])
    expect(streamingEmpty.firstToken).toBe(400)
    expect(streamingEmpty.tokensPerSecond).toBe(50)
  })

  it('keeps unavailable and invalid provider metrics distinct from known zero', () => {
    expect(conversationUsage([message('assistant', { input_tokens: -2, output_tokens: NaN, first_token_ms: Infinity })])).toMatchObject({ input: undefined, output: undefined, duration: undefined, cacheHit: undefined })
    expect(conversationUsage([message('assistant', { output_tokens: 0, generation_duration_ms: 1000 })]).tokensPerSecond).toBe(0)
    expect(shortTokens(undefined)).toBe('—')
    expect(shortTokens(3184000)).toBe('318.4万')
    expect(shortDuration(1529000)).toBe('25m29s')
  })
})
