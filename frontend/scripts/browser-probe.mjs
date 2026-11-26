import { once } from 'node:events'
import { createServer } from 'node:http'
import { chromium, errors, firefox, webkit } from '@playwright/test'

const engines = new Map(Object.entries({ chromium, firefox, webkit }))
const name = process.argv[2]
const engine = engines.get(name)
if (!engine) throw new Error('Select chromium, firefox, or webkit.')

// Run with an outer deadline. Browser context creation and teardown can stall
// before Playwright attaches an action timeout.
async function stage(phase, action) {
  console.log(JSON.stringify({ engine: name, phase, status: 'started' }))
  const start = performance.now()
  try {
    const value = await action()
    console.log(
      JSON.stringify({
        engine: name,
        phase,
        status: 'passed',
        durationMs: Math.round(performance.now() - start),
      }),
    )
    return value
  } catch (error) {
    console.log(
      JSON.stringify({
        engine: name,
        phase,
        status: error instanceof errors.TimeoutError ? 'timedOut' : 'failed',
        durationMs: Math.round(performance.now() - start),
      }),
    )
    throw error
  }
}

const server = createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  response.end('<!doctype html><title>RelayNote browser probe</title>')
})
server.listen(0, '127.0.0.1')
let browser
try {
  await once(server, 'listening')
  browser = await stage('launch', () => engine.launch({ timeout: 15_000 }))
  const page = await stage('newPage', () => browser.newPage())
  await stage('navigation', async () => {
    const response = await page.goto(
      `http://127.0.0.1:${server.address().port}`,
      { waitUntil: 'load', timeout: 10_000 },
    )
    if (response?.status() !== 200) throw new Error('Missing probe response.')
  })
  await stage('indexedDB', () =>
    page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const request = indexedDB.open('relaynote-browser-probe')
          request.onsuccess = () => {
            request.result.close()
            resolve()
          }
          request.onerror = () => reject(request.error)
        }),
    ),
  )
} catch {
  process.exitCode = 1
} finally {
  try {
    if (browser) await stage('close', () => browser.close())
  } catch {
    process.exitCode = 1
  } finally {
    server.close()
  }
}
