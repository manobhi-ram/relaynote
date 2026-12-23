import 'fake-indexeddb/auto'
import { TEST_SYNC_GENERATION } from '../test/syncGeneration'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  RelayNoteApiClient,
  type NoteChange,
  type PullPage,
  type PullQuery,
} from '../api'
import type { AuthSession } from '../auth'
import type { ServerNote } from '../domain'
import { RelayNoteRepository, type RepositoryOptions } from '../storage'
import { PullSyncController, type PullSyncState } from './PullSyncController'
import { PushSyncController } from './PushSyncController'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TIME = '2026-11-24T14:00:00.000Z'
const repositories: RelayNoteRepository[] = []

function local(options: RepositoryOptions = {}) {
  const repository = new RelayNoteRepository({
    dbName: crypto.randomUUID(),
    ...options,
  })
  repositories.push(repository)
  return repository
}

function note(version: number, id = ID): ServerNote {
  return {
    id,
    version,
    title: `Server v${version}`,
    content: `Remote content ${version}`,
    created_at: TIME,
    updated_at: TIME,
  }
}

function change(
  sequence: number,
  version: number,
  changeType: NoteChange['change_type'] = 'updated',
  id = ID,
): NoteChange {
  return {
    sequence,
    note_id: id,
    note_version: version,
    change_type: changeType,
    changed_at: TIME,
  }
}

function page(after: number, upper: number, changes: NoteChange[]): PullPage {
  const next = changes.at(-1)?.sequence ?? after
  return {
    changes,
    next_sequence: next,
    snapshot_sequence: upper,
    has_more: next < upper,
  }
}

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

