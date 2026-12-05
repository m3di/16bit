import { readFile } from 'node:fs/promises'
import {
  HUB_EXPORT_FORMAT,
  HUB_EXPORT_LINE_ORDER,
  hubExportLineSchema,
  hubListEntrySchema,
  type HubExportLine,
} from '@16bit/core'
import type { Page } from '@playwright/test'
import { postComment } from './support/comments.ts'
import { addAttribute, created, createItem, gapHub, patchItem, show } from './support/gap-hub.ts'
import {
  expect,
  expectStatus,
  test,
  uniqueHubName,
  uniquePrefix,
  WS,
  type Client,
} from './support/roles.ts'

// M7-09 wave 2 (BLD-67) and M7-06's QA (BLD-65): the full hub export (#214, D110) over HTTP and
// from hub settings. "Hubs export whole" is an M7 exit criterion. Every test builds its own hubs.

const PHONE = { width: 390, height: 844 }
const general = (hubId: string) => `/w/${WS}/hubs/${hubId}/settings/general`

/** Every line of an export, parsed; the file ends with a newline after the last. */
function parseExport(text: string): HubExportLine[] {
  expect(text.endsWith('\n')).toBe(true)
  return text
    .slice(0, -1)
    .split('\n')
    .map((line) => hubExportLineSchema.parse(JSON.parse(line)))
}

async function exportOf(client: Client, hubId: string) {
  const res = await client.get(`/hubs/${hubId}/export`)
  await expectStatus(res, 200)
  expect(res.headers()['content-type']).toContain('application/x-ndjson')
  return parseExport(await res.text())
}

const ofType = <T extends HubExportLine['type']>(lines: HubExportLine[], type: T) =>
  lines.filter((l): l is Extract<HubExportLine, { type: T }> => l.type === type)

/** Lines come in `HUB_EXPORT_LINE_ORDER`, one header first and one end last, counts matching. */
function expectWhole(lines: HubExportLine[]) {
  const rank = lines.map((l) => HUB_EXPORT_LINE_ORDER.indexOf(l.type))
  expect([...rank].sort((a, b) => a - b)).toEqual(rank)
  expect(lines[0]?.type).toBe('header')
  expect(ofType(lines, 'header')).toHaveLength(1)
  expect(ofType(lines, 'template')).toHaveLength(1)
  const end = lines.at(-1)
  if (end?.type !== 'end') throw new Error('The export does not end with an end line')
  expect(end.counts).toEqual({
    items: ofType(lines, 'item').length,
    links: ofType(lines, 'link').length,
    revisions: ofType(lines, 'revision').length,
    comments: ofType(lines, 'comment').length,
    principals: ofType(lines, 'principal').length,
  })
  return end.counts
}

