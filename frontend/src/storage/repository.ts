import { deleteDB, openDB, type IDBPDatabase, type IDBPTransaction } from 'idb'

import type {
  BootstrapSnapshot,
  ConflictComparison,
  ConflictRecord,
  ConflictResolution,
  ConflictTextSource,
  LocalNoteRecord,
  LocalNoteState,
  NoteDraft,
  PendingOperationRecord,
  ResolutionAction,
  ServerNote,
  StoredPushResult,
  StorageClock,
  SyncStateRecord,
  WorkspaceRecord,
} from '../domain/models'
import {
  conflictText,
  observedRemote,
  type ConflictHistoryEntry,
} from '../domain/conflictHistory'
import type { PullPage } from '../api/contracts'
import { isSyncGeneration } from '../api/client'
import { SyncRecoveryRequiredError } from '../api/errors'
import { needsSyncRecovery } from '../domain/models'
import {
  DEFAULT_RELAYNOTE_DB_NAME,
  RELAYNOTE_DB_VERSION,
  type RelayNoteDatabase,
} from './schema'

const MAX_TITLE_LENGTH = 200
const MAX_CONTENT_LENGTH = 100_000

type RelayNoteTransaction = IDBPTransaction<
  RelayNoteDatabase,
  ('notes' | 'operations' | 'syncStates' | 'workspaces' | 'conflicts')[],
  'readwrite'
>

export interface RepositoryOptions {
  dbName?: string
  clock?: Partial<StorageClock>
  /** Used only to exercise transaction rollback in tests. */
  beforeBootstrapCommit?: () => void
  /** Used only to exercise push-result transaction rollback in tests. */
  beforePushResultsCommit?: () => void
  /** Used only to exercise pull-page rollback in tests. */
  beforePullCommit?: () => void
  /** Used only to exercise history-operation rollback in tests. */
  beforeHistoryCommit?: () => void
}

export interface RemoteNoteProjection {
  noteId: string
  note: ServerNote | null
  tombstoneVersion?: number
}

interface EditorBase {
  version: number | null
  followsOperationId?: string
}

export interface PushResultRecord extends StoredPushResult {
  operationId: string
}

export interface PushApplySummary {
  applied: number
  conflicts: number
  notFound: number
  affectedNoteIds: string[]
}

export interface SyncRecoveryEvidence {
  state: SyncStateRecord
  notes: LocalNoteRecord[]
  operations: PendingOperationRecord[]
  conflicts: ConflictRecord[]
}

export class LocalNoteNotFoundError extends Error {
  constructor() {
    super('Local note not found')
    this.name = 'LocalNoteNotFoundError'
  }
}

export class InvalidLocalNoteError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidLocalNoteError'
  }
}

export class OperationIntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OperationIntegrityError'
  }
}

export class ConflictResolutionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConflictResolutionError'
  }
}

function sameLocalState(left: LocalNoteState, right: LocalNoteState): boolean {
  return (
    left.title === right.title &&
    left.content === right.content &&
    left.deleted === right.deleted &&
    left.updatedAt === right.updatedAt
  )
}

function defaultUuid(): string {
  if (!globalThis.crypto?.randomUUID) {
    throw new Error('This browser does not support crypto.randomUUID')
  }
  return globalThis.crypto.randomUUID()
}

function normalizeDraft(draft: NoteDraft): NoteDraft {
  if (!draft.title.trim()) {
    throw new InvalidLocalNoteError('A note title is required')
  }
  if (draft.title.length > MAX_TITLE_LENGTH) {
    throw new InvalidLocalNoteError(
      `Note titles cannot exceed ${MAX_TITLE_LENGTH} characters`,
    )
  }
  if (draft.content.length > MAX_CONTENT_LENGTH) {
    throw new InvalidLocalNoteError(
      `Note content cannot exceed ${MAX_CONTENT_LENGTH.toLocaleString()} characters`,
    )
  }
  return { title: draft.title.trim(), content: draft.content }
}

function localStateFromServer(note: ServerNote): LocalNoteRecord['localState'] {
  return {
    title: note.title,
    content: note.content,
    updatedAt: note.updated_at,
    deleted: false,
  }
}

function queuedOperation(operation: PendingOperationRecord): boolean {
  return operation.status === 'draft' || operation.status === 'submitted'
}

function operationOrder(
  left: PendingOperationRecord,
  right: PendingOperationRecord,
): number {
  return (
    left.createdAt.localeCompare(right.createdAt) ||
    left.operationId.localeCompare(right.operationId)
  )
}

function acknowledgedVersion(note: LocalNoteRecord): number | null {
  return note.acknowledgedVersion ?? note.serverState?.version ?? null
}

function remoteConflict(
  note: LocalNoteRecord,
  operation: PendingOperationRecord,
  timestamp: string,
): ConflictRecord | null {
  // A submitted operation may itself have produced this event. Its replay
  // supplies the authoritative outcome. A dependent draft also needs that result.
  if (
    operation.status !== 'draft' ||
    operation.dependsOnOperationId ||
    operation.resolutionConflictId
  )
    return null
  const observedVersion = note.serverState?.version ?? null
  const stale =
    operation.type === 'create'
      ? observedVersion !== null || note.serverAbsent
      : note.serverAbsent ||
        (observedVersion !== null &&
          operation.baseVersion !== null &&
          observedVersion > operation.baseVersion)
  if (!stale) return null
  return {
    userId: note.userId,
    noteId: note.noteId,
    conflictId: operation.operationId,
    operationId: operation.operationId,
    kind: 'remote_change',
    localTitle: operation.title ?? note.localState.title,
    localContent: operation.content ?? note.localState.content,
    baseVersion: operation.baseVersion,
    observedVersion,
    remoteEvidence: observedRemote(
      note.serverState,
      note.serverAbsent === true,
    ),
    createdAt: timestamp,
    resolvedAt: null,
  }
}

function findBlockingOperation(
  operations: PendingOperationRecord[],
  conflicts: ConflictRecord[],
): PendingOperationRecord | undefined {
  const resolvingDraft = operations.find(
    (operation) =>
      operation.status === 'draft' && operation.resolutionConflictId,
  )
  const recent = [...operations].sort(operationOrder).reverse()
  return (
    recent.find((operation) => operation.status === 'submitted') ??
    resolvingDraft ??
    recent.find((operation) => {
      if (!['conflict', 'not_found', 'failed'].includes(operation.status))
        return false
      const evidence = conflicts.filter(
        (record) =>
          record.operationId === operation.operationId ||
          record.conflictId === operation.resolutionConflictId,
      )
      return (
        (evidence.length === 0 && !operation.conflictEvidenceRemoved) ||
        evidence.some((record) => record.resolvedAt === null)
      )
    }) ??
    operations.find((operation) =>
      conflicts.some(
        (record) =>
          record.resolvedAt === null &&
          record.operationId === operation.operationId,
      ),
    )
  )
}

function referencesConflict(
  operation: PendingOperationRecord,
  record: ConflictRecord,
): boolean {
  return (
    operation.operationId === record.operationId ||
    operation.operationId === record.resolution?.operationId ||
    operation.resolutionConflictId === record.conflictId
  )
}

