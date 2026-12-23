import 'fake-indexeddb/auto'
import { TEST_SYNC_GENERATION } from '../../test/syncGeneration'

import { openDB } from 'idb'
import { afterEach, describe, expect, it } from 'vitest'

import type {
  BootstrapSnapshot,
  ConflictRecord,
  PendingOperationRecord,
  ServerNote,
} from '../../domain/models'
import { RelayNoteRepository } from '../repository'

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'

let databaseCounter = 0
const repositories: RelayNoteRepository[] = []

function createRepository(
  options: {
    failBootstrap?: () => void
    failPushResults?: () => void
    ids?: string[]
    dbName?: string
  } = {},
): RelayNoteRepository {
  let time = 0
  const ids = [...(options.ids ?? [])]
  const repository = new RelayNoteRepository({
    dbName: options.dbName ?? `relaynote-test-${databaseCounter++}`,
    clock: {
      now: () => new Date(Date.UTC(2026, 10, 22, 0, 0, time++)).toISOString(),
      uuid: () => ids.shift() ?? crypto.randomUUID(),
    },
    beforeBootstrapCommit: options.failBootstrap,
    beforePushResultsCommit: options.failPushResults,
  })
  repositories.push(repository)
  return repository
}

function applied(
  operation: PendingOperationRecord,
  noteVersion: number,
  syncSequence: number,
  replayed = false,
) {
  return {
    operationId: operation.operationId,
    outcome: 'applied' as const,
    noteVersion,
    syncSequence,
    replayed,
  }
}

function serverNote(
  id: string,
  overrides: Partial<Omit<ServerNote, 'id'>> = {},
): ServerNote {
  return {
    id,
    title: 'Server title',
    content: 'Server content',
    version: 1,
    created_at: '2026-11-20T10:00:00.000Z',
    updated_at: '2026-11-20T10:00:00.000Z',
    ...overrides,
  }
}

async function bootstrap(
  repository: RelayNoteRepository,
  userId: string,
  sequence: number,
  notes: ServerNote[],
): Promise<void> {
  await repository.applyBootstrap(userId, {
    generation: TEST_SYNC_GENERATION,
    snapshot_sequence: sequence,
    notes,
  })
}

afterEach(async () => {
  await Promise.all(
    repositories.splice(0).map((repository) => repository.deleteDatabase()),
  )
})

