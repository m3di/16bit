import { attributeSchema, hubDescriptionSchema, hubListEntrySchema } from '@16bit/core'
import type { APIResponse, Locator, Page } from '@playwright/test'
import { describeHub, expectViewMatches, getView } from './support/project.ts'
import {
  expect,
  expectStatus,
  hubPath,
  test,
  uniqueHubName,
  uniquePrefix,
  uniqueTitle,
  WS,
  type Client,
} from './support/roles.ts'

// Freshness (D69, issue 208): the composer offers "is stale" on a date attribute with a
// `freshFor`, and not on one without, and a list filtered on it shows only the stale items:
// empty, or older than the server clock minus `freshFor`. The first test sets `freshFor` through
// the API; the second through the attribute dialog (issue 209), and checks the stale flag in the
// table and on the item page, and the table's "is stale" filter. Each test has a hub of its own,
// so no other spec sees its views or items.

test.use({ timezoneId: 'UTC' })

async function created<T>(res: Promise<APIResponse>, schema: { parse(v: unknown): T }) {
  const r = await res
  await expectStatus(r, 201)
  return schema.parse(await r.json())
}

async function hubVersion(owner: Client, hubId: string) {
  const res = await owner.get(`/hubs/${hubId}`)
  await expectStatus(res, 200)
  return hubDescriptionSchema.parse(await res.json()).hub.version
}

/** The composer's form for the block selected in its outline. */
const blockForm = (page: Page, type: string) =>
  page.getByRole('region', { name: `${type} settings`, exact: true })

const HOUR = 3_600_000

