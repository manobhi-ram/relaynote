import type { BrowserContext } from '@playwright/test'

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
