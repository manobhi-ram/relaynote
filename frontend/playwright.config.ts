import { defineConfig, devices } from '@playwright/test'

const browserExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
const prestartedVite = process.env.RELAYNOTE_E2E_PRESTARTED_VITE === '1'
const qualificationEvidence =
  process.env.RELAYNOTE_QUALIFICATION_EVIDENCE === '1'

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: process.env.CI ? 1 : undefined,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: [['list']],
  timeout: 30_000,
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: qualificationEvidence ? 'off' : 'retain-on-failure',
    screenshot: qualificationEvidence ? 'off' : 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: browserExecutable
          ? { executablePath: browserExecutable }
          : {},
      },
    },
    // Invoking the installed-browser workflow keeps its previous Chromium-only
    // behavior. Without that override, all bundled browsers are available.
    ...(browserExecutable
      ? []
      : [
          { name: 'firefox', use: devices['Desktop Firefox'] },
          { name: 'webkit', use: devices['Desktop Safari'] },
        ]),
  ],
  webServer: prestartedVite
    ? undefined
    : {
        command: 'npm run dev -- --host 127.0.0.1 --port 4173 --strictPort',
        env: { RELAYNOTE_E2E_SERVER: '1' },
        url: 'http://127.0.0.1:4173',
        reuseExistingServer: false,
        timeout: 30_000,
      },
})
