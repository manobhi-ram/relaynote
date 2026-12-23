import { TEST_SYNC_GENERATION } from '../src/test/syncGeneration'
import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import { failureScreenshot, trace } from './qualification'
import type { ConflictRecord } from '../src/domain/models'

test.use({ actionTimeout: 10_000 })
test.afterEach(async ({ page }) => failureScreenshot(page))

const OWNER = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const NOTE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ARCHIVE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OPEN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const TIME = '2026-11-21T15:00:00Z'
const PRIVATE_TEXT = 'Archived note text stored on this browser'

function tokenFor(owner: string) {
  const claims = Buffer.from(
    JSON.stringify({ sub: owner, exp: Math.floor(Date.now() / 1000) + 3600 }),
  ).toString('base64url')
  return `header.${claims}.signature`
}

async function mockSession(page: Page) {
  await page.route('**/api/v1/auth/login', async (route) => {
    const body = new URLSearchParams(route.request().postData() ?? '')
    await route.fulfill({
      json: {
        access_token: tokenFor(
          body.get('username') === 'other@example.com' ? OTHER : OWNER,
        ),
        token_type: 'bearer',
        expires_in: 3600,
      },
    })
  })
  await page.route('**/api/v1/sync/bootstrap', async (route) => {
    await route.fulfill({
      json: {
        notes: [],
        snapshot_sequence: 0,
        generation: TEST_SYNC_GENERATION,
      },
    })
  })
  await page.route('**/api/v1/sync/changes?*', async (route) => {
    await route.fulfill({
      json: {
        changes: [],
        next_sequence: 0,
        snapshot_sequence: 0,
        has_more: false,
      },
    })
  })
}

async function signIn(page: Page, email: string) {
  if (page.url() === 'about:blank') {
    await page.goto('/', { waitUntil: 'domcontentloaded' })
  }
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill('synthetic-browser-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { name: 'Your notes' })).toBeVisible()
}

async function seedArchive(page: Page) {
  const archive: ConflictRecord = {
    userId: OWNER,
    noteId: NOTE,
    conflictId: ARCHIVE,
    operationId: ARCHIVE,
    kind: 'not_found',
    createdAt: TIME,
    resolvedAt: TIME,
    baseVersion: 3,
    observedVersion: null,
    localTitle: 'Archived title',
    localContent: PRIVATE_TEXT,
    resolution: {
      action: 'use_server',
      state: 'completed',
      coveredConflictIds: [ARCHIVE],
      source: {
        title: 'Archived title',
        content: PRIVATE_TEXT,
        updatedAt: TIME,
        deleted: false,
      },
      remote: { state: 'absent' },
    },
  }
  await page.evaluate(
    async (records) => {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('relaynote')
        request.onerror = () =>
          reject(new Error('Could not open test browser storage'))
        request.onsuccess = () => {
          const db = request.result
          const tx = db.transaction('conflicts', 'readwrite')
          for (const record of records) tx.objectStore('conflicts').add(record)
          tx.oncomplete = () => {
            db.close()
            resolve()
          }
          tx.onabort = () => {
            db.close()
            reject(new Error('Could not seed test archives'))
          }
        }
      })
    },
    [
      archive,
      {
        ...archive,
        conflictId: OPEN,
        operationId: OPEN,
        localTitle: 'Open conflict',
        resolvedAt: null,
        localContent: 'Open text',
        resolution: undefined,
      },
    ],
  )
}

async function offlineForHistory(page: Page) {
  // The assets remain available across reload. App actions use the offline path.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    })
  })
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    })
    window.dispatchEvent(new Event('offline'))
  })
  await expect(page.getByText('Offline', { exact: true })).toBeVisible()
}

async function openHistory(page: Page) {
  await page.getByRole('button', { name: 'Conflict History' }).click()
  await expect(
    page.getByRole('heading', { name: 'Conflict History' }),
  ).toBeVisible()
}

async function expectManualCopy(page: Page) {
  await expect(page.getByRole('alert')).toContainText(
    'Clipboard access is unavailable',
  )
  const field = page.getByLabel('Preserved text for manual copy')
  await expect(field).toBeFocused()
  await expect(field).toHaveValue(PRIVATE_TEXT)
  expect(
    await field.evaluate((element: HTMLTextAreaElement) => ({
      readOnly: element.readOnly,
      selected: element.value.slice(
        element.selectionStart,
        element.selectionEnd,
      ),
    })),
  ).toEqual({ readOnly: true, selected: PRIVATE_TEXT })
  await expect(
    page.getByText('Copied local text to the clipboard.'),
  ).toHaveCount(0)
}

