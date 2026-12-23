import { randomUUID } from 'node:crypto'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import type { PullPage, PushRequest, PushResponse } from '../src/api/contracts'
import { trace } from './qualification'
import { closeLiveContexts, waitForWorkspaceIdle } from './live-browser-helpers'

test.use({ trace: 'off', screenshot: 'off' })
test.skip(
  process.env.RELAYNOTE_LIVE_E2E !== '1',
  'Requires the live FastAPI/PostgreSQL test stack.',
)

async function sendLivePush(page: Page, request: PushRequest) {
  const result = await page.evaluate(async (body) => {
    const raw = sessionStorage.getItem('relaynote.auth.session.v1')
    if (!raw) throw new Error('Expected an authenticated test workspace')
    const { accessToken } = JSON.parse(raw) as { accessToken: string }
    const auth = { Authorization: `Bearer ${accessToken}` }
    const snapshot = await fetch('/api/v1/sync/bootstrap', { headers: auth })
    if (!snapshot.ok) throw new Error(`Bootstrap failed: ${snapshot.status}`)
    const { generation } = (await snapshot.json()) as { generation: string }
    const response = await fetch('/api/v1/sync/push', {
      method: 'POST',
      headers: {
        ...auth,
        'X-RelayNote-Sync-Generation': generation,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    if (!response.ok) return { status: response.status, results: [] }
    const payload = (await response.json()) as PushResponse
    return { status: response.status, results: payload.results }
  }, request)
  expect(result.status).toBe(200)
  expect(result.results).toHaveLength(request.operations.length)
  expect(result.results.every((item) => item.outcome === 'applied')).toBe(true)
}

async function signIn(
  page: Page,
  email: string,
  password: string,
  register = false,
) {
  await page.goto('/')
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

async function setOffline(
  context: BrowserContext,
  page: Page,
  offline: boolean,
) {
  await context.setOffline(offline)
  await page.evaluate(
    (value) => window.dispatchEvent(new Event(value ? 'offline' : 'online')),
    offline,
  )
  await expect(
    page.getByText(offline ? 'Offline' : 'Online', { exact: true }),
  ).toBeVisible()
}

async function expectAcknowledged(page: Page, content: string) {
  await expect(page.getByLabel('Note content')).toHaveValue(content, {
    timeout: 20_000,
  })
  await expect(
    page.locator('.editor-status').getByText('Synchronized', { exact: true }),
  ).toBeVisible({ timeout: 20_000 })
}

async function deleteSelected(page: Page) {
  await page.getByRole('button', { name: 'Delete note', exact: true }).click()
  await page
    .getByRole('group', { name: 'Confirm note deletion' })
    .getByRole('button', { name: 'Delete', exact: true })
    .click()
  await expect(page.getByText('No notes here yet.')).toBeVisible()
  await expect(
    page.getByRole('status', { name: 'Synchronization: Up to date' }),
  ).toBeVisible({ timeout: 20_000 })
}

test('two independent browser contexts converge after offline create, consecutive edits, and delete', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(100_000)
  const contextA = await browser.newContext({ baseURL })
  const contextB = await browser.newContext({ baseURL })
  try {
    const [a, b] = await Promise.all([contextA.newPage(), contextB.newPage()])
    const email = `pull-${randomUUID()}@example.com`
    const password = randomUUID()
    const title = 'Two browsers, one note'
    await signIn(a, email, password, true)
    await signIn(b, email, password)
    await expect(b.getByText('No notes here yet.')).toBeVisible()

    await setOffline(contextA, a, true)
    await a.getByRole('button', { name: 'Create a note' }).click()
    await expect(a.getByLabel('Note title')).toHaveValue('Untitled note')
    await a.getByLabel('Note title').fill(title)
    await a.getByLabel('Note content').fill('Created offline')
    await expect(a.getByText('Saved on this device')).toBeVisible({
      timeout: 15_000,
    })
    await setOffline(contextA, a, false)
    await expectAcknowledged(a, 'Created offline')

    await b.getByRole('button', { name: 'Sync Now' }).click()
    await expect(b.getByLabel('Note title')).toHaveValue(title, {
      timeout: 20_000,
    })
    await expectAcknowledged(b, 'Created offline')

    await a.getByLabel('Note content').fill('Update one')
    await expectAcknowledged(a, 'Update one')
    await a.getByLabel('Note content').fill('Update two')
    await expectAcknowledged(a, 'Update two')
    await b.getByRole('button', { name: 'Sync Now' }).click()
    await expectAcknowledged(b, 'Update two')
    await b.reload()
    await expectAcknowledged(b, 'Update two')

    await deleteSelected(a)
    await b.getByRole('button', { name: 'Sync Now' }).click()
    await expect(b.getByText('No notes here yet.')).toBeVisible({
      timeout: 20_000,
    })
    await b.reload()
    await expect(b.getByText('No notes here yet.')).toBeVisible()
  } finally {
    await closeLiveContexts(contextB, contextA)
  }
})

test('a remote tombstone leaves the other browser’s conflicting offline text recoverable', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(100_000)
  const contextA = await browser.newContext({ baseURL })
  const contextB = await browser.newContext({ baseURL })
  try {
    const [a, b] = await Promise.all([contextA.newPage(), contextB.newPage()])
    const email = `conflict-${randomUUID()}@example.com`
    const password = randomUUID()
    await signIn(a, email, password, true)
    await a.getByRole('button', { name: 'Create a note' }).click()
    await expect(a.getByLabel('Note content')).toBeVisible()
    await a.getByLabel('Note content').fill('Original shared content')
    await expectAcknowledged(a, 'Original shared content')

    await signIn(b, email, password)
    await expectAcknowledged(b, 'Original shared content')
    await setOffline(contextB, b, true)
    await b.getByLabel('Note content').fill('Unsynced text to recover')
    await expect(b.getByText('Saved on this device')).toBeVisible({
      timeout: 15_000,
    })

    await deleteSelected(a)
    await setOffline(contextB, b, false)
    const editor = b.locator('.editor-status')
    await expect(editor.getByText('Needs attention')).toBeVisible({
      timeout: 20_000,
    })
    await expect(b.getByLabel('Note content')).toHaveValue(
      'Unsynced text to recover',
    )
    await b.reload()
    await expect(editor.getByText('Needs attention')).toBeVisible({
      timeout: 20_000,
    })
    await expect(b.getByLabel('Note content')).toHaveValue(
      'Unsynced text to recover',
    )
    await expect(a.getByText('No notes here yet.')).toBeVisible()
  } finally {
    await closeLiveContexts(contextB, contextA)
  }
})

const pinnedWindowTest = test.extend<{
  seededWindow: { a: Page; b: Page; record: ReturnType<typeof trace> }
}>({
  seededWindow: [
    async ({ browser, baseURL }, runFixture) => {
      const contextA = await browser.newContext({ baseURL })
      const contextB = await browser.newContext({ baseURL })
      try {
        const [a, b] = await Promise.all([
          contextA.newPage(),
          contextB.newPage(),
        ])
        const record = trace(b, 'reader')
        trace(a, 'writer')
        const email = `window-${randomUUID()}@example.com`
        const password = randomUUID()
        // Keep the reader's manual pulls in control while the writer seeds 51
        // changes. The periodic pull could otherwise run before the route is set.
        await b.addInitScript(() => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'hidden',
          })
        })
        await signIn(a, email, password, true)
        const [initialPull] = await Promise.all([
          b.waitForResponse((result) =>
            result.url().includes('/api/v1/sync/changes?'),
          ),
          signIn(b, email, password),
        ])
        expect(initialPull.status()).toBe(200)
        record('initial pull returned')
        await waitForWorkspaceIdle(b)
        record('initial pull released workspace lock')
        await expect(b.getByRole('button', { name: 'Sync Now' })).toBeVisible()

        const noteId = randomUUID()
        await sendLivePush(a, {
          operations: [
            {
              operation_id: randomUUID(),
              note_id: noteId,
              type: 'create',
              title: 'Paged note',
            },
            ...Array.from({ length: 49 }, (_, index) => ({
              operation_id: randomUUID(),
              note_id: noteId,
              type: 'update' as const,
              base_version: index + 1,
              content: `Version ${index + 2}`,
            })),
          ],
        })
        await sendLivePush(a, {
          operations: [
            {
              operation_id: randomUUID(),
              note_id: noteId,
              type: 'update',
              base_version: 50,
              content: 'Version 51',
            },
          ],
        })
        await runFixture({ a, b, record })
      } finally {
        await closeLiveContexts(contextB, contextA)
      }
    },
    // The warm run took about 73 seconds to seed both live batches.
    { timeout: 120_000 },
  ],
})

