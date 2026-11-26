import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { RelayNoteApiClient } from '../api/client'
import type { AccessTokenResponse, RegisteredUser } from '../api/contracts'
import { AuthProvider, useAuth } from './AuthContext'
import { AuthSessionManager } from './session'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const NOW = 1_800_000_000_000

function encode(value: unknown): string {
  return btoa(JSON.stringify(value))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
}

function accessToken(): AccessTokenResponse {
  return {
    access_token: `${encode({ alg: 'HS256' })}.${encode({ sub: USER_ID, exp: NOW / 1000 + 1800 })}.signature`,
    token_type: 'bearer',
    expires_in: 1800,
  }
}

function Harness() {
  const auth = useAuth()
  return (
    <div>
      <span>{auth.session?.email ?? 'signed out'}</span>
      <button
        onClick={() =>
          void auth.login({
            email: 'person@example.com',
            password: 'long password',
          })
        }
      >
        Log in
      </button>
      <button onClick={() => auth.logout()}>Log out</button>
    </div>
  )
}

describe('AuthProvider', () => {
  it('establishes and clears the visible session', async () => {
    const user = userEvent.setup()
    const login = vi.fn().mockResolvedValue(accessToken())
    const register = vi.fn<() => Promise<RegisteredUser>>()
    const client = { login, register } as unknown as RelayNoteApiClient
    const manager = new AuthSessionManager({
      storage: sessionStorage,
      now: () => NOW,
    })
    manager.clear()
    render(
      <AuthProvider apiClient={client} sessionManager={manager}>
        <Harness />
      </AuthProvider>,
    )

    await user.click(screen.getByRole('button', { name: 'Log in' }))
    expect(await screen.findByText('person@example.com')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Log out' }))
    expect(screen.getByText('signed out')).toBeInTheDocument()
    expect(sessionStorage.getItem('relaynote.auth.session.v1')).toBeNull()
  })
})
