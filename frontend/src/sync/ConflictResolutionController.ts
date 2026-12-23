import {
  SessionInvalidError,
  SyncRecoveryRequiredError,
  type RelayNoteApiClient,
} from '../api'
import type { AuthSession } from '../auth'
import type { ConflictComparison, ResolutionAction } from '../domain'
import { ConflictResolutionError, type RelayNoteRepository } from '../storage'
import { withWorkspaceLock } from './workspaceLock'

interface ResolutionOptions {
  repository: RelayNoteRepository
  apiClient: Pick<RelayNoteApiClient, 'getNote'>
  getSession: () => AuthSession | null
  beforeReview: () => Promise<void>
  onSessionInvalid: () => void
}

export interface ConflictReview extends ConflictComparison {
  refreshFailed?: boolean
}

export type ResolutionResult =
  | { state: 'changed'; review: ConflictReview }
  | { state: 'queued' | 'completed' }

export class ConflictResolutionController {
  private readonly lifetime = new AbortController()

  constructor(private readonly options: ResolutionOptions) {}

  stop(): void {
    this.lifetime.abort()
  }

  async review(noteId: string): Promise<ConflictReview> {
    const session = this.session()
    const { beforeReview, repository } = this.options
    await beforeReview()
    this.assertSession(session)
    const local = await repository.readConflictComparison(
      session.userId,
      noteId,
    )
    this.assertSession(session)
    if (!navigator.onLine) return { ...local, refreshFailed: true }
    try {
      const server = await this.currentNote(session, noteId)
      this.assertSession(session)
      return { ...local, server }
    } catch (error) {
      this.assertSession(session)
      if (error instanceof SessionInvalidError) {
        this.options.onSessionInvalid()
        throw error
      }
      return { ...local, refreshFailed: true }
    }
  }

  async resolve(
    reviewed: ConflictReview,
    action: ResolutionAction,
  ): Promise<ResolutionResult> {
    const session = this.session()
    const { repository, beforeReview } = this.options
    if (reviewed.conflict.userId !== session.userId) {
      throw new ConflictResolutionError(
        'This conflict belongs to another workspace.',
      )
    }
    return withWorkspaceLock(
      `${repository.dbName}:${session.userId}`,
      this.lifetime.signal,
      async () => {
        this.assertSession(session)
        try {
          const noteId = reviewed.conflict.noteId
          const server = await this.currentNote(session, noteId)
          this.assertSession(session)
          await beforeReview()
          this.assertSession(session)
          if (
            reviewed.server === undefined ||
            reviewed.server?.version !== server?.version
          ) {
            const local = await repository.readConflictComparison(
              session.userId,
              noteId,
            )
            this.assertSession(session)
            return { state: 'changed', review: { ...local, server } }
          }
          const { operation } = await repository.beginConflictResolution(
            session.userId,
            reviewed,
            server,
            action,
          )
          return { state: operation ? 'queued' : 'completed' }
        } catch (error) {
          if (error instanceof SessionInvalidError && this.current(session))
            this.options.onSessionInvalid()
          throw error
        }
      },
    )
  }

  private async currentNote(session: AuthSession, noteId: string) {
    const { repository, apiClient } = this.options
    const generation = await repository.requireSyncGeneration(session.userId)
    this.assertSession(session)
    try {
      return await apiClient.getNote(
        session.accessToken,
        noteId,
        this.deadline(),
        generation,
      )
    } catch (error) {
      if (error instanceof SyncRecoveryRequiredError && this.current(session)) {
        await repository.requireSyncRecovery(
          session.userId,
          generation,
          error.serverGeneration,
        )
      }
      throw error
    }
  }

  private session(): AuthSession {
    const session = this.options.getSession()
    if (!session)
      throw new ConflictResolutionError('Sign in to review this conflict.')
    this.assertSession(session)
    return session
  }

  private current(session: AuthSession): boolean {
    return (
      !this.lifetime.signal.aborted && this.options.getSession() === session
    )
  }

  private assertSession(session: AuthSession): void {
    if (!this.current(session))
      throw new ConflictResolutionError('The active session changed.')
  }

  private deadline(): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(15_000)])
  }
}
