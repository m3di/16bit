import {
  attributeSchema,
  folderSchema,
  hubDescriptionSchema,
  hubListEntrySchema,
  type Attribute,
} from '@16bit/core'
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

// A reader whose browser resolves to a zone the API refuses (CET, EET, MET and WET, BLD-60) still
// reads their views (BLD-70): the first view data read with that `tz` is answered 422
// `invalid_time_zone`, the page reads once more without one, and the rest of the session is in
// UTC. Dates then group in UTC, on the server and in the page alike.

const REFUSED_ZONE = 'CET'
/** The page's real clock: CET's rules under a region name the API accepts. */
const LOCAL_ZONE = 'Europe/Paris'
// Thursday 23:30 UTC: Friday Dec 4 in CET, Thursday Dec 3 in UTC.
const LATE_THURSDAY = '2026-12-03T23:30:00.000Z'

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

/** A folder's version; the hub's root folder is the hub itself. */
async function folderVersion(owner: Client, hubId: string, folderId: string) {
  const res = await owner.get(`/hubs/${hubId}`)
  await expectStatus(res, 200)
  const described = hubDescriptionSchema.parse(await res.json())
  return described.folders.find((f) => f.id === folderId)?.version ?? described.hub.version
}

/** A folder showing Title and Due at, one row due late on Thursday UTC, a list by day. */
async function dueFolder(
  owner: Client,
  hubId: string,
  folderId: string,
  title: Attribute,
  dueAt: Attribute,
) {
  await expectStatus(
    await owner.put(`/folders/${folderId}/attributes`, {
      version: await folderVersion(owner, hubId, folderId),
      attributes: [{ attributeId: title.id }, { attributeId: dueAt.id }],
    }),
    200,
  )
  const row = uniqueTitle('late thursday')
  await owner.createItem(folderId, { [title.id]: row, [dueAt.id]: LATE_THURSDAY })
  await expectStatus(
    await owner.put(`/folders/${folderId}/view`, {
      version: 0,
      tree: {
        schemaVersion: 1,
        root: {
          id: 'page',
          type: 'page',
          config: { title: 'Due dates' },
          children: [
            {
              id: 'by-day',
              type: 'list',
              config: {
                binding: { folderId },
                fields: [],
                groupBy: { attribute: dueAt.id, bucket: 'day', measures: [{ fn: 'count' }] },
              },
            },
          ],
        },
      },
    }),
    200,
  )
  return row
}