function transport(
  handler: (path: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const fetch = vi.fn<typeof globalThis.fetch>((input, init) =>
    Promise.resolve(handler(input as string, init)),
  )
  return {
    fetch,
    apiClient: new RelayNoteApiClient({ fetchImplementation: fetch }),
  }
}

const session: AuthSession = {
  userId: A,
  accessToken: 'test-account-a',
  email: 'a@example.com',
  expiresAt: Infinity,
}
function pull(
  repository: RelayNoteRepository,
  apiClient: RelayNoteApiClient,
  overrides: Partial<ConstructorParameters<typeof PullSyncController>[0]> = {},
) {
  const controller = new PullSyncController({
    repository,
    apiClient,
    getSession: () => session,
    isOnline: () => true,
    ...overrides,
  })
  const states: PullSyncState[] = []
  controller.subscribe((state) => states.push(state))
  return { controller, states }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

afterEach(async () => {
  for (const repository of repositories.splice(0).reverse())
    await repository.close()
  // Individual tests use random single-use database names.
})

describe('pull with scripted HTTP and IndexedDB', () => {
  it('completes an empty round without moving the cursor or hydrating a note', async () => {
    const repository = local()
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 5,
      notes: [note(2)],
    })
    const { apiClient, fetch } = transport(() => response(page(5, 5, [])))
    const { controller, states } = pull(repository, apiClient)
    await controller.syncNow()
    expect(fetch).toHaveBeenCalledOnce()
    expect(await repository.getSyncState(A)).toMatchObject({
      cursor: 5,
      pinnedSnapshotSequence: null,
      lastPullCompletedAt: expect.any(String) as unknown,
    })
    expect(await repository.listNotes(A)).toHaveLength(1)
    expect(states.at(-1)).toMatchObject({ phase: 'idle', hasMore: false })
  })

  it('rejects a server response that changes a previously pinned bound', async () => {
    const repository = local()
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 0,
      notes: [],
    })
    const { apiClient } = transport((path) => {
      if (path.includes('after_sequence=0'))
        return response(page(0, 2, [change(1, 1, 'created')]))
      if (path.includes('after_sequence=1'))
        return response(page(1, 3, [change(2, 2)]))
      return response(note(1))
    })
    const { controller, states } = pull(repository, apiClient, { pageLimit: 1 })
    await controller.syncNow()
    expect(states.at(-1)?.phase).toBe('error')
    expect(await repository.getSyncState(A)).toMatchObject({
      cursor: 1,
      pinnedSnapshotSequence: 2,
    })
  })

  it('keeps the acknowledged cursor and pending edits when a restored server reports a future cursor', async () => {
    const repository = local()
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 3,
      notes: [note(2)],
    })
    await repository.updateNote(A, ID, {
      title: 'Server v2',
      content: 'Offline edit',
    })
    const before = await repository.getSyncState(A)
    const queued = await repository.listOperations(A)
    expect(queued).toHaveLength(1)
    const { apiClient, fetch } = transport((path) => {
      expect(path).toContain('/sync/changes?after_sequence=3')
      return response(
        {
          detail: {
            code: 'future_cursor',
            message: 'after_sequence is ahead of the server',
            field: 'after_sequence',
            provided: 3,
            current_sequence: 1,
          },
        },
        409,
      )
    })
    const { controller, states } = pull(repository, apiClient)
    await controller.syncNow()
    expect(fetch).toHaveBeenCalledOnce()
    expect(states.at(-1)).toMatchObject({
      phase: 'error',
      errorCode: 'pull_failed',
    })
    expect(await repository.getSyncState(A)).toEqual(before)
    expect(await repository.listOperations(A)).toEqual(queued)
    expect(await repository.listNotes(A)).toMatchObject([
      {
        noteId: ID,
        serverState: note(2),
        localState: { content: 'Offline edit' },
      },
    ])
  })

  it('coalesces metadata and accepts a newer body without advancing past the bound', async () => {
    const repository = local()
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 0,
      notes: [],
    })
    const { apiClient, fetch } = transport((path, init) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        'Bearer test-account-a',
      )
      if (path.includes('/changes?'))
        return response(page(0, 2, [change(1, 1, 'created'), change(2, 2)]))
      expect(path).toBe(`/api/v1/notes/${ID}`)
      return response(note(4))
    })
    await pull(repository, apiClient).controller.syncNow()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(await repository.getNote(A, ID)).toMatchObject({
      serverState: note(4),
      acknowledgedVersion: 4,
      localState: { content: note(4).content },
    })
    expect(await repository.getSyncState(A)).toMatchObject({
      cursor: 2,
      pinnedSnapshotSequence: null,
    })
    expect(await repository.listNotes(B)).toEqual([])
  })

  it('resumes the saved window after failure and reload, then reads later writes in a new round', async () => {
    const repository = local()
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 0,
      notes: [],
    })
    const queries: PullQuery[] = []
    let failSecond = true
    const { apiClient } = transport((path) => {
      const parsed = new URL(path, 'https://example.test')
      if (!parsed.pathname.endsWith('/changes')) return response(note(4))
      const after = Number(parsed.searchParams.get('after_sequence'))
      const pinned = parsed.searchParams.get('snapshot_sequence')
      queries.push({
        after_sequence: after,
        limit: Number(parsed.searchParams.get('limit')),
        ...(pinned && { snapshot_sequence: Number(pinned) }),
      })
      if (after === 0)
        return response(page(0, 3, [change(1, 1, 'created'), change(2, 2)]))
      if (after === 2 && failSecond) return response({}, 503)
      return response(
        after === 2 ? page(2, 3, [change(3, 3)]) : page(3, 4, [change(4, 4)]),
      )
    })
    const first = pull(repository, apiClient, { pageLimit: 2 })
    await first.controller.syncNow()
    expect(first.states.at(-1)?.phase).toBe('error')
    expect(await repository.getSyncState(A)).toMatchObject({
      cursor: 2,
      pinnedAfterSequence: 0,
      pinnedSnapshotSequence: 3,
    })
    await repository.close()
    failSecond = false
    const reloaded = local({ dbName: repository.dbName })
    const { controller } = pull(reloaded, apiClient, { pageLimit: 2 })
    await controller.syncNow()
    expect(await reloaded.getSyncState(A)).toMatchObject({
      cursor: 3,
      pinnedSnapshotSequence: null,
    })
    await controller.syncNow()
    expect(await reloaded.getSyncState(A)).toMatchObject({
      cursor: 4,
      pinnedAfterSequence: null,
    })
    expect(queries).toEqual([
      { after_sequence: 0, limit: 2 },
      { after_sequence: 2, limit: 2, snapshot_sequence: 3 },
      { after_sequence: 2, limit: 2, snapshot_sequence: 3 },
      { after_sequence: 3, limit: 2 },
    ])
  })

  it('rolls back note, conflict, and cursor together, then preserves a stale draft on retry', async () => {
    let abort = true
    const repository = local({
      beforePullCommit: () => {
        if (abort) throw new Error('Injected IndexedDB abort')
      },
    })
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 1,
      notes: [note(1)],
    })
    const { operation } = await repository.updateNote(A, ID, {
      title: 'Offline',
      content: 'Local text',
    })
    const { apiClient } = transport((path) =>
      response(
        path.includes('/changes?') ? page(1, 2, [change(2, 2)]) : note(2),
      ),
    )
    const { controller, states } = pull(repository, apiClient)
    await controller.syncNow()
    expect(states.at(-1)?.phase).toBe('error')
    expect((await repository.getSyncState(A))?.cursor).toBe(1)
    expect((await repository.getNote(A, ID))?.serverState).toEqual(note(1))
    expect(await repository.listConflicts(A)).toEqual([])
    abort = false
    await controller.syncNow()
    expect((await repository.getSyncState(A))?.cursor).toBe(2)
    expect(await repository.listOperations(A)).toEqual([operation])
    expect(await repository.getNote(A, ID)).toMatchObject({
      serverState: note(2),
      localState: { content: 'Local text' },
    })
    expect(await repository.listConflicts(A)).toEqual([
      expect.objectContaining({
        operationId: operation.operationId,
        observedVersion: 2,
        kind: 'remote_change',
        localContent: 'Local text',
      }),
    ])
  })

  it('treats an authenticated hydration 404 as absence and preserves edits through its later tombstone', async () => {
    const repository = local()
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 1,
      notes: [note(1)],
    })
    await repository.updateNote(A, ID, {
      title: 'Local title',
      content: 'Keep me',
    })
    const { apiClient, fetch } = transport((path) => {
      if (path.includes('after_sequence=1'))
        return response(page(1, 2, [change(2, 2)]))
      if (path.includes('after_sequence=2'))
        return response(page(2, 3, [change(3, 3, 'deleted')]))
      return response({ detail: 'Note not found' }, 404)
    })
    const { controller } = pull(repository, apiClient)
    await controller.syncNow()
    expect(await repository.getNote(A, ID)).toMatchObject({
      serverState: null,
      serverAbsent: true,
      acknowledgedVersion: 1,
    })
    await controller.syncNow()
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(await repository.listNotes(A)).toMatchObject([
      {
        acknowledgedVersion: 3,
        serverState: null,
        localState: {
          content: 'Keep me',
          deleted: false,
        },
      },
    ])
    expect(await repository.listConflicts(A)).toHaveLength(1)
  })

  it.each([
    ['unexpected 404', { detail: 'Proxy not found' }, 404],
    ['authorization failure', { detail: 'Forbidden' }, 403],
    ['stale body', note(1), 200],
    ['wrong identity', note(2, OTHER), 200],
  ])('leaves the page unapplied for %s', async (_label, body, status) => {
    const repository = local()
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 1,
      notes: [note(1)],
    })
    const onSessionInvalid = vi.fn()
    const { apiClient } = transport((path) =>
      path.includes('/changes?')
        ? response(page(1, 2, [change(2, 2)]))
        : response(body, status),
    )
    await pull(repository, apiClient, { onSessionInvalid }).controller.syncNow()
    expect(onSessionInvalid).toHaveBeenCalledTimes(status === 403 ? 1 : 0)
    expect((await repository.getSyncState(A))?.cursor).toBe(1)
    expect((await repository.getNote(A, ID))?.serverState).toEqual(note(1))
  })

  it.each([
    page(0, 2, [change(2, 2)]),
    { ...page(0, 0, []), next_sequence: -1 },
    { ...page(0, 2, []), has_more: false },
  ])(
    'rejects an invalid page before hydration or persistence',
    async (badPage) => {
      const repository = local()
      await repository.applyBootstrap(A, {
        generation: TEST_SYNC_GENERATION,
        snapshot_sequence: 0,
        notes: [],
      })
      const { apiClient, fetch } = transport(() => response(badPage))
      const { controller, states } = pull(repository, apiClient)
      await controller.syncNow()
      expect(states.at(-1)?.phase).toBe('error')
      expect(fetch).toHaveBeenCalledOnce()
      expect((await repository.getSyncState(A))?.cursor).toBe(0)
    },
  )

  it('preserves submitted bytes and later edits while a delayed push outcome is reconciled', async () => {
    const repository = local()
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 1,
      notes: [note(1)],
    })
    await repository.updateNote(A, ID, {
      title: 'First',
      content: 'Submitted text',
    })
    const [submitted] = await repository.preparePushBatch(A)
    const { operation: successor } = await repository.updateNote(A, ID, {
      title: 'Later',
      content: 'Successor text',
    })
    const { apiClient } = transport((path) =>
      response(
        path.includes('/changes?') ? page(1, 2, [change(2, 2)]) : note(3),
      ),
    )
    await pull(repository, apiClient).controller.syncNow()
    expect(await repository.listOperations(A)).toEqual([submitted, successor])
    expect(await repository.listConflicts(A)).toEqual([])
    await repository.applyPushResults(
      A,
      [submitted!],
      [
        {
          operationId: submitted!.operationId,
          noteVersion: 2,
          syncSequence: 2,
          outcome: 'applied',
          replayed: true,
        },
      ],
    )
    expect(await repository.getNote(A, ID)).toMatchObject({
      acknowledgedVersion: 3,
      localState: { content: 'Successor text' },
    })
    expect(await repository.listOperations(A)).toEqual([
      expect.objectContaining({
        operationId: successor.operationId,
        baseVersion: 2,
      }),
    ])
    expect(await repository.listConflicts(A)).toEqual([
      expect.objectContaining({
        operationId: successor.operationId,
        observedVersion: 3,
      }),
    ])
    expect((await repository.getSyncState(A))?.cursor).toBe(2)
  })

  it('serializes a pull with push and coalesces duplicate local pull triggers', async () => {
    const repository = local()
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 0,
      notes: [],
    })
    const { operation } = await repository.createNote(
      A,
      { title: 'Own note', content: 'Own text' },
      ID,
    )
    const gate = deferred<Response>()
    let cursorDuringPull: number | undefined
    const { apiClient, fetch } = transport(async (path) => {
      if (path.endsWith('/push')) return gate.promise
      if (path.includes('/changes?')) {
        cursorDuringPull = (await repository.getSyncState(A))?.cursor
        expect(await repository.listOperations(A)).toEqual([])
        return response(page(0, 1, [change(1, 1, 'created')]))
      }
      return response(note(1))
    })
    const push = new PushSyncController({
      repository,
      apiClient,
      getSession: () => session,
      isOnline: () => true,
    })
    const first = push.syncNow()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    const { controller } = pull(repository, apiClient)
    const second = controller.syncNow()
    expect(controller.syncNow()).toBe(second)
    expect(fetch).toHaveBeenCalledOnce()
    gate.resolve(
      response({
        results: [
          {
            operation_id: operation.operationId,
            outcome: 'applied',
            note_version: 1,
            sync_sequence: 1,
            replayed: false,
          },
        ],
      }),
    )
    await Promise.all([first, second])
    expect(cursorDuringPull).toBe(0)
    expect((await repository.getSyncState(A))?.cursor).toBe(1)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it.each([200, 413, 503])(
    'handles expired-history recovery with bootstrap HTTP %s',
    async (status) => {
      const repository = local()
      await repository.applyBootstrap(A, {
        generation: TEST_SYNC_GENERATION,
        snapshot_sequence: 1,
        notes: [note(1)],
      })
      const { operation } = await repository.updateNote(A, ID, {
        title: 'Offline title',
        content: 'Retained on recovery',
      })
      const { apiClient } = transport((path) => {
        if (path.includes('/changes?'))
          return response(
            {
              detail: {
                code: 'sync_cursor_expired',
                provided: 1,
                minimum_valid_cursor: 3,
                bootstrap_required: true,
              },
            },
            410,
          )
        if (status === 200)
          return response({
            generation: TEST_SYNC_GENERATION,
            snapshot_sequence: 4,
            notes: [note(4)],
          })
        return response(
          {
            detail: {
              code: 'bootstrap_too_large',
              message: 'Too large',
              max_notes: 500,
              max_bytes: 5242880,
            },
          },
          status,
        )
      })
      const { controller, states } = pull(repository, apiClient)
      const before = await repository.getSyncState(A)
      await controller.syncNow()
      expect(await repository.listOperations(A)).toEqual([operation])
      expect(await repository.getNote(A, ID)).toMatchObject({
        localState: { content: 'Retained on recovery' },
      })
      if (status === 200) {
        expect(await repository.getSyncState(A)).toMatchObject({
          cursor: 4,
          pinnedSnapshotSequence: null,
        })
        expect(await repository.listConflicts(A)).toHaveLength(1)
      } else {
        expect(await repository.getSyncState(A)).toEqual(before)
        expect(await repository.listConflicts(A)).toEqual([])
        expect(states.at(-1)).toMatchObject({
          phase: 'error',
          errorCode: status === 413 ? 'bootstrap_too_large' : 'pull_failed',
        })
      }
    },
  )

  it('discards a late response after account switch and keeps the other partition private', async () => {
    const repository = local()
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 0,
      notes: [],
    })
    await repository.applyBootstrap(B, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 0,
      notes: [note(1, OTHER)],
    })
    const gate = deferred<Response>()
    const { apiClient, fetch } = transport(() => gate.promise)
    let current = session
    const { controller } = pull(repository, apiClient, {
      getSession: () => current,
    })
    const run = controller.syncNow()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    current = { ...session, userId: B, accessToken: 'test-account-b' }
    controller.stop()
    gate.resolve(response(page(0, 1, [change(1, 1, 'created')])))
    await run
    expect(await repository.listNotes(A)).toEqual([])
    expect(await repository.listNotes(B)).toEqual([
      expect.objectContaining({ noteId: OTHER }),
    ])
    expect((await repository.getSyncState(A))?.cursor).toBe(0)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('captures the old editor base when a remote deletion commits just before autosave', async () => {
    const repository = local()
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 1,
      notes: [note(1)],
    })
    const { apiClient } = transport(() =>
      response(page(1, 2, [change(2, 2, 'deleted')])),
    )
    await pull(repository, apiClient).controller.syncNow()
    expect(await repository.listNotes(A)).toEqual([])
    const saved = await repository.updateNote(
      A,
      ID,
      { title: 'Late local edit', content: 'Do not lose' },
      { version: 1 },
    )
    expect(saved.operation).toMatchObject({
      baseVersion: 1,
      content: 'Do not lose',
    })
    expect(saved.conflicted).toBe(true)
    expect(await repository.listNotes(A)).toHaveLength(1)
  })

  it('does not resurrect a submitted create omitted by a newer recovery snapshot', async () => {
    const repository = local()
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 0,
      notes: [],
    })
    const { operation } = await repository.createNote(
      A,
      { title: 'Ambiguous create', content: '' },
      ID,
    )
    const submitted = await repository.preparePushBatch(A)
    // The server applied the create, then deleted it before the snapshot.
    await repository.applyBootstrap(A, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 2,
      notes: [],
    })
    expect(await repository.listOperations(A)).toEqual(submitted)
    expect(await repository.listNotes(A)).toHaveLength(1)
    const result = {
      operationId: operation.operationId,
      outcome: 'applied' as const,
      noteVersion: 1,
      syncSequence: 1,
      replayed: true,
    }
    await repository.applyPushResults(A, submitted, [result])
    expect(await repository.listNotes(A)).toEqual([])
    expect(await repository.getNote(A, ID)).toMatchObject({
      serverAbsent: true,
      serverState: null,
    })
    expect((await repository.getSyncState(A))?.cursor).toBe(2)
  })
})
