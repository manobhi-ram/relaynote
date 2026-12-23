import { TEST_SYNC_GENERATION } from '../src/test/syncGeneration'
import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'

const repositoryModule = '/src/storage/repository.ts'
const lockModule = '/src/sync/workspaceLock.ts'
const fixture = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  title: 'Browser transaction fixture',
  content: 'Committed baseline',
  version: 1,
  created_at: '2026-11-21T15:00:00Z',
  updated_at: '2026-11-21T15:00:00Z',
}

test('a failed IndexedDB pull rolls back its note and pinned cursor together', async ({
  page,
}) => {
  await page.goto('/')
  const state = await page.evaluate(
    async ({ module, fixture, owner, dbName, generation }) => {
      const { RelayNoteRepository } = (await import(
        module
      )) as typeof import('../src/storage/repository')
      let injectFailure = true
      const repository = new RelayNoteRepository({
        dbName,
        beforePullCommit: () => {
          if (injectFailure) throw new Error('Injected browser commit failure')
        },
      })
      await repository.applyBootstrap(owner, {
        generation,
        snapshot_sequence: 1,
        notes: [fixture],
      })
      const baseline = await repository.getSyncState(owner)
      if (!baseline) throw new Error('Bootstrap cursor was not stored')
      const pull = {
        changes: [
          {
            sequence: 2,
            note_id: fixture.id,
            note_version: 2,
            change_type: 'updated' as const,
            changed_at: fixture.updated_at,
          },
        ],
        next_sequence: 2,
        snapshot_sequence: 3,
        has_more: true,
      }
      const projections = [
        {
          noteId: fixture.id,
          note: { ...fixture, version: 2, content: 'Committed newer text' },
        },
      ]
      const failure = await repository
        .applyPullPage(baseline, pull, projections)
        .then(
          () => null,
          (error: Error) => error.message,
        )
      const read = async () => ({
        cursor: await repository.getSyncState(owner),
        content: (await repository.getNote(owner, fixture.id))?.serverState
          ?.content,
      })
      const rolledBack = await read()
      injectFailure = false
      await repository.applyPullPage(baseline, pull, projections)
      return { failure, rolledBack, committed: await read() }
    },
    {
      module: repositoryModule,
      fixture,
      owner: randomUUID(),
      dbName: randomUUID(),
      generation: TEST_SYNC_GENERATION,
    },
  )
  expect(state.failure).toBe('Injected browser commit failure')
  expect(state.rolledBack).toMatchObject({
    cursor: {
      cursor: 1,
      pinnedAfterSequence: null,
      pinnedSnapshotSequence: null,
    },
    content: fixture.content,
  })
  expect(state.committed).toMatchObject({
    cursor: { cursor: 2, pinnedAfterSequence: 1, pinnedSnapshotSequence: 3 },
    content: 'Committed newer text',
  })
})

async function holdLock(page: Page, key: string) {
  return page.evaluate(
    async ({ module, key }) => {
      const { withWorkspaceLock } = (await import(
        module
      )) as typeof import('../src/sync/workspaceLock')
      await withWorkspaceLock(key, new AbortController().signal, async () => {
        if (document.body.dataset.workspaceLock === 'released') return
        document.body.dataset.workspaceLock = 'held'
        await new Promise<void>((resolve) => {
          window.addEventListener(
            'release-test-workspace-lock',
            () => resolve(),
            { once: true },
          )
        })
      })
    },
    { module: lockModule, key },
  )
}

