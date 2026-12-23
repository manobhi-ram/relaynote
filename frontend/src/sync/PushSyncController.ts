import type { RelayNoteApiClient } from '../api'
import type { PushOperation, PushRequest } from '../api/contracts'
import {
  ApiError,
  ApiRequestAbortedError,
  OperationIdReusedError,
  SessionInvalidError,
  SyncRecoveryRequiredError,
  isTransientApiError,
} from '../api/errors'
import type { AuthSession } from '../auth'
import type { PendingOperationRecord } from '../domain'
import {
  OperationIntegrityError,
  type PushResultRecord,
  type RelayNoteRepository,
} from '../storage'
import { withWorkspaceLock } from './workspaceLock'

export type PushSyncPhase =
  'idle' | 'syncing' | 'offline' | 'retrying' | 'conflict' | 'error'

export interface PushSyncState {
  phase: PushSyncPhase
  userId: string | null
  pendingCount: number
  retryAttempt: number
  message: string | null
  errorCode: string | null
  recoverable: boolean
  lastCompletedAt: string | null
  batchNoteIds?: string[]
}

export interface PushApi {
  push: RelayNoteApiClient['push']
}

export interface PushSyncControllerOptions {
  repository: RelayNoteRepository
  apiClient: PushApi
  getSession: () => AuthSession | null
  isOnline?: () => boolean
  beforeSync?: () => Promise<void>
  onSessionInvalid?: () => void
  onLocalStateChanged?: (session: AuthSession) => void | Promise<void>
  sleep?: (milliseconds: number) => Promise<void>
  random?: () => number
  now?: () => string
  requestTimeoutMilliseconds?: number
  maxTransientRetries?: number
  baseRetryDelayMilliseconds?: number
  maxRetryDelayMilliseconds?: number
}

type PushSyncListener = (state: PushSyncState) => void

interface WorkspaceFlight {
  promise: Promise<PushSyncState>
  controller: PushSyncController
  session: AuthSession
  generation: number
}

const workspaceFlights = new Map<string, WorkspaceFlight>()

const DEFAULT_REQUEST_TIMEOUT_MILLISECONDS = 15_000
const DEFAULT_MAX_TRANSIENT_RETRIES = 3
const DEFAULT_BASE_RETRY_DELAY_MILLISECONDS = 500
const DEFAULT_MAX_RETRY_DELAY_MILLISECONDS = 8_000

function defaultOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, milliseconds))
}

export function freezeOperation(
  operation: PendingOperationRecord,
): PushOperation {
  if (operation.type === 'create') {
    if (operation.title === undefined || operation.content === undefined) {
      throw new OperationIntegrityError(
        'A submitted create operation has an invalid payload',
      )
    }
    return Object.freeze({
      operation_id: operation.operationId,
      type: 'create',
      note_id: operation.noteId,
      title: operation.title,
      content: operation.content,
    })
  }

  if (operation.baseVersion === null || operation.baseVersion < 1) {
    throw new OperationIntegrityError(
      'A submitted versioned operation has no base version',
    )
  }
  if (operation.type === 'delete') {
    return Object.freeze({
      operation_id: operation.operationId,
      type: 'delete',
      note_id: operation.noteId,
      base_version: operation.baseVersion,
    })
  }
  if (operation.title === undefined && operation.content === undefined) {
    throw new OperationIntegrityError(
      'A submitted update operation has no changed fields',
    )
  }
  return Object.freeze({
    operation_id: operation.operationId,
    type: 'update',
    note_id: operation.noteId,
    base_version: operation.baseVersion,
    ...(operation.title === undefined ? {} : { title: operation.title }),
    ...(operation.content === undefined ? {} : { content: operation.content }),
  })
}

function sameSession(
  expected: AuthSession,
  current: AuthSession | null,
): current is AuthSession {
  return (
    current !== null &&
    current.userId === expected.userId &&
    current.accessToken === expected.accessToken
  )
}

