import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type {
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestError,
  TestResult,
  TestStep,
} from '@playwright/test/reporter'

function failedCategory(steps: TestStep[]): string | undefined {
  for (const step of steps) {
    if (step.error) return failedCategory(step.steps) ?? step.category
  }
}

function failedAction(steps: TestStep[]): string | undefined {
  for (const step of steps) {
    if (!step.error) continue
    return (
      failedAction(step.steps) ??
      /^(?:page|locator|download|browserContext)\.[a-zA-Z]+/.exec(
        step.title,
      )?.[0]
    )
  }
}

/** CI artifacts include outcomes and timing only. Error objects and trace
 * attachments can include HTTP bodies, headers, or editor text. */
export default class PrivacyReporter implements Reporter {
  private expected = 0
  private readonly tracePath =
    process.env.RELAYNOTE_QUALIFICATION_EVIDENCE === '1' &&
    process.env.RELAYNOTE_BROWSER_REPORT
      ? `${process.env.RELAYNOTE_BROWSER_REPORT}.events.jsonl`
      : undefined
  private readonly setupErrors: string[] = []
  private readonly tests: Array<{
    name: string
    status: string
    durationMs: number
    failedCategory?: string
    failedAction?: string
    browserChecks: string[]
    qualification?: string[]
  }> = []

  onBegin(_config: unknown, suite: Suite) {
    this.expected = suite.allTests().length
    if (this.tracePath) {
      mkdirSync(dirname(this.tracePath), { recursive: true })
      writeFileSync(this.tracePath, '', { mode: 0o600 })
    }
  }

  onTestEnd(test: TestCase, result: TestResult) {
    if (process.env.RELAYNOTE_QUALIFICATION_EVIDENCE === '1') {
      // Newer Playwright releases capture a raw accessibility tree on failure
      // independently of trace/screenshot options. Retain masked evidence only.
      for (const attachment of result.attachments) {
        if (
          attachment.name === 'error-context' &&
          attachment.path &&
          basename(attachment.path) === 'error-context.md'
        ) {
          rmSync(attachment.path, { force: true })
        }
      }
    }
    const name = test.titlePath().filter(Boolean).join(' › ')
    const summary = {
      name,
      status: result.status,
      durationMs: result.duration,
      failedCategory:
        result.status === 'passed' ? undefined : failedCategory(result.steps),
      failedAction:
        result.status === 'passed' ? undefined : failedAction(result.steps),
      qualification: result.annotations
        .filter(({ type }) => type === 'qualification')
        .flatMap(({ description }) => (description ? [description] : [])),
      browserChecks: result.annotations
        .filter(({ type }) => type === 'workspace-lock' || type === 'clipboard')
        .flatMap(({ description }) => (description ? [description] : [])),
    }
    this.tests.push(summary)
    if (this.tracePath)
      appendFileSync(this.tracePath, JSON.stringify(summary) + '\n')
    process.stdout.write(`${result.status} ${name} (${result.duration} ms)\n`)
  }

  onError(error: TestError) {
    const message = error.message ?? ''
    let kind = 'runner error'
    if (/timed out.*webServer/is.test(message))
      kind = 'web server readiness timed out'
    else if (/webServer/i.test(message)) kind = 'web server startup error'
    else if (/Executable doesn't exist/i.test(message))
      kind = 'browser executable missing'
    this.setupErrors.push(kind)
    process.stdout.write(`Browser infrastructure: ${kind}\n`)
  }

  onEnd(result: FullResult) {
    const incomplete =
      process.env.RELAYNOTE_REQUIRE_BROWSER_PASS === '1' &&
      (this.expected === 0 ||
        this.tests.length !== this.expected ||
        this.tests.some(({ status }) => status !== 'passed'))
    const status =
      result.status === 'passed' && incomplete ? 'failed' : result.status
    const output = process.env.RELAYNOTE_BROWSER_REPORT
    if (output) {
      mkdirSync(dirname(output), { recursive: true })
      writeFileSync(
        output,
        JSON.stringify(
          {
            status,
            expected: this.expected,
            setupErrors: this.setupErrors,
            tests: this.tests,
          },
          null,
          2,
        ),
      )
    }
    process.stdout.write(
      `Browser run: ${status} (${this.tests.length}/${this.expected} tests)\n`,
    )
    return Promise.resolve({ status })
  }

  printsToStdio() {
    return true
  }
}
