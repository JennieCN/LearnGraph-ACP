import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { authStore } from '@/api/auth-store'
import { listWorkspaces, restoreAuthSession } from '@/api/auth'
import { ApiError } from '@/api/client'
import { getCurrentUser } from '@/api/control'
import { fetchDeploymentProfile } from '@/api/deployment'
import type { CurrentUser } from '@/types/control'
import { AuthProvider, RequireAuth } from './auth-context'
import { LoginPage } from './login-page'

vi.mock('@/api/control', () => ({ getCurrentUser: vi.fn() }))
vi.mock('@/api/deployment', () => ({ fetchDeploymentProfile: vi.fn() }))
vi.mock('@/components/graph/knowledge-graph', () => ({ KnowledgeGraph: () => null }))
vi.mock('@/features/mobile/ConnectQrCode', () => ({ ConnectQrCode: () => null }))
vi.mock('@/api/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/auth')>()
  return {
    ...actual,
    listWorkspaces: vi.fn(),
    restoreAuthSession: vi.fn(),
  }
})

const activeUser: CurrentUser = {
  id: 'bootstrap-admin',
  tenant_id: 'tenant-1',
  username: 'yjc',
  email: null,
  display_name: 'yjc',
  avatar_url: null,
  status: 'active',
  is_system_admin: true,
  must_change_password: false,
  session_id: 'sess-180d',
}

function renderColdStartApp(initialPath = '/auth/login') {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <AuthProvider>
        <Routes>
          <Route path="/auth/login" element={<LoginPage />} />
          <Route
            path="/w/:workspaceId/chat/new"
            element={
              <RequireAuth>
                <div data-testid="workspace-ready">Workspace Ready</div>
              </RequireAuth>
            }
          />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  )
}

