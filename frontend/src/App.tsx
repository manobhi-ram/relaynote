import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { RelayNoteApiClient } from './api'
import {
  ApiError,
  BootstrapTooLargeError,
  SessionInvalidError,
} from './api/errors'
import {
  AuthProvider,
  AuthSessionManager,
  useAuth,
  type AuthSession,
} from './auth'
import {
  AppShell,
  AuthScreen,
  NoteEditor,
  NotesSidebar,
  type AuthMode,
  type EditableNote,
  type NoteDisplayStatus,
  type NoteListItem,
  type SaveStatus,
} from './components'
import type {
  ConflictRecord,
  ConflictTextSource,
  LocalNoteRecord,
  NoteDraft,
  PendingOperationRecord,
  ResolutionAction,
} from './domain'
import { ConflictDialog } from './components/ConflictDialog'
import { ConflictHistory } from './components/ConflictHistory'
import { createConflictExportFile } from './domain/conflictExport'
import { needsSyncRecovery } from './domain/models'
import { useOnlineStatus } from './hooks/useOnlineStatus'
import { useSerializedAutosave } from './hooks/useSerializedAutosave'
import { RelayNoteRepository } from './storage'
import {
  PushSyncController,
  type PushSyncState,
} from './sync/PushSyncController'
import {
  PullSyncController,
  type PullSyncState,
} from './sync/PullSyncController'
import { withWorkspaceLock } from './sync/workspaceLock'
import { recoveryExport } from './sync/recovery'
import {
  ConflictResolutionController,
  type ConflictReview,
} from './sync/ConflictResolutionController'

interface PendingSave extends NoteDraft {
  userId: string
  noteId: string
  updatedAt: string
  version: number | null
  followsOperationId?: string
}

type WorkspacePhase = 'idle' | 'loading' | 'ready' | 'blocked'

export interface AppProps {
  apiClient?: RelayNoteApiClient
  repository?: RelayNoteRepository
  sessionManager?: AuthSessionManager
}

const defaultRepository = new RelayNoteRepository()
const SYNC_INTERVAL_MS = 30_000

function messageFor(error: unknown): string {
  if (error instanceof BootstrapTooLargeError) {
    return 'This workspace is larger than the safe bootstrap limit. RelayNote cannot initialize it in this browser yet.'
  }
  if (error instanceof ApiError) return error.message
  if (error instanceof Error && error.message) return error.message
  return 'Something went wrong. Your existing local notes were not changed.'
}

function statusFor(
  note: LocalNoteRecord,
  operations: PendingOperationRecord[],
  conflictNoteIds: Set<string>,
  pushState: PushSyncState,
): NoteDisplayStatus {
  if (conflictNoteIds.has(note.noteId)) return 'conflict'
  const noteOperations = operations.filter(
    (operation) => operation.noteId === note.noteId,
  )
  if (
    noteOperations.length > 0 &&
    pushState.batchNoteIds?.includes(note.noteId)
  ) {
    if (pushState.phase === 'syncing' || pushState.phase === 'retrying')
      return 'syncing'
    if (pushState.phase === 'error') return 'failed'
  }
  if (noteOperations.some((operation) => operation.status === 'submitted')) {
    if (pushState.phase === 'syncing' || pushState.phase === 'retrying') {
      return 'syncing'
    }
    if (pushState.phase === 'error') return 'failed'
    return 'pending'
  }
  if (noteOperations.length > 0) {
    return note.acknowledgedVersion === null ? 'local-only' : 'pending'
  }
  return note.acknowledgedVersion === null ? 'local-only' : 'synchronized'
}

function toEditableNote(
  note: LocalNoteRecord | null,
  recoveryRequired: boolean,
): EditableNote | null {
  if (!note) return null
  return {
    id: note.noteId,
    title: note.localState.title,
    content: note.localState.content,
    updatedAt: note.localState.updatedAt,
    serverVersion: recoveryRequired ? null : note.acknowledgedVersion,
    serverAbsent: !recoveryRequired && note.serverAbsent === true,
  }
}