function messageForPermanentError(error: unknown): string {
  if (error instanceof SessionInvalidError) {
    return 'Your session expired. Sign in again to resume synchronization.'
  }
  if (error instanceof OperationIntegrityError) {
    return 'The local synchronization queue needs attention before it can continue.'
  }
  if (error instanceof ApiError && error.status === 422) {
    return 'A queued operation failed protocol validation and was preserved for review.'
  }
  return 'Synchronization could not continue. Your local changes are still saved.'
}

/**
 * Push-only synchronization coordinator. It deliberately never reads or writes
 * the incremental pull cursor; a push sequence acknowledges a mutation but is
 * not evidence that preceding remote changes were applied locally.
 */
export class PushSyncController {
  private readonly repository: RelayNoteRepository
  private readonly apiClient: PushApi
  private readonly getSession: () => AuthSession | null
  private readonly isOnline: () => boolean
  private readonly beforeSync: () => Promise<void>
  private readonly onSessionInvalid?: () => void
  private readonly onLocalStateChanged?: (
    session: AuthSession,
  ) => void | Promise<void>
  private readonly sleep: (milliseconds: number) => Promise<void>
  private readonly random: () => number
  private readonly now: () => string
  private readonly requestTimeoutMilliseconds: number
  private readonly maxTransientRetries: number
  private readonly baseRetryDelayMilliseconds: number
  private readonly maxRetryDelayMilliseconds: number
  private readonly listeners = new Set<PushSyncListener>()
  private generation = 0
  private rerunRequested = false
  private activeAbortController: AbortController | null = null
  private lockAbortController: AbortController | null = null
  private cancelRetryWait: (() => void) | null = null
  private state: PushSyncState = {
    phase: 'idle',
    userId: null,
    pendingCount: 0,
    retryAttempt: 0,
    message: null,
    errorCode: null,
    recoverable: false,
    lastCompletedAt: null,
  }

  constructor(options: PushSyncControllerOptions) {
    this.repository = options.repository
    this.apiClient = options.apiClient
    this.getSession = options.getSession
    this.isOnline = options.isOnline ?? defaultOnline
    this.beforeSync = options.beforeSync ?? (() => Promise.resolve())
    this.onSessionInvalid = options.onSessionInvalid
    this.onLocalStateChanged = options.onLocalStateChanged
    this.sleep = options.sleep ?? defaultSleep
    this.random = options.random ?? Math.random
    this.now = options.now ?? (() => new Date().toISOString())
    this.requestTimeoutMilliseconds =
      options.requestTimeoutMilliseconds ?? DEFAULT_REQUEST_TIMEOUT_MILLISECONDS
    this.maxTransientRetries =
      options.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES
    this.baseRetryDelayMilliseconds =
      options.baseRetryDelayMilliseconds ??
      DEFAULT_BASE_RETRY_DELAY_MILLISECONDS
    this.maxRetryDelayMilliseconds =
      options.maxRetryDelayMilliseconds ?? DEFAULT_MAX_RETRY_DELAY_MILLISECONDS

    if (this.requestTimeoutMilliseconds < 1) {
      throw new RangeError('Push request timeout must be positive')
    }
    if (this.maxTransientRetries < 0) {
      throw new RangeError('Maximum transient retries cannot be negative')
    }
  }

  getState(): PushSyncState {
    return this.state
  }

  subscribe(listener: PushSyncListener): () => void {
    this.listeners.add(listener)
    listener(this.state)
    return () => this.listeners.delete(listener)
  }

