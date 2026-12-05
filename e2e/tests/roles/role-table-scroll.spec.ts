import { createdInviteSchema } from '@16bit/core'
import { expect, expectStatus, test, WS } from '../support/roles.ts'

// Issue 188: at phone width a DataTable scrolls in its own box. When nothing in the box can take
// focus (the read-only role tables on the members page), the box itself is a tab stop, a region
// named by the table's caption, so a keyboard reaches it and the arrow keys scroll it. Chrome and
// Firefox do this on their own; Safari does not. The seeded people are never changed.

const membersPath = `/w/${WS}/settings/members`
const workspaceCaption = 'What each workspace role and an agent key can do in this workspace'
const hubCaption = 'What each hub role can do inside a hub'
const PHONE = { width: 390, height: 844 }

test('at phone width the read-only role tables are tab stops the arrow keys scroll', async ({
  pageAs,
}) => {
  const page = await pageAs('leo', PHONE)
  await page.goto(membersPath)
  const workspaceBox = page.getByRole('region', { name: workspaceCaption })
  const hubBox = page.getByRole('region', { name: hubCaption })
  await expect(workspaceBox).toBeVisible()
  await expect(hubBox).toBeVisible()

  // Both boxes are in the tab order, one after the other.
  await workspaceBox.focus()
  await expect(workspaceBox).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(hubBox).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(workspaceBox).toBeFocused()

  // The arrow keys scroll the focused box sideways, and back.
  const scrollLeft = () => workspaceBox.evaluate((el) => el.scrollLeft)
  expect(await scrollLeft()).toBe(0)
  await page.keyboard.press('ArrowRight')
  await expect.poll(scrollLeft).toBeGreaterThan(0)
  await page.keyboard.press('ArrowLeft')
  await expect.poll(scrollLeft).toBe(0)
  // The page itself never scrolls sideways.
  const pageOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(pageOverflow).toBeLessThanOrEqual(0)

  // Wide enough for the tables, the boxes are no longer stops; narrow again, they are.
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(page.getByRole('table', { name: workspaceCaption })).toBeVisible()
  await expect(page.getByRole('region', { name: workspaceCaption })).toHaveCount(0)
  await expect(page.getByRole('region', { name: hubCaption })).toHaveCount(0)
  await page.setViewportSize(PHONE)
  await expect(workspaceBox).toBeVisible()
  await expect(hubBox).toBeVisible()
})

test('at phone width a table box holding controls is not a tab stop of its own', async ({
  pageAs,
  as,
}) => {
  const res = await as('owner').post('/invites', { workspaceRole: 'viewer' })
  await expectStatus(res, 201)
  const pending = createdInviteSchema.parse(await res.json()).invite
  try {
    const page = await pageAs('owner', PHONE)
    await page.goto(membersPath)
    // The invites table is wider than its box at 390px, but its Revoke buttons take the focus.
    const row = page.locator(`[data-invite-id="${pending.id}"]`)
    await expect(row.getByRole('button', { name: /^Revoke/ })).toBeVisible()
    await expect(page.getByRole('table', { name: 'Pending invite links' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Pending invite links' })).toHaveCount(0)
    // The read-only tables on the same page are stops.
    await expect(page.getByRole('region', { name: hubCaption })).toBeVisible()
  } finally {
    await as('owner').post(`/invites/${pending.id}/revoke`)
  }
})
