import { people } from './support/auth-state.ts'
import { demo, expect, test, uniqueTitle } from './support/fixtures.ts'

const title = demo.hub.titleAttributeId

// The item page's History (issue 198): a cause written through the API (D63) shows with its
// note, its evidence as a safe external link with the host, and the change it follows.
test('a cause written through the API shows in the item history', async ({ api, page }) => {
  const before = uniqueTitle('history before')
  const after = uniqueTitle('history after')
  // No spaces: it must wrap inside the column, not push the page wider at phone width.
  const unbroken = 'unbroken'.repeat(30)
  const created = await api.createItem({ values: { [title]: before } })
  const [createRevision] = await api.revisions(created.id)
  if (!createRevision) throw new Error('The create has no revision')

  await api.parseItem(
    await api.patchItem(created, {
      version: created.version,
      values: { [title]: after },
      cause: {
        note: `Renamed after the design review ${unbroken}`,
        evidence: [
          'https://example.com/reviews/42',
          `https://example.org/${'a-long-path-segment/'.repeat(12)}`,
        ],
        causedBy: createRevision.seq,
      },
    }),
  )

  // The write kept its cause, so a UI failure below is not a dropped cause.
  const [stored] = await api.revisions(created.id)
  expect(stored?.cause).toEqual({
    note: `Renamed after the design review ${unbroken}`,
    evidence: [
      'https://example.com/reviews/42',
      `https://example.org/${'a-long-path-segment/'.repeat(12)}`,
    ],
    causedBy: createRevision.seq,
  })

  await page.goto(`/w/${demo.workspaceId}/items/${encodeURIComponent(created.id)}`)
  const history = page.getByRole('region', { name: 'History' })
  if (!stored) throw new Error('The update has no revision')
  // Found by its seq, since an edit below puts a newer entry on top.
  const update = history.locator(`[data-history-entry="${String(stored.seq)}"]`)

  await expect(update).toContainText('changed')
  await expect(update).toContainText(before)
  await expect(update).toContainText(after)
  await expect(update).toContainText('Renamed after the design review')

  const evidence = update.getByRole('link', { name: /example\.com/ })
  await expect(evidence).toHaveAttribute('href', 'https://example.com/reviews/42')
  await expect(evidence).toHaveAttribute('target', '_blank')
  await expect(evidence).toHaveAttribute('rel', 'noopener noreferrer')

  // The change it follows is the create, on this item: the link moves focus to that entry.
  const follows = update.getByRole('link', { name: `change ${String(createRevision.seq)}` })
  await follows.click()
  const createEntry = history.locator(`#change-${String(createRevision.seq)}`)
  await expect(createEntry).toBeFocused()
  await expect(createEntry).toContainText('created the item')

  // An edit on the page adds exactly one entry on top, the same one the API lists first.
  const entries = history.locator('[data-history-entry]')
  await expect(entries).toHaveCount(2)
  const edited = uniqueTitle('history edited')
  const field = page.getByLabel('Title (required)')
  await field.fill(edited)
  await field.press('Enter')
  await expect(page.locator('[data-item-version]')).toHaveText('3')
  await expect(entries).toHaveCount(3)
  const listed = await api.revisions(created.id)
  expect(listed).toHaveLength(3)
  await expect(entries.first()).toHaveAttribute('data-history-entry', String(listed[0]?.seq))
  await expect(entries.first()).toContainText(edited)

  // A long evidence URL is cut and a long unbroken note wraps: no sideways scroll at phone width.
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(update.getByRole('link', { name: /example\.org/ })).toBeVisible()
  await expect(update.locator('[data-history-note]')).toBeVisible()
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
})

