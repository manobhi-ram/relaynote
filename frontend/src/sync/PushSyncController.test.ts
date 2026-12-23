import 'fake-indexeddb/auto'
import { TEST_SYNC_GENERATION } from '../test/syncGeneration'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { PushRequest, PushResponse } from '../api/contracts'
import {
  ApiError,
  ApiTimeoutError,
  ApiUnavailableError,
  OperationIdReusedError,
  SessionInvalidError,
} from '../api/errors'
import type { AuthSession } from '../auth'
import type { ServerNote } from '../domain'
import { RelayNoteRepository } from '../storage'
import {
  PushSyncController,
  type PushApi,
  type PushSyncControllerOptions,
} from './PushSyncController'

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'

let databaseCounter = 0
const repositories: RelayNoteRepository[] = []

function session(userId = USER_A, token = `token-${userId}`): AuthSession {
  return {
    userId,
    accessToken: token,
    email: `${userId.slice(0, 4)}@example.com`,
    expiresAt: Date.now() + 60_000,
  }
}

function createRepository(
  options: { dbName?: string; failPushResults?: () => void } = {},
): RelayNoteRepository {
  let tick = 0
  const repository = new RelayNoteRepository({
    dbName: options.dbName ?? `relaynote-controller-${databaseCounter++}`,
    clock: {
      now: () => new Date(Date.UTC(2026, 10, 23, 12, 0, tick++)).toISOString(),
      uuid: () => crypto.randomUUID(),
    },
    beforePushResultsCommit: options.failPushResults,
  })
  repositories.push(repository)
  return repository
}

function serverNote(id = crypto.randomUUID(), version = 1): ServerNote {
  return {
    id,
    title: 'Server title',
    content: 'Server content',
    version,
    created_at: '2026-11-20T10:00:00.000Z',
    updated_at: '2026-11-20T10:00:00.000Z',
  }
}

async function initialize(
  repository: RelayNoteRepository,
  notes: ServerNote[] = [],
  cursor = 0,
): Promise<void> {
  await repository.initializeWorkspace(USER_A, 'a@example.com')
  await repository.applyBootstrap(USER_A, {
    generation: TEST_SYNC_GENERATION,
    snapshot_sequence: cursor,
    notes,
  })
}

function appliedResults(
  request: PushRequest,
  options: {
    startVersion?: number
    replayed?: boolean
    startSequence?: number
  } = {},
): PushResponse {
  const startVersion = options.startVersion ?? 1
  const startSequence = options.startSequence ?? 1
  return {
    results: request.operations.map((operation, index) => ({
      operation_id: operation.operation_id,
      outcome: 'applied',
      note_version: startVersion + index,
      sync_sequence: startSequence + index,
      replayed: options.replayed ?? false,
    })),
  }
}

