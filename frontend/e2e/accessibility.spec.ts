import { expect, test } from '@playwright/test'

test('authentication is keyboard navigable and announces errors with reduced motion enabled', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 390, height: 750 })
  await page.route('**/api/v1/auth/login', (route) =>
    route.fulfill({
      status: 401,
      json: { detail: 'Incorrect email or password' },
    }),
  )
  await page.goto('/')
  const login = page.getByRole('tab', { name: 'Sign in' })
  const register = page.getByRole('tab', { name: 'Register' })
  await login.focus()
  await page.keyboard.press('ArrowRight')
  await expect(register).toBeFocused()
  await expect(register).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tabpanel', { name: 'Register' })).toBeVisible()
  await expect(page.getByLabel('Password')).toHaveAccessibleDescription(
    'Use at least 12 characters.',
  )
  await page.keyboard.press('Home')
  await expect(login).toBeFocused()
  const panel = page.getByRole('tabpanel', { name: 'Sign in' })
  await page.keyboard.press('Tab')
  await expect(panel.getByLabel('Email')).toBeFocused()
  await page.keyboard.type('browser@example.com')
  await page.keyboard.press('Tab')
  await expect(panel.getByLabel('Password')).toBeFocused()
  await page.keyboard.type('synthetic-fixture-password')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toContainText(/email or password/i)
  expect(
    await page.evaluate(() => ({
      fitsViewport: document.documentElement.scrollWidth <= innerWidth,
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
      durationSeconds: Number.parseFloat(
        getComputedStyle(document.querySelector('.auth-page')!)
          .animationDuration,
      ),
    })),
  ).toEqual({ fitsViewport: true, reduced: true, durationSeconds: 0.00001 })
})