test('a hub admin filters a list on "is stale", offered only on a date with freshFor', async ({
  as,
  page,
}) => {
  const owner = as('owner')
  const hub = await created(
    owner.post('/hubs', {
      name: uniqueHubName('freshness'),
      color: 'teal',
      idPrefix: uniquePrefix(),
    }),
    hubListEntrySchema,
  )
  const attr = (body: Record<string, unknown>) =>
    created(owner.post(`/hubs/${hub.id}/attributes`, body), attributeSchema)
  const title = await attr({ name: 'Title', type: 'text', config: {} })
  const checked = await attr({
    name: 'Checked',
    type: 'date',
    indexed: true,
    config: { includeTime: true },
  })
  const due = await attr({ name: 'Due', type: 'date', indexed: true, config: {} })
  await expectStatus(
    await owner.put(`/folders/${hub.id}/attributes`, {
      version: await hubVersion(owner, hub.id),
      attributes: [{ attributeId: title.id }, { attributeId: checked.id }, { attributeId: due.id }],
    }),
    200,
  )
  await expectStatus(
    await owner.patch(`/hubs/${hub.id}`, {
      version: await hubVersion(owner, hub.id),
      titleAttributeId: title.id,
    }),
    200,
  )

  // 1. Checked stays fresh for 2 hours; Due has no freshFor.
  await expectStatus(
    await owner.patch(`/attributes/${checked.id}`, { version: checked.version, freshFor: 'PT2H' }),
    200,
  )
  const described = await describeHub(owner, hub.id)
  expect(described.attributes.find((a) => a.id === checked.id)?.config).toMatchObject({
    freshFor: 'PT2H',
  })

  // Far from the 2 h boundary, so the test does not depend on how long it runs.
  const now = Date.now()
  const fresh = uniqueTitle('fresh')
  const old = uniqueTitle('old')
  const never = uniqueTitle('never checked')
  const future = uniqueTitle('checked ahead')
  await owner.createItem(hub.id, {
    [title.id]: fresh,
    [checked.id]: new Date(now - 10 * 60_000).toISOString(),
  })
  await owner.createItem(hub.id, {
    [title.id]: old,
    [checked.id]: new Date(now - 72 * HOUR).toISOString(),
  })
  await owner.createItem(hub.id, { [title.id]: never })
  await owner.createItem(hub.id, {
    [title.id]: future,
    [checked.id]: new Date(now + 24 * HOUR).toISOString(),
  })

  // 2. The composer offers "is stale" for Checked and not for Due.
  await page.goto(`${hubPath(hub.id)}/settings/views`)
  await expect(page.getByLabel('Folder')).toHaveValue(hub.id)
  await page.locator('[data-outline-block="page"] [data-outline-select]').first().click()
  await page.getByLabel('Add to Page').selectOption({ label: 'List' })
  await page.getByRole('button', { name: 'Add block' }).click()
  const list = blockForm(page, 'List')
  await expect(list).toBeVisible()
  await list.getByLabel('Items from').selectOption({ label: `${hub.name} (hub root)` })
  await list.getByRole('button', { name: 'Add condition' }).click()
  const attribute = list.getByLabel('Condition 1 attribute')
  const operator = list.getByLabel('Condition 1 test')
  const stale = operator.getByRole('option', { name: 'is stale', exact: true })

  await attribute.selectOption({ label: 'Due' })
  await expect(operator.getByRole('option', { name: 'is empty', exact: true })).toHaveCount(1)
  await expect(stale).toHaveCount(0)
  await attribute.selectOption({ label: 'Checked' })
  await expect(stale).toHaveCount(1)
  await operator.selectOption({ label: 'is stale' })
  // "is stale" takes no value.
  await expect(list.getByLabel('Condition 1 value')).toHaveCount(0)

  // 3. Saved, the view shows only the stale items: the old one and the one never checked.
  await page.getByRole('button', { name: 'Save view' }).click()
  await expect(page.locator('[data-composer-state]')).toHaveText('')
  await expect.poll(async () => (await getView(owner, hub.id)).stored).toBe(true)
  const saved = await getView(owner, hub.id)
  const listBlock = saved.tree.root.children?.find((b) => b.type === 'list')
  if (!listBlock) throw new Error('No list block saved')
  expect(listBlock.config).toMatchObject({
    binding: { folderId: hub.id, where: { and: [{ attribute: checked.id, op: 'is_stale' }] } },
  })

  await page.goto(hubPath(hub.id))
  const block = page.locator(`[data-view-block="${listBlock.id}"]`)
  await expect(block).toHaveAttribute('data-block-state', 'ready')
  await expect(block.getByRole('listitem')).toHaveCount(2)
  await expect(block).toContainText(old)
  await expect(block).toContainText(never)
  await expect(block).not.toContainText(fresh)
  await expect(block).not.toContainText(future)
  // And the list agrees with what /query answers for its binding, with the server clock. The
  // default table next to it is read by the hub's item specs, not by this helper.
  await expectViewMatches(page, owner, hub.id, { hubId: hub.id, only: [listBlock.id] })

  // Clearing freshFor makes the stored list invalid, and only it: the table next to it renders.
  const current = (await describeHub(owner, hub.id)).attributes.find((a) => a.id === checked.id)
  await expectStatus(
    await owner.patch(`/attributes/${checked.id}`, {
      version: current?.version,
      freshFor: null,
    }),
    200,
  )
  await page.reload()
  await expect(block).toHaveAttribute('data-block-state', 'invalid')
  const table = saved.tree.root.children?.find((b) => b.type === 'table')
  await expect(page.locator(`[data-view-block="${table?.id ?? 'table'}"]`)).toHaveAttribute(
    'data-block-state',
    'ready',
  )
  await expect(page.locator('[data-block-broken]')).toHaveCount(0)
})