function removalBlocked(
  record: ConflictRecord,
  records: ConflictRecord[],
  queued: PendingOperationRecord[],
  linkedOperationIds: Set<string>,
): boolean {
  return (
    record.resolvedAt === null ||
    record.resolution?.state === 'resolving' ||
    queued.some(
      (operation) =>
        referencesConflict(operation, record) ||
        (operation.status === 'submitted' &&
          operation.noteId === record.noteId) ||
        (operation.dependsOnOperationId !== undefined &&
          (operation.dependsOnOperationId === record.operationId ||
            operation.dependsOnOperationId === record.resolution?.operationId ||
            linkedOperationIds.has(operation.dependsOnOperationId))),
    ) ||
    records.some(
      (other) =>
        other.conflictId !== record.conflictId &&
        other.resolvedAt === null &&
        (other.operationId === record.operationId ||
          other.resolution?.coveredConflictIds.includes(record.conflictId) ===
            true),
    )
  )
}

function adoptServer(note: LocalNoteRecord, server: ServerNote | null): void {
  note.serverState = server
  note.serverAbsent = server === null
  delete note.absentAtSnapshotSequence
  if (server) {
    note.acknowledgedVersion = Math.max(
      note.acknowledgedVersion ?? 0,
      server.version,
    )
    note.localState = localStateFromServer(server)
  } else {
    note.localState = { ...note.localState, deleted: true }
  }
}

function verifyPullPosition(
  actual: SyncStateRecord | undefined,
  expected: SyncStateRecord,
): void {
  assertSyncHistory(actual, expected.generation)
  if (
    !actual?.bootstrapComplete ||
    actual.cursor !== expected.cursor ||
    actual.pinnedSnapshotSequence !== expected.pinnedSnapshotSequence
  )
    throw new OperationIntegrityError(
      'The local pull position changed before commit.',
    )
}

function assertSyncHistory(
  state: SyncStateRecord | undefined,
  expected?: string,
): void {
  if (needsSyncRecovery(state) || (expected && state?.generation !== expected))
    throw new SyncRecoveryRequiredError(
      state?.recoveryRequired?.serverGeneration,
    )
}

function assertReadyOperation(operation: PendingOperationRecord): void {
  if (operation.dependsOnOperationId) {
    throw new OperationIntegrityError(
      'A submitted operation has an unresolved dependency',
    )
  }
  if (operation.type === 'create') {
    if (!operation.title || operation.content === undefined) {
      throw new OperationIntegrityError(
        'A create operation has an invalid frozen payload',
      )
    }
    return
  }
  if (operation.baseVersion === null || operation.baseVersion < 1) {
    throw new OperationIntegrityError(
      'A versioned operation has no resolved base version',
    )
  }
  if (
    operation.type === 'update' &&
    operation.title === undefined &&
    operation.content === undefined
  ) {
    throw new OperationIntegrityError(
      'An update operation has no fields to change',
    )
  }
}

function sameFrozenPayload(
  stored: PendingOperationRecord,
  frozen: PendingOperationRecord,
): boolean {
  return (
    stored.userId === frozen.userId &&
    stored.operationId === frozen.operationId &&
    stored.noteId === frozen.noteId &&
    stored.type === frozen.type &&
    stored.generation === frozen.generation &&
    stored.baseVersion === frozen.baseVersion &&
    stored.title === frozen.title &&
    stored.content === frozen.content &&
    stored.dependsOnOperationId === frozen.dependsOnOperationId &&
    stored.resolutionConflictId === frozen.resolutionConflictId
  )
}

function assertPushResult(result: PushResultRecord): void {
  if (result.outcome === 'applied') {
    if (
      result.noteVersion === null ||
      result.noteVersion < 1 ||
      result.syncSequence === null ||
      result.syncSequence < 1
    ) {
      throw new OperationIntegrityError(
        'An applied result is missing its version or sequence',
      )
    }
    return
  }
  if (result.outcome === 'conflict') {
    if (
      result.noteVersion === null ||
      result.noteVersion < 1 ||
      result.syncSequence !== null
    ) {
      throw new OperationIntegrityError(
        'A conflict result has invalid version metadata',
      )
    }
    return
  }
  if (result.noteVersion !== null || result.syncSequence !== null) {
    throw new OperationIntegrityError(
      'A not-found result disclosed unexpected metadata',
    )
  }
}

export class RelayNoteRepository {
  readonly dbName: string
  private readonly now: () => string
  private readonly uuid: () => string
  private readonly beforeBootstrapCommit?: () => void
  private readonly beforePushResultsCommit?: () => void
  private readonly beforePullCommit?: () => void
  private readonly beforeHistoryCommit?: () => void
  private databasePromise: Promise<IDBPDatabase<RelayNoteDatabase>> | null =
    null

  constructor(options: RepositoryOptions = {}) {
    this.dbName = options.dbName ?? DEFAULT_RELAYNOTE_DB_NAME
    this.now = options.clock?.now ?? (() => new Date().toISOString())
    this.uuid = options.clock?.uuid ?? defaultUuid
    this.beforeBootstrapCommit = options.beforeBootstrapCommit
    this.beforePushResultsCommit = options.beforePushResultsCommit
    this.beforePullCommit = options.beforePullCommit
    this.beforeHistoryCommit = options.beforeHistoryCommit
  }

  private database(): Promise<IDBPDatabase<RelayNoteDatabase>> {
    if (!this.databasePromise) {
      this.databasePromise = openDB<RelayNoteDatabase>(
        this.dbName,
        RELAYNOTE_DB_VERSION,
        {
          upgrade(database, oldVersion, _newVersion, transaction) {
            if (oldVersion < 1) {
              database.createObjectStore('workspaces', {
                keyPath: 'userId',
              })

              const notes = database.createObjectStore('notes', {
                keyPath: ['userId', 'noteId'],
              })
              notes.createIndex('by-user', 'userId')
              notes.createIndex('by-user-updated', [
                'userId',
                'localState.updatedAt',
              ])

              const operations = database.createObjectStore('operations', {
                keyPath: ['userId', 'operationId'],
              })
              operations.createIndex('by-user', 'userId')
              operations.createIndex('by-user-note', ['userId', 'noteId'])
              operations.createIndex('by-user-status', ['userId', 'status'])

              database.createObjectStore('syncStates', { keyPath: 'userId' })

              const conflicts = database.createObjectStore('conflicts', {
                keyPath: ['userId', 'conflictId'],
              })
              conflicts.createIndex('by-user', 'userId')
              conflicts.createIndex('by-user-note', ['userId', 'noteId'])
            }

            if (oldVersion < 2) {
              void (async () => {
                try {
                  let cursor = await transaction
                    .objectStore('notes')
                    .openCursor()
                  while (cursor) {
                    const note = cursor.value as LocalNoteRecord & {
                      acknowledgedVersion?: number | null
                    }
                    if (note.acknowledgedVersion === undefined) {
                      await cursor.update({
                        ...note,
                        acknowledgedVersion: note.serverState?.version ?? null,
                      })
                    }
                    cursor = await cursor.continue()
                  }
                } catch {
                  transaction.abort()
                }
              })()
            }
          },
          blocking: (_current, _next, event) => {
            ;(event.target as IDBDatabase).close()
            this.databasePromise = null
          },
        },
      )
    }
    return this.databasePromise
  }

  async close(): Promise<void> {
    if (this.databasePromise) {
      ;(await this.databasePromise).close()
      this.databasePromise = null
    }
  }

  async deleteDatabase(): Promise<void> {
    await this.close()
    await deleteDB(this.dbName)
  }

