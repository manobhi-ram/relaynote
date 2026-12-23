import 'fake-indexeddb/auto'
import { TEST_SYNC_GENERATION } from '../test/syncGeneration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { RelayNoteApiClient, type PushRequest } from '../api'
import type { AuthSession } from '../auth'
import type { PendingOperationRecord, ServerNote } from '../domain'
import { RelayNoteRepository, type RepositoryOptions } from '../storage'
import { ConflictResolutionController } from './ConflictResolutionController'
import { PushSyncController } from './PushSyncController'

const OWNER = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TIME = '2026-11-24T14:00:00.000Z'
const edits = { title: 'Local draft', content: 'Preserve my local text.' }
const session: AuthSession = {
  userId: OWNER,
  email: 'a@example.com',
  accessToken: 'test-session',
  expiresAt: Infinity,
}
const repos: RelayNoteRepository[] = []

function server(version: number): ServerNote {
  return {
    id: ID,
    version,
    title: 'Server note',
    content: `Remote text ${version}`,
    created_at: TIME,
    updated_at: TIME,
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status })
}

function repository(options: RepositoryOptions = {}) {
  const db = new RelayNoteRepository({
    dbName: crypto.randomUUID(),
    ...options,
  })
  repos.push(db)
  return db
}

async function settle(
  db: RelayNoteRepository,
  op: PendingOperationRecord,
  outcome: 'applied' | 'conflict',
  version: number,
  replayed = false,
) {
  return db.applyPushResults(
    OWNER,
    [op],
    [
      {
        operationId: op.operationId,
        outcome,
        noteVersion: version,
        syncSequence: outcome === 'applied' ? version : null,
        replayed,
      },
    ],
  )
}

async function seeded(options: RepositoryOptions = {}) {
  const db = repository(options)
  await db.applyBootstrap(OWNER, {
    generation: TEST_SYNC_GENERATION,
    snapshot_sequence: 1,
    notes: [server(1)],
  })
  const { operation: original } = await db.updateNote(OWNER, ID, edits)
  const [submitted] = await db.preparePushBatch(OWNER)
  await settle(db, submitted!, 'conflict', 2)
  return { db, original }
}

function resolving(
  db: RelayNoteRepository,
  getNote: RelayNoteApiClient['getNote'],
  getSession = () => session,
) {
  return new ConflictResolutionController({
    repository: db,
    apiClient: { getNote },
    getSession,
    beforeReview: () => Promise.resolve(),
    onSessionInvalid: vi.fn(),
  })
}

afterEach(async () => {
  for (const db of repos.splice(0)) await db.close()
})

