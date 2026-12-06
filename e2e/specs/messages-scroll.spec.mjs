// Layout guard: the Messages page must fit the viewport so the app's <main> never scrolls
// (auto-scroll in the chat must not slide the room header out of view).
import { test, expect } from '@playwright/test'
import { HAS_CREDENTIALS, USER, PASSWORD } from '../env.mjs'

test.describe('messages page layout', () => {
  test.skip(!HAS_CREDENTIALS, 'set ORION_E2E_USER / ORION_E2E_PASSWORD')

  test('main content area has nothing to scroll', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 700 })
    await page.goto('/login')
    await page.locator('input').first().fill(USER)
    await page.locator('input[type="password"]').first().fill(PASSWORD)
    await page.locator('button:has-text("Sign in")').click()
    await page.waitForURL(url => !url.pathname.startsWith('/login'))

    const res = await page.goto('/messages')
    expect(res?.status()).toBeLessThan(400)
    await page.locator('button:has-text("Rooms")').first().click()
    await page.waitForLoadState('networkidle')

    const overflow = await page.evaluate(() => {
      const m = document.querySelector('main')
      return m.scrollHeight - m.clientHeight
    })
    expect(overflow).toBeLessThanOrEqual(0)
    expect(await page.evaluate(() => document.querySelector('main').scrollTop)).toBe(0)
  })
})