function Workspace({
  apiClient,
  repository,
}: {
  apiClient: RelayNoteApiClient
  repository: RelayNoteRepository
}) {
  const { session, getSession, login, register, logout } = useAuth()
  const online = useOnlineStatus()
  const [phase, setPhase] = useState<WorkspacePhase>('idle')
  const [loadedUserId, setLoadedUserId] = useState<string | null>(null)
  const [notes, setNotes] = useState<LocalNoteRecord[]>([])
  const [operations, setOperations] = useState<PendingOperationRecord[]>([])
  const [conflictNoteIds, setConflictNoteIds] = useState<Set<string>>(new Set())
  const [conflictRecords, setConflictRecords] = useState<ConflictRecord[]>([])
  const [historyOwnerId, setHistoryOwnerId] = useState<string | null>(null)
  const [reviewTarget, setReviewTarget] = useState<{
    userId: string
    noteId: string
  } | null>(null)
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [authBusy, setAuthBusy] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)
  const [workspaceError, setWorkspaceError] = useState<string | null>(null)
  const [saveRevision, setSaveRevision] = useState(0)
  const [pullState, setPullState] = useState<PullSyncState>({
    phase: 'idle',
    hasMore: false,
    message: null,
    lastCompletedAt: null,
  })
  const [savedPullTime, setSavedPullTime] = useState<string | null>(null)
  const [pushState, setPushState] = useState<PushSyncState>({
    phase: 'idle',
    userId: null,
    pendingCount: 0,
    retryAttempt: 0,
    message: null,
    errorCode: null,
    recoverable: false,
    lastCompletedAt: null,
  })
  const initializationRef = useRef(0)
  const refreshRef = useRef(0)
  const [recoveryOwner, setRecoveryOwner] = useState<string | null>(null)
  const [recoveryMessage, setRecoveryMessage] = useState<string | null>(null)
  const editorDraftRef = useRef<PendingSave | null>(null)
  const pushControllerRef = useRef<PushSyncController | null>(null)
  const pullControllerRef = useRef<PullSyncController | null>(null)
  const resolutionRef = useRef<ConflictResolutionController | null>(null)
  const initializationAbortRef = useRef<AbortController | null>(null)
  const initializedSessionRef = useRef<string | null>(null)

  const refreshWorkspace = useCallback(
    async (activeSession: AuthSession) => {
      const refresh = ++refreshRef.current
      const [allNotes, storedOperations, conflicts, syncState] =
        await Promise.all([
          repository.listNotes(activeSession.userId, true),
          repository.listOperations(activeSession.userId),
          repository.listConflicts(activeSession.userId),
          repository.getSyncState(activeSession.userId),
        ])
      if (refresh !== refreshRef.current || getSession() !== activeSession)
        return
      const draft = editorDraftRef.current
      const conflictIds = new Set(
        conflicts
          .filter((conflict) => conflict.resolvedAt === null)
          .map((conflict) => conflict.noteId),
      )
      const storedNotes = allNotes.filter(
        (note) =>
          !note.localState.deleted ||
          conflictIds.has(note.noteId) ||
          (draft?.userId === activeSession.userId &&
            note.noteId === draft.noteId),
      )
      setNotes(
        draft?.userId === activeSession.userId
          ? storedNotes.map((note) =>
              note.noteId === draft.noteId
                ? {
                    ...note,
                    localState: {
                      title: draft.title,
                      content: draft.content,
                      updatedAt: draft.updatedAt,
                      deleted: false,
                    },
                  }
                : note,
            )
          : storedNotes,
      )
      setOperations(storedOperations)
      setConflictNoteIds(conflictIds)
      setConflictRecords(conflicts)
      setSavedPullTime(syncState?.lastPullCompletedAt ?? null)
      setRecoveryOwner(
        needsSyncRecovery(syncState) ? activeSession.userId : null,
      )
      setLoadedUserId(activeSession.userId)
      setSelectedNoteId((current) =>
        current && storedNotes.some((note) => note.noteId === current)
          ? current
          : (storedNotes[0]?.noteId ?? null),
      )
    },
    [getSession, repository],
  )

  const save = useCallback(
    async (pending: PendingSave) => {
      const { note, operation, conflicted } = await repository.updateNote(
        pending.userId,
        pending.noteId,
        {
          title: pending.title,
          content: pending.content,
        },
        {
          version: pending.version,
          followsOperationId: pending.followsOperationId,
        },
      )
      const current = getSession()
      if (current?.userId !== pending.userId) return
      if (editorDraftRef.current === pending) {
        editorDraftRef.current = null
        setNotes((notes) =>
          notes.map((existing) =>
            existing.noteId === note.noteId
              ? { ...existing, localState: note.localState }
              : existing,
          ),
        )
      }
      setOperations((queued) => [
        ...queued.filter(
          (existing) => existing.operationId !== operation.operationId,
        ),
        operation,
      ])
      if (conflicted) setConflictNoteIds((ids) => new Set(ids).add(note.noteId))
      setSaveRevision((revision) => revision + 1)
    },
    [getSession, repository],
  )
  const autosave = useSerializedAutosave(save)
  const flushAutosave = autosave.flush

  useEffect(() => {
    const active = () => (getSession() === session ? session : null)
    const onSessionInvalid = () => {
      if (getSession() === session) logout()
    }
    const controller = new PushSyncController({
      repository,
      apiClient,
      getSession: active,
      beforeSync: flushAutosave,
      onSessionInvalid,
      onLocalStateChanged: refreshWorkspace,
    })
    const pull = new PullSyncController({
      repository,
      apiClient,
      getSession: active,
      onSessionInvalid,
      beforeApply: flushAutosave,
      onLocalStateChanged: refreshWorkspace,
    })
    const resolution = new ConflictResolutionController({
      repository,
      apiClient,
      getSession: active,
      onSessionInvalid,
      beforeReview: flushAutosave,
    })
    pushControllerRef.current = controller
    pullControllerRef.current = pull
    resolutionRef.current = resolution
    const unsubscribe = controller.subscribe(setPushState)
    const unsubscribePull = pull.subscribe(setPullState)
    return () => {
      unsubscribe()
      controller.stop()
      unsubscribePull()
      pull.stop()
      resolution.stop()
      pushControllerRef.current = null
      pullControllerRef.current = null
      resolutionRef.current = null
    }
  }, [
    apiClient,
    flushAutosave,
    getSession,
    logout,
    refreshWorkspace,
    repository,
    session,
  ])

  const requestPush = useCallback(() => {
    const expected = getSession()
    if (expected && recoveryOwner === expected.userId) return
    const pull = pullControllerRef.current
    void pushControllerRef.current
      ?.syncNow()
      .then(() => {
        if (getSession() === expected && pull === pullControllerRef.current) {
          return pull?.syncNow()
        }
      })
      .catch(() => {
        if (getSession() === expected) {
          setWorkspaceError('Could not read the local synchronization queue.')
        }
      })
  }, [getSession, recoveryOwner])

  const downloadRecovery = useCallback(
    async (checkReceipts: boolean) => {
      const active = getSession()
      if (!active || recoveryOwner !== active.userId) return
      const current = () => getSession() === active
      setRecoveryMessage(null)
      try {
        await flushAutosave()
        const evidence = await repository.readSyncRecovery(active.userId)
        const file = await recoveryExport(
          evidence,
          active,
          current,
          checkReceipts ? apiClient : undefined,
        )
        if (!current()) return
        const url = URL.createObjectURL(
          new Blob([JSON.stringify(file, null, 2)], {
            type: 'application/json',
          }),
        )
        const link = document.createElement('a')
        link.href = url
        link.download = 'relaynote-sync-recovery.json'
        link.click()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        setRecoveryMessage('Recovery evidence downloaded.')
      } catch {
        if (current())
          setRecoveryMessage(
            'Could not complete the export. Your local records are unchanged. Try downloading without checking receipts.',
          )
      }
    },
    [apiClient, flushAutosave, getSession, recoveryOwner, repository],
  )

  const reviewConflict = useCallback(async (noteId: string) => {
    const controller = resolutionRef.current
    if (!controller) throw new Error('No active workspace.')
    return controller.review(noteId)
  }, [])

  const resolveConflict = useCallback(
    async (reviewed: ConflictReview, action: ResolutionAction) => {
      const expected = getSession()
      const controller = resolutionRef.current
      if (!expected || !controller) throw new Error('No active workspace.')
      const result = await controller.resolve(reviewed, action)
      if (getSession() !== expected) return result
      await refreshWorkspace(expected)
      if (result.state === 'queued' && getSession() === expected) requestPush()
      return result
    },
    [getSession, refreshWorkspace, requestPush],
  )

  const closeConflict = useCallback(() => setReviewTarget(null), [])
  const closeHistory = useCallback(() => setHistoryOwnerId(null), [])

  const historySession = useCallback(() => {
    const active = getSession()
    if (!active || active.userId !== historyOwnerId)
      throw new Error('Reopen history from your active workspace.')
    return active
  }, [getSession, historyOwnerId])

  const loadHistory = useCallback(async () => {
    const active = historySession()
    const entries = await repository.listConflictHistory(active.userId)
    if (getSession() !== active) throw new Error('The active account changed.')
    return entries
  }, [getSession, historySession, repository])

  const openHistory = useCallback(async () => {
    const active = getSession()
    if (!active) return
    try {
      await flushAutosave()
      if (getSession() === active) setHistoryOwnerId(active.userId)
    } catch (error) {
      if (getSession() === active) setWorkspaceError(messageFor(error))
    }
  }, [flushAutosave, getSession])

  const restoreFromHistory = useCallback(
    async (id: string, source: ConflictTextSource) => {
      const active = historySession()
      const result = await repository.restoreConflictText(
        active.userId,
        id,
        source,
      )
      if (getSession() !== active) return
      if (result.created) requestPush()
      await refreshWorkspace(active)
      if (getSession() !== active) return
      setSelectedNoteId(result.noteId)
      closeHistory()
    },
    [
      closeHistory,
      getSession,
      historySession,
      refreshWorkspace,
      repository,
      requestPush,
    ],
  )

  const copyFromHistory = useCallback(
    async (body: string) => {
      historySession()
      try {
        await navigator.clipboard.writeText(body)
      } catch {
        throw new Error(
          'Clipboard access is unavailable. Select the preserved text and copy it manually.',
        )
      }
    },
    [historySession],
  )

  const exportFromHistory = useCallback(
    async (ids: string[]) => {
      const active = historySession()
      const entries = await repository.listConflictHistory(active.userId)
      const selection = new Set(ids)
      const selected = entries.filter(({ record }) =>
        selection.has(record.conflictId),
      )
      if (getSession() !== active)
        throw new Error('The active account changed.')
      if (selected.length !== selection.size)
        throw new Error(
          'An export selection changed. Refresh history and try again.',
        )
      return createConflictExportFile(active.userId, selected)
    },
    [getSession, historySession, repository],
  )

  const removeFromHistory = useCallback(
    async (id: string) => {
      const active = historySession()
      await repository.removeConflictEvidence(active.userId, [id])
      if (getSession() === active) await refreshWorkspace(active)
    },
    [getSession, historySession, refreshWorkspace, repository],
  )

  const initialize = useCallback(
    async (activeSession: AuthSession, forceBootstrap = false) => {
      const generation = ++initializationRef.current
      initializationAbortRef.current?.abort()
      const abort = new AbortController()
      initializationAbortRef.current = abort
      setPhase('loading')
      setWorkspaceError(null)
      setLoadedUserId(null)
      setSavedPullTime(null)
      setRecoveryOwner(null)
      setRecoveryMessage(null)
      setNotes([])
      setOperations([])
      setConflictNoteIds(new Set())
      setConflictRecords([])
      setHistoryOwnerId(null)
      setReviewTarget(null)
      setSelectedNoteId(null)
      try {
        const syncState = await repository.getSyncState(activeSession.userId)
        const initialized = syncState?.bootstrapComplete === true
        await repository.initializeWorkspace(
          activeSession.userId,
          activeSession.email,
        )

        if (!initialized || forceBootstrap) {
          if (!online) {
            if (!initialized) {
              throw new Error(
                'Connect once to initialize this account before creating notes offline.',
              )
            }
          } else {
            await withWorkspaceLock(
              `${repository.dbName}:${activeSession.userId}`,
              abort.signal,
              async () => {
                const current = await repository.getSyncState(
                  activeSession.userId,
                )
                if (!forceBootstrap && current?.bootstrapComplete) return
                if (getSession() !== activeSession || abort.signal.aborted)
                  return
                const snapshot = await apiClient.bootstrap(
                  activeSession.accessToken,
                  abort.signal,
                )
                if (getSession() !== activeSession || abort.signal.aborted)
                  return
                await repository.applyBootstrap(activeSession.userId, snapshot)
              },
            )
          }
        }
        if (
          generation !== initializationRef.current ||
          getSession() !== activeSession
        )
          return
        await refreshWorkspace(activeSession)
        if (generation === initializationRef.current) setPhase('ready')
      } catch (error) {
        if (
          generation !== initializationRef.current ||
          getSession() !== activeSession
        )
          return
        if (error instanceof SessionInvalidError) {
          logout()
          return
        }

        const existing = await repository
          .getSyncState(activeSession.userId)
          .catch(() => undefined)
        if (
          generation !== initializationRef.current ||
          getSession() !== activeSession
        )
          return
        if (existing?.bootstrapComplete) {
          await refreshWorkspace(activeSession)
          setPhase('ready')
        } else {
          setPhase('blocked')
        }
        setWorkspaceError(messageFor(error))
      }
    },
    [apiClient, getSession, logout, online, refreshWorkspace, repository],
  )

  useEffect(() => {
    if (!session) {
      initializationAbortRef.current?.abort()
      initializedSessionRef.current = null
      initializationRef.current += 1
      return
    }
    if (initializedSessionRef.current === session.userId) return
    initializedSessionRef.current = session.userId
    void initialize(session)
  }, [initialize, session])

  useEffect(
    () => () => {
      initializationAbortRef.current?.abort()
      initializedSessionRef.current = null
    },
    [],
  )

  const activeSession =
    session && loadedUserId === session.userId ? session : null
  const selectedNote =
    notes.find((candidate) => candidate.noteId === selectedNoteId) ?? null

  const createNote = useCallback(async () => {
    if (!activeSession || phase !== 'ready') return
    try {
      await autosave.flush()
      if (getSession() !== activeSession) return
      editorDraftRef.current = null
      autosave.discard()
      const created = await repository.createNote(activeSession.userId, {
        title: 'Untitled note',
        content: '',
      })
      await refreshWorkspace(activeSession)
      if (getSession() !== activeSession) return
      setSelectedNoteId(created.note.noteId)
      setHistoryOwnerId(null)
      requestPush()
    } catch (error) {
      setWorkspaceError(messageFor(error))
    }
  }, [
    activeSession,
    autosave,
    getSession,
    phase,
    refreshWorkspace,
    repository,
    requestPush,
  ])

  const editNote = useCallback(
    (draft: NoteDraft) => {
      if (!activeSession || !selectedNote) return
      const timestamp = new Date().toISOString()
      setNotes((current) =>
        current.map((note) =>
          note.noteId === selectedNote.noteId
            ? {
                ...note,
                localState: {
                  ...note.localState,
                  ...draft,
                  updatedAt: timestamp,
                },
              }
            : note,
        ),
      )
      const pending = {
        userId: activeSession.userId,
        noteId: selectedNote.noteId,
        updatedAt: timestamp,
        version: selectedNote.acknowledgedVersion,
        followsOperationId: operations.find(
          (operation) => operation.noteId === selectedNote.noteId,
        )?.operationId,
        ...(editorDraftRef.current?.noteId === selectedNote.noteId &&
          editorDraftRef.current.userId === activeSession.userId && {
            version: editorDraftRef.current.version,
            followsOperationId: editorDraftRef.current.followsOperationId,
          }),
        ...draft,
      }
      editorDraftRef.current = pending
      autosave.schedule(pending)
    },
    [activeSession, autosave, operations, selectedNote],
  )

  const selectNote = useCallback(
    async (noteId: string) => {
      try {
        await autosave.flush()
        if (getSession() !== activeSession) return
        editorDraftRef.current = null
        autosave.discard()
        setSelectedNoteId(noteId)
        setHistoryOwnerId(null)
      } catch (error) {
        setWorkspaceError(messageFor(error))
      }
    },
    [activeSession, autosave, getSession],
  )

  const deleteNote = useCallback(
    async (noteId: string) => {
      if (!activeSession) return
      try {
        await autosave.flush()
        if (getSession() !== activeSession) return
        editorDraftRef.current = null
        autosave.discard()
        await repository.deleteNote(activeSession.userId, noteId)
        await refreshWorkspace(activeSession)
        requestPush()
      } catch (error) {
        setWorkspaceError(messageFor(error))
      }
    },
    [
      activeSession,
      autosave,
      getSession,
      refreshWorkspace,
      repository,
      requestPush,
    ],
  )

  const signOut = useCallback(async () => {
    try {
      await autosave.flush()
      editorDraftRef.current = null
      pushControllerRef.current?.stop()
      pullControllerRef.current?.stop()
      resolutionRef.current?.stop()
      logout()
    } catch (error) {
      setWorkspaceError(messageFor(error))
    }
  }, [autosave, logout])

  useEffect(() => {
    if (!activeSession || phase !== 'ready') return
    requestPush()
  }, [activeSession, online, phase, requestPush, saveRevision])

  useEffect(() => {
    if (!activeSession || !online || phase !== 'ready') return
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') requestPush()
    }, SYNC_INTERVAL_MS)
    return () => window.clearInterval(interval)
  }, [activeSession, online, phase, requestPush])

  useEffect(() => {
    const keyboardShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n') {
        event.preventDefault()
        void createNote()
      }
    }
    window.addEventListener('keydown', keyboardShortcut)
    return () => window.removeEventListener('keydown', keyboardShortcut)
  }, [createNote])

  const submitAuth = async (
    mode: AuthMode,
    credentials: { email: string; password: string },
  ) => {
    setAuthBusy(true)
    setAuthError(null)
    try {
      if (mode === 'register') await register(credentials)
      else await login(credentials)
    } catch (error) {
      setAuthError(messageFor(error))
    } finally {
      setAuthBusy(false)
    }
  }

  if (!session) {
    return (
      <AuthScreen
        busy={authBusy}
        error={authError}
        online={online}
        onSubmit={submitAuth}
      />
    )
  }

  if (phase === 'blocked') {
    return (
      <main className="workspace-loading">
        <h1>Workspace unavailable</h1>
        <p role="alert">{workspaceError}</p>
        <div className="loading-actions">
          <button
            className="primary-button"
            disabled={!online}
            onClick={() => void initialize(session, true)}
            type="button"
          >
            Try initialization again
          </button>
          <button className="text-button" onClick={logout} type="button">
            Sign out
          </button>
        </div>
      </main>
    )
  }

  if (!activeSession || phase === 'loading' || phase === 'idle') {
    return (
      <main className="workspace-loading" aria-busy="true">
        <div className="loading-spinner" aria-hidden="true" />
        <h1>Opening your local workspace…</h1>
        <p>RelayNote is checking this account’s durable notes.</p>
      </main>
    )
  }

  const recoveryRequired = recoveryOwner === activeSession.userId
  const matchingNotes = notes.filter((note) => {
    const query = searchQuery.trim().toLocaleLowerCase()
    return (
      !query ||
      note.localState.title.toLocaleLowerCase().includes(query) ||
      note.localState.content.toLocaleLowerCase().includes(query)
    )
  })
  const listItems: NoteListItem[] = matchingNotes.map((note) => {
    let status = statusFor(note, operations, conflictNoteIds, pushState)
    if (note.noteId === selectedNoteId && status !== 'conflict') {
      if (autosave.phase === 'pending' || autosave.phase === 'saving') {
        status = 'pending'
      } else if (autosave.phase === 'error') {
        status = 'failed'
      }
    }
    return {
      id: note.noteId,
      title: note.localState.title,
      content: note.localState.content,
      updatedAt: note.localState.updatedAt,
      status: recoveryRequired ? 'recovery-required' : status,
    }
  })
  const selectedDisplayStatus = selectedNote
    ? statusFor(selectedNote, operations, conflictNoteIds, pushState)
    : 'synchronized'
  const saveStatus: SaveStatus =
    autosave.phase === 'pending' || autosave.phase === 'saving'
      ? 'saving'
      : autosave.phase === 'error'
        ? 'error'
        : autosave.phase === 'saved' &&
            (selectedDisplayStatus === 'local-only' ||
              selectedDisplayStatus === 'pending')
          ? 'saved'
          : recoveryRequired
            ? 'recovery-required'
            : selectedDisplayStatus

  const pendingCount = Math.max(operations.length, pushState.pendingCount)
  const syncLabel =
    pushState.phase === 'syncing'
      ? `Syncing ${pushState.pendingCount || ''}`.trim()
      : pushState.phase === 'retrying'
        ? 'Retrying sync…'
        : pushState.phase === 'offline'
          ? pendingCount > 0
            ? `${pendingCount} pending`
            : 'Push paused'
          : pushState.phase === 'conflict'
            ? 'Conflict'
            : pushState.phase === 'error'
              ? 'Sync failed'
              : pendingCount > 0
                ? `${pendingCount} pending`
                : 'Up to date'
  const pulling = online && pullState.phase === 'syncing'
  const syncBusy =
    pulling || pushState.phase === 'syncing' || pushState.phase === 'retrying'

  return (
    <AppShell
      banner={
        recoveryRequired ? (
          <div>
            <p role="alert">
              Synchronization needs recovery. Your local notes, pending
              operations and conflicts are preserved. Previously acknowledged
              edits may be missing from the server. Recovery files can contain
              private note text.
            </p>
            <button
              type="button"
              className="text-button"
              onClick={() => void downloadRecovery(false)}
            >
              Download recovery evidence
            </button>
            {online && (
              <button
                type="button"
                className="text-button"
                onClick={() => void downloadRecovery(true)}
              >
                Verify receipts and download
              </button>
            )}
            {recoveryMessage && <p role="status">{recoveryMessage}</p>}
          </div>
        ) : workspaceError ? (
          <span role="alert">
            {workspaceError} Your local workspace is still available.
          </span>
        ) : !online ? (
          <span>
            Offline mode: edits are being kept on this device for a later sync.
          </span>
        ) : pullState.message && pullState.phase === 'error' ? (
          <span role="alert">{pullState.message}</span>
        ) : pushState.message && pushState.phase !== 'idle' ? (
          <span role={pushState.phase === 'error' ? 'alert' : 'status'}>
            {pushState.message}
          </span>
        ) : undefined
      }
      online={online}
      onRetrySync={
        online &&
        !recoveryRequired &&
        pushState.phase === 'error' &&
        pushState.recoverable
          ? requestPush
          : undefined
      }
      onSyncNow={
        online && !syncBusy && !recoveryRequired ? requestPush : undefined
      }
      onConflictHistory={
        historyOwnerId === activeSession.userId
          ? undefined
          : () => void openHistory()
      }
      conflictCount={conflictNoteIds.size}
      lastSyncAt={
        recoveryRequired ? null : (pullState.lastCompletedAt ?? savedPullTime)
      }
      sidebar={
        <NotesSidebar
          accountEmail={activeSession.email}
          notes={listItems}
          onCreate={() => void createNote()}
          onLogout={() => void signOut()}
          onSearchChange={setSearchQuery}
          onSelect={(noteId) => void selectNote(noteId)}
          searchQuery={searchQuery}
          selectedNoteId={selectedNoteId}
        />
      }
      syncLabel={
        recoveryRequired
          ? 'Recovery required'
          : pulling
            ? 'Downloading changes…'
            : pullState.phase === 'error' && online
              ? 'Download failed'
              : pullState.hasMore && online
                ? 'More changes pending'
                : syncLabel
      }
      syncPhase={
        recoveryRequired
          ? 'error'
          : pulling
            ? 'syncing'
            : pullState.phase === 'error' && online
              ? 'error'
              : pushState.phase
      }
    >
      {historyOwnerId === activeSession.userId ? (
        <ConflictHistory
          key={activeSession.userId}
          revision={conflictRecords}
          load={loadHistory}
          onClose={closeHistory}
          onRestore={restoreFromHistory}
          onCopy={copyFromHistory}
          onExport={exportFromHistory}
          onRemove={removeFromHistory}
        />
      ) : (
        <NoteEditor
          disabled={selectedNote?.localState.deleted}
          error={autosave.error}
          note={toEditableNote(selectedNote, recoveryRequired)}
          onChange={editNote}
          onCreate={() => void createNote()}
          onDelete={(noteId) => void deleteNote(noteId)}
          onResolveConflict={
            !recoveryRequired &&
            selectedNote &&
            conflictNoteIds.has(selectedNote.noteId)
              ? () =>
                  setReviewTarget({
                    userId: activeSession.userId,
                    noteId: selectedNote.noteId,
                  })
              : undefined
          }
          onRetrySave={
            autosave.phase === 'error'
              ? () => void autosave.retry().catch(() => undefined)
              : undefined
          }
          saveStatus={saveStatus}
        />
      )}
      {reviewTarget?.userId === activeSession.userId && (
        <ConflictDialog
          key={reviewTarget.noteId}
          noteId={reviewTarget.noteId}
          records={conflictRecords}
          online={online}
          review={reviewConflict}
          resolve={resolveConflict}
          onClose={closeConflict}
          onSync={requestPush}
        />
      )}
    </AppShell>
  )
}

export function App({ apiClient, repository, sessionManager }: AppProps) {
  const client = useMemo(
    () => apiClient ?? new RelayNoteApiClient(),
    [apiClient],
  )
  const localRepository = repository ?? defaultRepository

  return (
    <AuthProvider apiClient={client} sessionManager={sessionManager}>
      <Workspace apiClient={client} repository={localRepository} />
    </AuthProvider>
  )
}
