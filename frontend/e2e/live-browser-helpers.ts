import type { BrowserContext, Page } from '@playwright/test'

export async function closeLiveContexts(
  first: BrowserContext,
  second: BrowserContext,
) {
  // Close the context with intercepted requests first. Concurrent context
  // teardown previously hit the WebKit test deadline.
  try {
    await first.close()
  } finally {
    await second.close()
  }
}

// A successful HTTP response precedes the local transaction. Observe the
// same application lock so fixtures can start after that sync flight commits.
export async function waitForWorkspaceIdle(page: Page) {
  await page.evaluate(
    async ({ storage, lock }) => {
      const { RelayNoteRepository } = (await import(
        storage
      )) as typeof import('../src/storage/repository')
      const { withWorkspaceLock } = (await import(
        lock
      )) as typeof import('../src/sync/workspaceLock')
      const session = JSON.parse(
        sessionStorage.getItem('relaynote.auth.session.v1') ?? 'null',
      ) as { userId: string } | null
      if (!session) throw new Error('Expected a live test session')
      const repository = new RelayNoteRepository()
      await withWorkspaceLock(
        `${repository.dbName}:${session.userId}`,
        new AbortController().signal,
        () => Promise.resolve(),
      )
    },
    {
      storage: '/src/storage/repository.ts',
      lock: '/src/sync/workspaceLock.ts',
    },
  )
}
