import type { AccessTokenResponse } from '../api/contracts'

const SESSION_STORAGE_KEY = 'relaynote.auth.session.v1'
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface AuthSession {
  accessToken: string
  userId: string
  email: string
  expiresAt: number
}

type SessionListener = (session: AuthSession | null) => void

export class InvalidAccessTokenError extends Error {
  constructor() {
    super('The server returned an invalid access token.')
    this.name = 'InvalidAccessTokenError'
  }
}

function decodeBase64Url(value: string): string {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padding = '='.repeat((4 - (normalized.length % 4)) % 4)
  try {
    return atob(`${normalized}${padding}`)
  } catch {
    throw new InvalidAccessTokenError()
  }
}

function decodePartitionClaims(accessToken: string): {
  userId: string
  expiresAt: number
} {
  const parts = accessToken.split('.')
  const encodedPayload = parts[1]
  if (parts.length !== 3 || !encodedPayload) throw new InvalidAccessTokenError()

  let payload: unknown
  try {
    payload = JSON.parse(decodeBase64Url(encodedPayload))
  } catch (error) {
    if (error instanceof InvalidAccessTokenError) throw error
    throw new InvalidAccessTokenError()
  }
  if (
    typeof payload !== 'object' ||
    payload === null ||
    Array.isArray(payload) ||
    typeof (payload as Record<string, unknown>).sub !== 'string' ||
    !UUID_PATTERN.test((payload as Record<string, unknown>).sub as string) ||
    typeof (payload as Record<string, unknown>).exp !== 'number' ||
    !Number.isSafeInteger((payload as Record<string, unknown>).exp) ||
    ((payload as Record<string, unknown>).exp as number) <= 0
  ) {
    throw new InvalidAccessTokenError()
  }
  return {
    userId: (payload as Record<string, unknown>).sub as string,
    expiresAt: ((payload as Record<string, unknown>).exp as number) * 1000,
  }
}

function parseStoredSession(value: string): AuthSession | null {
  try {
    const parsed: unknown = JSON.parse(value)
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof (parsed as Record<string, unknown>).accessToken !== 'string' ||
      typeof (parsed as Record<string, unknown>).userId !== 'string' ||
      typeof (parsed as Record<string, unknown>).email !== 'string' ||
      typeof (parsed as Record<string, unknown>).expiresAt !== 'number'
    ) {
      return null
    }
    const session = parsed as AuthSession
    const claims = decodePartitionClaims(session.accessToken)
    if (
      claims.userId !== session.userId ||
      claims.expiresAt !== session.expiresAt
    )
      return null
    return session
  } catch {
    return null
  }
}

export interface SessionManagerOptions {
  storage?: Storage
  now?: () => number
}

/**
 * The decoded JWT subject is only a local IndexedDB partition key. The server
 * remains the authentication authority because the browser does not verify the
 * token signature.
 */
export class AuthSessionManager {
  private readonly storage: Storage
  private readonly now: () => number
  private readonly listeners = new Set<SessionListener>()
  private current: AuthSession | null

  constructor(options: SessionManagerOptions = {}) {
    this.storage = options.storage ?? sessionStorage
    this.now = options.now ?? Date.now
    this.current = this.restore()
  }

  private restore(): AuthSession | null {
    const raw = this.storage.getItem(SESSION_STORAGE_KEY)
    if (!raw) return null
    const session = parseStoredSession(raw)
    if (!session || session.expiresAt <= this.now()) {
      this.storage.removeItem(SESSION_STORAGE_KEY)
      return null
    }
    return session
  }

  get(): AuthSession | null {
    if (this.current && this.current.expiresAt <= this.now()) this.clear()
    return this.current
  }

  millisecondsUntilExpiry(session: AuthSession): number {
    return Math.max(0, session.expiresAt - this.now())
  }

  establish(token: AccessTokenResponse, email: string): AuthSession {
    const claims = decodePartitionClaims(token.access_token)
    if (claims.expiresAt <= this.now()) throw new InvalidAccessTokenError()
    const session: AuthSession = {
      accessToken: token.access_token,
      userId: claims.userId,
      email: email.trim().toLowerCase(),
      expiresAt: claims.expiresAt,
    }
    this.storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session))
    this.current = session
    this.notify()
    return session
  }

  clear(): void {
    this.storage.removeItem(SESSION_STORAGE_KEY)
    if (this.current === null) return
    this.current = null
    this.notify()
  }

  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    for (const listener of this.listeners) listener(this.current)
  }
}

export { SESSION_STORAGE_KEY }