async function countBlockedPushes(page: Page) {
  let pushes = 0
  await page.route('**/api/v1/sync/push', async (route) => {
    pushes++
    await route.abort()
  })
  return () => pushes
}

test('real IndexedDB retains offline history for filtering, clipboard and export after reload', async ({
  page,
  context,
  browserName,
}, testInfo) => {
  test.setTimeout(60_000)
  const record = trace(page, 'reader')
  await mockSession(page)
  const blockedPushes = await countBlockedPushes(page)
  if (browserName === 'chromium') {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  }
  await signIn(page, 'owner@example.com')
  await seedArchive(page)
  await offlineForHistory(page)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await openHistory(page)
  const rows = page.getByRole('list', { name: 'Conflict records' })
  await page
    .getByRole('combobox', { name: 'Status', exact: true })
    .selectOption('resolved')
  await page.getByLabel('Search conflicts').fill('archived note text')
  await expect(page.getByRole('button', { name: /Open conflict/ })).toHaveCount(
    0,
  )
  await rows.getByRole('button', { name: /Archived title/ }).click()
  const details = page.getByRole('region', { name: 'Conflict details' })
  await expect(details).toContainText(PRIVATE_TEXT)
  await details.getByRole('button', { name: 'Copy text' }).click()
  if (browserName === 'chromium') {
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(PRIVATE_TEXT)
    testInfo.annotations.push({
      type: 'clipboard',
      description: 'native readback matched',
    })
  } else {
    // Firefox and WebKit differ in whether the harness can grant clipboard
    // permissions. Native writes may succeed on the initiating button click.
    const copied = page.getByText('Copied local text to the clipboard.')
    await expect(copied.or(page.getByRole('alert'))).toBeVisible()
    const wrote = await copied.isVisible()
    if (!wrote) await expectManualCopy(page)
    testInfo.annotations.push({
      type: 'clipboard',
      description: wrote
        ? 'native write resolved'
        : 'native write unavailable, manual fallback',
    })
  }
  await page.getByRole('checkbox', { name: /Select Archived title/ }).check()
  await page.getByRole('button', { name: 'Export selected (1)' }).click()
  const downloadLink = page.getByRole('link', {
    name: 'Download conflict JSON',
  })
  await expect(downloadLink).toHaveAttribute('href', /^blob:/)
  record('export prepared, awaiting browser download')
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    downloadLink.press('Enter'),
  ])
  record('download event received')
  expect(file.suggestedFilename()).toBe('relaynote-conflict-history.json')
  const exported = await readFile(await file.path(), 'utf8')
  expect(JSON.parse(exported) as unknown).toMatchObject({
    format: 'relaynote-conflict-history',
    schema_version: 1,
    conflicts: [
      {
        conflict_id: ARCHIVE,
        local: { content: PRIVATE_TEXT },
        remote: { reviewed_at_resolution: { state: 'absent' } },
      },
    ],
  })
  expect(exported).not.toContain(OWNER)
  expect(exported).not.toContain(OTHER)
  expect(exported).not.toContain(OPEN)
  expect(exported).not.toMatch(
    /access[_-]?token|authorization|password|header\.[\w-]+\.signature/i,
  )
  expect(blockedPushes()).toBe(0)
})

