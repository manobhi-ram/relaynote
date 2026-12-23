import {
  BootstrapTooLargeError,
  InvalidApiResponseError,
  SessionInvalidError,
  SyncCursorExpiredError,
  SyncRecoveryRequiredError,
  type NoteChange,
  type PullPage,
  type RelayNoteApiClient,
} from '../api'
import type { AuthSession } from '../auth'
import type { RelayNoteRepository, RemoteNoteProjection } from '../storage'
import { withWorkspaceLock } from './workspaceLock'

export interface PullSyncState {
  phase: 'idle' | 'offline' | 'syncing' | 'error'
  lastCompletedAt: string | null
  hasMore: boolean
  message: string | null
  errorCode?: string
}

interface PullOptions {
  apiClient: Pick<RelayNoteApiClient, 'pullChanges' | 'getNote' | 'bootstrap'>
  repository: RelayNoteRepository
  getSession: () => AuthSession | null
  isOnline?: () => boolean
  beforeApply?: () => Promise<void>
  onLocalStateChanged?: (session: AuthSession) => Promise<void>
  onSessionInvalid?: () => void
  pageLimit?: number
  maxPages?: number
}

const HYDRATION_CONCURRENCY = 4
const REQUEST_TIMEOUT_MS = 15_000

async function request<T>(
  parent: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  parent.throwIfAborted()
  const child = new AbortController()
  const abort = () => child.abort()
  parent.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(
    () =>
      child.abort(new DOMException('Pull request timed out', 'TimeoutError')),
    REQUEST_TIMEOUT_MS,
  )
  try {
    return await run(child.signal)
  } finally {
    clearTimeout(timer)
    parent.removeEventListener('abort', abort)
  }
}

export class PullSyncController {
  private readonly listeners = new Set<(state: PullSyncState) => void>()
  private state: PullSyncState = {
    phase: 'idle',
    lastCompletedAt: null,
    hasMore: false,
    message: null,
  }
  private flight: Promise<void> | null = null
  private abort: AbortController | null = null

  constructor(private readonly options: PullOptions) {}

  subscribe(listener: (state: PullSyncState) => void): () => void {
    this.listeners.add(listener)
    listener(this.state)
    return () => {
      this.listeners.delete(listener)
    }
  }

  syncNow(): Promise<void> {
    if (this.flight) return this.flight
    const session = this.options.getSession()
    if (!session) return Promise.resolve()
    if (!this.isOnline()) {
      this.publish({ phase: 'offline', message: null, errorCode: undefined })
      return Promise.resolve()
    }
    const abort = new AbortController()
    this.abort = abort
    const task = withWorkspaceLock(
      `${this.options.repository.dbName}:${session.userId}`,
      abort.signal,
      () => this.pull(session, abort.signal),
    )
      .catch(async (error: unknown) => {
        if (!this.isCurrent(session, abort.signal)) return
        if (error instanceof SessionInvalidError) {
          this.options.onSessionInvalid?.()
          return
        }
        if (error instanceof SyncRecoveryRequiredError) {
          const current = await this.options.repository.getSyncState(
            session.userId,
          )
          await this.options.repository.requireSyncRecovery(
            session.userId,
            current?.generation,
            error.serverGeneration,
          )
          if (!this.isCurrent(session, abort.signal)) return
          await this.options.onLocalStateChanged?.(session)
          this.publish({
            phase: 'error',
            errorCode: error.code,
            message: error.message,
          })
          return
        }
        if (!this.isOnline()) {
          this.publish({ phase: 'offline', message: null })
          return
        }
        this.publish({
          phase: 'error',
          errorCode:
            error instanceof BootstrapTooLargeError
              ? error.code
              : 'pull_failed',
          message:
            error instanceof BootstrapTooLargeError
              ? 'The replacement snapshot is too large. Your existing notes and edits are still available.'
              : 'Could not finish downloading changes. Sync Now retries from the saved cursor.',
        })
      })
      .finally(() => {
        if (this.flight === task) {
          this.flight = null
          this.abort = null
        }
      })
    this.flight = task
    return task
  }

  stop(): void {
    this.abort?.abort()
    this.abort = null
    this.flight = null
  }

  private publish(update: Partial<PullSyncState>): void {
    this.state = { ...this.state, ...update }
    for (const listener of this.listeners) listener(this.state)
  }

  private isOnline(): boolean {
    return this.options.isOnline?.() ?? navigator.onLine
  }

  private isCurrent(session: AuthSession, signal: AbortSignal): boolean {
    const current = this.options.getSession()
    return (
      !signal.aborted &&
      current?.userId === session.userId &&
      current.accessToken === session.accessToken
    )
  }