  async syncNow(): Promise<PushSyncState> {
    const session = this.getSession()
    if (!session) {
      this.publish({
        phase: 'idle',
        userId: null,
        pendingCount: 0,
        retryAttempt: 0,
        message: null,
        errorCode: null,
        recoverable: false,
      })
      return this.state
    }

    const workspaceKey = `${this.repository.dbName}:${session.userId}`
    const existing = workspaceFlights.get(workspaceKey)
    if (existing) {
      if (
        !existing.controller.isCurrent(existing.session, existing.generation)
      ) {
        await existing.promise
        return sameSession(session, this.getSession())
          ? this.syncNow()
          : this.state
      }
      existing.controller.rerunRequested = true
      return existing.promise
    }

    const generation = ++this.generation
    const runFlight = async () => {
      let result = this.state
      do {
        this.rerunRequested = false
        try {
          result = await this.run(session, generation)
        } catch (error) {
          if (!this.isCurrent(session, generation)) return this.state
          return this.finishPermanentError(
            session,
            error,
            'local_storage_error',
          )
        }
      } while (
        this.rerunRequested &&
        result.phase !== 'error' &&
        this.isCurrent(session, generation)
      )
      return result
    }
    const promise = this.withWorkspaceLock(workspaceKey, runFlight).finally(
      () => {
        const current = workspaceFlights.get(workspaceKey)
        if (current?.controller === this) workspaceFlights.delete(workspaceKey)
      },
    )
    workspaceFlights.set(workspaceKey, {
      promise,
      controller: this,
      session,
      generation,
    })
    return promise
  }

  retry(): Promise<PushSyncState> {
    return this.syncNow()
  }

  stop(): void {
    this.generation += 1
    this.rerunRequested = false
    this.activeAbortController?.abort()
    this.activeAbortController = null
    this.lockAbortController?.abort()
    this.lockAbortController = null
    this.cancelRetryWait?.()
    this.cancelRetryWait = null
    this.publish({
      phase: 'idle',
      userId: null,
      pendingCount: 0,
      retryAttempt: 0,
      message: null,
      errorCode: null,
      recoverable: false,
    })
  }

  private async withWorkspaceLock(
    key: string,
    run: () => Promise<PushSyncState>,
  ): Promise<PushSyncState> {
    const controller = new AbortController()
    this.lockAbortController = controller
    try {
      return await withWorkspaceLock(key, controller.signal, run)
    } catch (error) {
      if (controller.signal.aborted) return this.state
      throw error
    } finally {
      if (this.lockAbortController === controller)
        this.lockAbortController = null
    }
  }

  private publish(update: Partial<PushSyncState>): void {
    const batchNoteIds =
      update.phase === 'retrying' || update.phase === 'error'
        ? this.state.batchNoteIds
        : undefined
    this.state = { ...this.state, batchNoteIds, ...update }
    for (const listener of this.listeners) listener(this.state)
  }

  private isCurrent(session: AuthSession, generation: number): boolean {
    return (
      this.generation === generation && sameSession(session, this.getSession())
    )
  }

  private retryDelay(failureNumber: number): number {
    const exponential = Math.min(
      this.maxRetryDelayMilliseconds,
      this.baseRetryDelayMilliseconds * 2 ** (failureNumber - 1),
    )
    // Equal jitter keeps retries bounded while reducing synchronized clients.
    return Math.round(exponential / 2 + (exponential / 2) * this.random())
  }

  private async waitForRetry(milliseconds: number): Promise<void> {
    let cancel: () => void = () => undefined
    const cancelled = new Promise<void>((resolve) => {
      cancel = resolve
    })
    this.cancelRetryWait = cancel
    try {
      await Promise.race([this.sleep(milliseconds), cancelled])
    } finally {
      if (this.cancelRetryWait === cancel) this.cancelRetryWait = null
    }
  }

  private async pendingCount(userId: string): Promise<number> {
    return (await this.repository.listOperations(userId)).length
  }