test('a hub exports whole: template, items, links, history with causes, comments with reactions', async ({
  as,
  invite,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'export whole')
  // A second hub the exporter can't see, which a relation points into.
  const hidden = await created(
    owner.post('/hubs', {
      name: uniqueHubName('export hidden'),
      color: 'red',
      idPrefix: uniquePrefix(),
    }),
    hubListEntrySchema,
  )
  const hiddenTitle = await addAttribute(owner, hidden.id, {
    name: 'Title',
    type: 'text',
    config: {},
  })
  await show(owner, hidden.id, hidden.id, [hiddenTitle.id])
  const secretItem = await createItem(owner, {
    folderId: hidden.id,
    values: { [hiddenTitle.id]: 'never in the export' },
  })
  const outward = await addAttribute(owner, hub.id, {
    name: 'Elsewhere',
    type: 'relation',
    config: { targetHubId: hidden.id, crossHub: true, multiple: false },
  })
  await show(owner, hub.id, hub.id, [...Object.values(hub.attr), outward.id])

  const a = await createItem(owner, {
    folderId: hub.id,
    externalKey: `export-a-${crypto.randomUUID().slice(0, 8)}`,
    values: { [hub.attr.title]: 'A', [hub.attr.tags]: ['red', 'blue'] },
    cause: { note: 'made by the export spec', evidence: ['https://example.com/pr/214'] },
  })
  const b = await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'B' } })
  const a2 = await patchItem(owner, a, {
    values: { [hub.attr.links]: [b.id], [outward.id]: [secretItem.id] },
    cause: { note: 'linked' },
  })
  const kept = await postComment(owner, a.id, 'kept')
  await expectStatus(await owner.put(`/comments/${kept.id}/reactions/agree`), 200)
  const gone = await postComment(owner, b.id, 'gone')
  await expectStatus(await owner.delete(`/comments/${gone.id}`), 204)

  // A member who is hub admin here only exports it.
  const admin = await invite('member')
  await expectStatus(
    await owner.put(`/hubs/${hub.id}/grants/${admin.principalId}`, { hubRole: 'hub_admin' }),
    200,
  )
  const lines = await exportOf(admin.client, hub.id)
  const counts = expectWhole(lines)
  expect(counts).toMatchObject({ items: 2, links: 2, revisions: 3, comments: 2 })

  const [header] = ofType(lines, 'header')
  expect(header).toMatchObject({
    format: HUB_EXPORT_FORMAT,
    version: 1,
    workspaceId: WS,
    hubId: hub.id,
    exportedBy: admin.principalId,
  })
  expect(header?.seq).toBeGreaterThanOrEqual(a2.seq)

  const [template] = ofType(lines, 'template')
  expect(JSON.stringify(template)).toContain('Elsewhere')

  const items = ofType(lines, 'item').map((l) => l.item)
  expect(items.map((i) => i.id)).toEqual([a.id, b.id])
  expect(items[0]).toMatchObject({
    externalKey: a.externalKey,
    version: 2,
    values: { [hub.attr.title]: 'A', [hub.attr.tags]: ['red', 'blue'] },
  })

  // The link inside the hub names its hub; the one into the hidden hub is by ID only.
  const links = ofType(lines, 'link')
  expect(links).toContainEqual({
    type: 'link',
    attributeId: hub.attr.links,
    sourceId: a.id,
    targetId: b.id,
    targetHubId: hub.id,
  })
  expect(links).toContainEqual({
    type: 'link',
    attributeId: outward.id,
    sourceId: a.id,
    targetId: secretItem.id,
    targetHubId: null,
  })
  const text = JSON.stringify(lines)
  expect(text).not.toContain('never in the export')

  const history = ofType(lines, 'revision').filter((r) => r.itemId === a.id)
  expect(history.map((r) => [r.revision.version, r.revision.op, r.revision.cause?.note])).toEqual([
    [1, 'create', 'made by the export spec'],
    [2, 'update', 'linked'],
  ])
  expect(history[0]?.revision.cause?.evidence).toEqual(['https://example.com/pr/214'])

  const comments = ofType(lines, 'comment').map((l) => l.comment)
  const keptLine = comments.find((c) => c.id === kept.id)
  expect(keptLine?.reactions).toContainEqual({ kind: 'agree', by: ['dev-owner'] })
  const goneLine = comments.find((c) => c.id === gone.id)
  expect(goneLine).toMatchObject({ body: null, markdown: null, reactions: [] })
  expect(goneLine?.deletedAt).toBeTruthy()

  const principals = ofType(lines, 'principal').map((p) => p.principal.id)
  expect(principals).toContain('dev-owner')

  // A change after the export is not in it; a new export has it, at a later seq.
  await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'C' } })
  const again = await exportOf(admin.client, hub.id)
  expect(expectWhole(again).items).toBe(3)
  expect(ofType(again, 'header')[0]?.seq).toBeGreaterThan(header?.seq ?? Infinity)
})

