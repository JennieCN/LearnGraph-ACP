import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { toast } from '@/lib/notifications'
import * as webPush from '@/lib/web-push'
import {
  __resetWebPushStoreForTests,
  WebPushDrawerAction,
  WebPushSettingsCard,
} from './web-push-controls'
import { ServiceWorkerPushBridge } from './web-shell-update-banner'

describe('web-push-controls shared state & ServiceWorkerPushBridge ACK', () => {
  const originalServiceWorker = navigator.serviceWorker

  beforeEach(() => {
    __resetWebPushStoreForTests()
    vi.restoreAllMocks()
  })

  afterEach(() => {
    __resetWebPushStoreForTests()
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: originalServiceWorker,
    })
    vi.restoreAllMocks()
  })

  it('keeps drawer and settings card in sync without flashing/unmounting the drawer card on toggle, and surfaces push test errors', async () => {
    const initialState: webPush.WebPushClientState = {
      supported: true,
      iosNeedsHomeScreen: false,
      permission: 'granted',
      subscribed: false,
      endpoint: null,
      serverEnabled: true,
      publicKey: 'aGVsbG8_',
      subscribedCount: 0,
    }
    const enabledState: webPush.WebPushClientState = {
      ...initialState,
      subscribed: true,
      endpoint: 'https://push.example.invalid/sub/1',
      subscribedCount: 1,
    }

    vi.spyOn(webPush, 'loadWebPushClientState')
      .mockResolvedValueOnce(initialState)
      .mockResolvedValue(enabledState)
    vi.spyOn(webPush, 'enableWebPush').mockResolvedValue({
      subscription: { endpoint: 'https://push.example.invalid/sub/1' } as PushSubscription,
      response: { ok: true, id: 'sub-1', subscribed_count: 1 },
    })
    vi.spyOn(webPush, 'triggerTestWebPush').mockResolvedValue({
      ok: false,
      sent: 0,
      failed: 1,
      removed: 0,
      errors: ['410 Gone: subscription expired'],
    })
    const warningSpy = vi.spyOn(toast, 'warning').mockImplementation(() => '')

    render(
      <div>
        <WebPushSettingsCard />
        <WebPushDrawerAction />
      </div>,
    )

    // Settings card copy must describe background conversation completion (no scheduled tasks mention).
    expect(await screen.findByText(/后台对话生成完成后自动推送/)).toBeInTheDocument()
    expect(screen.queryByText(/定时任务/)).not.toBeInTheDocument()

    const switches = await screen.findAllByRole('switch')
    expect(switches).toHaveLength(2)
    expect(switches[0]).toHaveAttribute('aria-checked', 'false')
    expect(switches[1]).toHaveAttribute('aria-checked', 'false')

    // Toggle from drawer switch -> both switches update in sync and drawer card never unmounts.
    fireEvent.click(switches[1])

    await waitFor(() => {
      const currentSwitches = screen.getAllByRole('switch')
      expect(currentSwitches).toHaveLength(2)
      expect(currentSwitches[0]).toHaveAttribute('aria-checked', 'true')
      expect(currentSwitches[1]).toHaveAttribute('aria-checked', 'true')
    })

    // Trigger test notification and verify backend error detail is surfaced.
    const testButtons = screen.getAllByRole('button', { name: /发送测试通知/ })
    fireEvent.click(testButtons[0])

    await waitFor(() => {
      expect(warningSpy).toHaveBeenCalledWith(
        expect.stringContaining('410 Gone: subscription expired'),
      )
    })
  })

  it('acks ServiceWorker MessageChannel port after SPA navigation with push state', async () => {
    const sw = new EventTarget()
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: sw,
    })

    render(
      <MemoryRouter initialEntries={['/w/ws-1/home']}>
        <ServiceWorkerPushBridge />
        <Routes>
          <Route element={<div data-testid="home-page">Home</div>} path="/w/ws-1/home" />
          <Route element={<div data-testid="chat-page">Chat Target</div>} path="/w/ws-1/chat/:id" />
        </Routes>
      </MemoryRouter>,
    )

    const ackPostMessage = vi.fn()
    const messageEvent = new MessageEvent('message', {
      data: { type: 'learngraph:push-navigate', url: '/w/ws-1/chat/s-99' },
      ports: [{ postMessage: ackPostMessage } as unknown as MessagePort],
    })
    sw.dispatchEvent(messageEvent)

    expect(await screen.findByTestId('chat-page')).toBeInTheDocument()
    expect(ackPostMessage).toHaveBeenCalledWith({ ok: true })
  })
})
