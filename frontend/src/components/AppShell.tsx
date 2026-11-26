import type { ReactNode } from 'react'

import { NoteIcon } from './icons'

export interface AppShellProps {
  children: ReactNode
  sidebar: ReactNode
  online: boolean
  banner?: ReactNode
  syncLabel: string
  syncPhase: 'idle' | 'syncing' | 'offline' | 'retrying' | 'conflict' | 'error'
  onRetrySync?: () => void
  onSyncNow?: () => void
  lastSyncAt?: string | null
  conflictCount?: number
  onConflictHistory?: () => void
}

export function AppShell({
  children,
  sidebar,
  online,
  banner,
  syncLabel,
  syncPhase,
  onRetrySync,
  onSyncNow,
  lastSyncAt,
  conflictCount = 0,
  onConflictHistory,
}: AppShellProps) {
  return (
    <div className="app-frame">
      <header className="app-header">
        <div className="app-brand">
          <span className="brand-mark brand-mark--small">
            <NoteIcon />
          </span>
          <span>RelayNote</span>
        </div>
        <div className="app-header__status">
          {onConflictHistory && (
            <button
              className="text-button"
              onClick={onConflictHistory}
              type="button"
            >
              Conflict History
            </button>
          )}
          {conflictCount > 0 && (
            <span className="conflict-count" aria-live="polite">
              {conflictCount}{' '}
              {conflictCount === 1
                ? 'note with a conflict'
                : 'notes with conflicts'}
            </span>
          )}
          {lastSyncAt && (
            <time className="version-label" dateTime={lastSyncAt}>
              Last synced{' '}
              {new Date(lastSyncAt).toLocaleTimeString([], {
                hour: 'numeric',
                minute: '2-digit',
              })}
            </time>
          )}
          <div
            aria-label={`Synchronization: ${syncLabel}`}
            className={`sync-pill sync-pill--${syncPhase}`}
            role="status"
          >
            <span className="sync-pill__dot" aria-hidden="true" />
            {syncLabel}
          </div>
          {onRetrySync && (
            <button
              className="text-button sync-retry"
              onClick={onRetrySync}
              type="button"
            >
              Retry sync
            </button>
          )}
          {onSyncNow && !onRetrySync && (
            <button
              className="text-button sync-retry"
              onClick={onSyncNow}
              type="button"
            >
              Sync Now
            </button>
          )}
          <div
            className={
              online
                ? 'connection-pill connection-pill--online'
                : 'connection-pill'
            }
            role="status"
          >
            <span className="connection-pill__dot" aria-hidden="true" />
            {online ? 'Online' : 'Offline'}
          </div>
        </div>
      </header>
      {banner && <div className="app-banner">{banner}</div>}
      <div className="workspace-layout">
        {sidebar}
        <main className="editor-region">{children}</main>
      </div>
    </div>
  )
}