function controller(
  repository: RelayNoteRepository,
  push: PushApi['push'],
  options: Partial<PushSyncControllerOptions> & {
    currentSession?: () => AuthSession | null
  } = {},
): PushSyncController {
  const currentSession = options.currentSession ?? (() => session())
  return new PushSyncController({
    repository,
    apiClient: { push },
    getSession: currentSession,
    isOnline: () => true,
    sleep: () => Promise.resolve(),
    random: () => 0,
    requestTimeoutMilliseconds: 5_000,
    ...options,
  })
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

afterEach(async () => {
  await Promise.all(
    repositories.splice(0).map((repository) => repository.deleteDatabase()),
  )
})

describe('PushSyncController', () => {
  it('keeps an offline create durable and pushes it after connectivity returns', async () => {
    const repository = createRepository()
    await initialize(repository)
    const created = await repository.createNote(USER_A, {
      title: 'Offline note',
      content: 'durable content',
    })
    let online = false
    const push = vi.fn<PushApi['push']>((_token, request) =>
      Promise.resolve(appliedResults(request)),
    )
    const sync = controller(repository, push, { isOnline: () => online })

    await expect(sync.syncNow()).resolves.toMatchObject({ phase: 'offline' })
    expect(push).not.toHaveBeenCalled()
    expect(await repository.listOperations(USER_A)).toHaveLength(1)

    online = true
    await expect(sync.syncNow()).resolves.toMatchObject({
      phase: 'idle',
      pendingCount: 0,
    })
    expect(push).toHaveBeenCalledTimes(1)
    expect(push.mock.calls[0]?.[1]).toEqual({
      operations: [
        {
          operation_id: created.operation.operationId,
          type: 'create',
          note_id: created.note.noteId,
          title: 'Offline note',
          content: 'durable content',
        },
      ],
    })
    expect(
      (await repository.getNote(USER_A, created.note.noteId))
        ?.acknowledgedVersion,
    ).toBe(1)
  })

  it('uses the authoritative base version for an offline update', async () => {
    const note = serverNote(crypto.randomUUID(), 7)
    const repository = createRepository()
    await initialize(repository, [note], 18)
    await repository.updateNote(USER_A, note.id, {
      title: 'Offline edit',
      content: 'edited locally',
    })
    const push = vi.fn<PushApi['push']>((_token, request) =>
      Promise.resolve(
        appliedResults(request, { startVersion: 8, startSequence: 19 }),
      ),
    )

    await controller(repository, push).syncNow()

    expect(push.mock.calls[0]?.[1].operations[0]).toMatchObject({
      type: 'update',
      note_id: note.id,
      base_version: 7,
      title: 'Offline edit',
      content: 'edited locally',
    })
    expect(
      (await repository.getNote(USER_A, note.id))?.acknowledgedVersion,
    ).toBe(8)
    expect((await repository.getSyncState(USER_A))?.cursor).toBe(18)
  })

  it('pushes a versioned offline deletion without advancing the pull cursor', async () => {
    const note = serverNote(crypto.randomUUID(), 3)
    const repository = createRepository()
    await initialize(repository, [note], 20)
    await repository.deleteNote(USER_A, note.id)
    const push = vi.fn<PushApi['push']>((_token, request) =>
      Promise.resolve(
        appliedResults(request, { startVersion: 4, startSequence: 21 }),
      ),
    )

    await controller(repository, push).syncNow()

    expect(push.mock.calls[0]?.[1].operations[0]).toMatchObject({
      type: 'delete',
      note_id: note.id,
      base_version: 3,
    })
    expect(await repository.listNotes(USER_A)).toEqual([])
    expect(
      (await repository.getNote(USER_A, note.id))?.acknowledgedVersion,
    ).toBe(4)
    expect((await repository.getSyncState(USER_A))?.cursor).toBe(20)
  })

  it('retries a lost response with the byte-equivalent operation and UUID', async () => {
    const repository = createRepository()
    await initialize(repository)
    await repository.createNote(USER_A, { title: 'Retry', content: 'same' })
    const requests: string[] = []
    const delays: number[] = []
    let call = 0
    const push = vi.fn<PushApi['push']>((_token, request) => {
      requests.push(JSON.stringify(request))
      call += 1
      if (call === 1) return Promise.reject(new ApiUnavailableError())
      return Promise.resolve(appliedResults(request, { replayed: true }))
    })

    await controller(repository, push, {
      sleep: (milliseconds) => {
        delays.push(milliseconds)
        return Promise.resolve()
      },
      baseRetryDelayMilliseconds: 100,
    }).syncNow()

    expect(requests).toHaveLength(2)
    expect(requests[1]).toBe(requests[0])
    expect(delays).toEqual([50])
    expect((await repository.listOperations(USER_A, true))[0]).toMatchObject({
      status: 'applied',
      result: { replayed: true },
    })
  })

  it('uses bounded exponential backoff for timeout failures', async () => {
    const repository = createRepository()
    await initialize(repository)
    await repository.createNote(USER_A, { title: 'Timeout', content: '' })
    const delays: number[] = []
    let attempts = 0
    const push = vi.fn<PushApi['push']>((_token, request) => {
      attempts += 1
      if (attempts < 3) return Promise.reject(new ApiTimeoutError())
      return Promise.resolve(appliedResults(request, { replayed: true }))
    })

    const state = await controller(repository, push, {
      sleep: (milliseconds) => {
        delays.push(milliseconds)
        return Promise.resolve()
      },
      baseRetryDelayMilliseconds: 100,
      maxRetryDelayMilliseconds: 150,
      maxTransientRetries: 2,
    }).syncNow()

    expect(state.phase).toBe('idle')
    expect(delays).toEqual([50, 75])
    expect(push).toHaveBeenCalledTimes(3)
  })

  it('preserves an edit made in flight and sends it after the create succeeds', async () => {
    const repository = createRepository()
    await initialize(repository)
    const created = await repository.createNote(USER_A, {
      title: 'First',
      content: 'submitted content',
    })
    const first = deferred<PushResponse>()
    const second = deferred<PushResponse>()
    const requests: PushRequest[] = []
    const push = vi.fn<PushApi['push']>(async (_token, request) => {
      requests.push(request)
      return requests.length === 1 ? first.promise : second.promise
    })
    const syncPromise = controller(repository, push).syncNow()
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1))

    await repository.updateNote(USER_A, created.note.noteId, {
      title: 'Newer local edit',
      content: 'must survive result processing',
    })
    first.resolve(appliedResults(requests[0]!, { startVersion: 1 }))
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2))

    expect(requests[1]?.operations[0]).toMatchObject({
      type: 'update',
      note_id: created.note.noteId,
      base_version: 1,
      title: 'Newer local edit',
      content: 'must survive result processing',
    })
    expect(
      (await repository.getNote(USER_A, created.note.noteId))?.localState,
    ).toMatchObject({
      title: 'Newer local edit',
      content: 'must survive result processing',
    })
    second.resolve(appliedResults(requests[1]!, { startVersion: 2 }))
    await expect(syncPromise).resolves.toMatchObject({ phase: 'idle' })
  })

  it('splits 51 independent operations at the backend batch boundary', async () => {
    const repository = createRepository()
    await initialize(repository)
    for (let index = 0; index < 51; index += 1) {
      await repository.createNote(USER_A, {
        title: `Note ${index}`,
        content: `Content ${index}`,
      })
    }
    const sizes: number[] = []
    let sequence = 1
    const push = vi.fn<PushApi['push']>((_token, request) => {
      sizes.push(request.operations.length)
      const response = appliedResults(request, { startSequence: sequence })
      sequence += request.operations.length
      return Promise.resolve(response)
    })
    const beforeSync = vi.fn(() => Promise.resolve())

    await controller(repository, push, { beforeSync }).syncNow()

    expect(sizes).toEqual([50, 1])
    expect(beforeSync).toHaveBeenCalledTimes(3)
    expect(await repository.listOperations(USER_A)).toEqual([])
  })

  it('atomically records partial applied, conflict, and not-found outcomes', async () => {
    const repository = createRepository()
    await initialize(repository)
    const first = await repository.createNote(USER_A, {
      title: 'A',
      content: 'a',
    })
    const second = await repository.createNote(USER_A, {
      title: 'B',
      content: 'b',
    })
    const third = await repository.createNote(USER_A, {
      title: 'C',
      content: 'c',
    })
    const push = vi.fn<PushApi['push']>((_token, request) =>
      Promise.resolve({
        results: [
          {
            operation_id: request.operations[0]!.operation_id,
            outcome: 'applied',
            note_version: 1,
            sync_sequence: 1,
            replayed: false,
          },
          {
            operation_id: request.operations[1]!.operation_id,
            outcome: 'conflict',
            note_version: 4,
            sync_sequence: null,
            replayed: false,
          },
          {
            operation_id: request.operations[2]!.operation_id,
            outcome: 'not_found',
            note_version: null,
            sync_sequence: null,
            replayed: false,
          },
        ],
      }),
    )

    const state = await controller(repository, push).syncNow()

    expect(state).toMatchObject({ phase: 'conflict', pendingCount: 0 })
    const terminal = await repository.listOperations(USER_A, true)
    expect(
      terminal.find((item) => item.operationId === first.operation.operationId)
        ?.status,
    ).toBe('applied')
    expect(
      terminal.find((item) => item.operationId === second.operation.operationId)
        ?.status,
    ).toBe('conflict')
    expect(
      terminal.find((item) => item.operationId === third.operation.operationId)
        ?.status,
    ).toBe('not_found')
    expect(await repository.listConflicts(USER_A)).toHaveLength(2)
  })

  it('preserves the exact local conflict payload and observed version', async () => {
    const note = serverNote(crypto.randomUUID(), 2)
    const repository = createRepository()
    await initialize(repository, [note], 7)
    const edited = await repository.updateNote(USER_A, note.id, {
      title: 'My edit',
      content: 'keep this for manual resolution',
    })
    const push = vi.fn<PushApi['push']>(() =>
      Promise.resolve({
        results: [
          {
            operation_id: edited.operation.operationId,
            outcome: 'conflict',
            note_version: 3,
            sync_sequence: null,
            replayed: false,
          },
        ],
      }),
    )

    await controller(repository, push).syncNow()

    expect(await repository.listConflicts(USER_A)).toEqual([
      expect.objectContaining({
        operationId: edited.operation.operationId,
        localTitle: 'My edit',
        localContent: 'keep this for manual resolution',
        baseVersion: 2,
        observedVersion: 3,
        resolvedAt: null,
      }),
    ])
    expect(
      (await repository.getNote(USER_A, note.id))?.localState.content,
    ).toBe('keep this for manual resolution')
  })

  it('quarantines only a reused operation ID and recovers other results', async () => {
    const repository = createRepository()
    await initialize(repository)
    const bad = await repository.createNote(USER_A, {
      title: 'Bad ID',
      content: '',
    })
    const good = await repository.createNote(USER_A, {
      title: 'Good ID',
      content: '',
    })
    let calls = 0
    const push = vi.fn<PushApi['push']>((_token, request) => {
      calls += 1
      if (calls === 1) {
        return Promise.reject(
          new OperationIdReusedError(bad.operation.operationId),
        )
      }
      return Promise.resolve(appliedResults(request, { replayed: true }))
    })

    const state = await controller(repository, push).syncNow()

    expect(state.phase).toBe('conflict')
    expect(push).toHaveBeenCalledTimes(2)
    expect(push.mock.calls[1]?.[1].operations).toHaveLength(1)
    expect(push.mock.calls[1]?.[1].operations[0]?.operation_id).toBe(
      good.operation.operationId,
    )
    const terminal = await repository.listOperations(USER_A, true)
    expect(
      terminal.find((item) => item.operationId === bad.operation.operationId),
    ).toMatchObject({
      status: 'failed',
      failureCode: 'operation_id_reused',
    })
    expect(
      terminal.find((item) => item.operationId === good.operation.operationId)
        ?.status,
    ).toBe('applied')
  })

  it('preserves the payload of a structural rejection and does not retry it', async () => {
    const repository = createRepository()
    await initialize(repository)
    const { operation } = await repository.createNote(USER_A, {
      title: 'Local draft',
      content: 'Retain me',
    })
    const push = vi
      .fn<PushApi['push']>()
      .mockRejectedValue(new ApiError('Validation failed', { status: 422 }))
    const sync = controller(repository, push)

    expect(await sync.syncNow()).toMatchObject({
      phase: 'error',
      errorCode: 'validation_error',
      recoverable: false,
    })
    await sync.retry()

    expect(push).toHaveBeenCalledOnce()
    expect(await repository.listOperations(USER_A, true)).toEqual([
      expect.objectContaining({
        operationId: operation.operationId,
        status: 'failed',
        content: 'Retain me',
      }),
    ])
    expect(await repository.listConflicts(USER_A)).toEqual([
      expect.objectContaining({
        kind: 'validation_error',
        localContent: 'Retain me',
      }),
    ])
  })

  it('stops on authentication expiry without replacing the submitted operation', async () => {
    const repository = createRepository()
    await initialize(repository)
    const created = await repository.createNote(USER_A, {
      title: 'Private',
      content: '',
    })
    let current: AuthSession | null = session()
    const onSessionInvalid = vi.fn(() => {
      current = null
    })
    const push = vi.fn<PushApi['push']>(() =>
      Promise.reject(new SessionInvalidError(401)),
    )

    const state = await controller(repository, push, {
      currentSession: () => current,
      onSessionInvalid,
    }).syncNow()

    expect(state).toMatchObject({
      phase: 'error',
      errorCode: 'session_invalid',
      recoverable: false,
    })
    expect(onSessionInvalid).toHaveBeenCalledOnce()
    expect((await repository.listOperations(USER_A))[0]).toMatchObject({
      operationId: created.operation.operationId,
      status: 'submitted',
    })
  })

  it('does not apply an old account response after an account switch', async () => {
    const repository = createRepository()
    await initialize(repository)
    const created = await repository.createNote(USER_A, {
      title: 'A only',
      content: '',
    })
    let current: AuthSession | null = session(USER_A)
    const response = deferred<PushResponse>()
    let capturedRequest: PushRequest | undefined
    const push = vi.fn<PushApi['push']>(async (_token, request) => {
      capturedRequest = request
      return response.promise
    })
    const syncPromise = controller(repository, push, {
      currentSession: () => current,
    }).syncNow()
    await vi.waitFor(() => expect(push).toHaveBeenCalledOnce())

    current = session(USER_B)
    response.resolve(appliedResults(capturedRequest!))
    await syncPromise

    expect((await repository.listOperations(USER_A))[0]).toMatchObject({
      operationId: created.operation.operationId,
      status: 'submitted',
    })
    expect(await repository.listOperations(USER_B)).toEqual([])
  })

  it('replays when local result commit fails after server success', async () => {
    let failOnce = true
    const repository = createRepository({
      failPushResults: () => {
        if (failOnce) {
          failOnce = false
          throw new Error('injected IndexedDB commit failure')
        }
      },
    })
    await initialize(repository)
    const created = await repository.createNote(USER_A, {
      title: 'Atomic',
      content: '',
    })
    const requests: string[] = []
    let call = 0
    const push = vi.fn<PushApi['push']>((_token, request) => {
      requests.push(JSON.stringify(request))
      call += 1
      return Promise.resolve(appliedResults(request, { replayed: call > 1 }))
    })

    await controller(repository, push).syncNow()

    expect(requests).toHaveLength(2)
    expect(requests[1]).toBe(requests[0])
    expect((await repository.listOperations(USER_A, true))[0]).toMatchObject({
      operationId: created.operation.operationId,
      status: 'applied',
      result: { replayed: true },
    })
  })

  it('recovers a submitted payload unchanged after repository reload', async () => {
    const databaseName = `relaynote-controller-reload-${databaseCounter++}`
    const firstRepository = createRepository({ dbName: databaseName })
    await initialize(firstRepository)
    const created = await firstRepository.createNote(USER_A, {
      title: 'Before reload',
      content: 'immutable',
    })
    const submitted = await firstRepository.preparePushBatch(USER_A)
    await firstRepository.close()
    repositories.splice(repositories.indexOf(firstRepository), 1)

    const reloadedRepository = createRepository({ dbName: databaseName })
    let sent: PushRequest | undefined
    const push = vi.fn<PushApi['push']>((_token, request) => {
      sent = request
      return Promise.resolve(appliedResults(request, { replayed: true }))
    })

    await controller(reloadedRepository, push).syncNow()

    expect(sent?.operations[0]).toEqual({
      operation_id: created.operation.operationId,
      type: 'create',
      note_id: created.note.noteId,
      title: 'Before reload',
      content: 'immutable',
    })
    expect(submitted[0]?.operationId).toBe(created.operation.operationId)
  })

  it('coalesces concurrent sync triggers into one request loop', async () => {
    const repository = createRepository()
    await initialize(repository)
    await repository.createNote(USER_A, {
      title: 'Single flight',
      content: '',
    })
    const response = deferred<PushResponse>()
    let request: PushRequest | undefined
    const push = vi.fn<PushApi['push']>(async (_token, payload) => {
      request = payload
      return response.promise
    })
    const sync = controller(repository, push)
    const anotherController = controller(repository, push)

    const first = sync.syncNow()
    const second = anotherController.syncNow()
    await vi.waitFor(() => expect(push).toHaveBeenCalledOnce())
    response.resolve(appliedResults(request!))

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ phase: 'idle' }),
      expect.objectContaining({ phase: 'idle' }),
    ])
    expect(push).toHaveBeenCalledOnce()
  })
})
