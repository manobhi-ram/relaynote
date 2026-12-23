import { randomUUID } from 'node:crypto'
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test'

import type {
  PushOperation,
  PushRequest,
  PushResponse,
} from '../src/api/contracts'
import { trace } from './qualification'
import { closeLiveContexts } from './live-browser-helpers'

test.use({ trace: 'off', screenshot: 'off' })
test.skip(
  process.env.RELAYNOTE_LIVE_E2E !== '1',
  'Requires the live FastAPI/PostgreSQL stack.',
)
test.setTimeout(100_000)

const localText = 'Offline edit from browser B'
const remoteText = 'Offline edit from browser A'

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

async function synchronized(page: Page) {
  await expect(
    page.locator('.editor-status').getByText('Synchronized', { exact: true }),
  ).toBeVisible({ timeout: 20_000 })
}

async function createConflict(browser: Browser, baseURL?: string) {
  const contextA = await browser.newContext({ baseURL })
  const contextB = await browser.newContext({ baseURL })
  try {
    const [a, b] = await Promise.all([contextA.newPage(), contextB.newPage()])
    const email = `resolve-${randomUUID()}@example.com`
    const password = randomUUID()
    await signIn(a, email, password, true)
    await a.getByRole('button', { name: 'Create a note' }).click()
    await expect(a.getByLabel('Note title')).toHaveValue('Untitled note')
    await a.getByLabel('Note title').fill('Shared note')
    await a.getByLabel('Note content').fill('Original shared text')
    await synchronized(a)
    await signIn(b, email, password)
    await expect(b.getByLabel('Note content')).toHaveValue(
      'Original shared text',
    )

    await Promise.all([
      setOffline(contextA, a, true),
      setOffline(contextB, b, true),
    ])
    await a.getByLabel('Note content').fill(remoteText)
    await b.getByLabel('Note title').fill('Browser B draft')
    await b.getByLabel('Note content').fill(localText)
    await expect(a.getByText('Saved on this device')).toBeVisible({
      timeout: 15_000,
    })
    await expect(b.getByText('Saved on this device')).toBeVisible({
      timeout: 15_000,
    })
    await setOffline(contextA, a, false)
    await synchronized(a)
    const [submitted] = await Promise.all([
      b.waitForRequest((request) =>
        request.url().endsWith('/api/v1/sync/push'),
      ),
      setOffline(contextB, b, false),
    ])
    const original = (submitted.postDataJSON() as PushRequest).operations[0]
    if (!original) throw new Error('Expected an original push operation')
    await expect(
      b.getByRole('button', { name: 'Resolve conflict' }),
    ).toBeVisible({ timeout: 20_000 })
    return { a, b, contextA, contextB, email, password, original }
  } catch (error) {
    await closeLiveContexts(contextB, contextA)
    throw error
  }
}

async function comparison(page: Page) {
  await page.getByRole('button', { name: 'Resolve conflict' }).click()
  const modal = page.getByRole('dialog', { name: 'Resolve conflict' })
  await expect(
    modal.getByRole('region', { name: 'Local version' }),
  ).toContainText(localText, { timeout: 20_000 })
  await expect(
    modal.getByRole('region', { name: 'Server version' }),
  ).toContainText(remoteText, { timeout: 20_000 })
  return modal
}

async function pushFrom(page: Page, payload: PushOperation) {
  return page.evaluate(async (operation) => {
    const raw = sessionStorage.getItem('relaynote.auth.session.v1')
    if (!raw) throw new Error('No test session')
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
      body: JSON.stringify({ operations: [operation] }),
    })
    if (!response.ok) throw new Error(`Live push returned ${response.status}`)
    return (await response.json()) as PushResponse
  }, payload)
}

test('offline history recovery creates a distinct note through live push on reconnect', async ({
  browser,
  baseURL,
}) => {
  const { a, b, contextA, contextB, original } = await createConflict(
    browser,
    baseURL,
  )
  try {
    const modal = await comparison(b)
    await modal
      .getByRole('button', { name: 'Use server version', exact: true })
      .click()
    await modal
      .getByRole('button', { name: 'Confirm use server version' })
      .click()
    await expect(
      modal.getByText('Used the server version. Conflict resolved.'),
    ).toBeVisible()
    await modal.getByRole('button', { name: 'Close comparison' }).click()
    await setOffline(contextB, b, true)
    await b.getByRole('button', { name: 'Conflict History' }).click()
    await b.getByRole('button', { name: /Browser B draft.*Resolved/ }).click()
    await b.getByRole('button', { name: 'Restore as new note' }).click()
    await expect(b.getByLabel('Note content')).toHaveValue(localText)
    const [pushed] = await Promise.all([
      b.waitForResponse((response) =>
        response.url().endsWith('/api/v1/sync/push'),
      ),
      setOffline(contextB, b, false),
    ])
    expect(pushed.ok()).toBe(true)
    const operation = (pushed.request().postDataJSON() as PushRequest)
      .operations[0]
    expect(((await pushed.json()) as PushResponse).results).toMatchObject([
      { operation_id: operation?.operation_id, outcome: 'applied' },
    ])
    expect(operation).toMatchObject({
      type: 'create',
      title: 'Browser B draft',
      content: localText,
    })
    expect(operation?.note_id).not.toBe(original.note_id)
    expect(operation?.operation_id).not.toBe(original.operation_id)
    await synchronized(b)
    await a.getByRole('button', { name: 'Sync Now' }).click()
    const notes = a.getByRole('navigation', { name: 'Notes' })
    await expect(
      notes.getByRole('button', { name: /Browser B draft/ }),
    ).toHaveCount(1, { timeout: 20_000 })
    await expect(
      notes.getByRole('button', { name: /Shared note/ }),
    ).toHaveCount(1)
    await expect(a.getByLabel('Note content')).toHaveValue(remoteText)
  } finally {
    await closeLiveContexts(contextB, contextA)
  }
})

