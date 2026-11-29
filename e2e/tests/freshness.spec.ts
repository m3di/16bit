import { attributeSchema, hubDescriptionSchema, hubListEntrySchema } from '@16bit/core'
import type { APIResponse, Page } from '@playwright/test'
import { describeHub, expectViewMatches, getView } from './support/project.ts'
import {
  expect,
  expectStatus,
  hubPath,
  test,
  uniqueHubName,
  uniquePrefix,
  uniqueTitle,
  type Client,
} from './support/roles.ts'

// Freshness (D69, issue 208): the composer offers "is stale" on a date attribute with a
// `freshFor`, and not on one without, and a list filtered on it shows only the stale items:
// empty, or older than the server clock minus `freshFor`. `freshFor` has no UI yet, so it is
// set through the API. On a hub of this test's own, so no other spec sees its view or items.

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
