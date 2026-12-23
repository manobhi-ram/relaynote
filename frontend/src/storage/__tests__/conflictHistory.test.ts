import 'fake-indexeddb/auto'
import { TEST_SYNC_GENERATION } from '../../test/syncGeneration'

import { afterEach, describe, expect, it } from 'vitest'
import { buildConflictExport } from '../../domain/conflictExport'
import { filterConflictHistory } from '../../domain/conflictHistory'
import type { ConflictRecord, ServerNote } from '../../domain/models'
import { RelayNoteRepository, type RepositoryOptions } from '../repository'

const OWNER = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const NOTE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CREATED = '2026-11-21T15:00:00Z'
const LOCAL = { title: 'Archive title', content: 'Original private text' }
const dbs: RelayNoteRepository[] = []

function repository(options: RepositoryOptions = {}) {
  const db = new RelayNoteRepository({
    dbName: crypto.randomUUID(),
    ...options,
  })
  dbs.push(db)
  return db
}

function server(version: number): ServerNote {
  return {
    id: NOTE,
    title: 'Server title',
    content: `Remote content ${version}`,
    version,
    created_at: CREATED,
    updated_at: CREATED,
  }
}

function conflict(overrides: Partial<ConflictRecord> = {}): ConflictRecord {
  return {
    userId: OWNER,
    conflictId: crypto.randomUUID(),
    noteId: NOTE,
    operationId: crypto.randomUUID(),
    kind: 'version_conflict',
    localTitle: LOCAL.title,
    localContent: LOCAL.content,
    baseVersion: 1,
    observedVersion: 2,
    createdAt: CREATED,
    resolvedAt: CREATED,
    ...overrides,
  }
}

async function archive(
  db: RelayNoteRepository,
  remote: ServerNote | null = server(2),
) {
  await db.applyBootstrap(OWNER, {
    generation: TEST_SYNC_GENERATION,
    snapshot_sequence: 1,
    notes: [server(1)],
  })
  const edit = await db.updateNote(OWNER, NOTE, LOCAL)
  const [frozen] = await db.preparePushBatch(OWNER)
  await db.applyPushResults(
    OWNER,
    [frozen!],
    [
      {
        operationId: edit.operation.operationId,
        outcome: 'conflict',
        noteVersion: 2,
        syncSequence: null,
        replayed: false,
      },
    ],
  )
  const review = await db.readConflictComparison(OWNER, NOTE)
  await db.beginConflictResolution(OWNER, review, remote, 'use_server')
  return review.conflict.conflictId
}

afterEach(async () => {
  for (const db of dbs.splice(0).reverse()) await db.close()
})

