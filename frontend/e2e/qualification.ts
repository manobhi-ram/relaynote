import { test, type Page } from '@playwright/test'

const monitoredRoutes = new Set([
  '/api/v1/auth/register',
  '/api/v1/auth/login',
  '/api/v1/sync/bootstrap',
  '/api/v1/sync/changes',
  '/api/v1/sync/push',
])

// Keep the trace limited to fixed labels, timings, and endpoint status codes.
export function trace(page: Page, label: 'reader' | 'writer') {
  const info = test.info()
  const start = performance.now()
  const record = (description: string) => {
    info.annotations.push({
      type: 'qualification',
      description: `${Math.round(performance.now() - start)}ms ${label}: ${description}`,
    })
  }
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname
    if (monitoredRoutes.has(path)) record(`${path} ${response.status()}`)
  })
  page.on('requestfailed', (request) => {
    const path = new URL(request.url()).pathname
    if (monitoredRoutes.has(path)) record(`${path} request failed`)
  })
  page.on('pageerror', () => record('uncaught browser error'))
  page.on('console', (message) => {
    if (message.type() === 'error') record('browser console error')
  })
  page.on('domcontentloaded', () => record('DOMContentLoaded'))
  page.on('load', () => record('load'))
  page.on('download', () => record('download started'))
  page.on('close', () => record('page closed'))
  return record
}

export async function failureScreenshot(page: Page) {
  const info = test.info()
  if (
    process.env.RELAYNOTE_QUALIFICATION_EVIDENCE !== '1' ||
    info.status === info.expectedStatus ||
    page.isClosed()
  )
    return
  const file = info.outputPath('qualification-failure.png')
  try {
    await page.screenshot({
      path: file,
      timeout: 3_000,
      // Workspace widgets may contain note titles, content, or account data.
      mask: [
        page.locator(
          'header, nav, article, section, input, textarea, [role=dialog], .account-card',
        ),
      ],
    })
    await info.attach('masked qualification screenshot', {
      path: file,
      contentType: 'image/png',
    })
  } catch {
    info.annotations.push({
      type: 'qualification',
      description: 'Screenshot unavailable',
    })
  }
}