  async initializeWorkspace(
    userId: string,
    email: string,
  ): Promise<WorkspaceRecord> {
    const database = await this.database()
    const transaction = database.transaction(
      ['workspaces', 'syncStates'],
      'readwrite',
    )
    const existing = await transaction.objectStore('workspaces').get(userId)
    const timestamp = this.now()
    const workspace: WorkspaceRecord = {
      userId,
      email,
      initializedAt: existing?.initializedAt ?? timestamp,
      lastOpenedAt: timestamp,
    }
    await transaction.objectStore('workspaces').put(workspace)
    if (!(await transaction.objectStore('syncStates').get(userId))) {
      await transaction.objectStore('syncStates').put({
        userId,
        cursor: 0,
        bootstrapComplete: false,
        pinnedAfterSequence: null,
        pinnedSnapshotSequence: null,
        updatedAt: timestamp,
      })
    }
    await transaction.done
    return workspace
  }

  async getWorkspace(userId: string): Promise<WorkspaceRecord | undefined> {
    return (await this.database()).get('workspaces', userId)
  }

  async getSyncState(userId: string): Promise<SyncStateRecord | undefined> {
    return (await this.database()).get('syncStates', userId)
  }

  async requireSyncGeneration(userId: string): Promise<string> {
    const state = await this.getSyncState(userId)
    assertSyncHistory(state)
    if (!state?.generation) throw new SyncRecoveryRequiredError()
    return state.generation
  }

  async requireSyncRecovery(
    userId: string,
    expected: string | undefined,
    serverGeneration?: string,
  ): Promise<void> {
    const transaction = (await this.database()).transaction(
      'syncStates',
      'readwrite',
    )
    const state = await transaction.store.get(userId)
    if (state?.bootstrapComplete && state.generation === expected) {
      await transaction.store.put({
        ...state,
        recoveryRequired: {
          serverGeneration:
            serverGeneration ?? state.recoveryRequired?.serverGeneration,
        },
      })
    }
    await transaction.done
  }

  async readSyncRecovery(userId: string): Promise<SyncRecoveryEvidence> {
    const transaction = (await this.database()).transaction(
      ['syncStates', 'notes', 'operations', 'conflicts'],
      'readonly',
    )
    const [state, notes, operations, conflicts] = await Promise.all([
      transaction.objectStore('syncStates').get(userId),
      transaction.objectStore('notes').index('by-user').getAll(userId),
      transaction.objectStore('operations').index('by-user').getAll(userId),
      transaction.objectStore('conflicts').index('by-user').getAll(userId),
    ])
    await transaction.done
    if (!state || !needsSyncRecovery(state))
      throw new OperationIntegrityError(
        'This workspace is not awaiting synchronization recovery.',
      )
    return { state, notes, operations, conflicts }
  }

  async getNote(
    userId: string,
    noteId: string,
  ): Promise<LocalNoteRecord | undefined> {
    return (await this.database()).get('notes', [userId, noteId])
  }

  async listNotes(
    userId: string,
    includeDeleted = false,
  ): Promise<LocalNoteRecord[]> {
    const database = await this.database()
    const transaction = database.transaction(['notes', 'conflicts'])
    const [records, conflicts] = await Promise.all([
      transaction.objectStore('notes').index('by-user').getAll(userId),
      transaction.objectStore('conflicts').index('by-user').getAll(userId),
    ])
    const conflictedNoteIds = new Set(
      conflicts
        .filter((conflict) => conflict.resolvedAt === null)
        .map((conflict) => conflict.noteId),
    )
    return records
      .filter(
        (record) =>
          includeDeleted ||
          !record.localState.deleted ||
          conflictedNoteIds.has(record.noteId),
      )
      .sort((left, right) =>
        right.localState.updatedAt.localeCompare(left.localState.updatedAt),
      )
  }

  async listOperations(
    userId: string,
    includeTerminal = false,
  ): Promise<PendingOperationRecord[]> {
    const records = await (
      await this.database()
    )
      .transaction('operations')
      .store.index('by-user')
      .getAll(userId)
    return records
      .filter((record) => includeTerminal || queuedOperation(record))
      .sort(operationOrder)
  }

  async listConflicts(userId: string): Promise<ConflictRecord[]> {
    return (await this.database())
      .transaction('conflicts')
      .store.index('by-user')
      .getAll(userId)
  }

  async listConflictHistory(userId: string): Promise<ConflictHistoryEntry[]> {
    const database = await this.database()
    const tx = database.transaction(['conflicts', 'notes', 'operations'])
    const [records, operations] = await Promise.all([
      tx.objectStore('conflicts').index('by-user').getAll(userId),
      tx.objectStore('operations').index('by-user').getAll(userId),
    ])
    const keys = [...new Set(records.map((record) => record.noteId))]
    const notes = await Promise.all(
      keys.map((id) => tx.objectStore('notes').get([userId, id])),
    )
    await tx.done
    const byId = new Map(notes.map((note) => [note?.noteId, note]))
    const queued = operations.filter(queuedOperation)
    return records
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((record) => {
        const note = byId.get(record.noteId)
        const linked = new Set(
          operations
            .filter((op) => referencesConflict(op, record))
            .map((op) => op.operationId),
        )
        return {
          record,
          latestCached:
            note &&
            observedRemote(note.serverState, note.serverAbsent === true),
          removalBlocked: removalBlocked(record, records, queued, linked),
        }
      })
  }

  /** Reopening a restored note is idempotent for this archive and text source. */
  async restoreConflictText(
    userId: string,
    conflictId: string,
    source: ConflictTextSource,
  ): Promise<{ noteId: string; created: boolean }> {
    const database = await this.database()
    const tx = database.transaction(
      ['conflicts', 'notes', 'operations'],
      'readwrite',
    )
    try {
      const conflicts = tx.objectStore('conflicts')
      const notes = tx.objectStore('notes')
      const operations = tx.objectStore('operations')
      const record = await conflicts.get([userId, conflictId])
      if (
        !record ||
        record.resolvedAt === null ||
        record.resolution?.state === 'resolving'
      ) {
        throw new ConflictResolutionError(
          'Only resolved conflict text can be restored from history.',
        )
      }
      const text = conflictText(record, source)
      if (text?.content === undefined)
        throw new ConflictResolutionError(
          'This record does not contain recoverable text.',
        )
      const prior = record.recovery?.[source]
      if (prior) {
        const existing = await notes.get([userId, prior.noteId])
        if (existing && !existing.localState.deleted) {
          await tx.done
          return { noteId: prior.noteId, created: false }
        }
        const previousOperations = await operations
          .index('by-user-note')
          .getAll([userId, prior.noteId])
        if (previousOperations.some(queuedOperation))
          throw new ConflictResolutionError(
            'The previous restored note still has pending changes.',
          )
      }
      const draft = normalizeDraft({
        title: text.title?.trim() ? text.title : 'Recovered note',
        content: text.content,
      })
      const noteId = this.uuid()
      const { note, operation } = this.makeLocalCreate(userId, noteId, draft)
      if (
        noteId === record.noteId ||
        operation.operationId === record.operationId ||
        operation.operationId === record.resolution?.operationId
      )
        throw new OperationIntegrityError(
          'A restored note needs fresh identifiers.',
        )
      await notes.add(note)
      await operations.add(operation)
      await conflicts.put({
        ...record,
        recovery: {
          ...record.recovery,
          [source]: { noteId, operationId: operation.operationId },
        },
      })
      this.beforeHistoryCommit?.()
      await tx.done
      return { noteId, created: true }
    } catch (error) {
      try {
        tx.abort()
      } catch {
        /* Already settled. */
      }
      await tx.done.catch(() => undefined)
      throw error
    }
  }

