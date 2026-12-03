import { attributeSchema, hubDescriptionSchema, hubListEntrySchema } from '@16bit/core'
import type { APIResponse, Browser, Page } from '@playwright/test'
import { OWNER_STATE } from './support/auth-state.ts'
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

// A list grouped by a date puts each row under the group `/aggregate` counted it in (issue 341,
// BLD-28, D81): a date with time on its day in the reader's zone, its week and month taken from
// that day; a calendar date on its own day in every zone; a date with no bucket by day. Two
// readers, in Berlin and New York, read the same rows near midnight UTC.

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

async function readerIn(browser: Browser, timezoneId: string): Promise<Page> {
  const context = await browser.newContext({ storageState: OWNER_STATE, timezoneId })
  return context.newPage()
}

/** The group a person reads under the heading `label`: its count and its rows' titles. */
async function expectGroup(page: Page, blockId: string, label: string, titles: readonly string[]) {
  const block = page.locator(`[data-view-block="${blockId}"]`)
  const heading = block.getByRole('heading', { name: new RegExp(`^${label}`) })
  const count = `${String(titles.length)} ${titles.length === 1 ? 'item' : 'items'}`
  await expect(heading).toHaveText(new RegExp(`^${label}\\s*${count}$`))
  const rows = block.getByRole('list', { name: new RegExp(`^${label}`) }).getByRole('listitem')
  await expect(rows).toHaveCount(titles.length)
  for (const title of titles) await expect(rows.filter({ hasText: title })).toHaveCount(1)
}

test('rows grouped by a date sit in the group of the reader’s zone, as their counts do', async ({
  as,
  browser,
}) => {
  const owner = as('owner')
  const hub = await created(
    owner.post('/hubs', {
      name: uniqueHubName('date groups'),
      color: 'teal',
      idPrefix: uniquePrefix(),
    }),
    hubListEntrySchema,
  )
  const attr = (body: Record<string, unknown>) =>
    created(owner.post(`/hubs/${hub.id}/attributes`, body), attributeSchema)
  const title = await attr({ name: 'Title', type: 'text', config: {} })
  const dueAt = await attr({
    name: 'Due at',
    type: 'date',
    indexed: true,
    config: { includeTime: true },
  })
  const dueOn = await attr({ name: 'Due on', type: 'date', indexed: true, config: {} })
  await expectStatus(
    await owner.put(`/folders/${hub.id}/attributes`, {
      version: await hubVersion(owner, hub.id),
      attributes: [{ attributeId: title.id }, { attributeId: dueAt.id }, { attributeId: dueOn.id }],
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

  // Thursday 23:30 UTC is Friday in Berlin and Thursday in New York; Friday 03:00 UTC is
  // Friday in Berlin and still Thursday in New York; Sunday 23:30 UTC is Monday in Berlin,
  // so in Berlin's next week, and Sunday in New York.
  const late = uniqueTitle('late thursday')
  const early = uniqueTitle('early friday')
  const sunday = uniqueTitle('sunday night')
  const rows: [string, string, string][] = [
    [late, '2026-12-03T23:30:00.000Z', '2026-12-04'],
    [early, '2026-12-04T03:00:00.000Z', '2026-12-04'],
    [sunday, '2026-12-06T23:30:00.000Z', '2026-12-07'],
  ]
  for (const [name, at, on] of rows) {
    await owner.createItem(hub.id, { [title.id]: name, [dueAt.id]: at, [dueOn.id]: on })
  }

  const binding = { folderId: hub.id }
  const list = (id: string, attribute: string, bucket?: 'day' | 'week') => ({
    id,
    type: 'list',
    config: {
      binding,
      fields: [],
      groupBy: { attribute, ...(bucket ? { bucket } : {}), measures: [{ fn: 'count' }] },
    },
  })
  await expectStatus(
    await owner.put(`/folders/${hub.id}/view`, {
      version: 0,
      tree: {
        schemaVersion: 1,
        root: {
          id: 'page',
          type: 'page',
          config: { title: 'Due dates' },
          children: [
            list('by-day', dueAt.id, 'day'),
            list('by-week', dueAt.id, 'week'),
            list('by-date', dueOn.id),
          ],
        },
      },
    }),
    200,
  )

  const berlin = await readerIn(browser, 'Europe/Berlin')
  const newYork = await readerIn(browser, 'America/New_York')
  await Promise.all([berlin.goto(hubPath(hub.id)), newYork.goto(hubPath(hub.id))])
  for (const page of [berlin, newYork]) {
    await expect(page.getByRole('heading', { level: 1, name: 'Due dates' })).toBeVisible()
  }

  // By day, a date with time.
  await expectGroup(berlin, 'by-day', 'Dec 4, 2026', [late, early])
  await expectGroup(berlin, 'by-day', 'Dec 7, 2026', [sunday])
  await expectGroup(newYork, 'by-day', 'Dec 3, 2026', [late, early])
  await expectGroup(newYork, 'by-day', 'Dec 6, 2026', [sunday])

  // By week (from Monday), taken from the reader's day.
  await expectGroup(berlin, 'by-week', 'Nov 30, 2026', [late, early])
  await expectGroup(berlin, 'by-week', 'Dec 7, 2026', [sunday])
  await expectGroup(newYork, 'by-week', 'Nov 30, 2026', [late, early, sunday])

  // A calendar date with no bucket: by its own day, the same in both zones.
  for (const page of [berlin, newYork]) {
    await expectGroup(page, 'by-date', 'Dec 4, 2026', [late, early])
    await expectGroup(page, 'by-date', 'Dec 7, 2026', [sunday])
  }

  // No group of any list says it holds rows it does not show.
  for (const page of [berlin, newYork]) {
    await expect(page.locator('[data-view-block] [data-group-empty]')).toHaveCount(0)
  }
  await Promise.all([berlin.context().close(), newYork.context().close()])
})