describe('Conflict history in IndexedDB', () => {
  it('lists open and resolved evidence, keeps remote sources distinct, and filters within the owner', async () => {
    const db = repository()
    const id = await archive(db)
    const open = conflict({
      localTitle: 'Open here',
      resolvedAt: null,
      observedVersion: null,
    })
    await db.recordConflict(open)
    await db.recordConflict(
      conflict({ userId: OTHER, localTitle: 'Other account' }),
    )
    await db.applyBootstrap(OWNER, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 3,
      notes: [server(3)],
    })
    const history = await db.listConflictHistory(OWNER)
    expect(history).toHaveLength(2)
    expect(
      filterConflictHistory(history, 'resolved', 'original PRIVATE'),
    ).toMatchObject([
      {
        record: {
          conflictId: id,
          resolution: { remote: { state: 'present', note: server(2) } },
        },
        latestCached: { state: 'present', note: server(3) },
        removalBlocked: false,
      },
    ])
    expect(filterConflictHistory(history, 'open', 'open here')).toMatchObject([
      { record: { conflictId: open.conflictId }, removalBlocked: true },
    ])
    expect(filterConflictHistory(history, 'all', 'Other account')).toEqual([])
  })

  it('creates a separate draft for a deleted original and reopens it after reload', async () => {
    const db = repository()
    const id = await archive(db, null)
    expect(await db.listNotes(OWNER)).toEqual([])
    const initial = await db.restoreConflictText(OWNER, id, 'original')
    expect(initial.created).toBe(true)
    expect(initial.noteId).not.toBe(NOTE)
    const [create] = await db.listOperations(OWNER)
    expect(create).toMatchObject({
      type: 'create',
      title: LOCAL.title,
      content: LOCAL.content,
      baseVersion: null,
    })
    expect(create?.operationId).not.toBe(id)
    expect(await db.getNote(OWNER, NOTE)).toMatchObject({
      serverAbsent: true,
      localState: { deleted: true },
    })
    await db.close()
    const reopened = repository({ dbName: db.dbName })
    expect(await reopened.restoreConflictText(OWNER, id, 'original')).toEqual({
      noteId: initial.noteId,
      created: false,
    })
    expect(await reopened.listOperations(OWNER)).toEqual([create])
    expect((await reopened.listConflicts(OWNER))[0]?.localContent).toBe(
      LOCAL.content,
    )
  })

  it('commits one recovery across two connections and keeps reviewed text separately recoverable', async () => {
    const db = repository()
    const otherTab = repository({ dbName: db.dbName })
    const record = conflict({
      resolution: {
        action: 'use_server',
        state: 'completed',
        coveredConflictIds: [],
        source: {
          title: 'Later title',
          content: 'Reviewed text',
          updatedAt: CREATED,
          deleted: false,
        },
      },
    })
    await db.recordConflict(record)
    const copies = await Promise.all([
      db.restoreConflictText(OWNER, record.conflictId, 'original'),
      otherTab.restoreConflictText(OWNER, record.conflictId, 'original'),
    ])
    expect(copies.filter((copy) => copy.created)).toHaveLength(1)
    expect(copies[0]?.noteId).toBe(copies[1]?.noteId)
    const reviewed = await db.restoreConflictText(
      OWNER,
      record.conflictId,
      'reviewed',
    )
    expect(reviewed.noteId).not.toBe(copies[0]?.noteId)
    expect(await db.getNote(OWNER, reviewed.noteId)).toMatchObject({
      localState: { content: 'Reviewed text' },
    })
  })

  it('blocks restore during an active resolution and allows it after the durable acknowledgment', async () => {
    const db = repository()
    await db.applyBootstrap(OWNER, {
      generation: TEST_SYNC_GENERATION,
      snapshot_sequence: 1,
      notes: [server(1)],
    })
    await db.updateNote(OWNER, NOTE, LOCAL)
    const [first] = await db.preparePushBatch(OWNER)
    await db.applyPushResults(
      OWNER,
      [first!],
      [
        {
          operationId: first!.operationId,
          outcome: 'conflict',
          noteVersion: 2,
          syncSequence: null,
          replayed: false,
        },
      ],
    )
    const comparison = await db.readConflictComparison(OWNER, NOTE)
    const id = comparison.conflict.conflictId
    await db.beginConflictResolution(
      OWNER,
      comparison,
      server(2),
      'apply_local',
    )
    const [resolution] = await db.preparePushBatch(OWNER)
    await expect(db.restoreConflictText(OWNER, id, 'original')).rejects.toThrow(
      'Only resolved',
    )
    await expect(db.removeConflictEvidence(OWNER, [id])).rejects.toThrow(
      'still needed',
    )
    await db.applyPushResults(
      OWNER,
      [resolution!],
      [
        {
          operationId: resolution!.operationId,
          outcome: 'applied',
          noteVersion: 3,
          syncSequence: 3,
          replayed: false,
        },
      ],
    )
    expect((await db.restoreConflictText(OWNER, id, 'original')).created).toBe(
      true,
    )
  })

  it('removes only selected evidence without reblocking edits or changing independent recovery operations', async () => {
    const db = repository()
    const id = await archive(db)
    const unselected = conflict()
    await db.recordConflict(unselected)
    const recovered = await db.restoreConflictText(OWNER, id, 'original')
    const pending = await db.listOperations(OWNER)
    await db.removeConflictEvidence(OWNER, [id])
    expect(await db.listConflicts(OWNER)).toEqual([unselected])
    expect(await db.listOperations(OWNER)).toEqual(pending)
    expect(await db.getNote(OWNER, recovered.noteId)).toBeDefined()
    const terminal = (await db.listOperations(OWNER, true)).find(
      (operation) => operation.operationId === id,
    )
    expect(terminal?.conflictEvidenceRemoved).toBe(true)
    expect(terminal?.content).toBeUndefined()
    const update = await db.updateNote(OWNER, NOTE, {
      title: 'Current edit',
      content: 'Continuing normally',
    })
    expect(update.operation.baseVersion).toBe(2)
    expect(update.operation.dependsOnOperationId).toBeUndefined()
    expect((await db.getSyncState(OWNER))?.cursor).toBe(1)
    await db.close()
    expect(
      await repository({ dbName: db.dbName }).listConflicts(OWNER),
    ).toEqual([unselected])
  })

  it('rejects bulk removal when any selected record is open, missing, or has an ambiguous submission', async () => {
    const db = repository()
    const id = await archive(db)
    const open = conflict({ resolvedAt: null })
    const foreign = conflict({ userId: OTHER })
    await db.recordConflict(open)
    await db.recordConflict(foreign)
    await expect(
      db.removeConflictEvidence(OWNER, [id, open.conflictId]),
    ).rejects.toThrow('still needed')
    await expect(
      db.removeConflictEvidence(OWNER, [id, foreign.conflictId]),
    ).rejects.toThrow('no longer available')
    await expect(db.restoreConflictText(OTHER, id, 'original')).rejects.toThrow(
      'Only resolved',
    )
    // Reconcile the unrelated open example before starting a new submission.
    await db.recordConflict({ ...open, resolvedAt: CREATED })
    await db.updateNote(OWNER, NOTE, {
      title: 'Editing again',
      content: 'May already be on server',
    })
    const submitted = await db.preparePushBatch(OWNER)
    expect(submitted).toHaveLength(1)
    await expect(db.removeConflictEvidence(OWNER, [id])).rejects.toThrow(
      'still needed',
    )
    expect(await db.listOperations(OWNER)).toEqual(submitted)
    expect(await db.listConflicts(OTHER)).toEqual([foreign])
    expect(await db.listConflicts(OWNER)).toHaveLength(2)
  })

  it('rolls back staged recovery and removal, including the terminal receipt', async () => {
    let fail = false
    const db = repository({
      beforeHistoryCommit: () => {
        if (fail) throw new Error('Injected IndexedDB failure')
      },
    })
    const id = await archive(db)
    const notes = await db.listNotes(OWNER, true)
    const operations = await db.listOperations(OWNER, true)
    const evidence = await db.listConflicts(OWNER)
    fail = true
    await expect(db.restoreConflictText(OWNER, id, 'original')).rejects.toThrow(
      'Injected IndexedDB failure',
    )
    await expect(db.removeConflictEvidence(OWNER, [id])).rejects.toThrow(
      'Injected IndexedDB failure',
    )
    expect(await db.listNotes(OWNER, true)).toEqual(notes)
    expect(await db.listOperations(OWNER, true)).toEqual(operations)
    expect(await db.listConflicts(OWNER)).toEqual(evidence)
  })
})

