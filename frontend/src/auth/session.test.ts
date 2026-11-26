import { beforeEach, describe, expect, it } from 'vitest'

import type { AccessTokenResponse } from '../api/contracts'
import {
  AuthSessionManager,
  InvalidAccessTokenError,
  SESSION_STORAGE_KEY,
} from './session'

const USER_ID = '11111111-1111-4111-8111-111111111111'

function encode(value: unknown): string {
  return btoa(JSON.stringify(value))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
}

function tokenResponse(exp: number, sub = USER_ID): AccessTokenResponse {
  return {
    access_token: `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub, exp })}.signature`,
    token_type: 'bearer',
    expires_in: 1800,
  }
}

describe('AuthSessionManager', () => {
  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
  })

  it('persists only to tab-scoped sessionStorage and restores the partition identity', () => {
    const now = 1_800_000_000_000
    const original = new AuthSessionManager({ now: () => now })
    const session = original.establish(
      tokenResponse(now / 1000 + 1800),
      'Person@Example.COM ',
    )

    expect(session).toMatchObject({
      userId: USER_ID,
      email: 'person@example.com',
    })
    expect(sessionStorage.getItem(SESSION_STORAGE_KEY)).toContain(USER_ID)
    expect(localStorage.length).toBe(0)

    const restored = new AuthSessionManager({ now: () => now + 1 })
    expect(restored.get()).toEqual(session)
  })

  it('clears an expired session rather than exposing its local partition', () => {
    const now = 1_800_000_000_000
    const manager = new AuthSessionManager({ now: () => now - 1000 })
    manager.establish(tokenResponse(now / 1000), 'person@example.com')

    const reloaded = new AuthSessionManager({ now: () => now + 1 })

    expect(reloaded.get()).toBeNull()
    expect(sessionStorage.getItem(SESSION_STORAGE_KEY)).toBeNull()
  })

  it.each([
    'not-a-jwt',
    `${encode({})}.${encode({ sub: 'not-a-uuid', exp: 2_000_000_000 })}.signature`,
    `${encode({})}.${encode({ sub: USER_ID, exp: 'later' })}.signature`,
  ])('rejects an invalid JWT partition claim', (accessToken) => {
    const manager = new AuthSessionManager({ now: () => 1_800_000_000_000 })

    expect(() =>
      manager.establish(
        { access_token: accessToken, token_type: 'bearer', expires_in: 1800 },
        'person@example.com',
      ),
    ).toThrow(InvalidAccessTokenError)
    expect(sessionStorage.getItem(SESSION_STORAGE_KEY)).toBeNull()
  })

  it('removes the bearer token during client-side logout', () => {
    const now = 1_800_000_000_000
    const manager = new AuthSessionManager({ now: () => now })
    manager.establish(tokenResponse(now / 1000 + 1800), 'person@example.com')

    manager.clear()

    expect(manager.get()).toBeNull()
    expect(sessionStorage.getItem(SESSION_STORAGE_KEY)).toBeNull()
  })
})