  /** Remove specifically requested archives atomically, or leave them all intact. */
  async removeConflictEvidence(
    userId: string,
    conflictIds: string[],
  ): Promise<void> {
    const database = await this.database()
    const tx = database.transaction(
      ['conflicts', 'operations', 'syncStates'],
      'readwrite',
    )
    try {
      assertSyncHistory(await tx.objectStore('syncStates').get(userId))
      const conflicts = tx.objectStore('conflicts')
      const operations = tx.objectStore('operations')
      const [records, queue] = await Promise.all([
        conflicts.index('by-user').getAll(userId),
        operations.index('by-user').getAll(userId),
      ])
      const ids = new Set(conflictIds)
      const selected = records.filter((record) => ids.has(record.conflictId))
      const remaining = records.filter((record) => !ids.has(record.conflictId))
      const active = queue.filter(queuedOperation)
      if (selected.length !== ids.size)
        throw new ConflictResolutionError(
          'A selected record is no longer available in this workspace.',
        )
      for (const record of selected) {
        const linked = new Set(
          queue
            .filter((op) => referencesConflict(op, record))
            .map((op) => op.operationId),
        )
        if (removalBlocked(record, records, active, linked))
          throw new ConflictResolutionError(
            'This evidence is still needed by an open conflict or pending operation.',
          )
      }
      for (const record of selected)
        await conflicts.delete([userId, record.conflictId])
      for (const operation of queue) {
        if (
          ['conflict', 'not_found', 'failed', 'cancelled'].includes(
            operation.status,
          ) &&
          selected.some((record) => referencesConflict(operation, record)) &&
          !remaining.some((record) => referencesConflict(operation, record))
        ) {
          // The terminal receipt remains for bookkeeping. Its unused rejected
          // payload is no longer needed, and the missing evidence is intentional.
          const retired = { ...operation, conflictEvidenceRemoved: true }
          delete retired.title
          delete retired.content
          await operations.put(retired)
        }
      }
      this.beforeHistoryCommit?.()
      await tx.done
    } catch (error) {
      try {
        tx.abort()
      } catch {
        /* Already settled. */
      }
      await tx.done.catch(() => undefined)
      throw error
    }
  }

  async readConflictComparison(
    userId: string,
    noteId: string,
  ): Promise<ConflictComparison> {
    const db = await this.database()
    const tx = db.transaction(['notes', 'operations', 'conflicts'])
    const key: [string, string] = [userId, noteId]
    const [note, operations, conflicts] = await Promise.all([
      tx.objectStore('notes').get(key),
      tx.objectStore('operations').index('by-user-note').getAll(key),
      tx.objectStore('conflicts').index('by-user-note').getAll(key),
    ])
    await tx.done
    const open = conflicts.filter((record) => record.resolvedAt === null)
    const conflict =
      open.find((record) => record.resolution?.state === 'resolving') ??
      open.find((record) => record.resolution) ??
      open.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
    if (!note || !conflict)
      throw new ConflictResolutionError('This conflict is no longer open.')
    return {
      conflict,
      local: note.localState,
      server: note.serverAbsent ? null : (note.serverState ?? undefined),
      hasSubmission: operations.some(
        (operation) => operation.status === 'submitted',
      ),
    }
  }

  /** Reserve one resolution for a note and retire only the reviewed unsent drafts. */
  async beginConflictResolution(
    userId: string,
    reviewed: ConflictComparison,
    server: ServerNote | null,
    action: ResolutionAction,
  ): Promise<{ operation?: PendingOperationRecord }> {
    const db = await this.database()
    const tx = db.transaction(
      ['notes', 'operations', 'conflicts', 'syncStates'],
      'readwrite',
    )
    const notes = tx.objectStore('notes')
    const operations = tx.objectStore('operations')
    const conflicts = tx.objectStore('conflicts')
    try {
      assertSyncHistory(await tx.objectStore('syncStates').get(userId))
      const root = await conflicts.get([userId, reviewed.conflict.conflictId])
      if (
        !root ||
        root.resolvedAt !== null ||
        root.noteId !== reviewed.conflict.noteId
      )
        throw new ConflictResolutionError('This conflict is no longer open.')
      const key: [string, string] = [userId, root.noteId]
      const [note, queue, related] = await Promise.all([
        notes.get(key),
        operations.index('by-user-note').getAll(key),
        conflicts.index('by-user-note').getAll(key),
      ])
      if (
        !note ||
        !sameLocalState(note.localState, reviewed.local) ||
        root.resolution?.operationId !==
          reviewed.conflict.resolution?.operationId ||
        root.resolution?.state !== reviewed.conflict.resolution?.state
      ) {
        throw new ConflictResolutionError(
          'The local conflict changed. Refresh the comparison and confirm again.',
        )
      }
      if (
        queue.some((operation) => operation.status === 'submitted') ||
        related.some((record) => record.resolution?.state === 'resolving')
      ) {
        throw new ConflictResolutionError(
          'A submission is still pending. Sync its outcome before resolving.',
        )
      }
      if (
        server &&
        (server.id !== root.noteId ||
          note.serverAbsent ||
          server.version < (acknowledgedVersion(note) ?? 0))
      ) {
        throw new ConflictResolutionError(
          'The server version changed. Refresh the comparison and try again.',
        )
      }
      if (action === 'apply_local' && !server) {
        throw new ConflictResolutionError(
          'The original was deleted. Save the local version as a new note.',
        )
      }
      const timestamp = this.now()
      const resolution: ConflictResolution = {
        action,
        state: action === 'use_server' ? 'completed' : 'resolving',
        source: note.localState,
        remote: observedRemote(server, server === null),
        coveredConflictIds: related
          .filter((record) => record.resolvedAt === null)
          .map((record) => record.conflictId),
      }
      for (const draft of queue.filter(
        (operation) => operation.status === 'draft',
      )) {
        await operations.put({
          ...draft,
          status: 'cancelled',
          updatedAt: timestamp,
        })
      }
      if (action === 'use_server') {
        adoptServer(note, server)
        await notes.put(note)
        for (const record of related.filter(
          (record) => record.resolvedAt === null,
        )) {
          await conflicts.put({
            ...record,
            resolvedAt: timestamp,
            ...(record.conflictId === root.conflictId && { resolution }),
          })
        }
        await tx.done
        return {}
      }
      const { title, content } = normalizeDraft(note.localState)
      const copy = action === 'copy_local'
      const targetNoteId = copy ? this.uuid() : root.noteId
      const operation: PendingOperationRecord = {
        userId,
        operationId: this.uuid(),
        noteId: targetNoteId,
        type: copy ? 'create' : 'update',
        status: 'draft',
        baseVersion: copy ? null : (server?.version ?? null),
        title,
        content,
        resolutionConflictId: root.conflictId,
        createdAt: timestamp,
        updatedAt: timestamp,
      }
      if (copy) {
        await notes.add({
          userId,
          noteId: targetNoteId,
          serverState: null,
          acknowledgedVersion: null,
          localState: { title, content, deleted: false, updatedAt: timestamp },
        })
      }
      // Keep the local overlay while recording what was observed during review.
      note.serverState = server
      note.serverAbsent = server === null
      if (server) note.acknowledgedVersion = server.version
      if (!copy) note.localState = { ...note.localState, deleted: false }
      await notes.put(note)
      await operations.add(operation)
      await conflicts.put({
        ...root,
        resolution: {
          ...resolution,
          operationId: operation.operationId,
          targetNoteId,
        },
      })
      await tx.done
      return { operation }
    } catch (error) {
      try {
        tx.abort()
      } catch {
        /* Already settled. */
      }
      await tx.done.catch(() => undefined)
      throw error
    }
  }