test('a hub admin sets "Fresh for"; stale dates are flagged and the table filters on them', async ({
  as,
  page,
}) => {
  const owner = as('owner')
  const hub = await created(
    owner.post('/hubs', {
      name: uniqueHubName('stale flag'),
      color: 'amber',
      idPrefix: uniquePrefix(),
    }),
    hubListEntrySchema,
  )
  const attr = (body: Record<string, unknown>) =>
    created(owner.post(`/hubs/${hub.id}/attributes`, body), attributeSchema)
  const title = await attr({ name: 'Title', type: 'text', config: {} })
  const checked = await attr({
    name: 'Checked',
    type: 'date',
    indexed: true,
    config: { includeTime: true },
  })
  await expectStatus(
    await owner.put(`/folders/${hub.id}/attributes`, {
      version: await hubVersion(owner, hub.id),
      attributes: [{ attributeId: title.id }, { attributeId: checked.id }],
    }),
    200,
  )
  await expectStatus(
    await owner.patch(`/hubs/${hub.id}`, {
      version: await hubVersion(owner, hub.id),
      titleAttributeId: title.id,
    }),
    200,
  )
  // Far from the 2 h boundary, so the test does not depend on how long it runs.
  const now = Date.now()
  const fresh = uniqueTitle('fresh')
  const old = uniqueTitle('old')
  const never = uniqueTitle('never checked')
  await owner.createItem(hub.id, {
    [title.id]: fresh,
    [checked.id]: new Date(now - 10 * 60_000).toISOString(),
  })
  const oldItem = await owner.createItem(hub.id, {
    [title.id]: old,
    [checked.id]: new Date(now - 72 * HOUR).toISOString(),
  })
  const neverItem = await owner.createItem(hub.id, { [title.id]: never })

  // 1. Without freshFor nothing is flagged and the table offers no "is stale" filter.
  await page.goto(hubPath(hub.id))
  const rows = page.getByRole('row')
  await expect(rows.filter({ hasText: old })).toBeVisible()
  await expect(page.locator('[data-stale]')).toHaveCount(0)
  await expect(page.locator('[data-stale-filter]')).toHaveCount(0)

  // 2. "Fresh for" 2 hours in the attribute dialog.
  await page.goto(`/w/${WS}/hubs/${hub.id}/settings/attributes`)
  await page.getByRole('button', { name: 'Actions for Checked', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Edit' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit Checked' })
  const freshFor = dialog.getByRole('group', { name: 'Fresh for (optional)' })
  await freshFor.getByLabel('Amount').fill('2')
  await freshFor.getByLabel('Unit').selectOption({ label: 'Hours' })
  await dialog.getByRole('button', { name: 'Save attribute' }).click()
  await expect(dialog).toBeHidden()
  await expect
    .poll(async () =>
      (await describeHub(owner, hub.id)).attributes.find((a) => a.id === checked.id),
    )
    .toMatchObject({ config: { includeTime: true, freshFor: 'PT2H' } })

  // 3. The table flags the old value only; an empty one has nothing to flag.
  await page.goto(hubPath(hub.id))
  await expect(rows.filter({ hasText: old }).locator('[data-stale]')).toHaveText('Stale')
  await expect(rows.filter({ hasText: fresh })).toBeVisible()
  await expect(rows.filter({ hasText: fresh }).locator('[data-stale]')).toHaveCount(0)
  await expect(rows.filter({ hasText: never }).locator('[data-stale]')).toHaveCount(0)

  // 4. "Show: Stale Checked": the server's is_stale, so the empty one is in and the fresh one out.
  // The count above the table follows the filter (BLD-34): 2 rows, "2 items", not the folder's 3.
  const count = page.locator('[data-count]')
  await expect(count).toHaveText('3 items')
  const show = page.locator('[data-stale-filter]').getByLabel('Show')
  await show.selectOption({ label: 'Stale Checked' })
  await expect(rows.filter({ hasText: fresh })).toHaveCount(0)
  await expect(rows.filter({ hasText: old })).toBeVisible()
  await expect(rows.filter({ hasText: never })).toBeVisible()
  await expect(count).toHaveText('2 items')
  await show.selectOption({ label: 'All items' })
  await expect(rows.filter({ hasText: fresh })).toBeVisible()
  await expect(count).toHaveText('3 items')

  // 5. The item page flags the field and says by how much.
  await page.goto(`/w/${WS}/items/${oldItem.id}`)
  const fields = page.getByRole('region', { name: 'Details', exact: true })
  await expect(fields.locator('[data-stale]')).toHaveText('Stale: older than 2 hours')
  // The history shows the value as it was written, never flagged: only the field is.
  const written = page.locator(`[data-history] [data-history-change="${checked.id}"]`)
  await expect(written.first()).toBeVisible()
  await expect(written.locator('[data-stale]')).toHaveCount(0)
  await expect(page.locator('[data-stale]')).toHaveCount(1)

  // 6. At phone width the filter is there and usable.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(hubPath(hub.id))
  await expect(page.locator('[data-stale-filter]').getByLabel('Show')).toBeVisible()
  await expect(rows.filter({ hasText: old }).locator('[data-stale]')).toBeVisible()
  await show.selectOption({ label: 'Stale Checked' })
  await expect(rows.filter({ hasText: fresh })).toHaveCount(0)
  await expect(rows.filter({ hasText: never })).toBeVisible()
  await expect(count).toHaveText('2 items')

  // 7. A second writer checks the stale items while the filter is on: each leaves the rows and
  // the count follows, down to "0 items".
  const checkNow = async (item: { id: string; version: number }) =>
    expectStatus(
      await owner.patch(`/items/${item.id}`, {
        version: item.version,
        values: { [checked.id]: new Date().toISOString() },
      }),
      200,
    )
  await checkNow(oldItem)
  await expect(rows.filter({ hasText: old })).toHaveCount(0)
  await expect(count).toHaveText('1 item')
  await checkNow(neverItem)
  await expect(rows.filter({ hasText: never })).toHaveCount(0)
  await expect(count).toHaveText('0 items')
  await show.selectOption({ label: 'All items' })
  await expect(rows.filter({ hasText: old })).toBeVisible()
  await expect(count).toHaveText('3 items')
})