  private async run(
    session: AuthSession,
    generation: number,
  ): Promise<PushSyncState> {
    let transientFailures = 0
    let sawConflict = false

    while (this.isCurrent(session, generation)) {
      if (!this.isOnline()) {
        this.publish({
          phase: 'offline',
          userId: session.userId,
          pendingCount: await this.pendingCount(session.userId),
          retryAttempt: 0,
          message: 'Offline. Local changes will remain queued.',
          errorCode: 'offline',
          recoverable: true,
        })
        return this.state
      }

      try {
        // Drain before every batch. An edit made while an earlier request was
        // in flight must be durable before the next operation is frozen.
        await this.beforeSync()
      } catch {
        this.publish({
          phase: 'error',
          userId: session.userId,
          pendingCount: await this.pendingCount(session.userId),
          retryAttempt: 0,
          message:
            'The latest editor changes could not be saved locally, so nothing was sent.',
          errorCode: 'local_save_failed',
          recoverable: true,
        })
        return this.state
      }
      if (!this.isCurrent(session, generation)) return this.state

      let batch: PendingOperationRecord[]
      let syncGeneration: string | undefined
      try {
        syncGeneration = await this.repository.requireSyncGeneration(
          session.userId,
        )
        batch = await this.repository.preparePushBatch(
          session.userId,
          50,
          syncGeneration,
        )
      } catch (error) {
        if (!this.isCurrent(session, generation)) return this.state
        if (error instanceof SyncRecoveryRequiredError)
          return this.finishPermanentError(session, error, error.code)
        return this.finishPermanentError(session, error, 'local_storage_error')
      }

      if (!this.isCurrent(session, generation)) return this.state
      if (batch.length === 0) {
        const [remaining, conflicts] = await Promise.all([
          this.repository.listOperations(session.userId),
          this.repository.listConflicts(session.userId),
        ])
        if (!this.isCurrent(session, generation)) return this.state
        const hasConflict = conflicts.some(
          (conflict) => conflict.resolvedAt === null,
        )
        // A local writer can commit after the empty batch was selected.
        if (
          remaining.some(
            (operation) =>
              !operation.dependsOnOperationId &&
              (operation.type === 'create' || (operation.baseVersion ?? 0) > 0),
          )
        ) {
          continue
        }
        if (remaining.length > 0 && !hasConflict) {
          this.publish({
            phase: 'error',
            userId: session.userId,
            pendingCount: remaining.length,
            retryAttempt: 0,
            message:
              'Queued changes are waiting on an unresolved prerequisite.',
            errorCode: 'queue_blocked',
            recoverable: false,
          })
          return this.state
        }
        this.publish({
          phase: sawConflict || hasConflict ? 'conflict' : 'idle',
          userId: session.userId,
          pendingCount: remaining.length,
          retryAttempt: 0,
          message:
            sawConflict || hasConflict
              ? 'Some local changes conflict with the server and were preserved.'
              : null,
          errorCode: sawConflict || hasConflict ? 'conflict' : null,
          recoverable: false,
          lastCompletedAt: this.now(),
        })
        return this.state
      }

      const request: PushRequest = Object.freeze({
        operations: Object.freeze(batch.map(freezeOperation)),
      }) as PushRequest
      this.publish({
        phase: 'syncing',
        userId: session.userId,
        batchNoteIds: batch.map((operation) => operation.noteId),
        pendingCount: await this.pendingCount(session.userId),
        retryAttempt: transientFailures,
        message: null,
        errorCode: null,
        recoverable: false,
      })
      // The pending-count read yields to the browser. Recheck immediately
      // before transmission so an account switch cannot start an old-owner
      // request from this controller.
      if (!this.isCurrent(session, generation)) return this.state

      const abortController = new AbortController()
      this.activeAbortController = abortController
      const timeout = globalThis.setTimeout(() => {
        abortController.abort(
          new DOMException('Push request timed out', 'TimeoutError'),
        )
      }, this.requestTimeoutMilliseconds)

      try {
        const response = await this.apiClient.push(
          session.accessToken,
          request,
          { signal: abortController.signal, generation: syncGeneration },
        )
        globalThis.clearTimeout(timeout)
        if (this.activeAbortController === abortController)
          this.activeAbortController = null

        if (!this.isCurrent(session, generation)) return this.state

        const results: PushResultRecord[] = response.results.map((result) => ({
          operationId: result.operation_id,
          outcome: result.outcome,
          noteVersion: result.note_version,
          syncSequence: result.sync_sequence,
          replayed: result.replayed,
        }))
        const summary = await this.repository.applyPushResults(
          session.userId,
          batch,
          results,
        )
        sawConflict ||= summary.conflicts > 0 || summary.notFound > 0
        transientFailures = 0
        await this.onLocalStateChanged?.(session)
      } catch (error) {
        globalThis.clearTimeout(timeout)
        if (this.activeAbortController === abortController)
          this.activeAbortController = null

        if (error instanceof SessionInvalidError) {
          const current = this.getSession()
          if (
            this.generation !== generation ||
            (current && !sameSession(session, current))
          ) {
            return this.state
          }
          const result = await this.finishPermanentError(
            session,
            error,
            error.code,
          )
          const latest = this.getSession()
          if (
            this.generation === generation &&
            (!latest || sameSession(session, latest))
          ) {
            this.onSessionInvalid?.()
          }
          return result
        }

        if (!this.isCurrent(session, generation)) return this.state

        if (error instanceof SyncRecoveryRequiredError) {
          await this.repository.requireSyncRecovery(
            session.userId,
            syncGeneration,
            error.serverGeneration,
          )
          await this.onLocalStateChanged?.(session)
          return this.finishPermanentError(session, error, error.code)
        }

        if (error instanceof OperationIdReusedError) {
          if (
            !batch.some(
              (operation) => operation.operationId === error.operationId,
            )
          ) {
            return this.finishPermanentError(
              session,
              new OperationIntegrityError(
                'The server identified an operation outside the submitted batch',
              ),
              'invalid_api_response',
            )
          }
          await this.repository.markOperationsFailed(
            session.userId,
            [error.operationId],
            'operation_id_reused',
          )
          sawConflict = true
          await this.onLocalStateChanged?.(session)
          continue
        }

        if (error instanceof ApiError && error.status === 422) {
          await this.repository.markOperationsFailed(
            session.userId,
            batch.map((operation) => operation.operationId),
            'validation_error',
          )
          await this.onLocalStateChanged?.(session)
          return this.finishPermanentError(session, error, 'validation_error')
        }

        const localCommitFailure = !(
          error instanceof ApiError || error instanceof OperationIntegrityError
        )
        const transient =
          localCommitFailure ||
          isTransientApiError(error) ||
          error instanceof ApiRequestAbortedError
        if (!transient) {
          return this.finishPermanentError(session, error)
        }

        if (!this.isOnline()) {
          this.publish({
            phase: 'offline',
            userId: session.userId,
            pendingCount: await this.pendingCount(session.userId),
            retryAttempt: transientFailures,
            message: 'Offline. The exact submitted operations remain queued.',
            errorCode: 'offline',
            recoverable: true,
          })
          return this.state
        }

        transientFailures += 1
        if (transientFailures > this.maxTransientRetries) {
          this.publish({
            phase: 'error',
            userId: session.userId,
            pendingCount: await this.pendingCount(session.userId),
            retryAttempt: transientFailures - 1,
            message:
              'Synchronization is temporarily unavailable. The exact submitted operations are safe to retry.',
            errorCode:
              error instanceof ApiError ? error.code : 'local_storage_error',
            recoverable: true,
          })
          return this.state
        }

        this.publish({
          phase: 'retrying',
          userId: session.userId,
          pendingCount: await this.pendingCount(session.userId),
          retryAttempt: transientFailures,
          message: `Retrying synchronization (attempt ${transientFailures} of ${this.maxTransientRetries})…`,
          errorCode:
            error instanceof ApiError ? error.code : 'local_storage_error',
          recoverable: true,
        })
        await this.waitForRetry(this.retryDelay(transientFailures))
      }
    }

    return this.state
  }

  private async finishPermanentError(
    session: AuthSession,
    error: unknown,
    errorCode?: string,
  ): Promise<PushSyncState> {
    const generation = this.generation
    const count = await this.pendingCount(session.userId).catch(() => 0)
    const current = this.getSession()
    if (
      generation !== this.generation ||
      (current
        ? !sameSession(session, current)
        : !(error instanceof SessionInvalidError))
    )
      return this.state
    this.publish({
      phase: 'error',
      userId: session.userId,
      pendingCount: count,
      retryAttempt: 0,
      message: messageForPermanentError(error),
      errorCode:
        errorCode ?? (error instanceof ApiError ? error.code : 'sync_error'),
      recoverable:
        !(error instanceof SessionInvalidError) &&
        errorCode !== 'validation_error',
    })
    return this.state
  }
}
