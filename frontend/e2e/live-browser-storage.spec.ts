import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { failureScreenshot, trace } from './qualification'
import type { PendingOperationRecord } from '../src/domain/models'
import { TEST_SYNC_GENERATION } from '../src/test/syncGeneration'

test.use({ trace: 'off', screenshot: 'off' })
test.skip(
  process.env.RELAYNOTE_LIVE_E2E !== '1',
  'Requires live FastAPI and PostgreSQL.',
)

test.afterEach(async ({ page }) => failureScreenshot(page))

const modules = {
  storage: '/src/storage/repository.ts',
  api: '/src/api/client.ts',
  lock: '/src/sync/workspaceLock.ts',
}
const body = 'Synthetic text preserved after a failed browser commit'

const restoreTest = test.extend<{
  restoredBrowser: { page: Page; record: ReturnType<typeof trace> }
}>({
  restoredBrowser: [
    async ({ page }, use) => {
      const record = trace(page, 'reader')
      const email = `history-${randomUUID()}@example.com`
      await authenticate(page, email, randomUUID(), true)
      await use({ page, record })
    },
    // Registration, login and initial bootstrap used 24 seconds in the
    // qualification trace. Bound that setup independently of recovery.
    { timeout: 60_000 },
  ],
})

restoreTest(
  'a stale history is rejected by FastAPI and quarantined across IndexedDB reloads',
  async ({ restoredBrowser: { page, record } }) => {
    record('authenticated workspace visible')
    // The first online sync can still inspect its initially empty queue until
    // that pull commits. Stage the old workspace with the app offline.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        value: false,
      })
      window.dispatchEvent(new Event('offline'))
    })
    await expect(page.getByText('Offline', { exact: true })).toBeVisible()
    const staleGeneration = TEST_SYNC_GENERATION
    const frozen = await page.evaluate(
      async ({ modules, staleGeneration }) => {
        const { RelayNoteRepository } = (await import(
          modules.storage
        )) as typeof import('../src/storage/repository')
        const { withWorkspaceLock } = (await import(
          modules.lock
        )) as typeof import('../src/sync/workspaceLock')
        const session = JSON.parse(
          sessionStorage.getItem('relaynote.auth.session.v1')!,
        ) as { userId: string }
        const repository = new RelayNoteRepository()
        try {
          return await withWorkspaceLock(
            `${repository.dbName}:${session.userId}`,
            new AbortController().signal,
            async () => {
              const state = (await repository.getSyncState(session.userId))!
              if (
                state.generation === staleGeneration ||
                !state.bootstrapComplete
              )
                throw new Error('Expected a distinct live server generation')
              await repository.createNote(session.userId, {
                title: 'Older device note',
                content: 'Uncertain text must remain available',
              })
              const [operation] = await repository.preparePushBatch(
                session.userId,
              )
              if (!operation)
                throw new Error('Expected a frozen test operation')
              // Seed a device whose durable state was written before the restore.
              const request = indexedDB.open(repository.dbName)
              const database = await new Promise<IDBDatabase>(
                (resolve, reject) => {
                  request.onsuccess = () => resolve(request.result)
                  request.onerror = () =>
                    reject(
                      request.error ?? new Error('Could not open IndexedDB'),
                    )
                },
              )
              const transaction = database.transaction(
                ['syncStates', 'operations'],
                'readwrite',
              )
              transaction
                .objectStore('syncStates')
                .put({ ...state, cursor: 9, generation: staleGeneration })
              transaction
                .objectStore('operations')
                .put({ ...operation, generation: staleGeneration })
              await new Promise<void>((resolve, reject) => {
                transaction.oncomplete = () => resolve()
                transaction.onabort = () =>
                  reject(
                    transaction.error ??
                      new Error('Could not seed old history'),
                  )
              })
              database.close()
              return operation.operationId
            },
          )
        } finally {
          await repository.close()
        }
      },
      { modules, staleGeneration },
    )

    record('stale storage transaction committed')
    // Reload restores the real navigator state. Match the request independently
    // of its status so an incorrect status fails immediately.
    const [refusal] = await Promise.all([
      page.waitForResponse((response) =>
        response.url().endsWith('/api/v1/sync/push'),
      ),
      page.reload({ waitUntil: 'domcontentloaded' }),
    ])
    record('first reload returned')
    expect(refusal.status()).toBe(409)
    const rejection: unknown = await refusal.json()
    expect(rejection).toMatchObject({
      detail: { code: 'sync_generation_mismatch' },
    })
    await expect(page.getByRole('alert')).toContainText(
      'Synchronization needs recovery',
    )
    record('recovery UI visible')
    let subsequentPushes = 0
    page.on('request', (request) => {
      if (request.url().endsWith('/api/v1/sync/push')) subsequentPushes += 1
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    record('second reload returned')
    await expect(page.getByRole('alert')).toContainText(
      'Synchronization needs recovery',
    )
    await expect(page.getByLabel('Note content')).toHaveValue(
      'Uncertain text must remain available',
    )

    const result = await page.evaluate(async (modulePath) => {
      const { RelayNoteRepository } = (await import(
        modulePath
      )) as typeof import('../src/storage/repository')
      const session = JSON.parse(
        sessionStorage.getItem('relaynote.auth.session.v1')!,
      ) as { userId: string; accessToken: string }
      const repository = new RelayNoteRepository()
      const evidence = await repository.readSyncRecovery(session.userId)
      await repository.close()
      const response = await fetch('/api/v1/sync/bootstrap', {
        headers: { Authorization: `Bearer ${session.accessToken}` },
      })
      return {
        state: evidence.state,
        operations: evidence.operations,
        snapshot:
          (await response.json()) as import('../src/api/contracts').BootstrapResponse,
      }
    }, modules.storage)
    expect(result.state).toMatchObject({
      cursor: 9,
      generation: staleGeneration,
      recoveryRequired: { serverGeneration: result.snapshot.generation },
    })
    expect(result.operations).toMatchObject([
      {
        operationId: frozen,
        status: 'submitted',
        generation: staleGeneration,
        content: 'Uncertain text must remain available',
      },
    ])
    expect(result.snapshot).toMatchObject({ snapshot_sequence: 0, notes: [] })
    expect(subsequentPushes).toBe(0)
  },
)

