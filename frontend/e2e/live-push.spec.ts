import { randomUUID } from 'node:crypto'

import { expect, test } from '@playwright/test'

const liveBackendEnabled = process.env.RELAYNOTE_LIVE_E2E === '1'
test.use({ trace: 'off', screenshot: 'off' })

test.describe('live PostgreSQL push synchronization', () => {
  test.skip(
    !liveBackendEnabled,
    'Set RELAYNOTE_LIVE_E2E=1 with the isolated FastAPI/PostgreSQL stack running.',
  )

  test('pushes an offline-created note through the real API and preserves its local acknowledgement', async ({
    context,
    page,
  }) => {
    test.setTimeout(60_000)
    const suffix = randomUUID()
    const email = `phase3b-${suffix}@example.com`
    const password = randomUUID()
    const title = `Offline browser note ${suffix}`

    await page.goto('/')
    await page.getByRole('tab', { name: 'Register' }).click()
    await page.getByLabel('Email').fill(email)
    await page.getByLabel('Password').fill(password)
    const [bootstrap] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/api/v1/sync/bootstrap' &&
          response.request().method() === 'GET',
      ),
      page.getByRole('button', { name: 'Create account' }).click(),
    ])
    expect(bootstrap.status()).toBe(200)
    await expect(
      page.getByRole('heading', { name: 'Your notes' }),
    ).toBeVisible()

    await context.setOffline(true)
    await page.evaluate(() => window.dispatchEvent(new Event('offline')))
    await expect(page.getByText('Offline', { exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'Create a note' }).click()
    await page.getByLabel('Note title').fill(title)
    await page
      .getByLabel('Note content')
      .fill('This synthetic note was durably queued before network recovery.')
    await expect(page.getByText('Saved on this device')).toBeVisible({
      timeout: 15_000,
    })

    const queued = await page.evaluate(
      () =>
        new Promise<{ drafts: number; submitted: number }>(
          (resolve, reject) => {
            const request = indexedDB.open('relaynote')
            request.onerror = () =>
              reject(request.error ?? new Error('Could not open IndexedDB'))
            request.onsuccess = () => {
              const database = request.result
              const transaction = database.transaction('operations', 'readonly')
              const operationRequest = transaction
                .objectStore('operations')
                .getAll()
              transaction.oncomplete = () => {
                const operations = operationRequest.result as Array<{
                  status: string
                }>
                resolve({
                  drafts: operations.filter(
                    (operation) => operation.status === 'draft',
                  ).length,
                  submitted: operations.filter(
                    (operation) => operation.status === 'submitted',
                  ).length,
                })
                database.close()
              }
              transaction.onerror = () =>
                reject(
                  transaction.error ?? new Error('Could not inspect the queue'),
                )
            }
          },
        ),
    )
    expect(queued).toEqual({ drafts: 1, submitted: 0 })

    // Hold pull at the transport boundary when inspecting the push-only
    // acknowledgement. All requests still go to the live API.
    let releasePull!: () => void
    const pullGate = new Promise<void>((resolve) => {
      releasePull = resolve
    })
    await page.route(
      '**/api/v1/sync/changes?*',
      async (route) => {
        await pullGate
        await route.continue()
      },
      { times: 1 },
    )

    // Forward the first push to FastAPI and drop only the response to the browser.
    let firstPushStatus: number | undefined
    await page.route(
      '**/api/v1/sync/push',
      async (route) => {
        const response = await route.fetch()
        firstPushStatus = response.status()
        await route.abort('connectionclosed')
      },
      { times: 1 },
    )
    await context.setOffline(false)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))

    await expect
      .poll(
        () =>
          page.evaluate(async (expectedTitle) => {
            const raw = sessionStorage.getItem('relaynote.auth.session.v1')
            if (!raw) return { found: false, version: null }
            const parsed = JSON.parse(raw) as { accessToken?: unknown }
            if (typeof parsed.accessToken !== 'string') {
              return { found: false, version: null }
            }
            const response = await fetch('/api/v1/sync/bootstrap', {
              headers: { Authorization: `Bearer ${parsed.accessToken}` },
            })
            if (!response.ok) return { found: false, version: null }
            const { notes } = (await response.json()) as {
              notes: Array<{ title?: unknown; version?: unknown }>
            }
            const match = notes.find((note) => note.title === expectedTitle)
            return {
              found: match !== undefined,
              version:
                match && typeof match.version === 'number'
                  ? match.version
                  : null,
            }
          }, title),
        { timeout: 15_000 },
      )
      .toEqual({ found: true, version: 1 })

    expect(firstPushStatus).toBe(200)
    const editorStatus = page.locator('.editor-status')
    await expect(
      editorStatus.getByText('Synchronized', { exact: true }),
    ).toBeVisible()

    const committed = await page.evaluate(
      () =>
        new Promise<{
          applied: number
          replayed: number
          acknowledgedVersion: number | null
          pullCursor: number | null
        }>((resolve, reject) => {
          const request = indexedDB.open('relaynote')
          request.onerror = () =>
            reject(request.error ?? new Error('Could not open IndexedDB'))
          request.onsuccess = () => {
            const database = request.result
            const transaction = database.transaction(
              ['operations', 'notes', 'syncStates'],
              'readonly',
            )
            const operationRequest = transaction
              .objectStore('operations')
              .getAll()
            const noteRequest = transaction.objectStore('notes').getAll()
            const syncRequest = transaction.objectStore('syncStates').getAll()
            transaction.oncomplete = () => {
              const operations = operationRequest.result as Array<{
                status: string
                result?: { replayed: boolean }
              }>
              const notes = noteRequest.result as Array<{
                acknowledgedVersion?: number | null
                serverState?: unknown
              }>
              const pushed = notes.find(
                (note) =>
                  note.acknowledgedVersion === 1 && note.serverState === null,
              )
              const states = syncRequest.result as Array<{ cursor?: number }>
              resolve({
                applied: operations.filter(
                  (operation) => operation.status === 'applied',
                ).length,
                replayed: operations.filter(
                  (operation) => operation.result?.replayed,
                ).length,
                acknowledgedVersion: pushed?.acknowledgedVersion ?? null,
                pullCursor:
                  typeof states[0]?.cursor === 'number'
                    ? states[0].cursor
                    : null,
              })
              database.close()
            }
            transaction.onerror = () =>
              reject(
                transaction.error ??
                  new Error('Could not inspect the push result'),
              )
          }
        }),
    )
    expect(committed).toEqual({
      applied: 1,
      replayed: 1,
      acknowledgedVersion: 1,
      pullCursor: 0,
    })

    const pullResponse = page.waitForResponse(
      (response) =>
        response.url().includes('/api/v1/sync/changes?') &&
        response.status() === 200,
    )
    releasePull()
    await pullResponse
    await page.reload()
    await expect(page.getByLabel('Note title')).toHaveValue(title)
    await expect(
      editorStatus.getByText('Synchronized', { exact: true }),
    ).toBeVisible()
  })
})
