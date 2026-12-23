import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { RelayNoteApiClient, SYNC_GENERATION_HEADER } from '../api'
import type { AuthSession } from '../auth'
import { RelayNoteRepository } from '../storage'
import { TEST_SYNC_GENERATION } from '../test/syncGeneration'
import { PushSyncController } from './PushSyncController'
import { recoveryExport } from './recovery'

const owner = '11111111-1111-4111-8111-111111111111'
const nextHistory = 'dbfc5420-3e37-4ecc-99e8-71ae883de5fc'
const session: AuthSession = {
  userId: owner,
  email: 'recovery@example.com',
  accessToken: 'synthetic-session',
  expiresAt: Infinity,
}
const databases: RelayNoteRepository[] = []

afterEach(async () => {
  for (const db of databases.splice(0)) await db.deleteDatabase()
})

it('quarantines old receipts, frozen payloads, drafts and conflict evidence across reload', async () => {
  const repository = new RelayNoteRepository({ dbName: crypto.randomUUID() })
  databases.push(repository)
  await repository.initializeWorkspace(owner, session.email)
  await repository.applyBootstrap(owner, {
    generation: TEST_SYNC_GENERATION,
    snapshot_sequence: 3,
    notes: [],
  })

  const create = (title: string) =>
    repository.createNote(owner, { title, content: title })
  async function settle(title: string, outcome: 'applied' | 'conflict') {
    await create(title)
    const [submitted] = await repository.preparePushBatch(owner)
    if (!submitted) throw new Error('Expected a frozen test operation')
    await repository.applyPushResults(
      owner,
      [submitted],
      [
        {
          operationId: submitted.operationId,
          outcome,
          noteVersion: 1,
          syncSequence: outcome === 'applied' ? 4 : null,
          replayed: false,
        },
      ],
    )
    return submitted
  }
  const surviving = await settle('Confirmed receipt', 'applied')
  const acknowledged = await settle('Acknowledged but lost', 'applied')
  await settle('Existing conflict evidence', 'conflict')
  await create('Submitted with no response')
  const [unknown] = await repository.preparePushBatch(owner)
  if (!unknown) throw new Error('Expected an unresolved frozen operation')
  await create('Never submitted')
  const position = (await repository.getSyncState(owner))!
  const beforeOperations = await repository.listOperations(owner, true)
  const beforeConflicts = await repository.listConflicts(owner)
  const beforeNotes = await repository.listNotes(owner, true)
  expect(beforeConflicts).toHaveLength(1)

  const fetch = vi.fn<typeof globalThis.fetch>((resource, init) => {
    const path =
      typeof resource === 'string'
        ? resource
        : resource instanceof Request
          ? resource.url
          : resource.href
    if (path.endsWith('/sync/bootstrap'))
      return Promise.resolve(
        Response.json({
          generation: nextHistory,
          snapshot_sequence: 3,
          notes: [],
        }),
      )
    if (path.endsWith('/sync/push')) {
      expect(new Headers(init?.headers).get(SYNC_GENERATION_HEADER)).toBe(
        TEST_SYNC_GENERATION,
      )
      return Promise.resolve(
        Response.json(
          {
            detail: {
              code: 'sync_generation_mismatch',
              generation: nextHistory,
            },
          },
          { status: 409 },
        ),
      )
    }
    expect(path).toContain('/sync/recovery/receipts')
    expect(new Headers(init?.headers).get(SYNC_GENERATION_HEADER)).toBe(
      nextHistory,
    )
    return Promise.resolve(
      Response.json({
        receipts: [
          {
            operation_id: surviving.operationId,
            outcome: 'applied',
            note_version: 1,
            sync_sequence: 4,
            replayed: true,
          },
        ],
      }),
    )
  })
  const api = new RelayNoteApiClient({ fetchImplementation: fetch })
  const first = new PushSyncController({
    repository,
    apiClient: api,
    getSession: () => session,
    isOnline: () => true,
  })
  // Use an already frozen operation so refusal cannot be confused with a new
  // submission. The pending draft remains unsubmitted.
  await repository.requireSyncRecovery(owner, TEST_SYNC_GENERATION, nextHistory)
  expect((await first.syncNow()).errorCode).toBe('sync_recovery_required')
  expect(fetch).not.toHaveBeenCalled()
  await repository.close()
  const reloaded = new RelayNoteRepository({ dbName: repository.dbName })
  expect(await reloaded.getSyncState(owner)).toMatchObject({
    ...position,
    recoveryRequired: { serverGeneration: nextHistory },
  })
  const old = await reloaded.readSyncRecovery(owner)
  expect(
    Object.fromEntries(
      old.operations.map((entry) => [entry.operationId, entry]),
    ),
  ).toEqual(
    Object.fromEntries(
      beforeOperations.map((entry) => [entry.operationId, entry]),
    ),
  )
  expect(old.conflicts).toEqual(beforeConflicts)
  expect(
    Object.fromEntries(old.notes.map((entry) => [entry.noteId, entry])),
  ).toEqual(
    Object.fromEntries(beforeNotes.map((entry) => [entry.noteId, entry])),
  )
  await expect(reloaded.readSyncRecovery('different-owner')).rejects.toThrow()
  await expect(
    reloaded.applyPullPage(
      position,
      {
        next_sequence: 4,
        snapshot_sequence: 4,
        has_more: false,
        changes: [],
      },
      [],
    ),
  ).rejects.toThrow('needs recovery')
  await expect(
    reloaded.applyPushResults(
      owner,
      [unknown],
      [
        {
          operationId: unknown.operationId,
          outcome: 'applied',
          noteVersion: 1,
          syncSequence: 5,
          replayed: false,
        },
      ],
    ),
  ).rejects.toThrow('needs recovery')
  await expect(
    reloaded.applyBootstrap(owner, {
      generation: nextHistory,
      snapshot_sequence: 1,
      notes: [],
    }),
  ).rejects.toThrow('needs recovery')

  const bundle = await recoveryExport(old, session, () => true, api)
  const byId = new Map(
    bundle.operations.map(({ operation, disposition }) => [
      operation.operationId,
      disposition,
    ]),
  )
  expect(byId.get(surviving.operationId)).toBe(
    'confirmed_applied_in_restored_history',
  )
  expect(byId.get(acknowledged.operationId)).toBe(
    'acknowledged_survival_uncertain',
  )
  expect(byId.get(unknown.operationId)).toBe('submitted_outcome_unknown')
  expect([...byId.values()]).toContain('never_submitted')
  expect(JSON.stringify(bundle)).not.toContain(session.accessToken)
  expect(await reloaded.readSyncRecovery(owner)).toEqual(old)
  await reloaded.close()
})