async function authenticate(
  page: Page,
  email: string,
  password: string,
  register = false,
) {
  await test.step('Load sign-in form in active tab', async () => {
    await page.bringToFront()
    await page.goto('/', { waitUntil: 'domcontentloaded' })
    await expect(page.getByLabel('Email')).toBeVisible()
  })
  if (register) await page.getByRole('tab', { name: 'Register' }).click()
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(password)
  await page
    .getByRole('button', { name: register ? 'Create account' : 'Sign in' })
    .click()
  await expect(page.getByRole('heading', { name: 'Your notes' })).toBeVisible({
    timeout: 20_000,
  })
}

async function sendFromTab(
  page: Page,
  operation: PendingOperationRecord,
  failCommit: boolean,
) {
  return page.evaluate(
    async ({ modules, operation, failCommit }) => {
      const { RelayNoteRepository } = (await import(
        modules.storage
      )) as typeof import('../src/storage/repository')
      const { RelayNoteApiClient } = (await import(
        modules.api
      )) as typeof import('../src/api/client')
      const { withWorkspaceLock } = (await import(
        modules.lock
      )) as typeof import('../src/sync/workspaceLock')
      const session = JSON.parse(
        sessionStorage.getItem('relaynote.auth.session.v1') ?? 'null',
      ) as import('../src/auth/session').AuthSession | null
      if (!session || session.userId !== operation.userId)
        throw new Error('Missing same-owner test session')
      const repository = new RelayNoteRepository({
        beforePushResultsCommit: () => {
          if (failCommit)
            throw new Error('Injected IndexedDB rollback after remote commit')
        },
      })
      const api = new RelayNoteApiClient()
      if (navigator.locks) throw new Error('Expected the per-tab lock fallback')
      return withWorkspaceLock(
        `${repository.dbName}:${session.userId}`,
        new AbortController().signal,
        async () => {
          const {
            results: [result],
          } = await api.push(
            session.accessToken,
            {
              operations: [
                {
                  type: 'create',
                  note_id: operation.noteId,
                  operation_id: operation.operationId,
                  title: operation.title ?? '',
                  content: operation.content,
                },
              ],
            },
            { generation: operation.generation },
          )
          const commit = await repository
            .applyPushResults(
              session.userId,
              [operation],
              [
                {
                  operationId: result.operation_id,
                  outcome: result.outcome,
                  noteVersion: result.note_version,
                  syncSequence: result.sync_sequence,
                  replayed: result.replayed,
                },
              ],
            )
            .then(
              (summary) => ({ applied: summary.applied }),
              (error: Error) => ({ failure: error.message }),
            )
          return {
            result,
            commit,
            note: await repository.getNote(session.userId, operation.noteId),
            cursor: (await repository.getSyncState(session.userId))?.cursor,
            queue: await repository.listOperations(session.userId, true),
          }
        },
      )
    },
    { modules, operation, failCommit },
  )
}