test('only hub admins export: editors are refused, other hubs are missing, agents and anonymous are refused', async ({
  as,
  anonymous,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'export access')
  await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'one' } })

  const leo = as('leo')
  await expectStatus(await leo.get(`/hubs/${hub.id}/export`), 404)
  await expectStatus(await owner.put(`/hubs/${hub.id}/grants/leo`, { hubRole: 'editor' }), 200)
  try {
    await expectStatus(await leo.get(`/hubs/${hub.id}/export`), 403)
  } finally {
    await expectStatus(await owner.delete(`/hubs/${hub.id}/grants/leo`), 204)
  }
  const key = await agentKey({ hubId: hub.id, hubRole: 'editor' })
  await expectStatus(await key.client.get(`/hubs/${hub.id}/export`), 403)
  await expectStatus(await anonymous.get(`/hubs/${hub.id}/export`), 401)
  await expectStatus(await owner.get(`/hubs/no-such-hub/export`), 404)
})

async function exportFromSettings(page: Page) {
  const button = page.getByRole('button', { name: 'Export hub' })
  const downloaded = page.waitForEvent('download')
  await button.click()
  return downloaded
}

test('a hub admin exports the hub from settings and gets the whole file; below hub admin the page says why', async ({
  as,
  page,
  pageAs,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'export ui')
  const one = await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'one' } })
  await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'two' } })
  await postComment(owner, one.id, 'a comment')

  await page.goto(general(hub.id))
  await expect(page.getByRole('heading', { name: 'Export', exact: true })).toBeVisible()
  const download = await exportFromSettings(page)
  const fileName = `${hub.prefix.toLowerCase()}-export.ndjson`
  expect(download.suggestedFilename()).toBe(fileName)
  const lines = parseExport(await readFile(await download.path(), 'utf8'))
  const counts = expectWhole(lines)
  expect(counts).toMatchObject({ items: 2, links: 0, revisions: 2, comments: 1 })
  expect(ofType(lines, 'header')[0]?.hubId).toBe(hub.id)
  await expect(
    page.getByText(
      `Exported ${hub.name} as ${fileName}: 2 items, 0 links, 2 revisions, 1 comment.`,
    ),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Export hub' })).toBeEnabled()

  // An editor sees why there is no button.
  await expectStatus(await owner.put(`/hubs/${hub.id}/grants/leo`, { hubRole: 'editor' }), 200)
  try {
    const leo = await pageAs('leo')
    await leo.goto(general(hub.id))
    await expect(leo.getByText('Only hub admins can export the whole hub.')).toBeVisible()
    await expect(leo.getByRole('button', { name: 'Export hub' })).toHaveCount(0)
  } finally {
    await expectStatus(await owner.delete(`/hubs/${hub.id}/grants/leo`), 204)
  }
})

test('an export the server refuses or cuts short says so and saves nothing', async ({
  as,
  page,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'export refused')
  await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'one' } })
  await page.goto(general(hub.id))
  const button = page.getByRole('button', { name: 'Export hub' })
  await expect(button).toBeVisible()
  let downloads = 0
  page.on('download', () => downloads++)

  // The role was taken away after the page loaded.
  await page.route(`**/hubs/${hub.id}/export`, (route) =>
    route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'forbidden', message: 'Forbidden' }),
    }),
  )
  await button.click()
  await expect(page.getByText('Your role does not allow exporting this hub.')).toBeVisible()

  // A stream that stopped before its end line.
  await page.unroute(`**/hubs/${hub.id}/export`)
  await page.route(`**/hubs/${hub.id}/export`, async (route) => {
    const res = await route.fetch()
    const text = await res.text()
    const cut = text.slice(0, text.lastIndexOf('{"type":"end"'))
    await route.fulfill({ response: res, body: cut })
  })
  await button.click()
  await expect(page.getByText('The export stopped before it finished. Try again.')).toBeVisible()
  expect(downloads).toBe(0)
})

test('on a phone the export section fits and still exports', async ({ as, pageAs }) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'export phone')
  await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'one' } })
  const page = await pageAs('owner', PHONE)
  await page.goto(general(hub.id))
  await expect(page.getByRole('button', { name: 'Export hub' })).toBeVisible()
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
  const download = await exportFromSettings(page)
  const lines = parseExport(await readFile(await download.path(), 'utf8'))
  expect(expectWhole(lines).items).toBe(1)
})