  async recordConflict(conflict: ConflictRecord): Promise<void> {
    await (await this.database()).put('conflicts', conflict)
  }

  async createNote(
    userId: string,
    draft: NoteDraft,
    requestedNoteId?: string,
  ): Promise<{ note: LocalNoteRecord; operation: PendingOperationRecord }> {
    const normalizedDraft = normalizeDraft(draft)
    const noteId = requestedNoteId ?? this.uuid()
    const database = await this.database()
    const transaction = database.transaction(
      ['notes', 'operations'],
      'readwrite',
    )
    if (await transaction.objectStore('notes').get([userId, noteId])) {
      transaction.abort()
      try {
        await transaction.done
      } catch {
        // Expected after the explicit abort.
      }
      throw new InvalidLocalNoteError(
        'A local note with this ID already exists',
      )
    }
    const { note, operation } = this.makeLocalCreate(
      userId,
      noteId,
      normalizedDraft,
    )
    await transaction.objectStore('notes').add(note)
    await transaction.objectStore('operations').add(operation)
    await transaction.done
    return { note, operation }
  }

  private makeLocalCreate(
    userId: string,
    noteId: string,
    draft: NoteDraft,
  ): {
    note: LocalNoteRecord
    operation: PendingOperationRecord
  } {
    const timestamp = this.now()
    const note: LocalNoteRecord = {
      userId,
      noteId,
      acknowledgedVersion: null,
      serverState: null,
      localState: { ...draft, updatedAt: timestamp, deleted: false },
    }
    const operation: PendingOperationRecord = {
      userId,
      operationId: this.uuid(),
      noteId,
      type: 'create',
      status: 'draft',
      baseVersion: null,
      title: draft.title,
      content: draft.content,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    return { note, operation }
  }

  async updateNote(
    userId: string,
    noteId: string,
    draft: NoteDraft,
    editorBase?: EditorBase,
  ): Promise<{
    note: LocalNoteRecord
    operation: PendingOperationRecord
    conflicted: boolean
  }> {
    const normalizedDraft = normalizeDraft(draft)
    const database = await this.database()
    const transaction = database.transaction(
      ['notes', 'operations', 'conflicts'],
      'readwrite',
    )
    const noteStore = transaction.objectStore('notes')
    const operationStore = transaction.objectStore('operations')
    const note = await noteStore.get([userId, noteId])
    if (
      !note ||
      (note.localState.deleted && !(note.serverAbsent && editorBase))
    ) {
      transaction.abort()
      try {
        await transaction.done
      } catch {
        // Expected after the explicit abort.
      }
      throw new LocalNoteNotFoundError()
    }
    const operations = await operationStore
      .index('by-user-note')
      .getAll([userId, noteId])
    const conflictsForNote = await transaction
      .objectStore('conflicts')
      .index('by-user-note')
      .getAll([userId, noteId])
    const draftOperation = operations.find(
      (operation) =>
        operation.status === 'draft' && !operation.resolutionConflictId,
    )
    const timestamp = this.now()
    note.localState = {
      ...normalizedDraft,
      updatedAt: timestamp,
      deleted: false,
    }

    let operation: PendingOperationRecord
    if (
      draftOperation?.type === 'create' ||
      draftOperation?.type === 'update'
    ) {
      operation = {
        ...draftOperation,
        title: normalizedDraft.title,
        content: normalizedDraft.content,
        updatedAt: timestamp,
      }
    } else {
      const blockingDependency = findBlockingOperation(
        operations,
        conflictsForNote,
      )
      const ownPredecessor = operations.find(
        (candidate) =>
          candidate.operationId === editorBase?.followsOperationId &&
          candidate.status === 'applied',
      )
      operation = {
        userId,
        operationId: this.uuid(),
        noteId,
        type: 'update',
        status: 'draft',
        baseVersion: blockingDependency
          ? null
          : (ownPredecessor?.result?.noteVersion ??
            (editorBase ? editorBase.version : acknowledgedVersion(note))),
        title: normalizedDraft.title,
        content: normalizedDraft.content,
        ...(blockingDependency
          ? { dependsOnOperationId: blockingDependency.operationId }
          : {}),
        createdAt: timestamp,
        updatedAt: timestamp,
      }
    }
    await noteStore.put(note)
    await operationStore.put(operation)
    const conflict = remoteConflict(note, operation, timestamp)
    if (conflict) {
      const conflicts = transaction.objectStore('conflicts')
      const evidence = await conflicts
        .index('by-user-note')
        .getAll([userId, noteId])
      if (!evidence.some((entry) => entry.operationId === conflict.operationId))
        await conflicts.put(conflict)
    }
    await transaction.done
    return { note, operation, conflicted: conflict !== null }
  }

  async deleteNote(
    userId: string,
    noteId: string,
  ): Promise<{
    removedLocalCreate: boolean
    operation: PendingOperationRecord | null
  }> {
    const database = await this.database()
    const transaction = database.transaction(
      ['notes', 'operations', 'conflicts'],
      'readwrite',
    )
    const noteStore = transaction.objectStore('notes')
    const operationStore = transaction.objectStore('operations')
    const note = await noteStore.get([userId, noteId])
    if (!note) {
      transaction.abort()
      try {
        await transaction.done
      } catch {
        // Expected after the explicit abort.
      }
      throw new LocalNoteNotFoundError()
    }
    const operations = await operationStore
      .index('by-user-note')
      .getAll([userId, noteId])
    const conflictsForNote = await transaction
      .objectStore('conflicts')
      .index('by-user-note')
      .getAll([userId, noteId])
    const draftCreate = operations.find(
      (operation) =>
        operation.status === 'draft' &&
        operation.type === 'create' &&
        !operation.resolutionConflictId,
    )
    if (note.serverState === null && draftCreate) {
      await noteStore.delete([userId, noteId])
      await operationStore.delete([userId, draftCreate.operationId])
      await transaction.done
      return { removedLocalCreate: true, operation: null }
    }

    const existingDelete = operations.find(
      (operation) =>
        operation.status === 'draft' && operation.type === 'delete',
    )
    if (existingDelete) {
      if (!note.localState.deleted) {
        note.localState = {
          ...note.localState,
          deleted: true,
          updatedAt: this.now(),
        }
        await noteStore.put(note)
      }
      await transaction.done
      return { removedLocalCreate: false, operation: existingDelete }
    }

    const timestamp = this.now()
    for (const candidate of operations) {
      if (candidate.status === 'draft' && !candidate.resolutionConflictId) {
        await operationStore.put({
          ...candidate,
          status: 'cancelled',
          updatedAt: timestamp,
        })
      }
    }
    const blockingDependency = findBlockingOperation(
      operations,
      conflictsForNote,
    )
    const operation: PendingOperationRecord = {
      userId,
      operationId: this.uuid(),
      noteId,
      type: 'delete',
      status: 'draft',
      baseVersion: blockingDependency ? null : acknowledgedVersion(note),
      ...(blockingDependency
        ? { dependsOnOperationId: blockingDependency.operationId }
        : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    note.localState = {
      ...note.localState,
      deleted: true,
      updatedAt: timestamp,
    }
    await noteStore.put(note)
    await operationStore.add(operation)
    await transaction.done
    return { removedLocalCreate: false, operation }
  }

  async markOperationSubmitted(
    userId: string,
    operationId: string,
  ): Promise<PendingOperationRecord> {
    const database = await this.database()
    const transaction = database.transaction(
      ['operations', 'syncStates'],
      'readwrite',
    )
    const state = await transaction.objectStore('syncStates').get(userId)
    assertSyncHistory(state)
    const operations = transaction.objectStore('operations')
    const operation = await operations.get([userId, operationId])
    if (!operation || !queuedOperation(operation)) {
      transaction.abort()
      try {
        await transaction.done
      } catch {
        // Expected after the explicit abort.
      }
      throw new Error('Pending operation not found')
    }
    if (operation.status === 'submitted') {
      await transaction.done
      return operation
    }
    if (
      operation.dependsOnOperationId ||
      (operation.type !== 'create' && operation.baseVersion === null)
    ) {
      transaction.abort()
      try {
        await transaction.done
      } catch {
        // Expected after the explicit abort.
      }
      throw new OperationIntegrityError(
        'A dependency-blocked operation cannot be submitted',
      )
    }
    const submittedAt = this.now()
    const submitted = {
      ...operation,
      status: 'submitted' as const,
      ...(state?.generation && { generation: state.generation }),
      submittedAt,
      lastAttemptAt: submittedAt,
      attemptCount: (operation.attemptCount ?? 0) + 1,
    }
    await operations.put(submitted)
    await transaction.done
    return submitted
  }

  async preparePushBatch(
    userId: string,
    limit = 50,
    expectedGeneration?: string,
  ): Promise<PendingOperationRecord[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new RangeError('Push batch limit must be between 1 and 50')
    }
    const database = await this.database()
    const transaction = database.transaction(
      ['operations', 'syncStates'],
      'readwrite',
    )
    const operationStore = transaction.objectStore('operations')
    try {
      const state = await transaction.objectStore('syncStates').get(userId)
      assertSyncHistory(state, expectedGeneration)
      const operations = (await operationStore.index('by-user').getAll(userId))
        .filter(queuedOperation)
        .sort(operationOrder)
      const submittedNotes = new Set(
        operations
          .filter((item) => item.status === 'submitted')
          .map((item) => item.noteId),
      )
      const seenNoteIds = new Set<string>()
      const selected: PendingOperationRecord[] = []
      const attemptedAt = this.now()

      for (const operation of operations) {
        if (
          operation.status === 'draft' &&
          submittedNotes.has(operation.noteId)
        )
          continue
        if (seenNoteIds.has(operation.noteId)) continue
        if (operation.dependsOnOperationId) continue
        if (
          operation.type !== 'create' &&
          (operation.baseVersion === null || operation.baseVersion < 1)
        ) {
          continue
        }
        assertReadyOperation(operation)
        if (
          state?.generation &&
          operation.status === 'submitted' &&
          operation.generation !== state.generation
        )
          throw new SyncRecoveryRequiredError()
        seenNoteIds.add(operation.noteId)
        const submitted: PendingOperationRecord = {
          ...operation,
          status: 'submitted',
          ...(operation.status === 'draft' &&
            state?.generation && { generation: state.generation }),
          submittedAt: operation.submittedAt ?? attemptedAt,
          lastAttemptAt: attemptedAt,
          attemptCount: (operation.attemptCount ?? 0) + 1,
        }
        await operationStore.put(submitted)
        selected.push(submitted)
        if (selected.length === limit) break
      }
      await transaction.done
      return selected
    } catch (error) {
      try {
        transaction.abort()
      } catch {
        // IndexedDB may already have aborted the transaction.
      }
      try {
        await transaction.done
      } catch {
        // Preserve the original integrity or storage failure.
      }
      throw error
    }
  }

  async applyPushResults(
    userId: string,
    frozenBatch: PendingOperationRecord[],
    results: PushResultRecord[],
  ): Promise<PushApplySummary> {
    if (frozenBatch.length !== results.length) {
      throw new OperationIntegrityError(
        'Push response result count does not match the batch',
      )
    }
    const resultIds = new Set<string>()
    for (const [index, result] of results.entries()) {
      assertPushResult(result)
      if (resultIds.has(result.operationId)) {
        throw new OperationIntegrityError(
          'Push response contains a duplicate operation ID',
        )
      }
      resultIds.add(result.operationId)
      if (frozenBatch[index]?.operationId !== result.operationId) {
        throw new OperationIntegrityError(
          'Push response operation order does not match the batch',
        )
      }
    }

    const database = await this.database()
    const transaction = database.transaction(
      ['notes', 'operations', 'conflicts', 'syncStates'],
      'readwrite',
    )
    const noteStore = transaction.objectStore('notes')
    const operationStore = transaction.objectStore('operations')
    const conflictStore = transaction.objectStore('conflicts')
    const affectedNoteIds = new Set<string>()
    let applied = 0
    let conflicts = 0
    let notFound = 0
    const completedAt = this.now()

    try {
      const state = await transaction.objectStore('syncStates').get(userId)
      assertSyncHistory(state, frozenBatch[0]?.generation)
      if (
        state?.bootstrapComplete &&
        frozenBatch.some(
          (operation) => operation.generation !== state.generation,
        )
      )
        throw new SyncRecoveryRequiredError()
      for (const [index, frozen] of frozenBatch.entries()) {
        const result = results[index]
        if (!result) {
          throw new OperationIntegrityError(
            'Push result unexpectedly disappeared',
          )
        }
        const stored = await operationStore.get([userId, frozen.operationId])
        if (!stored || !sameFrozenPayload(stored, frozen)) {
          throw new OperationIntegrityError(
            'The submitted operation changed before its result was committed',
          )
        }
        if (stored.status !== 'submitted') {
          // Tabs without Web Locks can submit the same frozen operation.
          // Its replay flag is transport metadata and can differ between tabs.
          if (
            stored.status === result.outcome &&
            stored.result?.outcome === result.outcome &&
            stored.result.noteVersion === result.noteVersion &&
            stored.result.syncSequence === result.syncSequence
          ) {
            continue
          }
          throw new OperationIntegrityError(
            'The submitted operation changed before its result was committed',
          )
        }
        const note = await noteStore.get([userId, stored.noteId])
        if (!note) {
          throw new OperationIntegrityError(
            'The local note for a push result is missing',
          )
        }

        affectedNoteIds.add(stored.noteId)
        const storedResult: StoredPushResult = {
          outcome: result.outcome,
          noteVersion: result.noteVersion,
          syncSequence: result.syncSequence,
          replayed: result.replayed,
        }

        if (result.outcome === 'applied') {
          if (result.noteVersion === null) {
            throw new OperationIntegrityError(
              'Applied operation has no note version',
            )
          }
          applied += 1
          note.acknowledgedVersion = Math.max(
            note.acknowledgedVersion ?? 0,
            result.noteVersion,
          )
          if (
            stored.type === 'delete' ||
            (note.absentAtSnapshotSequence !== undefined &&
              result.syncSequence !== null &&
              result.syncSequence <= note.absentAtSnapshotSequence)
          ) {
            note.serverState = null
            note.serverAbsent = true
          }
          delete note.absentAtSnapshotSequence
          await operationStore.put({
            ...stored,
            status: 'applied',
            result: storedResult,
            completedAt,
          })

          const sameNoteOperations = await operationStore
            .index('by-user-note')
            .getAll([userId, stored.noteId])
          let hasSuccessor = false
          for (const dependent of sameNoteOperations) {
            if (
              dependent.status === 'draft' &&
              dependent.dependsOnOperationId === stored.operationId
            ) {
              const rebased: PendingOperationRecord = {
                ...dependent,
                baseVersion: result.noteVersion,
                updatedAt: completedAt,
              }
              delete rebased.dependsOnOperationId
              await operationStore.put(rebased)
              const conflict = remoteConflict(note, rebased, completedAt)
              if (conflict) await conflictStore.put(conflict)
              hasSuccessor = true
            }
          }
          // Pull can see a later remote edit or deletion while a submitted
          // operation is awaiting replay. Once acknowledged, only remaining
          // local intents or conflicts keep that older local overlay visible.
          await this.settleConflictResolution(
            transaction,
            stored,
            'applied',
            completedAt,
          )
          const noteConflicts = await conflictStore
            .index('by-user-note')
            .getAll([userId, note.noteId])
          if (
            !hasSuccessor &&
            !noteConflicts.some((conflict) => conflict.resolvedAt === null)
          ) {
            if (note.serverAbsent || stored.type === 'delete') {
              note.localState.deleted = true
              note.serverAbsent = true
            } else if (
              note.serverState &&
              note.serverState.version >= result.noteVersion
            ) {
              note.localState = localStateFromServer(note.serverState)
            }
          }
          await noteStore.put(note)
          continue
        }

        const terminalStatus = result.outcome
        await operationStore.put({
          ...stored,
          status: terminalStatus,
          result: storedResult,
          completedAt,
        })
        const priorEvidence = await conflictStore.get([
          userId,
          stored.operationId,
        ])
        const conflict: ConflictRecord = {
          userId,
          conflictId: stored.operationId,
          noteId: stored.noteId,
          operationId: stored.operationId,
          kind:
            result.outcome === 'conflict' ? 'version_conflict' : 'not_found',
          localTitle: stored.title ?? note.localState.title,
          localContent: stored.content ?? note.localState.content,
          baseVersion: stored.baseVersion,
          observedVersion: result.noteVersion,
          createdAt: priorEvidence?.createdAt ?? completedAt,
          remoteEvidence:
            priorEvidence?.remoteEvidence ??
            (result.outcome === 'not_found' || note.serverAbsent
              ? { state: 'absent' }
              : note.serverState?.version === result.noteVersion
                ? observedRemote(note.serverState, false)
                : undefined),
          resolvedAt: null,
        }
        if (
          !(await this.settleConflictResolution(
            transaction,
            stored,
            terminalStatus,
            completedAt,
          ))
        ) {
          await conflictStore.put(conflict)
        }
        if (result.outcome === 'conflict') conflicts += 1
        else notFound += 1
      }

      this.beforePushResultsCommit?.()
      await transaction.done
      return {
        applied,
        conflicts,
        notFound,
        affectedNoteIds: [...affectedNoteIds],
      }
    } catch (error) {
      try {
        transaction.abort()
      } catch {
        // IndexedDB may already have aborted the transaction.
      }
      try {
        await transaction.done
      } catch {
        // Preserve the original integrity or injected failure.
      }
      throw error
    }
  }

  async markOperationsFailed(
    userId: string,
    operationIds: string[],
    failureCode: 'operation_id_reused' | 'validation_error',
  ): Promise<void> {
    if (operationIds.length === 0) return
    const database = await this.database()
    const transaction = database.transaction(
      ['notes', 'operations', 'conflicts'],
      'readwrite',
    )
    const noteStore = transaction.objectStore('notes')
    const operationStore = transaction.objectStore('operations')
    const conflictStore = transaction.objectStore('conflicts')
    const timestamp = this.now()
    try {
      for (const operationId of new Set(operationIds)) {
        const operation = await operationStore.get([userId, operationId])
        if (!operation || operation.status !== 'submitted') {
          throw new OperationIntegrityError(
            'Failed operation is not an immutable submission',
          )
        }
        const note = await noteStore.get([userId, operation.noteId])
        if (!note) {
          throw new OperationIntegrityError(
            'Failed operation has no local note',
          )
        }
        await operationStore.put({
          ...operation,
          status: 'failed',
          failureCode,
          completedAt: timestamp,
        })
        const linked = await this.settleConflictResolution(
          transaction,
          operation,
          failureCode,
          timestamp,
        )
        if (!linked)
          await conflictStore.put({
            userId,
            conflictId: operation.operationId,
            noteId: operation.noteId,
            operationId: operation.operationId,
            kind: failureCode,
            localTitle: operation.title ?? note.localState.title,
            localContent: operation.content ?? note.localState.content,
            baseVersion: operation.baseVersion,
            observedVersion: null,
            createdAt: timestamp,
            resolvedAt: null,
          })
      }
      await transaction.done
    } catch (error) {
      try {
        transaction.abort()
      } catch {
        // IndexedDB may already have aborted the transaction.
      }
      try {
        await transaction.done
      } catch {
        // Preserve the original failure.
      }
      throw error
    }
  }

  /** Acknowledgment and any retirement of conflict evidence share the push transaction. */
  private async settleConflictResolution(
    tx: RelayNoteTransaction,
    operation: PendingOperationRecord,
    outcome: 'applied' | NonNullable<ConflictResolution['failure']>,
    timestamp: string,
  ): Promise<boolean> {
    if (!operation.resolutionConflictId) return false
    const conflicts = tx.objectStore('conflicts')
    const notes = tx.objectStore('notes')
    const root = await conflicts.get([
      operation.userId,
      operation.resolutionConflictId,
    ])
    const resolution = root?.resolution
    if (
      !root ||
      !resolution ||
      resolution.state !== 'resolving' ||
      resolution.operationId !== operation.operationId ||
      resolution.targetNoteId !== operation.noteId
    ) {
      throw new OperationIntegrityError(
        'The resolution no longer matches the frozen operation.',
      )
    }
    if (outcome !== 'applied') {
      await conflicts.put({
        ...root,
        resolution: { ...resolution, state: 'failed', failure: outcome },
      })
      if (resolution.action === 'copy_local') {
        const key: [string, string] = [operation.userId, operation.noteId]
        const target = await notes.get(key)
        const remaining = await tx
          .objectStore('operations')
          .index('by-user-note')
          .getAll(key)
        if (target && !remaining.some(queuedOperation)) {
          // The rejected copy never became a remote note. Its request and
          // original source evidence remain available on the failed attempt.
          if (target.serverState) adoptServer(target, target.serverState)
          else target.localState.deleted = true
          await notes.put(target)
        } else {
          // Preserve any newer edits on the provisional copy independently.
          await conflicts.put({
            userId: operation.userId,
            conflictId: operation.operationId,
            operationId: operation.operationId,
            noteId: operation.noteId,
            kind: outcome === 'conflict' ? 'version_conflict' : outcome,
            localTitle: operation.title,
            localContent: operation.content,
            baseVersion: null,
            observedVersion: null,
            createdAt: timestamp,
            resolvedAt: null,
          })
        }
      }
      return true
    }
    let newerLocalEdits = false
    if (resolution.action === 'copy_local') {
      const key: [string, string] = [operation.userId, root.noteId]
      const original = await notes.get(key)
      const remaining = await tx
        .objectStore('operations')
        .index('by-user-note')
        .getAll(key)
      if (!original)
        throw new OperationIntegrityError(
          'The original local note for this copy is missing.',
        )
      newerLocalEdits =
        !sameLocalState(original.localState, resolution.source) ||
        remaining.some(queuedOperation)
      const open = await conflicts.index('by-user-note').getAll(key)
      if (
        !newerLocalEdits &&
        !open.some(
          (record) =>
            record.resolvedAt === null &&
            !resolution.coveredConflictIds.includes(record.conflictId),
        )
      ) {
        adoptServer(original, original.serverState)
        await notes.put(original)
      }
    }
    const completed: ConflictResolution = {
      ...resolution,
      state: 'completed',
      newerLocalEdits,
    }
    for (const id of resolution.coveredConflictIds) {
      const record =
        id === root.conflictId
          ? root
          : await conflicts.get([operation.userId, id])
      if (!record || record.resolvedAt !== null) continue
      await conflicts.put({
        ...record,
        resolvedAt: newerLocalEdits ? null : timestamp,
        ...(id === root.conflictId && { resolution: completed }),
      })
    }
    return true
  }

  async applyBootstrap(
    userId: string,
    snapshot: BootstrapSnapshot,
    expected?: SyncStateRecord,
  ): Promise<void> {
    if (
      !isSyncGeneration(snapshot.generation) ||
      !Number.isSafeInteger(snapshot.snapshot_sequence) ||
      snapshot.snapshot_sequence < 0
    ) {
      throw new Error('Invalid bootstrap snapshot sequence')
    }
    const noteIds = new Set<string>()
    for (const note of snapshot.notes) {
      if (noteIds.has(note.id)) {
        throw new Error('Bootstrap response contains duplicate note IDs')
      }
      noteIds.add(note.id)
    }

    const database = await this.database()
    const transaction = database.transaction(
      ['workspaces', 'notes', 'operations', 'syncStates', 'conflicts'],
      'readwrite',
    )
    try {
      const states = transaction.objectStore('syncStates')
      const current = await states.get(userId)
      if (expected) verifyPullPosition(current, expected)
      if (
        current?.bootstrapComplete &&
        current.generation !== snapshot.generation
      ) {
        await states.put({
          ...current,
          recoveryRequired: { serverGeneration: snapshot.generation },
        })
        await transaction.done
        throw new SyncRecoveryRequiredError(snapshot.generation)
      }
      assertSyncHistory(current)
      if (current && snapshot.snapshot_sequence < current.cursor) {
        throw new OperationIntegrityError(
          'A bootstrap snapshot cannot move the cursor backward.',
        )
      }
      await this.writeBootstrap(transaction, userId, snapshot)
      await transaction.done
    } catch (error) {
      try {
        transaction.abort()
      } catch {
        // The transaction may already have been aborted by IndexedDB.
      }
      try {
        await transaction.done
      } catch {
        // Preserve the original domain or injected failure.
      }
      throw error
    }
  }

  async applyPullPage(
    expected: SyncStateRecord,
    page: PullPage,
    projections: RemoteNoteProjection[],
  ): Promise<SyncStateRecord> {
    const { userId } = expected
    const database = await this.database()
    const transaction = database.transaction(
      ['notes', 'operations', 'conflicts', 'syncStates'],
      'readwrite',
    )
    try {
      const states = transaction.objectStore('syncStates')
      verifyPullPosition(await states.get(userId), expected)
      if (page.next_sequence < expected.cursor) {
        throw new OperationIntegrityError(
          'A pull page cannot move the cursor backward.',
        )
      }
      const timestamp = this.now()
      for (const projection of projections) {
        await this.writeRemoteProjection(
          transaction,
          userId,
          projection,
          timestamp,
        )
      }
      const state: SyncStateRecord = {
        ...expected,
        cursor: page.next_sequence,
        pinnedAfterSequence: page.has_more
          ? (expected.pinnedAfterSequence ?? expected.cursor)
          : null,
        pinnedSnapshotSequence: page.has_more ? page.snapshot_sequence : null,
        updatedAt: timestamp,
        lastPullCompletedAt: page.has_more
          ? expected.lastPullCompletedAt
          : timestamp,
      }
      await states.put(state)
      this.beforePullCommit?.()
      await transaction.done
      return state
    } catch (error) {
      try {
        transaction.abort()
      } catch {
        /* Already aborted. */
      }
      await transaction.done.catch(() => undefined)
      throw error
    }
  }

  private async writeRemoteProjection(
    transaction: RelayNoteTransaction,
    userId: string,
    projection: RemoteNoteProjection,
    timestamp: string,
  ): Promise<void> {
    const { noteId, note: serverNote, tombstoneVersion } = projection
    const notes = transaction.objectStore('notes')
    const existing = await notes.get([userId, noteId])
    if (!existing && !serverNote) return
    const lastVersion = existing?.acknowledgedVersion ?? 0
    const remoteVersion = serverNote?.version ?? tombstoneVersion
    if (
      (remoteVersion !== undefined && remoteVersion < lastVersion) ||
      (serverNote && existing?.serverAbsent)
    )
      return
    const [operations, conflicts] = await Promise.all([
      transaction
        .objectStore('operations')
        .index('by-user-note')
        .getAll([userId, noteId]),
      transaction
        .objectStore('conflicts')
        .index('by-user-note')
        .getAll([userId, noteId]),
    ])
    const active = operations.filter(queuedOperation)
    const protect =
      active.length > 0 ||
      conflicts.some((conflict) => conflict.resolvedAt === null)
    const record: LocalNoteRecord = {
      userId,
      noteId,
      acknowledgedVersion:
        remoteVersion ?? existing?.acknowledgedVersion ?? null,
      serverState: serverNote,
      serverAbsent: !serverNote,
      localState:
        existing && (protect || !serverNote)
          ? {
              ...existing.localState,
              deleted: protect ? existing.localState.deleted : true,
            }
          : localStateFromServer(serverNote!),
    }
    await notes.put(record)
    const conflictStore = transaction.objectStore('conflicts')
    for (const operation of active) {
      const conflict = remoteConflict(record, operation, timestamp)
      if (
        conflict &&
        !conflicts.some((entry) => entry.operationId === conflict.operationId)
      ) {
        await conflictStore.add(conflict)
      }
    }
  }

  private async writeBootstrap(
    transaction: RelayNoteTransaction,
    userId: string,
    snapshot: BootstrapSnapshot,
  ): Promise<void> {
    const noteStore = transaction.objectStore('notes')
    const existingNotes = await noteStore.index('by-user').getAll(userId)
    const present = new Set(snapshot.notes.map((note) => note.id))
    const timestamp = this.now()
    for (const serverNote of snapshot.notes) {
      await this.writeRemoteProjection(
        transaction,
        userId,
        { noteId: serverNote.id, note: serverNote },
        timestamp,
      )
    }
    for (const existing of existingNotes) {
      if (present.has(existing.noteId)) continue
      if (existing.acknowledgedVersion !== null) {
        await this.writeRemoteProjection(
          transaction,
          userId,
          { noteId: existing.noteId, note: null },
          timestamp,
        )
      } else {
        await noteStore.put({
          ...existing,
          absentAtSnapshotSequence: snapshot.snapshot_sequence,
        })
      }
    }

    this.beforeBootstrapCommit?.()
    await transaction.objectStore('syncStates').put({
      userId,
      generation: snapshot.generation,
      cursor: snapshot.snapshot_sequence,
      bootstrapComplete: true,
      pinnedAfterSequence: null,
      pinnedSnapshotSequence: null,
      updatedAt: timestamp,
      lastPullCompletedAt: timestamp,
    })
    const workspaceStore = transaction.objectStore('workspaces')
    const workspace = await workspaceStore.get(userId)
    if (workspace) {
      await workspaceStore.put({ ...workspace, lastOpenedAt: timestamp })
    }
  }
}
