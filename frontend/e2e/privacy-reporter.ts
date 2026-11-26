import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
  TestStep,
} from '@playwright/test/reporter'

function failedCategory(steps: TestStep[]): string | undefined {
  for (const step of steps) {
    if (step.error) return failedCategory(step.steps) ?? step.category
  }
}

/** CI artifacts include outcomes and timing only. Error objects and trace
 * attachments can include HTTP bodies, headers, or editor text. */
export default class PrivacyReporter implements Reporter {
  private expected = 0
  private readonly tests: Array<{
    name: string
    status: string
    durationMs: number
    failedCategory?: string
    browserChecks: string[]
  }> = []

  onBegin(_config: unknown, suite: Suite) {
    this.expected = suite.allTests().length
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const name = test.titlePath().filter(Boolean).join(' › ')
    this.tests.push({
      name,
      status: result.status,
      durationMs: result.duration,
      failedCategory:
        result.status === 'passed' ? undefined : failedCategory(result.steps),
      browserChecks: result.annotations
        .filter(({ type }) => type === 'workspace-lock' || type === 'clipboard')
        .flatMap(({ description }) => (description ? [description] : [])),
    })
    process.stdout.write(`${result.status} ${name} (${result.duration} ms)\n`)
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
          { status, expected: this.expected, tests: this.tests },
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