test('"Fresh for" is set when creating a date; the flag follows the server clock, not the browser', async ({
  as,
  page,
}) => {
  const owner = as('owner')
  const hub = await created(
    owner.post('/hubs', {
      name: uniqueHubName('server clock'),
      color: 'teal',
      idPrefix: uniquePrefix(),
    }),
    hubListEntrySchema,
  )
  const title = await created(
    owner.post(`/hubs/${hub.id}/attributes`, { name: 'Title', type: 'text', config: {} }),
    attributeSchema,
  )

  // 1. Created with "Fresh for" in the New attribute dialog; a bad amount is caught first.
  await page.goto(`/w/${WS}/hubs/${hub.id}/settings/attributes`)
  await page.getByRole('button', { name: 'New attribute' }).click()
  const dialog = page.getByRole('dialog', { name: 'New attribute' })
  await dialog.getByLabel('Name').fill('Checked')
  await dialog.getByRole('radio', { name: 'Date', exact: true }).check()
  await dialog.getByRole('switch', { name: 'Include a time' }).click()
  await dialog.getByRole('switch', { name: 'Filter and sort' }).click()
  const freshFor = dialog.getByRole('group', { name: 'Fresh for (optional)' })
  await freshFor.getByLabel('Amount').fill('0')
  await dialog.getByRole('button', { name: 'Create attribute' }).click()
  await expect(
    dialog.getByText('Enter a whole number, or leave it blank.', { exact: true }),
  ).toBeVisible()
  await freshFor.getByLabel('Amount').fill('400')
  await freshFor.getByLabel('Unit').selectOption({ label: 'Days' })
  await dialog.getByRole('button', { name: 'Create attribute' }).click()
  await expect(dialog.getByText('From 1 minute to 366 days.', { exact: true })).toBeVisible()
  await freshFor.getByLabel('Amount').fill('2')
  await freshFor.getByLabel('Unit').selectOption({ label: 'Hours' })
  await dialog.getByRole('button', { name: 'Create attribute' }).click()
  await expect(dialog).toBeHidden()
  const checked = (await describeHub(owner, hub.id)).attributes.find((a) => a.name === 'Checked')
  if (!checked) throw new Error('Checked was not created')
  expect(checked).toMatchObject({ indexed: true, config: { includeTime: true, freshFor: 'PT2H' } })

  await expectStatus(
    await owner.put(`/folders/${hub.id}/attributes`, {
      version: await hubVersion(owner, hub.id),
      attributes: [{ attributeId: title.id }, { attributeId: checked.id }],
    }),
    200,
  )
  await expectStatus(
    await owner.patch(`/hubs/${hub.id}`, {
      version: await hubVersion(owner, hub.id),
      titleAttributeId: title.id,
    }),
    200,
  )
  const now = Date.now()
  const fresh = uniqueTitle('fresh')
  const old = uniqueTitle('old')
  const freshItem = await owner.createItem(hub.id, {
    [title.id]: fresh,
    [checked.id]: new Date(now - 10 * 60_000).toISOString(),
  })
  await owner.createItem(hub.id, {
    [title.id]: old,
    [checked.id]: new Date(now - 72 * HOUR).toISOString(),
  })
  const rows = page.getByRole('row')

  // 2. The browser's clock is 5 days fast, so by it the fresh value would look stale. The
  // server's clock decides: only the old value is flagged, in the table and on the item page.
  await page.clock.install({ time: now + 120 * HOUR })
  await page.goto(hubPath(hub.id))
  await expect(rows.filter({ hasText: old }).locator('[data-stale]')).toHaveText('Stale')
  await expect(rows.filter({ hasText: fresh })).toBeVisible()
  await expect(rows.filter({ hasText: fresh }).locator('[data-stale]')).toHaveCount(0)
  await page.goto(`/w/${WS}/items/${freshItem.id}`)
  const fields = page.getByRole('region', { name: 'Details', exact: true })
  await expect(fields.getByLabel('Checked', { exact: true })).toBeVisible()
  await expect(page.locator('[data-stale]')).toHaveCount(0)

  // 3. The browser's clock is 5 days slow, so by it the old value would be in the future. The
  // server's clock still flags it.
  await page.clock.setSystemTime(now - 120 * HOUR)
  await page.goto(hubPath(hub.id))
  await expect(rows.filter({ hasText: old }).locator('[data-stale]')).toHaveText('Stale')
  await expect(rows.filter({ hasText: fresh }).locator('[data-stale]')).toHaveCount(0)

  // 4. Clearing "Fresh for" in the edit dialog removes the flag and the table's filter.
  await page.goto(`/w/${WS}/hubs/${hub.id}/settings/attributes`)
  await page.getByRole('button', { name: 'Actions for Checked', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Edit' }).click()
  const edit = page.getByRole('dialog', { name: 'Edit Checked' })
  await expect(edit.locator('[data-config]')).toHaveText('Date and time, fresh for 2 hours')
  const amount = edit.getByRole('group', { name: 'Fresh for (optional)' }).getByLabel('Amount')
  await expect(amount).toHaveValue('2')
  await amount.fill('')
  await edit.getByRole('button', { name: 'Save attribute' }).click()
  await expect(edit).toBeHidden()
  await expect
    .poll(
      async () =>
        (await describeHub(owner, hub.id)).attributes.find((a) => a.id === checked.id)?.config,
    )
    .toEqual({ includeTime: true })
  await page.goto(hubPath(hub.id))
  await expect(rows.filter({ hasText: old })).toBeVisible()
  await expect(page.locator('[data-stale]')).toHaveCount(0)
  await expect(page.locator('[data-stale-filter]')).toHaveCount(0)
})

// BLD-33: the filter sits in the folder's title row, and the hint it shows when turned on does
// not widen the select or push the folder name down, at desktop and phone width. The
// screenshots are attached to the report.
test('the stale filter sits in the folder title row, and turning it on moves nothing', async ({
  as,
  page,
}, testInfo) => {
  const owner = as('owner')
  const hub = await created(
    owner.post('/hubs', {
      name: uniqueHubName('stale header'),
      color: 'teal',
      idPrefix: uniquePrefix(),
    }),
    hubListEntrySchema,
  )
  const attr = (body: Record<string, unknown>) =>
    created(owner.post(`/hubs/${hub.id}/attributes`, body), attributeSchema)
  const title = await attr({ name: 'Title', type: 'text', config: {} })
  const checked = await attr({
    name: 'Checked',
    type: 'date',
    indexed: true,
    config: { includeTime: true },
  })
  await expectStatus(
    await owner.put(`/folders/${hub.id}/attributes`, {
      version: await hubVersion(owner, hub.id),
      attributes: [{ attributeId: title.id }, { attributeId: checked.id }],
    }),
    200,
  )
  await expectStatus(
    await owner.patch(`/hubs/${hub.id}`, {
      version: await hubVersion(owner, hub.id),
      titleAttributeId: title.id,
    }),
    200,
  )
  await expectStatus(
    await owner.patch(`/attributes/${checked.id}`, { version: checked.version, freshFor: 'PT2H' }),
    200,
  )
  const old = uniqueTitle('old')
  const fresh = uniqueTitle('fresh')
  await owner.createItem(hub.id, {
    [title.id]: old,
    [checked.id]: new Date(Date.now() - 72 * HOUR).toISOString(),
  })
  await owner.createItem(hub.id, {
    [title.id]: fresh,
    [checked.id]: new Date(Date.now() - 10 * 60_000).toISOString(),
  })

  const rows = page.getByRole('row')
  const heading = page.getByRole('heading', { level: 1, name: hub.name, exact: true })
  const newItem = page.getByRole('button', { name: 'New item' })
  // The folder header: the innermost block holding both the folder name and "New item".
  const header = page.locator('div').filter({ has: heading }).filter({ has: newItem }).last()
  const filter = page.locator('[data-stale-filter]')
  const show = filter.getByLabel('Show')
  const hint = filter.getByText(
    "Items with no Checked, or one older than 2 hours, by the server's clock.",
  )
  const box = async (l: Locator) => {
    const b = await l.boundingBox()
    if (!b) throw new Error('Not rendered')
    return {
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.round(b.width),
      height: Math.round(b.height),
    }
  }

  for (const [label, size] of [
    ['desktop', { width: 1280, height: 800 }],
    ['phone', { width: 390, height: 844 }],
  ] as const) {
    await page.setViewportSize(size)
    await page.goto(hubPath(hub.id))
    await expect(rows.filter({ hasText: fresh })).toBeVisible()

    // 1. In the title row, above the table; on desktop before "New item", level with the name.
    await expect(header.locator('[data-stale-filter]')).toBeVisible()
    const at = await box(filter)
    expect(at.y + at.height).toBeLessThanOrEqual((await box(page.getByRole('table'))).y)
    if (label === 'desktop') {
      expect(at.x + at.width).toBeLessThanOrEqual((await box(newItem)).x)
      const name = await box(heading)
      expect(at.y).toBeLessThan(name.y + name.height + 40)
    }

    // BLD-53: "Show" is the select's own visible label, so clicking the word focuses the select.
    const showLabel = filter.getByText('Show', { exact: true })
    await expect(showLabel).toBeVisible()
    await expect(show).not.toBeFocused()
    await showLabel.click()
    await expect(show).toBeFocused()

    // 2. Turning the filter on shows the hint; the select and the folder name do not move.
    await expect(hint).toHaveCount(0)
    const before = {
      select: await box(show),
      heading: await box(heading),
      header: await box(header),
    }
    const shotOff = testInfo.outputPath(`bld33-${label}-off.png`)
    await page.screenshot({ path: shotOff, animations: 'disabled' })
    await testInfo.attach(`bld33-${label}-off`, { path: shotOff, contentType: 'image/png' })

    await show.selectOption({ label: 'Stale Checked' })
    await expect(rows.filter({ hasText: fresh })).toHaveCount(0)
    await expect(hint).toBeVisible()
    const after = {
      select: await box(show),
      heading: await box(heading),
      header: await box(header),
    }
    const shotOn = testInfo.outputPath(`bld33-${label}-on.png`)
    await page.screenshot({ path: shotOn, animations: 'disabled' })
    await testInfo.attach(`bld33-${label}-on`, { path: shotOn, contentType: 'image/png' })
    testInfo.annotations.push({
      type: `bld33-${label}`,
      description: JSON.stringify({ before, after }),
    })

    expect
      .soft(after.select, `${label}: the select keeps its size and place`)
      .toEqual(before.select)
    expect.soft(after.heading, `${label}: the folder name stays put`).toEqual(before.heading)

    await show.selectOption({ label: 'All items' })
    await expect(hint).toHaveCount(0)
  }
})