test('offline recovery is idempotent after reload and survives removing archive evidence', async ({
  page,
}) => {
  test.setTimeout(60_000)
  await mockSession(page)
  const blockedPushes = await countBlockedPushes(page)
  await signIn(page, 'owner@example.com')
  await seedArchive(page)
  await offlineForHistory(page)
  await openHistory(page)
  const rows = page.getByRole('list', { name: 'Conflict records' })
  await rows.getByRole('button', { name: /Archived title/ }).click()
  const details = page.getByRole('region', { name: 'Conflict details' })
  await details.getByRole('button', { name: 'Restore as new note' }).click()
  await expect(page.getByLabel('Note content')).toHaveValue(PRIVATE_TEXT)
  const recoveredField = await page
    .getByLabel('Note content')
    .getAttribute('id')
  expect(recoveredField).not.toContain(NOTE)
  const readRecovery = () =>
    page.evaluate(
      async ({ owner, conflictId }) => {
        const source = '/src/storage/repository.ts'
        const { RelayNoteRepository } = (await import(
          source
        )) as typeof import('../src/storage/repository')
        const repository = new RelayNoteRepository()
        const records = await repository.listConflicts(owner)
        return {
          link: records.find((record) => record.conflictId === conflictId)
            ?.recovery?.original,
          queue: await repository.listOperations(owner),
        }
      },
      { owner: OWNER, conflictId: ARCHIVE },
    )
  const persisted = await readRecovery()
  const link = persisted.link
  expect(link).toBeDefined()
  expect(link?.operationId).not.toBe(ARCHIVE)
  expect(link?.noteId).not.toBe(NOTE)
  expect(recoveredField).toContain(link?.noteId)
  expect(persisted.queue).toMatchObject([
    {
      operationId: link?.operationId,
      noteId: link?.noteId,
      type: 'create',
      status: 'draft',
      content: PRIVATE_TEXT,
    },
  ])
  await page.reload({ waitUntil: 'domcontentloaded' })
  expect(await readRecovery()).toEqual(persisted)
  await expect(page.getByLabel('Note content')).toHaveAttribute(
    'id',
    recoveredField ?? '',
  )
  await openHistory(page)
  await rows.getByRole('button', { name: /Archived title/ }).click()
  await details.getByRole('button', { name: 'Open or restore note' }).click()
  await expect(page.getByLabel('Note content')).toHaveAttribute(
    'id',
    recoveredField ?? '',
  )
  await expect(
    page
      .getByRole('navigation', { name: 'Notes' })
      .getByRole('button', { name: /Archived title/ }),
  ).toHaveCount(1)
  await openHistory(page)
  await rows.getByRole('button', { name: /Archived title/ }).click()
  await details
    .getByRole('button', { name: 'Permanently remove evidence' })
    .click()
  await expect(details).toContainText(
    'You will lose the ability to recover its text from history.',
  )
  await details
    .getByRole('button', { name: 'Confirm permanent removal' })
    .click()
  await expect(
    page.getByText('Conflict evidence permanently removed.'),
  ).toBeVisible()
  await page.reload({ waitUntil: 'domcontentloaded' })
  await openHistory(page)
  await expect(
    page.getByRole('button', { name: /Open conflict/ }),
  ).toBeVisible()
  await expect(
    rows.getByRole('button', { name: /Archived title/ }),
  ).toHaveCount(0)
  await page.getByRole('button', { name: 'Back to notes' }).click()
  await expect(page.getByLabel('Note content')).toHaveValue(PRIVATE_TEXT)
  expect(blockedPushes()).toBe(0)
})

test('a denied clipboard write focuses and selects the preserved text for keyboard copying', async ({
  page,
}) => {
  await mockSession(page)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () =>
          Promise.reject(new DOMException('Denied', 'NotAllowedError')),
      },
    })
  })
  await signIn(page, 'owner@example.com')
  await seedArchive(page)
  await openHistory(page)
  const row = page.getByRole('button', { name: /Archived title/ })
  await row.focus()
  await page.keyboard.press('Enter')
  const details = page.getByRole('region', { name: 'Conflict details' })
  await expect(details).toBeFocused()
  await details.getByRole('button', { name: 'Copy text' }).press('Enter')
  await expectManualCopy(page)
})

test('real IndexedDB history keeps open evidence protected', async ({
  page,
}) => {
  await mockSession(page)
  await signIn(page, 'owner@example.com')
  await seedArchive(page)
  await openHistory(page)
  await page.getByRole('button', { name: /Open conflict/ }).click()
  await expect(
    page.getByRole('button', { name: 'Permanently remove evidence' }),
  ).toBeDisabled()
  await expect(
    page.getByRole('button', { name: 'Restore as new note' }),
  ).toBeDisabled()
})

test('sign-out and account switching keep history isolated across tabs with shared IndexedDB', async ({
  page,
  context,
}) => {
  test.setTimeout(60_000)
  await mockSession(page)
  await signIn(page, 'owner@example.com')
  await seedArchive(page)
  const ownerSession = await page.evaluate(() =>
    sessionStorage.getItem('relaynote.auth.session.v1'),
  )
  if (!ownerSession) throw new Error('Expected the synthetic owner session')
  const peer = await context.newPage()
  await mockSession(peer)
  await peer.addInitScript((session) => {
    sessionStorage.setItem('relaynote.auth.session.v1', session)
  }, ownerSession)
  await page.bringToFront()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(
    page.getByRole('heading', { name: 'Welcome back' }),
  ).toBeVisible()
  await signIn(page, 'other@example.com')
  await openHistory(page)
  await expect(
    page.getByText('No conflict history saved in this browser yet.'),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Export selected (0)' }),
  ).toBeDisabled()
  await expect(page.getByText(PRIVATE_TEXT)).toHaveCount(0)
  await peer.bringToFront()
  await peer.goto('/', { waitUntil: 'domcontentloaded' })
  await openHistory(peer)
  await peer.getByRole('button', { name: /Archived title/ }).click()
  await expect(
    peer.getByRole('region', { name: 'Conflict details' }),
  ).toContainText(PRIVATE_TEXT)
})