describe('RelayNoteRepository', () => {
  it('isolates workspaces, notes, operations, and cursors by authenticated user', async () => {
    const repository = createRepository({
      ids: [
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      ],
    })
    await repository.initializeWorkspace(USER_A, 'a@example.com')
    await repository.initializeWorkspace(USER_B, 'b@example.com')
    await repository.createNote(USER_A, {
      title: 'A only',
      content: 'private A',
    })
    await bootstrap(repository, USER_B, 9, [
      serverNote('cccccccc-cccc-4ccc-8ccc-cccccccccccc', {
        title: 'B only',
        content: 'private B',
      }),
    ])

    expect(
      (await repository.listNotes(USER_A)).map((note) => note.localState.title),
    ).toEqual(['A only'])
    expect(
      (await repository.listNotes(USER_B)).map((note) => note.localState.title),
    ).toEqual(['B only'])
    expect(await repository.listOperations(USER_B)).toEqual([])
    expect(await repository.listOperations(USER_A)).toHaveLength(1)
    expect((await repository.getSyncState(USER_A))?.cursor).toBe(0)
    expect((await repository.getSyncState(USER_B))?.cursor).toBe(9)
  })

  it('atomically creates a local note and stable draft create operation', async () => {
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const operationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const repository = createRepository({ ids: [noteId, operationId] })

    const created = await repository.createNote(USER_A, {
      title: 'Offline',
      content: 'first',
    })
    const updated = await repository.updateNote(USER_A, noteId, {
      title: 'Offline renamed',
      content: 'second',
    })

    expect(created.note.serverState).toBeNull()
    expect(created.operation.operationId).toBe(operationId)
    expect(updated.operation.operationId).toBe(operationId)
    expect(updated.operation.type).toBe('create')
    expect(updated.operation).toMatchObject({
      status: 'draft',
      title: 'Offline renamed',
      content: 'second',
    })
    expect(await repository.listOperations(USER_A)).toHaveLength(1)
    expect((await repository.getNote(USER_A, noteId))?.localState.content).toBe(
      'second',
    )
  })

  it('never mutates a submitted operation and creates a successor for later edits', async () => {
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const originalOperationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const successorId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const repository = createRepository({
      ids: [noteId, originalOperationId, successorId],
    })
    const { operation } = await repository.createNote(USER_A, {
      title: 'First payload',
      content: 'immutable after send',
    })
    await repository.markOperationSubmitted(USER_A, operation.operationId)

    const edited = await repository.updateNote(USER_A, noteId, {
      title: 'Later edit',
      content: 'must use a successor',
    })
    const operations = await repository.listOperations(USER_A)

    expect(edited.operation).toMatchObject({
      operationId: successorId,
      type: 'update',
      status: 'draft',
      baseVersion: null,
      dependsOnOperationId: originalOperationId,
    })
    expect(operations).toHaveLength(2)
    expect(
      operations.find(
        (candidate) => candidate.operationId === originalOperationId,
      ),
    ).toMatchObject({
      status: 'submitted',
      title: 'First payload',
      content: 'immutable after send',
    })
  })

  it('removes a never-submitted local create instead of queuing a meaningless delete', async () => {
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const repository = createRepository({
      ids: [noteId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
    })
    await repository.createNote(USER_A, { title: 'Temporary', content: '' })

    const result = await repository.deleteNote(USER_A, noteId)

    expect(result).toEqual({ removedLocalCreate: true, operation: null })
    expect(await repository.getNote(USER_A, noteId)).toBeUndefined()
    expect(await repository.listOperations(USER_A, true)).toEqual([])
  })

  it('queues versioned offline updates and deletions without changing authoritative state', async () => {
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const updateId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const deleteId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const repository = createRepository({ ids: [updateId, deleteId] })
    const authoritative = serverNote(noteId, { version: 7 })
    await bootstrap(repository, USER_A, 13, [authoritative])

    const updated = await repository.updateNote(USER_A, noteId, {
      title: 'Local update',
      content: 'not yet synchronized',
    })
    const deleted = await repository.deleteNote(USER_A, noteId)
    const stored = await repository.getNote(USER_A, noteId)
    const allOperations = await repository.listOperations(USER_A, true)

    expect(updated.operation).toMatchObject({
      operationId: updateId,
      baseVersion: 7,
    })
    expect(deleted.operation).toMatchObject({
      operationId: deleteId,
      baseVersion: 7,
    })
    expect(stored?.serverState).toEqual(authoritative)
    expect(stored?.localState.deleted).toBe(true)
    expect(await repository.listNotes(USER_A)).toEqual([])
    expect(
      allOperations.find((candidate) => candidate.operationId === updateId)
        ?.status,
    ).toBe('cancelled')
  })

  it('persists a bootstrap snapshot and cursor in one transaction', async () => {
    const repository = createRepository()
    await repository.initializeWorkspace(USER_A, 'a@example.com')
    const first = serverNote('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    const second = serverNote('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', {
      title: 'Second',
      version: 3,
    })

    await bootstrap(repository, USER_A, 42, [first, second])

    expect(
      (await repository.listNotes(USER_A)).map((note) => note.noteId).sort(),
    ).toEqual([first.id, second.id].sort())
    expect(await repository.getSyncState(USER_A)).toMatchObject({
      cursor: 42,
      bootstrapComplete: true,
      pinnedAfterSequence: null,
      pinnedSnapshotSequence: null,
    })
  })

  it('preserves pending local edits and unresolved conflicts during bootstrap', async () => {
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const operationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const repository = createRepository({ ids: [operationId] })
    await bootstrap(repository, USER_A, 1, [serverNote(noteId)])
    await repository.updateNote(USER_A, noteId, {
      title: 'Unsynced local title',
      content: 'Unsynced local content',
    })

    const conflict: ConflictRecord = {
      userId: USER_A,
      conflictId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      noteId,
      operationId,
      kind: 'version_conflict',
      localTitle: 'Unsynced local title',
      localContent: 'Unsynced local content',
      baseVersion: 1,
      observedVersion: 2,
      createdAt: '2026-11-22T12:00:00.000Z',
      resolvedAt: null,
    }
    await repository.recordConflict(conflict)

    await bootstrap(repository, USER_A, 2, [
      serverNote(noteId, {
        title: 'New remote title',
        content: 'New remote content',
        version: 2,
      }),
    ])
    const stored = await repository.getNote(USER_A, noteId)

    expect(stored?.serverState).toMatchObject({
      title: 'New remote title',
      version: 2,
    })
    expect(stored?.localState).toMatchObject({
      title: 'Unsynced local title',
      content: 'Unsynced local content',
    })
    expect(await repository.listOperations(USER_A)).toHaveLength(1)
    expect(await repository.listConflicts(USER_A)).toEqual([conflict])
    expect((await repository.getSyncState(USER_A))?.cursor).toBe(2)
  })

  it('does not erase a pending note merely because it is absent from bootstrap', async () => {
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const repository = createRepository({
      ids: [noteId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
    })
    await repository.createNote(USER_A, { title: 'Offline', content: 'safe' })

    await bootstrap(repository, USER_A, 5, [])

    expect((await repository.getNote(USER_A, noteId))?.localState.title).toBe(
      'Offline',
    )
    expect((await repository.getNote(USER_A, noteId))?.serverState).toBeNull()
    expect(await repository.listOperations(USER_A)).toHaveLength(1)
  })

  it('rolls back note replacement and cursor advancement after an injected local failure', async () => {
    let shouldFail = false
    const repository = createRepository({
      failBootstrap: () => {
        if (shouldFail) {
          throw new Error('simulated local commit failure')
        }
      },
    })
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await bootstrap(repository, USER_A, 6, [serverNote(noteId)])
    shouldFail = true

    const changedSnapshot: BootstrapSnapshot = {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 7,
      notes: [serverNote(noteId, { title: 'Must roll back', version: 2 })],
    }
    await expect(
      repository.applyBootstrap(USER_A, changedSnapshot),
    ).rejects.toThrow('simulated local commit failure')

    expect(
      (await repository.getNote(USER_A, noteId))?.serverState,
    ).toMatchObject({
      title: 'Server title',
      version: 1,
    })
    expect((await repository.getSyncState(USER_A))?.cursor).toBe(6)
  })

  it('rejects malformed bootstrap metadata before changing local state', async () => {
    const repository = createRepository()
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await bootstrap(repository, USER_A, 4, [serverNote(noteId)])

    await expect(
      repository.applyBootstrap(USER_A, {
        generation: TEST_SYNC_GENERATION,
        snapshot_sequence: -1,
        notes: [],
      }),
    ).rejects.toThrow('Invalid bootstrap snapshot sequence')
    await expect(
      repository.applyBootstrap(USER_A, {
        generation: TEST_SYNC_GENERATION,
        snapshot_sequence: 5,
        notes: [serverNote(noteId), serverNote(noteId)],
      }),
    ).rejects.toThrow('duplicate note IDs')

    expect((await repository.getSyncState(USER_A))?.cursor).toBe(4)
    expect(await repository.listNotes(USER_A)).toHaveLength(1)
  })

  it('rebases a successor edit after an acknowledged update without overwriting it', async () => {
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const firstId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const successorId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const repository = createRepository({ ids: [firstId, successorId] })
    await bootstrap(repository, USER_A, 13, [
      serverNote(noteId, { version: 7 }),
    ])
    await repository.updateNote(USER_A, noteId, {
      title: 'Frozen update',
      content: 'sent first',
    })
    const [frozen] = await repository.preparePushBatch(USER_A)
    expect(frozen).toMatchObject({
      operationId: firstId,
      status: 'submitted',
      baseVersion: 7,
    })

    const later = await repository.updateNote(USER_A, noteId, {
      title: 'Newer local edit',
      content: 'must remain visible',
    })
    expect(later.operation).toMatchObject({
      operationId: successorId,
      baseVersion: null,
      dependsOnOperationId: firstId,
    })

    await repository.applyPushResults(
      USER_A,
      [frozen!],
      [applied(frozen!, 8, 14)],
    )

    expect(await repository.getNote(USER_A, noteId)).toMatchObject({
      acknowledgedVersion: 8,
      localState: {
        title: 'Newer local edit',
        content: 'must remain visible',
      },
      serverState: { version: 7, title: 'Server title' },
    })
    const operations = await repository.listOperations(USER_A, true)
    expect(
      operations.find((operation) => operation.operationId === firstId),
    ).toMatchObject({ status: 'applied', result: { syncSequence: 14 } })
    expect(
      operations.find((operation) => operation.operationId === successorId),
    ).toMatchObject({
      status: 'draft',
      baseVersion: 8,
    })
    expect(
      operations.find((operation) => operation.operationId === successorId),
    ).not.toHaveProperty('dependsOnOperationId')
    expect((await repository.getSyncState(USER_A))?.cursor).toBe(13)

    const [next] = await repository.preparePushBatch(USER_A)
    expect(next).toMatchObject({
      operationId: successorId,
      type: 'update',
      baseVersion: 8,
      title: 'Newer local edit',
      content: 'must remain visible',
    })
  })

  it('rebases an edit queued behind an in-flight offline create to version one', async () => {
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const createId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const updateId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const repository = createRepository({ ids: [noteId, createId, updateId] })
    await repository.createNote(USER_A, {
      title: 'Original create',
      content: 'first payload',
    })
    const [create] = await repository.preparePushBatch(USER_A)
    await repository.updateNote(USER_A, noteId, {
      title: 'Edited during request',
      content: 'successor payload',
    })

    await repository.applyPushResults(
      USER_A,
      [create!],
      [applied(create!, 1, 1)],
    )

    const active = await repository.listOperations(USER_A)
    expect(active).toEqual([
      expect.objectContaining({
        operationId: updateId,
        type: 'update',
        baseVersion: 1,
        title: 'Edited during request',
      }),
    ])
    expect(active[0]).not.toHaveProperty('dependsOnOperationId')
    expect(await repository.getNote(USER_A, noteId)).toMatchObject({
      acknowledgedVersion: 1,
      localState: { title: 'Edited during request' },
      serverState: null,
    })
  })

  it('retries a submitted operation after reload with its exact frozen request fields', async () => {
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const operationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const databaseName = `relaynote-reload-${databaseCounter++}`
    const firstRepository = createRepository({
      dbName: databaseName,
      ids: [noteId, operationId],
    })
    await firstRepository.createNote(USER_A, {
      title: 'Frozen offline title',
      content: 'Frozen offline content',
    })
    const [firstAttempt] = await firstRepository.preparePushBatch(USER_A)
    await firstRepository.close()

    const reloadedRepository = createRepository({ dbName: databaseName })
    const [retry] = await reloadedRepository.preparePushBatch(USER_A)

    expect(retry).toMatchObject({
      operationId,
      noteId,
      type: 'create',
      status: 'submitted',
      baseVersion: null,
      title: 'Frozen offline title',
      content: 'Frozen offline content',
    })
    expect({
      operationId: retry?.operationId,
      noteId: retry?.noteId,
      type: retry?.type,
      baseVersion: retry?.baseVersion,
      title: retry?.title,
      content: retry?.content,
    }).toEqual({
      operationId: firstAttempt?.operationId,
      noteId: firstAttempt?.noteId,
      type: firstAttempt?.type,
      baseVersion: firstAttempt?.baseVersion,
      title: firstAttempt?.title,
      content: firstAttempt?.content,
    })
    expect(retry?.attemptCount).toBe(2)
  })

  it('freezes at most fifty independent operations in one push batch', async () => {
    const repository = createRepository()
    for (let index = 0; index < 51; index += 1) {
      await repository.createNote(USER_A, {
        title: `Offline note ${index}`,
        content: `payload ${index}`,
      })
    }

    const batch = await repository.preparePushBatch(USER_A)

    expect(batch).toHaveLength(50)
    expect(new Set(batch.map((operation) => operation.noteId))).toHaveLength(50)
    expect(batch.every((operation) => operation.status === 'submitted')).toBe(
      true,
    )
    const all = await repository.listOperations(USER_A, true)
    expect(
      all.filter((operation) => operation.status === 'submitted'),
    ).toHaveLength(50)
    expect(
      all.filter((operation) => operation.status === 'draft'),
    ).toHaveLength(1)
  })

  it('atomically persists mixed results while keeping the pull cursor unchanged', async () => {
    const noteIds = [
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    ]
    const repository = createRepository({
      ids: [
        'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        'ffffffff-ffff-4fff-8fff-ffffffffffff',
      ],
    })
    await bootstrap(
      repository,
      USER_A,
      21,
      noteIds.map((id) => serverNote(id, { version: 3 })),
    )
    for (const [index, noteId] of noteIds.entries()) {
      await repository.updateNote(USER_A, noteId, {
        title: `Local ${index}`,
        content: `Unsent ${index}`,
      })
    }
    const batch = await repository.preparePushBatch(USER_A)

    const summary = await repository.applyPushResults(USER_A, batch, [
      applied(batch[0]!, 4, 22),
      {
        operationId: batch[1]!.operationId,
        outcome: 'conflict',
        noteVersion: 5,
        syncSequence: null,
        replayed: false,
      },
      {
        operationId: batch[2]!.operationId,
        outcome: 'not_found',
        noteVersion: null,
        syncSequence: null,
        replayed: false,
      },
    ])

    expect(summary).toEqual({
      applied: 1,
      conflicts: 1,
      notFound: 1,
      affectedNoteIds: noteIds,
    })
    expect((await repository.getSyncState(USER_A))?.cursor).toBe(21)
    expect(
      (await repository.getNote(USER_A, noteIds[0]!))?.acknowledgedVersion,
    ).toBe(4)
    expect(
      (await repository.getNote(USER_A, noteIds[1]!))?.localState.title,
    ).toBe('Local 1')
    expect(await repository.listConflicts(USER_A)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operationId: batch[1]!.operationId,
          kind: 'version_conflict',
          localTitle: 'Local 1',
          localContent: 'Unsent 1',
          observedVersion: 5,
        }),
        expect.objectContaining({
          operationId: batch[2]!.operationId,
          kind: 'not_found',
          localTitle: 'Local 2',
          localContent: 'Unsent 2',
        }),
      ]),
    )
  })

  it('accepts the same terminal verdict from another tab without applying it twice', async () => {
    const repository = createRepository()
    const peer = createRepository({ dbName: repository.dbName })
    const { note } = await repository.createNote(USER_A, {
      title: 'Shared queue',
      content: 'Original submission',
    })
    const [frozen] = await repository.preparePushBatch(USER_A)
    const [retried] = await peer.preparePushBatch(USER_A)
    if (!frozen || !retried)
      throw new Error('Expected a frozen operation in both tabs')
    expect(retried.operationId).toBe(frozen.operationId)
    await repository.applyPushResults(USER_A, [frozen], [applied(frozen, 1, 1)])
    await repository.updateNote(USER_A, note.noteId, {
      title: note.localState.title,
      content: 'Later unsent edit',
    })

    const before = await repository.listOperations(USER_A, true)
    await expect(
      peer.applyPushResults(USER_A, [retried], [applied(retried, 1, 1, true)]),
    ).resolves.toEqual({
      applied: 0,
      conflicts: 0,
      notFound: 0,
      affectedNoteIds: [],
    })
    await expect(
      peer.applyPushResults(USER_A, [retried], [applied(retried, 1, 2, true)]),
    ).rejects.toThrow('changed before its result was committed')
    expect(await repository.listOperations(USER_A, true)).toEqual(before)
    expect(await repository.getNote(USER_A, note.noteId)).toMatchObject({
      acknowledgedVersion: 1,
      localState: { content: 'Later unsent edit' },
    })
  })

  it('keeps a conflicted local delete visible and preserves its deletion intent', async () => {
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const deleteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const repository = createRepository({ ids: [deleteId] })
    await bootstrap(repository, USER_A, 4, [serverNote(noteId, { version: 2 })])
    await repository.deleteNote(USER_A, noteId)
    expect(await repository.listNotes(USER_A)).toEqual([])
    const [operation] = await repository.preparePushBatch(USER_A)

    await repository.applyPushResults(
      USER_A,
      [operation!],
      [
        {
          operationId: operation!.operationId,
          outcome: 'conflict',
          noteVersion: 3,
          syncSequence: null,
          replayed: false,
        },
      ],
    )

    const [visibleDelete] = await repository.listNotes(USER_A)
    expect(visibleDelete?.noteId).toBe(noteId)
    expect(visibleDelete?.localState.deleted).toBe(true)
    expect(await repository.listConflicts(USER_A)).toEqual([
      expect.objectContaining({
        operationId: deleteId,
        kind: 'version_conflict',
        localTitle: 'Server title',
        localContent: 'Server content',
      }),
    ])
  })

  it('rolls back every local result effect after a simulated IndexedDB commit failure', async () => {
    let fail = true
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const operationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const repository = createRepository({
      ids: [operationId],
      failPushResults: () => {
        if (fail) throw new Error('simulated push result commit failure')
      },
    })
    await bootstrap(repository, USER_A, 8, [serverNote(noteId, { version: 4 })])
    await repository.updateNote(USER_A, noteId, {
      title: 'Local update',
      content: 'must survive rollback',
    })
    const [operation] = await repository.preparePushBatch(USER_A)

    await expect(
      repository.applyPushResults(
        USER_A,
        [operation!],
        [applied(operation!, 5, 9)],
      ),
    ).rejects.toThrow('simulated push result commit failure')

    expect(await repository.getNote(USER_A, noteId)).toMatchObject({
      acknowledgedVersion: 4,
      localState: { title: 'Local update' },
    })
    expect(await repository.listOperations(USER_A, true)).toEqual([
      expect.objectContaining({
        operationId,
        status: 'submitted',
      }),
    ])
    expect(
      (await repository.listOperations(USER_A, true))[0],
    ).not.toHaveProperty('result')
    expect(await repository.listConflicts(USER_A)).toEqual([])
    expect((await repository.getSyncState(USER_A))?.cursor).toBe(8)

    fail = false
    const [retry] = await repository.preparePushBatch(USER_A)
    await repository.applyPushResults(
      USER_A,
      [retry!],
      [applied(retry!, 5, 9, true)],
    )
    const [completed] = await repository.listOperations(USER_A, true)
    expect(completed).toMatchObject({
      operationId,
      status: 'applied',
    })
    expect(completed?.result?.replayed).toBe(true)
  })

  it('turns permanent operation-ID reuse into a durable conflict without altering payload', async () => {
    const noteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const operationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const repository = createRepository({ ids: [noteId, operationId] })
    await repository.createNote(USER_A, {
      title: 'Recoverable local title',
      content: 'Recoverable local content',
    })
    const [submitted] = await repository.preparePushBatch(USER_A)

    await repository.markOperationsFailed(
      USER_A,
      [operationId],
      'operation_id_reused',
    )

    expect(await repository.listOperations(USER_A, true)).toEqual([
      expect.objectContaining({
        operationId,
        status: 'failed',
        failureCode: 'operation_id_reused',
        title: submitted?.title,
        content: submitted?.content,
      }),
    ])
    expect(await repository.listConflicts(USER_A)).toEqual([
      expect.objectContaining({
        operationId,
        kind: 'operation_id_reused',
        localTitle: 'Recoverable local title',
        localContent: 'Recoverable local content',
      }),
    ])
    expect(await repository.preparePushBatch(USER_A)).toEqual([])
  })

  it('migrates version-one records to an explicit acknowledged server version', async () => {
    const databaseName = `relaynote-v1-${databaseCounter++}`
    const legacyDatabase = await openDB(databaseName, 1, {
      upgrade(database) {
        database.createObjectStore('workspaces', { keyPath: 'userId' })
        const notes = database.createObjectStore('notes', {
          keyPath: ['userId', 'noteId'],
        })
        notes.createIndex('by-user', 'userId')
        notes.createIndex('by-user-updated', ['userId', 'localState.updatedAt'])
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
      },
    })
    const legacyNote = serverNote('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
      version: 6,
    })
    await legacyDatabase.put('notes', {
      userId: USER_A,
      noteId: legacyNote.id,
      serverState: legacyNote,
      localState: {
        title: legacyNote.title,
        content: legacyNote.content,
        updatedAt: legacyNote.updated_at,
        deleted: false,
      },
    })
    legacyDatabase.close()

    const repository = createRepository({ dbName: databaseName })

    expect(await repository.getNote(USER_A, legacyNote.id)).toMatchObject({
      acknowledgedVersion: 6,
      serverState: { version: 6 },
    })
  })
})
