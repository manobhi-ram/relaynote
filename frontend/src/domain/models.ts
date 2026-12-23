export type UserId = string
export type NoteId = string
export type OperationId = string

export interface ServerNote {
  id: NoteId
  title: string
  content: string
  version: number
  created_at: string
  updated_at: string
}

export interface BootstrapSnapshot {
  generation: string
  snapshot_sequence: number
  notes: ServerNote[]
}

export interface WorkspaceRecord {
  userId: UserId
  email: string
  initializedAt: string
  lastOpenedAt: string
}

/** The editable view is deliberately separate from the last server snapshot. */
export interface LocalNoteState {
  title: string
  content: string
  updatedAt: string
  deleted: boolean
}

export interface LocalNoteRecord {
  userId: UserId
  noteId: NoteId
  /**
   * Highest server version positively observed or acknowledged.
   * Push results do not contain a full note body or server timestamps, so
   * this is intentionally separate from the last hydrated serverState.
   */
  acknowledgedVersion: number | null
  serverState: ServerNote | null
  /** An authenticated current-state read or a tombstone established absence. */
  serverAbsent?: boolean
  /** Snapshot omitted a local-only note whose create outcome was still unknown. */
  absentAtSnapshotSequence?: number
  localState: LocalNoteState
}

export type PendingOperationType = 'create' | 'update' | 'delete'
export type PendingOperationStatus =
  | 'draft'
  | 'submitted'
  | 'applied'
  | 'conflict'
  | 'not_found'
  | 'failed'
  | 'cancelled'

export type PushOutcome = 'applied' | 'conflict' | 'not_found'

export interface StoredPushResult {
  outcome: PushOutcome
  noteVersion: number | null
  syncSequence: number | null
  replayed: boolean
}

/**
 * Draft operations may be coalesced. Once submitted, every request field is
 * immutable. A null baseVersion means the operation depends on an earlier
 * create that has not been acknowledged yet and is not ready for submission.
 */
export interface PendingOperationRecord {
  userId: UserId
  operationId: OperationId
  noteId: NoteId
  type: PendingOperationType
  status: PendingOperationStatus
  baseVersion: number | null
  title?: string
  content?: string
  dependsOnOperationId?: OperationId
  /** Local linkage only. Resolution mutations use the ordinary wire contract. */
  resolutionConflictId?: string
  /** History removal retired the last conflict record needed for this rejection. */
  conflictEvidenceRemoved?: boolean
  createdAt: string
  updatedAt: string
  submittedAt?: string
  /** History in which this payload was first sent. */
  generation?: string
  attemptCount?: number
  lastAttemptAt?: string
  completedAt?: string
  result?: StoredPushResult
  failureCode?: string
}

export interface SyncStateRecord {
  userId: UserId
  cursor: number
  bootstrapComplete: boolean
  pinnedAfterSequence: number | null
  pinnedSnapshotSequence: number | null
  updatedAt: string
  lastPullCompletedAt?: string
  /** Missing for workspaces created before the protocol upgrade. */
  generation?: string
  recoveryRequired?: { serverGeneration?: string }
}

export function needsSyncRecovery(state: SyncStateRecord | undefined): boolean {
  return Boolean(
    state?.bootstrapComplete && (!state.generation || state.recoveryRequired),
  )
}

export interface ConflictRecord {
  userId: UserId
  conflictId: string
  noteId: NoteId
  operationId: OperationId
  kind:
    | 'version_conflict'
    | 'not_found'
    | 'remote_change'
    | 'operation_id_reused'
    | 'validation_error'
  localTitle?: string
  localContent?: string
  baseVersion: number | null
  observedVersion: number | null
  createdAt: string
  resolvedAt: string | null
  resolution?: ConflictResolution
  remoteEvidence?: ConflictRemoteEvidence
  recovery?: Partial<
    Record<ConflictTextSource, { noteId: NoteId; operationId: OperationId }>
  >
}

export type ConflictTextSource = 'original' | 'reviewed'

export type ConflictRemoteEvidence =
  { state: 'present'; note: ServerNote } | { state: 'absent' }

export type ResolutionAction = 'use_server' | 'copy_local' | 'apply_local'

export interface ConflictResolution {
  action: ResolutionAction
  state: 'resolving' | 'failed' | 'completed'
  operationId?: OperationId
  targetNoteId?: NoteId
  coveredConflictIds: string[]
  source: LocalNoteState
  remote?: ConflictRemoteEvidence
  failure?:
    'conflict' | 'not_found' | 'operation_id_reused' | 'validation_error'
  newerLocalEdits?: boolean
}

export interface ConflictComparison {
  conflict: ConflictRecord
  local: LocalNoteState
  /** undefined means no authoritative body or verified absence is available. */
  server: ServerNote | null | undefined
  hasSubmission: boolean
}

export interface NoteDraft {
  title: string
  content: string
}

export interface StorageClock {
  now(): string
  uuid(): string
}
