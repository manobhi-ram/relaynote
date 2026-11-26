import type {
  ConflictRecord,
  ConflictRemoteEvidence,
  ConflictTextSource,
  ServerNote,
} from './models'

export interface ConflictHistoryEntry {
  record: ConflictRecord
  latestCached?: ConflictRemoteEvidence
  removalBlocked: boolean
}

export const CONFLICT_REASONS: Record<ConflictRecord['kind'], string> = {
  version_conflict: 'Server version changed',
  not_found: 'Original note unavailable',
  remote_change: 'Remote change during local edits',
  operation_id_reused: 'Operation ID already used',
  validation_error: 'Server rejected the edit',
}

export const RESOLUTION_LABELS = {
  use_server: 'Used server version',
  copy_local: 'Saved as a new note',
  apply_local: 'Applied local version',
} as const

export function conflictStatus(record: ConflictRecord): string {
  if (record.resolvedAt !== null) return 'Resolved'
  if (record.resolution?.state === 'resolving') return 'Resolving'
  if (record.resolution?.state === 'failed') return 'Resolution failed'
  return 'Unresolved'
}

export function conflictText(
  record: ConflictRecord,
  source: ConflictTextSource,
) {
  if (source === 'reviewed') return record.resolution?.source
  return { title: record.localTitle, content: record.localContent }
}

export function observedRemote(
  note: ServerNote | null,
  absent: boolean,
): ConflictRemoteEvidence | undefined {
  return absent
    ? { state: 'absent' }
    : note
      ? { state: 'present', note }
      : undefined
}

export function filterConflictHistory(
  entries: ConflictHistoryEntry[],
  filter: 'all' | 'open' | 'resolved',
  search: string,
): ConflictHistoryEntry[] {
  const query = search.trim().toLocaleLowerCase()
  return entries.filter(
    ({ record }) =>
      (filter === 'all' ||
        (filter === 'resolved') === (record.resolvedAt !== null)) &&
      (!query ||
        [
          record.localTitle,
          record.localContent,
          record.noteId,
          record.resolution?.source.title,
          record.resolution?.source.content,
          CONFLICT_REASONS[record.kind],
          conflictStatus(record),
        ].some((value) => value?.toLocaleLowerCase().includes(query))),
  )
}