describe('manual conflict resolution with IndexedDB', () => {
  it('adopts the refreshed server version and unblocks subsequent ordinary edits', async () => {
    const { db, original } = await seeded()
    const controller = resolving(db, () => Promise.resolve(server(2)))
    const review = await controller.review(ID)
    expect(review.local).toMatchObject(edits)
    expect(review.server).toEqual(server(2))
    expect(await controller.resolve(review, 'use_server')).toEqual({
      state: 'completed',
    })
    expect(await db.getNote(OWNER, ID)).toMatchObject({
      localState: { content: 'Remote text 2' },
      acknowledgedVersion: 2,
    })
    const [archived] = await db.listConflicts(OWNER)
    expect(archived?.resolvedAt).not.toBeNull()
    expect(archived).toMatchObject({
      operationId: original.operationId,
      localContent: edits.content,
      resolution: { state: 'completed' },
    })
    const { operation } = await db.updateNote(OWNER, ID, {
      title: 'Next edit',
      content: 'After resolution',
    })
    expect(operation.baseVersion).toBe(2)
    expect(operation.dependsOnOperationId).toBeUndefined()
    expect((await db.getSyncState(OWNER))?.cursor).toBe(1)
  })

  it('honors confirmed deletion and leaves archived local evidence', async () => {
    const { db } = await seeded()
    const controller = resolving(db, () => Promise.resolve(null))
    const review = await controller.review(ID)
    await expect(controller.resolve(review, 'apply_local')).rejects.toThrow(
      'deleted',
    )
    expect(await db.listNotes(OWNER)).toHaveLength(1)
    await controller.resolve(review, 'use_server')
    expect(await db.listNotes(OWNER)).toEqual([])
    expect(await db.listConflicts(OWNER)).toEqual([
      expect.objectContaining({ localContent: edits.content }),
    ])
  })

  it('requires another decision when the note changes or is deleted after review', async () => {
    const { db } = await seeded()
    let remote: ServerNote | null = server(2)
    const controller = resolving(db, () => Promise.resolve(remote))
    const review = await controller.review(ID)
    remote = server(3)
    const changed = await controller.resolve(review, 'apply_local')
    expect(changed).toMatchObject({
      state: 'changed',
      review: { server: server(3) },
    })
    if (changed.state !== 'changed')
      throw new Error('Expected a new comparison')
    remote = null
    expect(
      await controller.resolve(changed.review, 'use_server'),
    ).toMatchObject({ state: 'changed', review: { server: null } })
    expect(await db.listOperations(OWNER)).toEqual([])
    expect(await db.getNote(OWNER, ID)).toMatchObject({ localState: edits })
  })

  it('blocks discard and copy while an original submission may have committed', async () => {
    const { db, original } = await seeded()
    const conflict = (await db.listConflicts(OWNER))[0]!
    await db.recordConflict({ ...conflict, resolvedAt: TIME })
    await db.updateNote(OWNER, ID, { ...edits, content: 'New submission' })
    const [submitted] = await db.preparePushBatch(OWNER)
    await db.recordConflict({ ...conflict, operationId: original.operationId })
    const controller = resolving(db, () => Promise.resolve(server(2)))
    const review = await controller.review(ID)
    expect(review.hasSubmission).toBe(true)
    await expect(controller.resolve(review, 'use_server')).rejects.toThrow(
      'submission is still pending',
    )
    await expect(controller.resolve(review, 'copy_local')).rejects.toThrow(
      'submission is still pending',
    )
    expect(await db.listOperations(OWNER)).toEqual([submitted])
  })

  it('stages a new version-checked operation and preserves a newer successor on rejection', async () => {
    const { db, original } = await seeded()
    const controller = resolving(db, () => Promise.resolve(server(2)))
    await controller.resolve(await controller.review(ID), 'apply_local')
    const [draft] = await db.listOperations(OWNER)
    expect(draft).toMatchObject({
      type: 'update',
      noteId: ID,
      baseVersion: 2,
      content: edits.content,
    })
    expect(draft?.operationId).not.toBe(original.operationId)
    const { operation: successor } = await db.updateNote(OWNER, ID, {
      ...edits,
      content: 'Later editor text',
    })
    expect(successor.dependsOnOperationId).toBe(draft?.operationId)
    const [submitted] = await db.preparePushBatch(OWNER)
    expect(submitted?.content).toBe(edits.content)
    await settle(db, submitted!, 'conflict', 3)
    expect(await db.getNote(OWNER, ID)).toMatchObject({
      localState: { content: 'Later editor text' },
    })
    expect(await db.listConflicts(OWNER)).toEqual([
      expect.objectContaining({
        resolvedAt: null,
        localContent: edits.content,
        resolution: expect.anything() as unknown,
      }),
    ])
    expect((await db.listConflicts(OWNER))[0]?.resolution).toMatchObject({
      state: 'failed',
      failure: 'conflict',
    })
    expect(await db.preparePushBatch(OWNER)).toEqual([])
  })

  it('does not retire original evidence until the linked acknowledgment commits', async () => {
    let fail = false
    const { db } = await seeded({
      beforePushResultsCommit: () => {
        if (fail) throw new Error('Simulated commit failure')
      },
    })
    const controller = resolving(db, () => Promise.resolve(server(2)))
    await controller.resolve(await controller.review(ID), 'apply_local')
    const [submission] = await db.preparePushBatch(OWNER)
    fail = true
    await expect(settle(db, submission!, 'applied', 3)).rejects.toThrow(
      'Simulated commit failure',
    )
    expect(await db.listOperations(OWNER)).toEqual([submission])
    const [unresolved] = await db.listConflicts(OWNER)
    expect(unresolved).toMatchObject({
      resolvedAt: null,
      resolution: { state: 'resolving' },
    })
    fail = false
    await db.applyBootstrap(OWNER, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 4,
      notes: [server(4)],
    })
    await settle(db, submission!, 'applied', 3, true)
    expect((await db.listConflicts(OWNER))[0]?.resolution?.state).toBe(
      'completed',
    )
    expect(await db.listOperations(OWNER)).toEqual([])
    expect(await db.getNote(OWNER, ID)).toMatchObject({
      acknowledgedVersion: 4,
      localState: { content: 'Remote text 4' },
    })
    expect((await db.getSyncState(OWNER))?.cursor).toBe(4)
  })

  it('copies a deleted original exactly once across tabs, a lost response, and reload', async () => {
    const { db, original } = await seeded()
    const otherTab = repository({ dbName: db.dbName })
    const first = resolving(db, () => Promise.resolve(null))
    const second = resolving(otherTab, () => Promise.resolve(null))
    const baseline = await first.review(ID)
    const results = await Promise.allSettled([
      first.resolve(baseline, 'copy_local'),
      second.resolve(baseline, 'copy_local'),
    ])
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(
      1,
    )
    const [queued] = await db.listOperations(OWNER)
    expect(queued).toMatchObject({
      type: 'create',
      title: edits.title,
      content: edits.content,
    })
    expect(queued?.noteId).not.toBe(ID)
    expect(queued?.operationId).not.toBe(original.operationId)
    expect(await db.listNotes(OWNER)).toHaveLength(2)
    expect((await db.listConflicts(OWNER))[0]?.resolvedAt).toBeNull()

    const payloads: PushRequest[] = []
    const fetch = vi.fn<typeof globalThis.fetch>((_url, init) => {
      if (typeof init?.body !== 'string')
        throw new Error('Expected push payload')
      const request = JSON.parse(init.body) as PushRequest
      payloads.push(request)
      if (payloads.length === 1)
        return Promise.reject(new TypeError('The response was lost'))
      return Promise.resolve(
        json({
          results: [
            {
              operation_id: queued?.operationId,
              outcome: 'applied',
              note_version: 1,
              sync_sequence: 3,
              replayed: true,
            },
          ],
        }),
      )
    })
    const apiClient = new RelayNoteApiClient({ fetchImplementation: fetch })
    const push = (repo: RelayNoteRepository) =>
      new PushSyncController({
        repository: repo,
        apiClient,
        getSession: () => session,
        maxTransientRetries: 0,
        isOnline: () => true,
      })
    await push(db).syncNow()
    expect((await db.listOperations(OWNER))[0]?.status).toBe('submitted')
    expect((await db.listConflicts(OWNER))[0]?.resolvedAt).toBeNull()
    await db.close()
    await otherTab.close()
    const reloaded = repository({ dbName: db.dbName })
    await push(reloaded).syncNow()
    expect(payloads).toHaveLength(2)
    expect(payloads[1]).toEqual(payloads[0])
    expect(await reloaded.listNotes(OWNER)).toMatchObject([
      { noteId: queued?.noteId, localState: edits, acknowledgedVersion: 1 },
    ])
    expect((await reloaded.listConflicts(OWNER))[0]?.resolution?.state).toBe(
      'completed',
    )
    expect((await reloaded.getSyncState(OWNER))?.cursor).toBe(1)
  })

  it('keeps a newer original edit actionable after the older text was copied', async () => {
    const { db } = await seeded()
    const controller = resolving(db, () => Promise.resolve(server(2)))
    await controller.resolve(await controller.review(ID), 'copy_local')
    const [copy] = await db.preparePushBatch(OWNER)
    const current = { ...edits, content: 'New edit during copy' }
    await db.updateNote(OWNER, ID, current)
    await settle(db, copy!, 'applied', 1)
    expect(await db.getNote(OWNER, copy!.noteId)).toMatchObject({
      localState: edits,
    })
    expect(await db.getNote(OWNER, ID)).toMatchObject({ localState: current })
    expect((await db.listConflicts(OWNER))[0]).toMatchObject({
      resolvedAt: null,
      resolution: { state: 'completed', newerLocalEdits: true },
    })
    expect(await db.preparePushBatch(OWNER)).toEqual([])
    await controller.resolve(await controller.review(ID), 'use_server')
    expect(await db.getNote(OWNER, ID)).toMatchObject({
      localState: { content: 'Remote text 2' },
    })
  })

  it('rejects stale local confirmation and refuses a review from a different account', async () => {
    const { db } = await seeded()
    let active = session
    const controller = resolving(
      db,
      () => Promise.resolve(server(2)),
      () => active,
    )
    const review = await controller.review(ID)
    await db.updateNote(OWNER, ID, {
      ...edits,
      content: 'Changed after comparison',
    })
    await expect(controller.resolve(review, 'use_server')).rejects.toThrow(
      'local conflict changed',
    )
    active = { ...session, userId: OTHER }
    await expect(controller.review(ID)).rejects.toThrow('no longer open')
    await expect(controller.resolve(review, 'copy_local')).rejects.toThrow(
      'another workspace',
    )
    expect(await db.listConflicts(OTHER)).toEqual([])
    expect(await db.getNote(OWNER, ID)).toMatchObject({
      localState: { content: 'Changed after comparison' },
    })
  })

  it('rolls back draft retirement if staging the separate note fails', async () => {
    const ids = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      ID,
      crypto.randomUUID(),
    ]
    const { db } = await seeded({ clock: { uuid: () => ids.shift()! } })
    await db.updateNote(OWNER, ID, { ...edits, content: 'A newer draft' })
    const originalQueue = await db.listOperations(OWNER)
    const controller = resolving(db, () => Promise.resolve(server(2)))
    await expect(
      controller.resolve(await controller.review(ID), 'copy_local'),
    ).rejects.toMatchObject({ name: 'ConstraintError' })
    expect(await db.listOperations(OWNER)).toEqual(originalQueue)
    expect((await db.listConflicts(OWNER))[0]?.resolution).toBeUndefined()
    expect(await db.listNotes(OWNER)).toMatchObject([
      { noteId: ID, localState: { content: 'A newer draft' } },
    ])
  })

  it('aborts an active confirmation on session teardown before any queue write', async () => {
    const { db } = await seeded()
    const getNote = vi
      .fn<RelayNoteApiClient['getNote']>()
      .mockResolvedValueOnce(server(2))
      .mockImplementationOnce(
        (_token, _note, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Stopped', 'AbortError')),
              { once: true },
            )
          }),
      )
    const controller = resolving(db, getNote)
    const review = await controller.review(ID)
    const pending = expect(
      controller.resolve(review, 'apply_local'),
    ).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(getNote).toHaveBeenCalledTimes(2))
    controller.stop()
    await pending
    expect(await db.listOperations(OWNER)).toEqual([])
    expect((await db.listConflicts(OWNER))[0]?.resolvedAt).toBeNull()
    expect(await db.getNote(OWNER, ID)).toMatchObject({ localState: edits })
  })
})
