import {
  CONFLICT_REASONS,
  conflictStatus,
  RESOLUTION_LABELS,
  type ConflictHistoryEntry,
} from './conflictHistory'
import type { ConflictRemoteEvidence } from './models'

function text(value: unknown): string {
  if (typeof value !== 'string')
    throw new Error('The archive contains invalid text.')
  return value
}

function identifier(value: unknown): string {
  const id = text(value)
  if (!id.trim()) throw new Error('The archive contains a missing identifier.')
  return id
}

function optionalText(value: unknown): string | undefined {
  return value === undefined ? undefined : text(value)
}

function timestamp(value: unknown): string | undefined {
  if (value === undefined) return undefined
  const date = text(value)
  if (!Number.isFinite(Date.parse(date)))
    throw new Error('The archive contains an invalid timestamp.')
  return date
}

function version(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return value
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new Error('The archive contains an invalid version.')
  return value
}

function remote(
  value: ConflictRemoteEvidence | undefined,
  expectedNoteId: string,
) {
  if (value === undefined) return undefined
  if (value.state === 'absent') return { state: 'absent' as const }
  if (
    value.state !== 'present' ||
    !value.note ||
    value.note.id !== expectedNoteId
  )
    throw new Error('The archive contains an invalid server comparison.')
  const note = value.note
  const noteVersion = version(note.version)
  if (noteVersion == null)
    throw new Error('The archive contains an invalid server version.')
  return {
    state: 'present' as const,
    note: {
      id: identifier(note.id),
      title: text(note.title),
      content: text(note.content),
      version: noteVersion,
      created_at: timestamp(note.created_at),
      updated_at: timestamp(note.updated_at),
    },
  }
}

/** Build an allowlisted, validated v1 document. Unknown fields are omitted. */
export function buildConflictExport(
  userId: string,
  entries: ConflictHistoryEntry[],
  now = new Date(),
) {
  if (entries.length === 0)
    throw new Error('Select at least one conflict to export.')
  const seen = new Set<string>()
  return {
    format: 'relaynote-conflict-history' as const,
    schema_version: 1 as const,
    exported_at: now.toISOString(),
    conflicts: entries.map(({ record, latestCached }) => {
      const conflictId = identifier(record.conflictId)
      const noteId = identifier(record.noteId)
      if (record.userId !== userId || seen.has(conflictId))
        throw new Error('The export selection does not match this workspace.')
      seen.add(conflictId)
      if (!Object.hasOwn(CONFLICT_REASONS, record.kind))
        throw new Error('The archive contains an invalid conflict reason.')
      const resolution = record.resolution
      if (
        resolution &&
        (!Object.hasOwn(RESOLUTION_LABELS, resolution.action) ||
          !['resolving', 'failed', 'completed'].includes(resolution.state) ||
          (resolution.failure !== undefined &&
            ![
              'conflict',
              'not_found',
              'operation_id_reused',
              'validation_error',
            ].includes(resolution.failure)) ||
          typeof resolution.source.deleted !== 'boolean')
      )
        throw new Error('The archive contains an invalid resolution.')
      return {
        conflict_id: conflictId,
        original_note_id: noteId,
        original_operation_id: identifier(record.operationId),
        reason: record.kind,
        status: conflictStatus(record),
        base_version: version(record.baseVersion),
        observed_version: version(record.observedVersion),
        created_at: timestamp(record.createdAt),
        resolved_at:
          record.resolvedAt === null ? null : timestamp(record.resolvedAt),
        local: {
          title: optionalText(record.localTitle),
          content: optionalText(record.localContent),
        },
        resolution: resolution && {
          action: resolution.action,
          state: resolution.state,
          failure: resolution.failure,
          operation_id:
            resolution.operationId === undefined
              ? undefined
              : identifier(resolution.operationId),
          target_note_id:
            resolution.targetNoteId === undefined
              ? undefined
              : identifier(resolution.targetNoteId),
          reviewed_local: {
            title: text(resolution.source.title),
            content: text(resolution.source.content),
            updated_at: timestamp(resolution.source.updatedAt),
            deletion_intent: resolution.source.deleted,
          },
        },
        remote: {
          archived_at_conflict: remote(record.remoteEvidence, noteId),
          reviewed_at_resolution: remote(resolution?.remote, noteId),
          latest_cached: remote(latestCached, noteId),
        },
      }
    }),
  }
}

export function createConflictExportFile(
  userId: string,
  entries: ConflictHistoryEntry[],
): Blob {
  const payload = buildConflictExport(userId, entries)
  return new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json',
  })
}
