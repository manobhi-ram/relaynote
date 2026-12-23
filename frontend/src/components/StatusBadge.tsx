export type NoteDisplayStatus =
  | 'synchronized'
  | 'local-only'
  | 'pending'
  | 'syncing'
  | 'conflict'
  | 'failed'
  | 'recovery-required'
export type SaveStatus = NoteDisplayStatus | 'saving' | 'saved' | 'error'

const LABELS: Record<SaveStatus, string> = {
  synchronized: 'Synchronized',
  'local-only': 'Local only',
  pending: 'Pending sync',
  syncing: 'Syncing…',
  conflict: 'Needs attention',
  failed: 'Sync failed',
  'recovery-required': 'Recovery required',
  saving: 'Saving locally…',
  saved: 'Saved on this device',
  error: 'Not saved',
}

export interface StatusBadgeProps {
  status: SaveStatus
  compact?: boolean
}

export function StatusBadge({ status, compact = false }: StatusBadgeProps) {
  return (
    <span
      className={`status-badge status-badge--${status}${compact ? ' status-badge--compact' : ''}`}
    >
      <span className="status-badge__dot" aria-hidden="true" />
      {LABELS[status]}
    </span>
  )
}