test('the workspace lock coordinates tabs where the browser supplies Web Locks', async ({
  page,
  context,
}, testInfo) => {
  const other = await context.newPage()
  await Promise.all([page.goto('/'), other.goto('/')])
  const key = randomUUID()
  const native = await page.evaluate(
    () => typeof navigator.locks?.query === 'function',
  )
  testInfo.annotations.push({
    type: 'workspace-lock',
    description: native ? 'native Web Locks' : 'per-tab fallback',
  })
  const first = holdLock(page, key)
  let second: Promise<void> | undefined
  try {
    await expect(page.locator('body')).toHaveAttribute(
      'data-workspace-lock',
      'held',
    )
    second = holdLock(other, key)
    if (native) {
      await expect
        .poll(() =>
          other.evaluate(
            async (name) =>
              (await navigator.locks.query()).pending?.some(
                (lock) => lock.name === name,
              ),
            `relaynote:sync:${key}`,
          ),
        )
        .toBe(true)
      await expect(other.locator('body')).not.toHaveAttribute(
        'data-workspace-lock',
        'held',
      )
      await page.evaluate(() =>
        window.dispatchEvent(new Event('release-test-workspace-lock')),
      )
      await first
    }
    await expect(other.locator('body')).toHaveAttribute(
      'data-workspace-lock',
      'held',
    )
  } finally {
    await Promise.all(
      [page, other].map((tab) =>
        tab.evaluate(() => {
          // A queued callback may start only after the other tab releases.
          document.body.dataset.workspaceLock = 'released'
          window.dispatchEvent(new Event('release-test-workspace-lock'))
        }),
      ),
    )
    await Promise.all([first, second])
  }
})

test('two tabs can reserve only one resolution and keep the local edit recoverable', async ({
  page,
  context,
}) => {
  const other = await context.newPage()
  await Promise.all([page.goto('/'), other.goto('/')])
  const args = {
    module: repositoryModule,
    fixture,
    owner: randomUUID(),
    dbName: randomUUID(),
    generation: TEST_SYNC_GENERATION,
  }
  await page.evaluate(
    async ({ module, fixture, owner, dbName, generation }) => {
      const { RelayNoteRepository } = (await import(
        module
      )) as typeof import('../src/storage/repository')
      const repository = new RelayNoteRepository({ dbName })
      await repository.applyBootstrap(owner, {
        generation,
        snapshot_sequence: 1,
        notes: [fixture],
      })
      const operationId = crypto.randomUUID()
      await repository.recordConflict({
        userId: owner,
        noteId: fixture.id,
        operationId,
        conflictId: operationId,
        kind: 'version_conflict',
        baseVersion: 1,
        observedVersion: 2,
        localContent: 'Preserved evidence',
        createdAt: fixture.updated_at,
        resolvedAt: null,
      })
    },
    args,
  )
  const attempts = await Promise.all(
    [page, other].map((tab) =>
      tab.evaluate(async ({ module, fixture, owner, dbName }) => {
        const { RelayNoteRepository } = (await import(
          module
        )) as typeof import('../src/storage/repository')
        const repository = new RelayNoteRepository({ dbName })
        const review = await repository.readConflictComparison(
          owner,
          fixture.id,
        )
        if (!review) throw new Error('Missing comparison')
        return repository
          .beginConflictResolution(
            owner,
            review,
            { ...fixture, version: 2 },
            'copy_local',
          )
          .then(
            ({ operation }) => ({ operationId: operation?.operationId }),
            (error: Error) => ({ blocked: error.name }),
          )
      }, args),
    ),
  )
  expect(
    attempts.filter((item) => 'operationId' in item && item.operationId),
  ).toHaveLength(1)
  expect(
    attempts.filter(
      (item) => 'blocked' in item && item.blocked === 'ConflictResolutionError',
    ),
  ).toHaveLength(1)
  await other.reload()
  const stored = await other.evaluate(async ({ module, owner, dbName }) => {
    const { RelayNoteRepository } = (await import(
      module
    )) as typeof import('../src/storage/repository')
    const repository = new RelayNoteRepository({ dbName })
    return {
      queue: await repository.listOperations(owner),
      history: await repository.listConflicts(owner),
      other: await repository.listConflicts(crypto.randomUUID()),
    }
  }, args)
  expect(stored.queue).toHaveLength(1)
  expect(stored.history).toMatchObject([
    {
      localContent: 'Preserved evidence',
      resolvedAt: null,
      resolution: {
        state: 'resolving',
        operationId: stored.queue[0]?.operationId,
      },
    },
  ])
  expect(stored.other).toEqual([])
})
