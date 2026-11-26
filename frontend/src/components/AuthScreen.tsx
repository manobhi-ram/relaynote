import { useId, useRef, useState, type FormEvent } from 'react'

import { NoteIcon } from './icons'

export type AuthMode = 'login' | 'register'

export interface AuthCredentials {
  email: string
  password: string
}

export interface AuthScreenProps {
  busy?: boolean
  error?: string | null
  initialMode?: AuthMode
  online?: boolean
  onSubmit: (
    mode: AuthMode,
    credentials: AuthCredentials,
  ) => void | Promise<void>
  onModeChange?: (mode: AuthMode) => void
}

export function AuthScreen({
  busy = false,
  error = null,
  initialMode = 'login',
  online = true,
  onSubmit,
  onModeChange,
}: AuthScreenProps) {
  const [mode, setMode] = useState<AuthMode>(initialMode)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const emailId = useId()
  const passwordId = useId()
  const passwordHintId = useId()
  const tabsId = useId()
  const loginTab = useRef<HTMLButtonElement>(null)
  const registerTab = useRef<HTMLButtonElement>(null)

  const changeMode = (nextMode: AuthMode) => {
    setMode(nextMode)
    setPassword('')
    onModeChange?.(nextMode)
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!busy && online) {
      void onSubmit(mode, { email: email.trim(), password })
    }
  }

  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="auth-heading">
        <div className="auth-brand" aria-label="RelayNote">
          <span className="brand-mark">
            <NoteIcon />
          </span>
          <span>RelayNote</span>
        </div>

        <div className="auth-intro">
          <p className="eyebrow">Your notes, ready when you are</p>
          <h1 id="auth-heading">
            {mode === 'login' ? 'Welcome back' : 'Create your workspace'}
          </h1>
          <p>
            {mode === 'login'
              ? 'Sign in to open the notes saved for this account on this device.'
              : 'Start with a secure account, then keep working when your connection drops.'}
          </p>
        </div>

        <div
          className="auth-tabs"
          role="tablist"
          aria-label="Authentication mode"
          onKeyDown={(event) => {
            let next: AuthMode
            switch (event.key) {
              case 'Home':
                next = 'login'
                break
              case 'End':
                next = 'register'
                break
              case 'ArrowLeft':
              case 'ArrowRight':
                next = mode === 'login' ? 'register' : 'login'
                break
              default:
                return
            }
            if (busy) return
            event.preventDefault()
            if (next !== mode) changeMode(next)
            const nextTab = next === 'login' ? loginTab : registerTab
            nextTab.current?.focus()
          }}
        >
          <button
            aria-controls={`${tabsId}-panel`}
            aria-selected={mode === 'login'}
            className={
              mode === 'login' ? 'auth-tab auth-tab--active' : 'auth-tab'
            }
            disabled={busy}
            id={`${tabsId}-login`}
            onClick={() => changeMode('login')}
            ref={loginTab}
            role="tab"
            tabIndex={mode === 'login' ? 0 : -1}
            type="button"
          >
            Sign in
          </button>
          <button
            aria-controls={`${tabsId}-panel`}
            aria-selected={mode === 'register'}
            className={
              mode === 'register' ? 'auth-tab auth-tab--active' : 'auth-tab'
            }
            disabled={busy}
            id={`${tabsId}-register`}
            onClick={() => changeMode('register')}
            ref={registerTab}
            role="tab"
            tabIndex={mode === 'register' ? 0 : -1}
            type="button"
          >
            Register
          </button>
        </div>

        {!online && (
          <div className="notice notice--warning" role="status">
            You’re offline. An online connection is required to verify your
            session.
          </div>
        )}
        {error && (
          <div className="notice notice--error" role="alert">
            {error}
          </div>
        )}

        <div
          aria-labelledby={`${tabsId}-${mode}`}
          id={`${tabsId}-panel`}
          role="tabpanel"
        >
          <form className="auth-form" onSubmit={submit}>
            <label htmlFor={emailId}>Email</label>
            <input
              autoComplete="email"
              disabled={busy}
              id={emailId}
              inputMode="email"
              maxLength={320}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="you@example.com"
              required
              type="email"
              value={email}
            />

            <label htmlFor={passwordId}>Password</label>
            <input
              aria-describedby={
                mode === 'register' ? passwordHintId : undefined
              }
              autoComplete={
                mode === 'login' ? 'current-password' : 'new-password'
              }
              disabled={busy}
              id={passwordId}
              maxLength={128}
              minLength={mode === 'register' ? 12 : 1}
              onChange={(event) => setPassword(event.target.value)}
              required
              type="password"
              value={password}
            />
            {mode === 'register' && (
              <p className="field-hint" id={passwordHintId}>
                Use at least 12 characters.
              </p>
            )}

            <button
              className="primary-button auth-submit"
              disabled={busy || !online}
              type="submit"
            >
              {busy
                ? 'Please wait…'
                : mode === 'login'
                  ? 'Sign in'
                  : 'Create account'}
            </button>
          </form>
        </div>

        <p className="auth-privacy">
          Access tokens stay in this browser tab and are not written to durable
          note storage.
        </p>
      </section>
      <aside className="auth-visual" aria-hidden="true">
        <div className="auth-visual__glow" />
        <div className="paper-stack paper-stack--back" />
        <div className="paper-stack paper-stack--front">
          <span className="paper-stack__label">FIELD NOTES</span>
          <span className="paper-stack__line paper-stack__line--wide" />
          <span className="paper-stack__line" />
          <span className="paper-stack__line paper-stack__line--short" />
          <span className="paper-stack__pin" />
        </div>
      </aside>
    </main>
  )
}