test('after server commit and local rollback, two tabs can settle identical frozen retries safely', async ({
  page,
  context,
}) => {
  test.setTimeout(90_000)
  const second = await context.newPage()
  const email = `storage-${randomUUID()}@example.com`
  const password = randomUUID()
  await authenticate(page, email, password, true)
  await authenticate(second, email, password)
  // Keep real HTTP available to the injected test driver, while the mounted
  // app is offline. Run two submitters without cross-tab lock coordination.
  for (const tab of [page, second]) {
    await tab.addInitScript(() => {
      Object.defineProperty(navigator, 'onLine', {
        value: false,
        configurable: true,
      })
      Object.defineProperty(navigator, 'locks', {
        value: undefined,
        configurable: true,
      })
    })
    await tab.reload()
    await expect(tab.getByText('Offline', { exact: true })).toBeVisible()
  }
  const operation = await page.evaluate(
    async ({ modules, body }) => {
      const { RelayNoteRepository } = (await import(
        modules.storage
      )) as typeof import('../src/storage/repository')
      const session = JSON.parse(
        sessionStorage.getItem('relaynote.auth.session.v1') ?? 'null',
      ) as import('../src/auth/session').AuthSession | null
      if (!session) throw new Error('Missing test session')
      const repository = new RelayNoteRepository()
      await repository.createNote(session.userId, {
        title: 'Local rollback fixture',
        content: body,
      })
      const [frozen] = await repository.preparePushBatch(session.userId)
      if (!frozen) throw new Error('Missing frozen operation')
      return frozen
    },
    { modules, body },
  )
  const interrupted = await sendFromTab(page, operation, true)
  expect(interrupted.result).toMatchObject({
    outcome: 'applied',
    replayed: false,
    note_version: 1,
    sync_sequence: 1,
  })
  expect(interrupted.commit).toEqual({
    failure: 'Injected IndexedDB rollback after remote commit',
  })
  expect(interrupted.queue).toEqual([operation])
  expect(interrupted.note).toMatchObject({
    acknowledgedVersion: null,
    localState: { content: body },
  })
  expect(interrupted.cursor).toBe(0)
  await page.reload()
  const retries = await Promise.all(
    [page, second].map((tab) => sendFromTab(tab, operation, false)),
  )
  expect(retries.map(({ commit }) => commit)).toEqual(
    expect.arrayContaining([{ applied: 1 }, { applied: 0 }]),
  )
  for (const retry of retries) {
    expect(retry.result).toEqual({ ...interrupted.result, replayed: true })
    expect(retry.cursor).toBe(0)
    expect(retry.queue).toMatchObject([
      {
        operationId: operation.operationId,
        status: 'applied',
        result: { syncSequence: 1 },
      },
    ])
    expect(retry.note).toMatchObject({
      acknowledgedVersion: 1,
      localState: { content: body },
    })
  }
  const remote = await second.evaluate(
    async ({ modules }) => {
      const { RelayNoteApiClient } = (await import(
        modules.api
      )) as typeof import('../src/api/client')
      const session = JSON.parse(
        sessionStorage.getItem('relaynote.auth.session.v1') ?? 'null',
      ) as import('../src/auth/session').AuthSession | null
      if (!session) throw new Error('Missing test session')
      return new RelayNoteApiClient().bootstrap(session.accessToken)
    },
    { modules },
  )
  expect(remote.snapshot_sequence).toBe(1)
  expect(remote.notes).toMatchObject([
    { id: operation.noteId, version: 1, content: body },
  ])
})