  private async pull(session: AuthSession, signal: AbortSignal): Promise<void> {
    const { repository, apiClient, beforeApply, onLocalStateChanged } =
      this.options
    let state = await repository.getSyncState(session.userId)
    if (!state?.bootstrapComplete || !this.isCurrent(session, signal)) return
    const generation = await repository.requireSyncGeneration(session.userId)
    this.publish({
      phase: 'syncing',
      message: null,
      errorCode: undefined,
      lastCompletedAt: state.lastPullCompletedAt ?? null,
    })

    for (let index = 0; index < (this.options.maxPages ?? 8); index++) {
      if (!this.isCurrent(session, signal)) return
      if (!this.isOnline()) {
        this.publish({ phase: 'offline' })
        return
      }
      const position = state
      let page: PullPage
      try {
        page = await request(signal, (deadline) =>
          apiClient.pullChanges(
            session.accessToken,
            {
              after_sequence: position.cursor,
              limit: this.options.pageLimit ?? 50,
              ...(position.pinnedSnapshotSequence !== null && {
                snapshot_sequence: position.pinnedSnapshotSequence,
              }),
            },
            deadline,
            generation,
          ),
        )
      } catch (error) {
        if (!(error instanceof SyncCursorExpiredError)) throw error
        const snapshot = await request(signal, (deadline) =>
          apiClient.bootstrap(session.accessToken, deadline),
        )
        if (snapshot.snapshot_sequence < error.minimumValidCursor)
          throw new InvalidApiResponseError()
        await beforeApply?.()
        if (!this.isCurrent(session, signal)) return
        await repository.applyBootstrap(session.userId, snapshot, position)
        const committed = await repository.getSyncState(session.userId)
        if (!this.isCurrent(session, signal)) return
        await onLocalStateChanged?.(session)
        if (this.isCurrent(session, signal))
          this.publish({
            phase: 'idle',
            hasMore: false,
            lastCompletedAt: committed?.lastPullCompletedAt ?? null,
          })
        return
      }
      const projections = await this.hydrate(
        session,
        signal,
        page.changes,
        generation,
      )
      if (!this.isCurrent(session, signal)) return
      if (projections.length > 0) await beforeApply?.()
      if (!this.isCurrent(session, signal)) return
      state = await repository.applyPullPage(position, page, projections)
      if (!this.isCurrent(session, signal)) return
      if (projections.length > 0 || !page.has_more)
        await onLocalStateChanged?.(session)
      if (!this.isCurrent(session, signal)) return
      this.publish({
        hasMore: page.has_more,
        lastCompletedAt: state.lastPullCompletedAt ?? null,
      })
      if (!page.has_more) break
    }
    if (this.isCurrent(session, signal)) this.publish({ phase: 'idle' })
  }

  private async hydrate(
    session: AuthSession,
    signal: AbortSignal,
    changes: NoteChange[],
    generation: string,
  ): Promise<RemoteNoteProjection[]> {
    const latest = new Map<string, NoteChange>()
    for (const change of changes) latest.set(change.note_id, change)
    const entries = [...latest.values()]
    const projections: RemoteNoteProjection[] = []
    for (
      let index = 0;
      index < entries.length;
      index += HYDRATION_CONCURRENCY
    ) {
      if (!this.isCurrent(session, signal)) return projections
      // Drain all started requests before releasing the workspace lock on
      // failure, so a retry cannot overlap the abandoned hydration group.
      const group = await Promise.allSettled(
        entries
          .slice(index, index + HYDRATION_CONCURRENCY)
          .map(async (change) => {
            if (change.change_type === 'deleted')
              return {
                noteId: change.note_id,
                note: null,
                tombstoneVersion: change.note_version,
              }
            const note = await request(signal, (deadline) =>
              this.options.apiClient.getNote(
                session.accessToken,
                change.note_id,
                deadline,
                generation,
              ),
            )
            if (
              note &&
              (note.id !== change.note_id || note.version < change.note_version)
            ) {
              throw new InvalidApiResponseError()
            }
            return { noteId: change.note_id, note }
          }),
      )
      // A definitive auth failure takes precedence over unrelated GET errors.
      for (const result of group) {
        if (
          result.status === 'rejected' &&
          result.reason instanceof SessionInvalidError
        ) {
          throw result.reason
        }
      }
      for (const result of group) {
        if (result.status === 'rejected') throw result.reason
        projections.push(result.value)
      }
    }
    return projections
  }
}