describe('conflict history export', () => {
  it('exports allowlisted fields, omits missing evidence, and labels known sources', async () => {
    const db = repository()
    const id = await archive(db)
    const [entry] = await db.listConflictHistory(OWNER)
    const withExtraFields = {
      ...entry!,
      record: {
        ...entry!.record,
        accessToken: 'should-never-export',
        password: 'private-field',
      },
    }
    const result = buildConflictExport(
      OWNER,
      [withExtraFields],
      new Date(CREATED),
    )
    const json = JSON.stringify(result)
    expect(result).toMatchObject({
      format: 'relaynote-conflict-history',
      schema_version: 1,
      conflicts: [
        {
          conflict_id: id,
          original_note_id: NOTE,
          local: LOCAL,
          remote: {
            reviewed_at_resolution: { state: 'present', note: server(2) },
          },
        },
      ],
    })
    for (const field of [
      'archived_at_conflict',
      OWNER,
      'should-never-export',
      'private-field',
    ])
      expect(json).not.toContain(field)
  })

  it('rejects another owner, malformed values and remote snapshots for another note', () => {
    const row = conflict()
    expect(() =>
      buildConflictExport(OTHER, [{ record: row, removalBlocked: false }]),
    ).toThrow('workspace')
    expect(() =>
      buildConflictExport(OWNER, [
        { record: { ...row, observedVersion: -1 }, removalBlocked: false },
      ]),
    ).toThrow('version')
    expect(() =>
      buildConflictExport(OWNER, [
        {
          record: row,
          latestCached: { state: 'present', note: { ...server(2), id: OTHER } },
          removalBlocked: false,
        },
      ]),
    ).toThrow('server comparison')
  })
})