// An entry the server could not read (issue 276; API side in issue 222) keeps who, when and why,
// says it can't be shown, and leaves the value before the next change unknown. No API call writes
// a patch that fails to parse, so the item's real history is served with its middle entry in the
// exact shape the API answers for one (`revisions.ts`, tested against the database in
// `cause.test.ts`).
test("an unreadable change says it can't be shown, with who, when and why", async ({
  api,
  page,
}) => {
  const first = uniqueTitle('unreadable first')
  const middle = uniqueTitle('unreadable middle')
  const last = uniqueTitle('unreadable last')
  const created = await api.createItem({ values: { [title]: first } })
  const renamed = await api.parseItem(
    await api.patchItem(created, {
      version: created.version,
      values: { [title]: middle },
      cause: { note: 'Renamed by an older importer' },
    }),
  )
  await api.parseItem(
    await api.patchItem(renamed, { version: renamed.version, values: { [title]: last } }),
  )
  const [newest, broken, create] = await api.revisions(created.id)
  if (!newest || !broken || !create) throw new Error('Expected three revisions')

  await page.route(`**/items/${encodeURIComponent(created.id)}/activity?*`, async (route) => {
    const response = await route.fetch()
    const body = (await response.json()) as { items: Record<string, unknown>[] }
    body.items = body.items.map((entry) =>
      entry['seq'] === broken.seq ? { ...entry, patch: null, unreadable: true } : entry,
    )
    await route.fulfill({ response, json: body })
  })

  await page.goto(`/w/${demo.workspaceId}/items/${encodeURIComponent(created.id)}`)
  const history = page.getByRole('region', { name: 'History' })
  const entry = (seq: number) => history.locator(`[data-history-entry="${String(seq)}"]`)
  await expect(history.locator('[data-history-entry]')).toHaveCount(3)

  const unreadable = entry(broken.seq)
  await expect(unreadable).toContainText("This change can't be shown")
  await expect(unreadable.getByText(people.owner.name, { exact: true })).toBeVisible()
  await expect(unreadable.getByText('changed', { exact: true })).toBeVisible()
  await expect(unreadable).toContainText(`change ${String(broken.seq)}`)
  await expect(unreadable.locator('time')).toHaveAttribute('datetime', broken.at)
  await expect(unreadable).toContainText('Renamed by an older importer')
  // No field list, and none of its values leak.
  await expect(
    unreadable.getByRole('list', { name: `Fields changed in change ${String(broken.seq)}` }),
  ).toHaveCount(0)
  await expect(unreadable).not.toContainText(middle)

  // The title before the newest change is unknown: only its new value shows, with no "from".
  await expect(entry(newest.seq)).toContainText(last)
  await expect(entry(newest.seq)).not.toContainText(middle)
  await expect(entry(create.seq)).toContainText('created the item')
  await expect(entry(create.seq)).toContainText(first)

  // The line fits at phone width.
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(unreadable.getByText("This change can't be shown")).toBeVisible()
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
})

// Issue 226: a URL value, shown in the history by UrlLink, is cut with its full address as the
// title, and its "opens in a new tab" note stays inside the cut: no sideways scroll at 390px.
test('a long URL value in the history is cut and never widens the page', async ({ api, page }) => {
  const long = (n: number) =>
    `https://www.example.com/reports/${String(n)}/${'a-long-path-segment-'.repeat(12)}end`
  const created = await api.createItem({
    folderId: 'launch',
    values: { 'launch-title': uniqueTitle('long url'), 'launch-link': long(1) },
  })
  await api.parseItem(
    await api.patchItem(created, { version: created.version, values: { 'launch-link': long(2) } }),
  )

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/w/${demo.workspaceId}/items/${encodeURIComponent(created.id)}`)
  const history = page.getByRole('region', { name: 'History' })
  await expect(history.locator('[data-history-entry]')).toHaveCount(2)

  const link = history.getByRole('link', { name: /example\.com\/reports\/2\/.*opens in a new tab/ })
  await expect(link).toBeVisible()
  await expect(link).toHaveAttribute('href', long(2))
  await expect(link).toHaveAttribute('title', long(2))
  await expect(link).toHaveAttribute('target', '_blank')
  // The link is cut: its text overflows inside it.
  expect(await link.evaluate((a) => a.scrollWidth - a.clientWidth)).toBeGreaterThan(0)

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
})