describe('iPhone Standalone PWA cold-start auth persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authStore.clear()
    localStorage.clear()
    sessionStorage.clear()
    vi.mocked(listWorkspaces).mockResolvedValue([])
    vi.mocked(getCurrentUser).mockResolvedValue(activeUser)
    vi.mocked(restoreAuthSession).mockResolvedValue(null)
    vi.mocked(fetchDeploymentProfile).mockResolvedValue({
      deployment_profile: 'self_hosted_team',
      single_user: false,
      registration_enabled: false,
      demo_login_enabled: false,
      sandbox_enabled: false,
    })
  })

  it('stays signed in and redirects out of /auth/login after PWA close clears sessionStorage', async () => {
    authStore.setSession({
      accessToken: 'token-180d',
      workspaceId: 'ws-personal',
      userId: 'bootstrap-admin',
      username: 'yjc',
      displayName: 'yjc',
      sessionId: 'sess-180d',
      mustChangePassword: false,
    })
    // Simulate closing and cold-relaunching an iPhone Home Screen PWA whose
    // WebClip saved /auth/login as its launch URL.
    sessionStorage.clear()

    renderColdStartApp('/auth/login')

    expect(await screen.findByTestId('workspace-ready')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '继续学习' })).not.toBeInTheDocument()
    expect(restoreAuthSession).not.toHaveBeenCalled()
  })

  it('recovers login state from the HttpOnly cookie when iOS ITP evicts localStorage', async () => {
    vi.mocked(restoreAuthSession).mockResolvedValue({
      access_token: 'cookie-restored-token',
      token_type: 'bearer',
      expires_at: '2027-06-13T00:00:00Z',
      session_id: 'sess-180d',
      user_id: 'bootstrap-admin',
      username: 'yjc',
      display_name: 'yjc',
      avatar_url: null,
      default_workspace_id: 'ws-personal',
      must_change_password: false,
    })

    renderColdStartApp('/auth/login')

    expect(await screen.findByTestId('workspace-ready')).toBeInTheDocument()
    await waitFor(() =>
      expect(localStorage.getItem('learngraph.access_token')).toBe('cookie-restored-token'),
    )
    expect(localStorage.getItem('learngraph.workspace_id')).toBe('ws-personal')
  })

  it('keeps the user signed in when wakeup /auth/me hits a transient network error', async () => {
    authStore.setSession({
      accessToken: 'token-180d',
      workspaceId: 'ws-personal',
      userId: 'bootstrap-admin',
      username: 'yjc',
      mustChangePassword: false,
    })
    sessionStorage.clear()
    vi.mocked(getCurrentUser).mockRejectedValue(
      new ApiError({
        status: 0,
        code: 'network_error',
        message: 'Load failed',
        method: 'GET',
        url: '/api/v1/auth/me',
      }),
    )

    renderColdStartApp('/w/ws-personal/chat/new')

    expect(await screen.findByTestId('workspace-ready')).toBeInTheDocument()
    await waitFor(() => expect(getCurrentUser).toHaveBeenCalled())
    expect(authStore.getAccessToken()).toBe('token-180d')
    expect(screen.getByTestId('workspace-ready')).toBeInTheDocument()
  })

  it('shows route loading instead of flashing the login form while cookie session restoration is pending', async () => {
    let resolveRestore!: (value: Awaited<ReturnType<typeof restoreAuthSession>>) => void
    vi.mocked(restoreAuthSession).mockReturnValue(
      new Promise((resolve) => {
        resolveRestore = resolve
      }),
    )

    renderColdStartApp('/w/ws-personal/chat/new')

    expect(screen.getByText('正在载入工作区…')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '继续学习' })).not.toBeInTheDocument()

    resolveRestore({
      access_token: 'cookie-restored-token',
      token_type: 'bearer',
      expires_at: '2027-06-13T00:00:00Z',
      session_id: 'sess-180d',
      user_id: 'bootstrap-admin',
      username: 'yjc',
      display_name: 'yjc',
      avatar_url: null,
      default_workspace_id: 'ws-personal',
      must_change_password: false,
    })

    expect(await screen.findByTestId('workspace-ready')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '继续学习' })).not.toBeInTheDocument()
  })

  it('retries cookie session restoration once on online after a transient cold-start network error', async () => {
    vi.mocked(restoreAuthSession)
      .mockRejectedValueOnce(
        new ApiError({
          status: 0,
          code: 'network_error',
          message: 'Load failed',
          method: 'POST',
          url: '/api/v1/auth/restore',
        }),
      )
      .mockResolvedValueOnce({
        access_token: 'retried-cookie-token',
        token_type: 'bearer',
        expires_at: '2027-06-13T00:00:00Z',
        session_id: 'sess-180d',
        user_id: 'bootstrap-admin',
        username: 'yjc',
        display_name: 'yjc',
        avatar_url: null,
        default_workspace_id: 'ws-personal',
        must_change_password: false,
      })

    renderColdStartApp('/w/ws-personal/chat/new')

    expect(await screen.findByRole('heading', { name: '继续学习' })).toBeInTheDocument()
    expect(restoreAuthSession).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new Event('online'))

    expect(await screen.findByTestId('workspace-ready')).toBeInTheDocument()
    expect(restoreAuthSession).toHaveBeenCalledTimes(2)
  })

  it('does not call /auth/me when visibilitychange transitions to hidden', async () => {
    authStore.setSession({
      accessToken: 'token-180d',
      workspaceId: 'ws-personal',
      userId: 'bootstrap-admin',
      username: 'yjc',
      mustChangePassword: false,
    })

    renderColdStartApp('/w/ws-personal/chat/new')

    expect(await screen.findByTestId('workspace-ready')).toBeInTheDocument()
    await waitFor(() => expect(getCurrentUser).toHaveBeenCalledTimes(1))

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(getCurrentUser).toHaveBeenCalledTimes(1)

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    })
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(getCurrentUser).toHaveBeenCalledTimes(2))
  })
})
