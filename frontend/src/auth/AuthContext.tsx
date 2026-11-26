import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'

import { RelayNoteApiClient } from '../api/client'
import type { LoginCredentials, RegistrationInput } from '../api/contracts'
import { SessionInvalidError } from '../api/errors'
import { AuthSessionManager, type AuthSession } from './session'

export interface AuthContextValue {
  session: AuthSession | null
  getSession: () => AuthSession | null
  login: (credentials: LoginCredentials) => Promise<AuthSession>
  register: (input: RegistrationInput) => Promise<AuthSession>
  logout: () => void
}

export interface AuthProviderProps extends PropsWithChildren {
  apiClient?: RelayNoteApiClient
  sessionManager?: AuthSessionManager
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({
  children,
  apiClient,
  sessionManager,
}: AuthProviderProps) {
  const manager = useMemo(
    () => sessionManager ?? new AuthSessionManager(),
    [sessionManager],
  )
  const client = useMemo(
    () =>
      apiClient ??
      new RelayNoteApiClient({ onSessionInvalid: () => manager.clear() }),
    [apiClient, manager],
  )
  const [session, setSession] = useState<AuthSession | null>(() =>
    manager.get(),
  )

  useEffect(() => manager.subscribe(setSession), [manager])

  const login = useCallback(
    async (credentials: LoginCredentials) => {
      try {
        const token = await client.login(credentials)
        const established = manager.establish(token, credentials.email)
        setSession(established)
        return established
      } catch (error) {
        if (error instanceof SessionInvalidError) {
          manager.clear()
          setSession(null)
        }
        throw error
      }
    },
    [client, manager],
  )

  const register = useCallback(
    async (input: RegistrationInput) => {
      const user = await client.register(input)
      return login({ email: user.email, password: input.password })
    },
    [client, login],
  )

  const logout = useCallback(() => {
    manager.clear()
    setSession(null)
  }, [manager])
  const getSession = useCallback(() => manager.get(), [manager])

  useEffect(() => {
    if (!session) return
    let timeout: number | null = null
    const scheduleExpiry = () => {
      const remaining = manager.millisecondsUntilExpiry(session)
      if (remaining === 0) {
        manager.clear()
        return
      }
      timeout = window.setTimeout(
        scheduleExpiry,
        Math.min(remaining, 2_147_483_647),
      )
    }
    scheduleExpiry()
    return () => {
      if (timeout !== null) window.clearTimeout(timeout)
    }
  }, [manager, session])

  const value = useMemo(
    () => ({ session, getSession, login, register, logout }),
    [session, getSession, login, register, logout],
  )
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

// The hook intentionally lives with its provider so their private context cannot diverge.
// eslint-disable-next-line react-refresh/only-export-components
export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext)
  if (!context) throw new Error('useAuth must be used inside AuthProvider')
  return context
}