pinnedWindowTest(
  'a real concurrent write stays outside the second page of a pinned window',
  async ({ seededWindow: { a, b, record } }) => {
    test.setTimeout(100_000)
    const requests: Array<{
      after: string | null
      bound: string | null
      result: PullPage
    }> = []
    await b.route('**/api/v1/sync/changes?*', async (route) => {
      const query = new URL(route.request().url()).searchParams
      const result = await route.fetch()
      const body = (await result.json()) as PullPage
      requests.push({
        after: query.get('after_sequence'),
        bound: query.get('snapshot_sequence'),
        result: body,
      })
      if (query.get('after_sequence') === '0') {
        record('first page pinned; starting concurrent write')
        // PostgreSQL has already returned the first page and its bound.
        await sendLivePush(a, {
          operations: [
            {
              operation_id: randomUUID(),
              note_id: randomUUID(),
              type: 'create',
              title: 'Written during pagination',
            },
          ],
        })
      }
      record('returning page to reader')
      await route.fulfill({ response: result })
    })

    await b.getByRole('button', { name: 'Sync Now' }).click()
    await expectAcknowledged(b, 'Version 51')
    await expect(b.getByRole('button', { name: 'Sync Now' })).toBeVisible()
    expect(
      requests.map(({ after, bound, result }) => [
        after,
        bound,
        result.next_sequence,
        result.snapshot_sequence,
      ]),
    ).toEqual([
      ['0', null, 50, 51],
      ['50', '51', 51, 51],
    ])
    await expect(
      b.getByText('Written during pagination', { exact: true }),
    ).toHaveCount(0)
    await b.getByRole('button', { name: 'Sync Now' }).click()
    await expect(
      b.getByText('Written during pagination', { exact: true }),
    ).toBeVisible()
    expect(requests[2]?.result.next_sequence).toBe(52)
    expect(requests[2]?.bound).toBeNull()
  },
)
