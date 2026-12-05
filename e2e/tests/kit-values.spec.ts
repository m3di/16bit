import { expect, test } from './support/fixtures.ts'

// Value components on the component kit, which needs no data.

// Issue 226: UrlLink cuts a long address and keeps its "opens in a new tab" note inside the
// cut. The kit shows it in a positioned scroll box, which scrolls sideways if the note escapes.
test('a long URL is cut and never lets its box scroll sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/kit')
  for (const theme of ['Light theme', 'Dark theme']) {
    const box = page.getByRole('region', { name: theme }).locator('[data-kit="url-long"]')
    const link = box.getByRole('link', { name: /example\.com\/reports.*opens in a new tab/ })
    await expect(link).toBeVisible()
    await expect(link).toHaveAttribute('target', '_blank')
    const sizes = await box.evaluate((el) => {
      const a = el.querySelector('a')
      return { box: el.scrollWidth - el.clientWidth, link: a ? a.scrollWidth - a.clientWidth : 0 }
    })
    // The link itself is cut (its text overflows inside it), and nothing overflows the box.
    expect(sizes.link).toBeGreaterThan(0)
    expect(sizes.box).toBeLessThanOrEqual(0)
  }
})