test('two offline edits are compared, isolated across accounts, and resolved by accepting the server', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000)
  const { b, contextA, contextB, email, password } = await createConflict(
    browser,
    baseURL,
  )
  try {
    const initial = await comparison(b)
    await expect(
      initial.getByRole('button', { name: 'Close comparison' }),
    ).toBeFocused()
    await expect(initial.getByText('Browser B draft')).toBeVisible()
    await expect(initial.getByText('Shared note')).toBeVisible()
    await b.setViewportSize({ width: 390, height: 844 })
    const localPanel = await initial
      .getByRole('region', { name: 'Local version' })
      .boundingBox()
    const serverPanel = await initial
      .getByRole('region', { name: 'Server version' })
      .boundingBox()
    expect(
      localPanel &&
        serverPanel &&
        serverPanel.y >= localPanel.y + localPanel.height,
    ).toBe(true)
    await expect(
      initial
        .getByRole('region', { name: 'Server version' })
        .getByText(/^Version /),
    ).toBeVisible()
    await b.keyboard.press('Escape')
    await expect(initial).toHaveCount(0)
    await expect(b.getByLabel('Note content')).toHaveValue(localText)
    await b.setViewportSize({ width: 1100, height: 835 })

    await b.getByRole('button', { name: 'Sign out' }).click()
    await signIn(b, `isolation-${randomUUID()}@example.com`, randomUUID(), true)
    await expect(b.getByText('No notes here yet.')).toBeVisible()
    await expect(
      b.getByRole('button', { name: 'Resolve conflict' }),
    ).toHaveCount(0)
    await expect(b.getByText(localText)).toHaveCount(0)
    await b.getByRole('button', { name: 'Sign out' }).click()
    await signIn(b, email, password)

    const modal = await comparison(b)
    const useServer = modal.getByRole('button', {
      name: 'Use server version',
      exact: true,
    })
    await useServer.press('Enter')
    await expect(modal.getByText(/discards the local edit/)).toBeVisible()
    await expect(
      modal.getByRole('button', { name: 'Cancel confirmation' }),
    ).toBeFocused()
    await b.keyboard.press('Enter')
    await expect(useServer).toBeFocused()
    await expect(
      modal.getByRole('region', { name: 'Confirm resolution' }),
    ).toHaveCount(0)
    await b.keyboard.press('Enter')
    await modal
      .getByRole('button', { name: 'Confirm use server version' })
      .click()
    await expect(
      modal.getByText('Used the server version. Conflict resolved.'),
    ).toBeVisible()
    await modal.getByRole('button', { name: 'Close comparison' }).click()
    await expect(b.getByLabel('Note content')).toHaveValue(remoteText)
    await expect(
      b.getByRole('button', { name: 'Resolve conflict' }),
    ).toHaveCount(0)
    await synchronized(b)
  } finally {
    await closeLiveContexts(contextB, contextA)
  }
})

