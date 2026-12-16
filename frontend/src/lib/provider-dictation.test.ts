import { afterEach, describe, expect, it, vi } from 'vitest'
import { authStore } from '@/api/auth-store'
import { startProviderDictation } from './provider-dictation'
import { startRealtimeDictation } from './realtime-dictation'

describe('dictation prewarmed AudioContext cleanup on failure', () => {
  const originalMediaDevices = navigator.mediaDevices

  afterEach(() => {
    authStore.clear()
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: originalMediaDevices,
    })
    vi.restoreAllMocks()
  })

  it('closes prewarmed AudioContext when getUserMedia rejects in startProviderDictation', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    const audioContext = { state: 'running', close } as unknown as AudioContext
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError')),
      },
    })

    await expect(
      startProviderDictation({
        audioContext,
        transcribe: async () => '',
        onSegmentText: vi.fn(),
        onFatal: vi.fn(),
      }),
    ).rejects.toThrow('Permission denied')

    expect(close).toHaveBeenCalledOnce()
  })

  it('closes prewarmed AudioContext when unauthenticated or getUserMedia rejects in startRealtimeDictation', async () => {
    const closeUnauth = vi.fn().mockResolvedValue(undefined)
    await expect(
      startRealtimeDictation({
        providerId: 'asr-1',
        modelId: 'paraformer-realtime-v2',
        audioContext: { state: 'running', close: closeUnauth } as unknown as AudioContext,
        onPartial: vi.fn(),
        onFinal: vi.fn(),
        onFatal: vi.fn(),
      }),
    ).rejects.toThrow('当前会话未登录')
    expect(closeUnauth).toHaveBeenCalledOnce()

    authStore.setSession({
      accessToken: 'tok',
      userId: 'u1',
      workspaceId: 'ws-1',
    })
    const closeDenied = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError')),
      },
    })

    await expect(
      startRealtimeDictation({
        providerId: 'asr-1',
        modelId: 'paraformer-realtime-v2',
        audioContext: { state: 'running', close: closeDenied } as unknown as AudioContext,
        onPartial: vi.fn(),
        onFinal: vi.fn(),
        onFatal: vi.fn(),
      }),
    ).rejects.toThrow('Denied')
    expect(closeDenied).toHaveBeenCalledOnce()
  })
})