async function hubWithDueDates(owner: Client) {
  const hub = await created(
    owner.post('/hubs', {
      name: uniqueHubName('zone fallback'),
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
  await expectStatus(
    await owner.patch(`/hubs/${hub.id}`, {
      version: await hubVersion(owner, hub.id),
      titleAttributeId: title.id,
    }),
    200,
  )
  return { hub, title, dueAt }
}

/** A page whose browser is in the refused zone, and the zone of every view data read it makes. */
async function readerInRefusedZone(browser: Browser) {
  const context = await browser.newContext({ storageState: OWNER_STATE, timezoneId: LOCAL_ZONE })
  // Chromium canonicalises `CET` to `Europe/Brussels`, so a `timezoneId` of `CET` never reaches
  // the API. Browsers whose ICU keeps the legacy name report it as is: stand in for one.
  await context.addInitScript(
    ([local, refused]) => {
      const proto = Intl.DateTimeFormat.prototype
      const resolved = Object.getOwnPropertyDescriptor(proto, 'resolvedOptions')?.value as (
        this: Intl.DateTimeFormat,
      ) => Intl.ResolvedDateTimeFormatOptions
      proto.resolvedOptions = function (this: Intl.DateTimeFormat) {
        const options = resolved.call(this)
        return options.timeZone === local ? { ...options, timeZone: refused } : options
      }
    },
    [LOCAL_ZONE, REFUSED_ZONE] as const,
  )
  const page = await context.newPage()
  const reads: { tz: string | null; status: number }[] = []
  page.on('response', (res) => {
    const url = new URL(res.url())
    if (url.pathname.endsWith('/view/data')) {
      reads.push({ tz: url.searchParams.get('tz'), status: res.status() })
    }
  })
  // The browser must really report the refused zone, or this spec proves nothing.
  await page.goto('about:blank')
  expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(
    REFUSED_ZONE,
  )
  return { page, reads }
}

/** The group a person reads under the heading `label`: its count and its rows' titles. */
async function expectGroup(
  scope: ReturnType<Page['locator']>,
  label: string,
  titles: readonly string[],
) {
  const heading = scope.getByRole('heading', { name: new RegExp(`^${label}`) })
  const count = `${String(titles.length)} ${titles.length === 1 ? 'item' : 'items'}`
  await expect(heading).toHaveText(new RegExp(`^${label}\\s*${count}$`))
  const rows = scope.getByRole('list', { name: new RegExp(`^${label}`) }).getByRole('listitem')
  await expect(rows).toHaveCount(titles.length)
  for (const title of titles) await expect(rows.filter({ hasText: title })).toHaveCount(1)
}

test('a reader in a refused zone sees their views, grouped in UTC, for the rest of the session', async ({
  as,
  browser,
}) => {
  const owner = as('owner')
  const { hub, title, dueAt } = await hubWithDueDates(owner)
  const backlog = await created(
    owner.post(`/hubs/${hub.id}/folders`, { parentId: hub.id, name: 'Backlog', color: 'blue' }),
    folderSchema,
  )
  const rootRow = await dueFolder(owner, hub.id, hub.id, title, dueAt)
  const backlogRow = await dueFolder(owner, hub.id, backlog.id, title, dueAt)

  const { page, reads } = await readerInRefusedZone(browser)
  await page.goto(hubPath(hub.id))
  await expect(page.getByRole('heading', { level: 1, name: 'Due dates' })).toBeVisible()

  // The row is under Thursday, its day in UTC, not Friday, its day in CET; and no error.
  const block = page.locator('[data-view-block="by-day"]')
  await expectGroup(block, 'Dec 3, 2026', [rootRow])
  await expect(block.getByRole('heading', { name: /^Dec 4, 2026/ })).toHaveCount(0)
  await expect(page.getByText(/could not be read/i)).toHaveCount(0)

  // Refused once, read once more without a zone.
  expect(reads.slice(0, 2)).toEqual([
    { tz: REFUSED_ZONE, status: 422 },
    { tz: null, status: 200 },
  ])

  // Another folder in the same session: read in UTC straight away, never with the refused zone.
  const before = reads.length
  await page
    .getByRole('navigation', { name: 'Folders' })
    .getByRole('link', { name: /^Backlog/ })
    .click()
  await expect(page).toHaveURL(new RegExp(`/${backlog.id}`))
  await expectGroup(page.locator('[data-view-block="by-day"]'), 'Dec 3, 2026', [backlogRow])
  await expect(page.getByText(/could not be read/i)).toHaveCount(0)
  expect(reads.length).toBeGreaterThan(before)
  expect(reads.slice(before)).toEqual(reads.slice(before).map(() => ({ tz: null, status: 200 })))
  await page.context().close()
})

test('the composer’s preview of a view reads its data in UTC when the reader’s zone is refused', async ({
  as,
  browser,
}) => {
  const owner = as('owner')
  const { hub, title, dueAt } = await hubWithDueDates(owner)
  const row = await dueFolder(owner, hub.id, hub.id, title, dueAt)

  // Straight to the composer: its preview is the session's first view data read.
  const { page, reads } = await readerInRefusedZone(browser)
  await page.goto(`${hubPath(hub.id)}/settings/views?folder=${hub.id}`)
  await expect(page.getByLabel('Folder')).toHaveValue(hub.id)

  await expectGroup(page.locator('[data-view-block="by-day"]'), 'Dec 3, 2026', [row])
  await expect(page.getByText(/could not be read/i)).toHaveCount(0)
  expect(reads.slice(0, 2)).toEqual([
    { tz: REFUSED_ZONE, status: 422 },
    { tz: null, status: 200 },
  ])
  await page.context().close()
})
