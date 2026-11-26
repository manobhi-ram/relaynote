import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { PendingOperationRecord } from '../src/domain/models'

test.use({ trace: 'off', screenshot: 'off' })
test.skip(
  process.env.RELAYNOTE_LIVE_E2E !== '1',
  'Requires live FastAPI and PostgreSQL.',
)

const modules = {
  storage: '/src/storage/repository.ts',
  api: '/src/api/client.ts',
  lock: '/src/sync/workspaceLock.ts',
}
const body = 'Synthetic text preserved after a failed browser commit'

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
          } = await api.push(session.accessToken, {
            operations: [
              {
                type: 'create',
                note_id: operation.noteId,
                operation_id: operation.operationId,
                title: operation.title ?? '',
                content: operation.content,
              },
            ],
          })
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
