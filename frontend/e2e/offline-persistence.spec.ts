import { TEST_SYNC_GENERATION } from '../src/test/syncGeneration'
import { expect, test, type Page } from '@playwright/test'
import type { PendingOperationRecord } from '../src/domain/models'

const USER_ID = '11111111-1111-4111-8111-111111111111'

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function queuedOperations(page: Page) {
  return page.evaluate(async (userId) => {
    const source = '/src/storage/repository.ts'
    const { RelayNoteRepository } = (await import(
      source
    )) as typeof import('../src/storage/repository')
    return new RelayNoteRepository().listOperations(userId)
  }, USER_ID)
}

test('persists a local-only note in real browser IndexedDB across reload', async ({
  page,
}) => {
  test.setTimeout(60_000)
  const expiresAt = Math.floor(Date.now() / 1000) + 3_600
  const accessToken = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: USER_ID, exp: expiresAt })}.signature`

  await page.route('**/api/v1/auth/login', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        access_token: accessToken,
        token_type: 'bearer',
        expires_in: 3_600,
      }),
    })
  })
  await page.route('**/api/v1/sync/bootstrap', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        generation: TEST_SYNC_GENERATION,
        snapshot_sequence: 8,
        notes: [
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            title: 'Welcome to RelayNote',
            content: 'This note came from one consistent server snapshot.',
            version: 2,
            created_at: '2026-11-20T10:00:00.000Z',
            updated_at: '2026-11-21T10:00:00.000Z',
          },
        ],
      }),
    })
  })
  await page.route('**/api/v1/sync/changes?*', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        changes: [],
        next_sequence: 8,
        snapshot_sequence: 8,
        has_more: false,
      }),
    })
  })

  await page.goto('/')
  await page.getByLabel('Email').fill('browser@example.com')
  await page.getByLabel('Password').fill('correct horse battery staple')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel('Note title')).toHaveValue(
    'Welcome to RelayNote',
  )
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    })
    window.dispatchEvent(new Event('offline'))
  })
  await expect(page.getByText('Offline', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Create a note' }).click()
  await expect(page.getByLabel('Note title')).toHaveValue('Untitled note')
  await page.getByLabel('Note title').fill('Durable browser draft')
  await page
    .getByLabel('Note content')
    .fill('Created locally while the browser is offline.')
  await expect(page.getByText('Saved on this device')).toBeVisible({
    timeout: 15_000,
  })
  const [firstOperation] = await queuedOperations(page)
  expect(firstOperation).toMatchObject({
    status: 'draft',
    type: 'create',
    content: 'Created locally while the browser is offline.',
  })
  const finalContent = 'The second edit is the one that must survive reload.'
  await page.getByLabel('Note content').fill(finalContent)
  await expect
    .poll(async () =>
      (await queuedOperations(page)).map(({ content }) => content),
    )
    .toEqual([finalContent])
  const beforeOperations: PendingOperationRecord[] =
    await queuedOperations(page)
  expect(beforeOperations).toMatchObject([
    {
      operationId: firstOperation.operationId,
      noteId: firstOperation.noteId,
      status: 'draft',
      type: 'create',
      content: finalContent,
    },
  ])

  const beforeReload = await page.evaluate(
    () =>
      new Promise<{ notes: number; operations: number }>((resolve, reject) => {
        const request = indexedDB.open('relaynote')
        request.onerror = () =>
          reject(
            new Error(
              request.error?.message ?? 'Could not open browser storage',
            ),
          )
        request.onsuccess = () => {
          const database = request.result
          const transaction = database.transaction(
            ['notes', 'operations'],
            'readonly',
          )
          const notesRequest = transaction.objectStore('notes').getAll()
          const operationsRequest = transaction
            .objectStore('operations')
            .getAll()
          transaction.oncomplete = () => {
            resolve({
              notes: notesRequest.result.length,
              operations: operationsRequest.result.length,
            })
            database.close()
          }
          transaction.onerror = () =>
            reject(
              new Error(
                transaction.error?.message ?? 'Could not read browser storage',
              ),
            )
        }
      }),
  )
  expect(beforeReload).toEqual({ notes: 2, operations: 1 })

  // Keep the dev server available for the reload while emulating an offline workspace.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    })
  })
  await page.reload()
  await expect(page.getByLabel('Note title')).toHaveValue(
    'Durable browser draft',
  )
  await expect(page.getByLabel('Note content')).toHaveValue(finalContent)
  expect(await queuedOperations(page)).toEqual(beforeOperations)
  await expect(page.getByText('Saved on this device')).toHaveCount(0)
  await expect(page.getByText('Local only')).toHaveCount(2)
})