test('a copied resolution replays across reload after a lost server acknowledgment', async ({
  browser,
  baseURL,
}) => {
  const { a, b, contextA, contextB, original } = await createConflict(
    browser,
    baseURL,
  )
  const record = trace(b, 'reader')
  try {
    const modal = await comparison(b)
    let acceptReplay = false
    let firstAcknowledgmentDropped = false
    let completeRetryClick!: () => void
    const retryClicked = new Promise<void>((resolve) => {
      completeRetryClick = resolve
    })
    const submitted: PushRequest[] = []
    const outcomes: PushResponse[] = []
    await b.route('**/api/v1/sync/push', async (route) => {
      const request = route.request().postDataJSON() as PushRequest
      submitted.push(request)
      if (outcomes.length > 0) {
        if (!acceptReplay) {
          await route.abort()
          return
        }
        // An automatic retry may already be queued. Its acknowledgment must
        // wait for the click, or React can remove the Retry button mid-action.
        await retryClicked
      }
      const result = await route.fetch({ timeout: 10_000 })
      expect(result.status()).toBe(200)
      outcomes.push((await result.json()) as PushResponse)
      if (outcomes.length === 1) {
        await route.abort()
        firstAcknowledgmentDropped = true
      } else {
        await route.fulfill({ response: result })
      }
    })
    await modal
      .getByRole('button', { name: 'Save local version as a new note' })
      .click()
    await expect
      .poll(() => outcomes[0]?.results[0]?.outcome, { timeout: 20_000 })
      .toBe('applied')
    await expect.poll(() => firstAcknowledgmentDropped).toBe(true)
    await expect(
      modal.getByText(/Waiting for the server acknowledgment/),
    ).toBeVisible()
    await expect(
      modal.getByRole('region', { name: 'Local version' }),
    ).toContainText(localText)
    record('copy applied, acknowledgment intentionally lost')
    await b.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 })
    await b
      .getByRole('navigation', { name: 'Notes' })
      .getByRole('button', { name: /Browser B draft.*Needs attention/ })
      .click()
    const resumed = await comparison(b)
    await expect(
      resumed.getByText(/Waiting for the server acknowledgment/),
    ).toBeVisible()
    record('pending resolution visible after reload')
    acceptReplay = true
    try {
      await resumed
        .getByRole('button', { name: 'Retry synchronization' })
        .click()
    } finally {
      completeRetryClick()
    }
    await expect
      .poll(() => outcomes[1]?.results[0]?.replayed, { timeout: 20_000 })
      .toBe(true)
    record('server confirmed idempotent replay')
    await expect(
      resumed.getByText('The new note is synchronized. Conflict resolved.'),
    ).toBeVisible()
    await resumed.getByRole('button', { name: 'Close comparison' }).click()
    await expect(
      b.getByRole('button', { name: 'Resolve conflict' }),
    ).toHaveCount(0)
    expect(
      submitted.every(
        (request) => JSON.stringify(request) === JSON.stringify(submitted[0]),
      ),
    ).toBe(true)
    const copy = submitted[0]?.operations[0]
    expect(copy).toMatchObject({
      type: 'create',
      title: 'Browser B draft',
      content: localText,
    })
    expect(copy?.operation_id).not.toBe(original.operation_id)
    expect(copy?.note_id).not.toBe(original.note_id)

    await a.getByRole('button', { name: 'Sync Now' }).click()
    const list = a.getByRole('navigation', { name: 'Notes' })
    await expect(
      list.getByRole('button', { name: /Browser B draft/ }),
    ).toHaveCount(1, { timeout: 20_000 })
    await expect(list.getByRole('button', { name: /Shared note/ })).toHaveCount(
      1,
    )
    await expect(a.getByLabel('Note content')).toHaveValue(remoteText)
  } finally {
    await closeLiveContexts(contextB, contextA)
  }
})

test('applying a local version uses a fresh UUID and recovers from a racing server edit', async ({
  browser,
  baseURL,
}) => {
  const { a, b, contextA, contextB, original } = await createConflict(
    browser,
    baseURL,
  )
  try {
    const modal = await comparison(b)
    const attempts: PushOperation[] = []
    await b.route('**/api/v1/sync/push', async (route) => {
      const op = (route.request().postDataJSON() as PushRequest).operations[0]
      if (!op) throw new Error('Expected a resolution push operation')
      attempts.push(op)
      if (attempts.length === 1) {
        if (op.type !== 'update') throw new Error('Expected a versioned update')
        const race = await pushFrom(a, {
          operation_id: randomUUID(),
          note_id: op.note_id,
          type: 'update',
          base_version: op.base_version,
          content: 'A newer racing edit',
        })
        expect(race.results[0]?.outcome).toBe('applied')
      }
      await route.continue()
    })
    await modal
      .getByRole('button', { name: 'Apply local version to server' })
      .click()
    await modal
      .getByRole('button', { name: 'Confirm apply local version' })
      .click()
    await expect(
      modal.getByText(/server changed before your resolution could be applied/),
    ).toBeVisible({ timeout: 20_000 })
    await expect(
      modal.getByRole('region', { name: 'Local version' }),
    ).toContainText(localText)
    await expect(
      modal.getByRole('region', { name: 'Server version' }),
    ).toContainText('A newer racing edit')

    await modal
      .getByRole('button', { name: 'Apply local version to server' })
      .click()
    await modal
      .getByRole('button', { name: 'Confirm apply local version' })
      .click()
    await expect(
      modal.getByText('The local version is synchronized. Conflict resolved.'),
    ).toBeVisible({ timeout: 20_000 })
    const [first, second] = attempts
    if (
      original.type !== 'update' ||
      first?.type !== 'update' ||
      second?.type !== 'update'
    )
      throw new Error('Expected three update operations')
    expect(first.base_version).toBe(original.base_version + 1)
    expect(second.base_version).toBe(first.base_version + 1)
    expect(
      new Set([original.operation_id, first.operation_id, second.operation_id])
        .size,
    ).toBe(3)
    expect(second.note_id).toBe(original.note_id)
    await a.getByRole('button', { name: 'Sync Now' }).click()
    await expect(a.getByLabel('Note content')).toHaveValue(localText)
  } finally {
    await closeLiveContexts(contextB, contextA)
  }
})
