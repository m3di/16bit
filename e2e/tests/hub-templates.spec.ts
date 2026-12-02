import { readFile } from 'node:fs/promises'
import {
  defaultViewTree,
  HUB_TEMPLATE_FORMAT,
  hubDescriptionSchema,
  hubListEntrySchema,
  hubTemplateSchema,
  type HubDescription,
  type HubTemplateInput,
} from '@16bit/core'
import type { Page } from '@playwright/test'
import {
  expect,
  expectStatus,
  hubPath,
  people,
  test,
  uniqueHubName,
  uniquePrefix,
  workspaceSection,
  WS,
  WS_NAME,
  type Client,
} from './support/roles.ts'

// Issue 212 (D71): a hub's settings export its folders, attributes and root views as a JSON
// file, and the dashboard's New hub creates a hub from such a file, after showing what it holds.
// The round trip runs through the UI; outcomes are checked through the API.

const PHONE = { width: 390, height: 844 }

/** A small template: one folder under the hub, a text title and a select. No views. */
function sourceTemplate(name: string, idPrefix: string): HubTemplateInput {
  return {
    format: HUB_TEMPLATE_FORMAT,
    version: 1,
    hub: {
      id: 'src',
      name,
      color: 'teal',
      idPrefix,
      titleAttributeId: 'title',
      attributes: [{ attributeId: 'title', required: true }],
    },
    folders: [
      {
        id: 'backlog',
        parentId: 'src',
        name: 'Backlog',
        color: 'green',
        attributes: [{ attributeId: 'title' }, { attributeId: 'stage' }],
      },
    ],
    attributes: [
      { id: 'title', name: 'Title', type: 'text', config: {} },
      {
        id: 'stage',
        name: 'Stage',
        type: 'select',
        config: { options: [{ id: 'todo', label: 'To do', color: 'grey' }] },
      },
    ],
    views: [],
  }
}

async function describeHub(client: Client, hubId: string): Promise<HubDescription> {
  const res = await client.get(`/hubs/${hubId}`)
  await expectStatus(res, 200)
  return hubDescriptionSchema.parse(await res.json())
}

/** Cleanup: an imported hub holds folders and no items or views; folders go first (D52). */
async function removeHub(client: Client, hubId: string) {
  if ((await client.get(`/hubs/${hubId}`)).status() === 404) return
  const { folders } = await describeHub(client, hubId)
  const depth = (id: string): number => {
    const parent = folders.find((f) => f.id === id)?.parentId
    return parent && parent !== hubId ? 1 + depth(parent) : 0
  }
  for (const folder of [...folders].sort((a, b) => depth(b.id) - depth(a.id))) {
    const fresh = (await describeHub(client, hubId)).folders.find((f) => f.id === folder.id)
    await expectStatus(
      await client.delete(`/folders/${folder.id}?version=${String(fresh?.version)}`),
      204,
    )
  }
  const { hub } = await describeHub(client, hubId)
  await expectStatus(await client.delete(`/hubs/${hubId}?version=${String(hub.version)}`), 204)
}

async function cleanUp(step: () => Promise<void>) {
  try {
    await step()
  } catch (error) {
    test.info().annotations.push({
      type: 'cleanup failed',
      description: error instanceof Error ? error.message : String(error),
    })
  }
}

async function openFromTemplate(page: Page) {
  await page.goto('/')
  await workspaceSection(page)
    .getByRole('button', { name: `New hub in ${WS_NAME}` })
    .click()
  const dialog = page.getByRole('dialog', { name: 'New hub' })
  await dialog.getByRole('tab', { name: 'From template' }).click()
  return dialog
}

const isImport = (r: { request(): { method(): string }; url(): string }) =>
  r.request().method() === 'POST' && r.url().endsWith(`/v1/workspaces/${WS}/hubs/import`)

test('a hub exported from its settings is imported from the dashboard, as a new hub', async ({
  page,
  as,
}) => {
  const owner = as('owner')
  const sourceName = uniqueHubName('template source')
  const seeded = await owner.post('/hubs/import', {
    template: sourceTemplate(sourceName, uniquePrefix()),
  })
  await expectStatus(seeded, 201)
  const sourceId = hubListEntrySchema.parse(await seeded.json()).id
  let copyId = ''
  try {
    // Export from the source hub's General settings.
    await page.goto(`${hubPath(sourceId)}/settings/general`)
    const section = page.getByRole('region', { name: 'Template', exact: true })
    const downloaded = page.waitForEvent('download')
    await section.getByRole('button', { name: 'Export template' }).click()
    const download = await downloaded
    const file = await download.path()
    const exported = hubTemplateSchema.parse(JSON.parse(await readFile(file, 'utf8')))
    expect(exported.hub.name).toBe(sourceName)
    expect(exported.folders.map((f) => f.name)).toEqual(['Backlog'])
    expect(download.suggestedFilename()).toBe(
      `${exported.hub.idPrefix.toLowerCase()}-template.json`,
    )
    await expect(page.locator('[data-settings-status]')).toHaveText(
      `Exported ${sourceName} as ${download.suggestedFilename()}.`,
    )

    // Import it from the dashboard: the preview says what the hub starts with.
    const dialog = await openFromTemplate(page)
    await dialog.getByLabel('Template file').setInputFiles(file)
    const preview = dialog.locator('[data-template-preview]')
    await expect(preview).toContainText('1 folder, 2 attributes and 0 root views. No items.')
    await expect(preview.locator('[data-template-folders]')).toHaveText('Backlog')
    // Export lists attributes by name, then ID, so Stage comes before Title.
    await expect(preview.locator('[data-template-attributes] li')).toHaveText([
      /Stage\s+Select/,
      /Title\s+Text/,
    ])
    await expect(dialog.getByLabel('Name')).toHaveValue(sourceName)
    await expect(dialog.getByLabel('ID prefix')).toHaveValue(exported.hub.idPrefix)

    // The source still holds its prefix (D56): the refusal shows on the field.
    const refused = page.waitForResponse(isImport)
    await dialog.getByRole('button', { name: 'Create hub' }).click()
    expect((await refused).status()).toBe(409)
    await expect(dialog.getByLabel('ID prefix')).toHaveAttribute('aria-invalid', 'true')

    const copyName = uniqueHubName('template copy')
    const prefix = uniquePrefix()
    await dialog.getByLabel('Name').fill(copyName)
    await dialog.getByLabel('ID prefix').fill(prefix)
    const answer = page.waitForResponse(isImport)
    await dialog.getByRole('button', { name: 'Create hub' }).click()
    const response = await answer
    expect(response.status()).toBe(201)
    copyId = hubListEntrySchema.parse(await response.json()).id
    expect(copyId).not.toBe(sourceId)
    await expect(page).toHaveURL(
      new RegExp(`/w/${WS}/hubs/${encodeURIComponent(copyId)}/settings/general$`),
    )

    // A new hub with the template's folders and attributes, and the importer as hub admin.
    const copy = await describeHub(owner, copyId)
    expect(copy.hub).toMatchObject({ name: copyName, idPrefix: prefix, color: 'teal' })
    expect(copy.hubRole).toBe('hub_admin')
    expect(copy.folders.map((f) => f.name)).toEqual(['Backlog'])
    expect(copy.attributes.map((a) => a.name).sort()).toEqual(['Stage', 'Title'])
  } finally {
    if (copyId) await cleanUp(() => removeHub(owner, copyId))
    await cleanUp(() => removeHub(owner, sourceId))
  }
})

test('a file that is not an importable template is explained, and nothing is sent', async ({
  page,
}) => {
  const posts: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith(`/v1/workspaces/${WS}/hubs/import`)) {
      posts.push(r.url())
    }
  })
  const dialog = await openFromTemplate(page)

  // No file yet.
  await dialog.getByRole('button', { name: 'Create hub' }).click()
  await expect(dialog.getByLabel('Template file')).toHaveAttribute('aria-invalid', 'true')
  await expect(dialog.getByLabel('Template file')).toHaveAccessibleDescription(
    /Choose a template file\./,
  )

  const unknown = { ...sourceTemplate('Later', 'LATER'), version: 2 }
  await dialog.getByLabel('Template file').setInputFiles({
    name: 'later.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(unknown)),
  })
  await expect(dialog.getByRole('alert')).toHaveText('This template cannot be imported:')
  await expect(dialog.locator('[data-template-errors]')).toContainText(
    'version: Only version 1 templates can be read',
  )
  await expect(dialog.getByLabel('Name')).toHaveCount(0)

  await dialog.getByLabel('Template file').setInputFiles({
    name: 'notes.json',
    mimeType: 'application/json',
    buffer: Buffer.from('not json'),
  })
  await expect(dialog.getByRole('alert')).toHaveText(
    'This file is not a hub template. It is not valid JSON.',
  )
  await dialog.getByRole('button', { name: 'Create hub' }).click()
  // The click leaves the dialog as it was: still open, still saying why, with no fields.
  await expect(dialog.getByRole('alert')).toHaveText(
    'This file is not a hub template. It is not valid JSON.',
  )
  await expect(dialog.getByLabel('Name')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Create hub' })).toBeEnabled()
  expect(posts).toEqual([])
})

test('the template preview fits a phone screen', async ({ pageAs }) => {
  const page = await pageAs('owner', PHONE)
  const dialog = await openFromTemplate(page)
  await dialog.getByLabel('Template file').setInputFiles({
    name: 'small.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(sourceTemplate('Phone', 'PHONE'))),
  })
  await expect(dialog.locator('[data-template-preview]')).toBeVisible()
  const box = await dialog.boundingBox()
  expect(box?.width ?? 0).toBeLessThanOrEqual(PHONE.width)
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(PHONE.width)
})

/** The source template with a folder nested under Backlog, a views-only folder and two views. */
function nestedTemplate(name: string, idPrefix: string): HubTemplateInput {
  const base = sourceTemplate(name, idPrefix)
  return {
    ...base,
    folders: [
      ...base.folders,
      { id: 'sprint', parentId: 'backlog', name: 'Sprint 1', color: 'blue', attributes: [] },
      { id: 'overview', parentId: 'src', name: 'Overview', color: 'grey', viewsOnly: true },
    ],
    views: [
      { folderId: 'src', tree: defaultViewTree('src', { viewsOnly: false }) },
      { folderId: 'overview', tree: defaultViewTree('overview', { viewsOnly: true }) },
    ],
  }
}

test('the preview shows nested and views-only folders and root views, and the hub keeps them', async ({
  page,
  as,
}) => {
  const owner = as('owner')
  const dialog = await openFromTemplate(page)
  await dialog.getByLabel('Template file').setInputFiles({
    name: 'nested.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(nestedTemplate('Nested', uniquePrefix()), null, 2)),
  })
  const preview = dialog.getByRole('region', { name: 'What the hub starts with' })
  await expect(preview).toContainText('3 folders, 2 attributes and 2 root views. No items.')
  const folders = preview.locator('[data-template-folders] li')
  await expect(folders).toHaveText(['Backlog', 'Sprint 1', /Overview\s+views only/])
  // Sprint 1 sits under Backlog: it is indented further.
  const backlogIndent = await folders.nth(0).evaluate((li) => getComputedStyle(li).paddingLeft)
  const sprintIndent = await folders.nth(1).evaluate((li) => getComputedStyle(li).paddingLeft)
  expect(parseFloat(sprintIndent)).toBeGreaterThan(parseFloat(backlogIndent))

  const name = uniqueHubName('template nested')
  await dialog.getByLabel('Name').fill(name)
  const answer = page.waitForResponse(isImport)
  await dialog.getByRole('button', { name: 'Create hub' }).click()
  const response = await answer
  expect(response.status()).toBe(201)
  const hubId = hubListEntrySchema.parse(await response.json()).id
  try {
    await expect(page).toHaveURL(
      new RegExp(`/w/${WS}/hubs/${encodeURIComponent(hubId)}/settings/general$`),
    )
    const { folders: created } = await describeHub(owner, hubId)
    const byName = new Map(created.map((f) => [f.name, f]))
    expect(byName.get('Backlog')?.parentId).toBe(hubId)
    expect(byName.get('Sprint 1')?.parentId).toBe(byName.get('Backlog')?.id)
    expect(byName.get('Overview')).toMatchObject({ parentId: hubId, viewsOnly: true })
  } finally {
    await cleanUp(() => removeHub(owner, hubId))
  }
})

test('a hub viewer exports a template, and a member is not offered a new hub from it', async ({
  pageAs,
  as,
}) => {
  const owner = as('owner')
  const prefix = uniquePrefix()
  const sourceName = uniqueHubName('template viewer')
  const seeded = await owner.post('/hubs/import', { template: sourceTemplate(sourceName, prefix) })
  await expectStatus(seeded, 201)
  const hubId = hubListEntrySchema.parse(await seeded.json()).id
  try {
    await expectStatus(
      await owner.put(`/hubs/${hubId}/grants/${people.leo.id}`, { hubRole: 'viewer' }),
      200,
    )
    const page = await pageAs('leo')
    await page.goto(`${hubPath(hubId)}/settings/general`)
    const section = page.getByRole('region', { name: 'Template', exact: true })
    const downloaded = page.waitForEvent('download')
    await section.getByRole('button', { name: 'Export template' }).click()
    const download = await downloaded
    expect(download.suggestedFilename()).toBe(`${prefix.toLowerCase()}-template.json`)
    const exported = hubTemplateSchema.parse(
      JSON.parse(await readFile(await download.path(), 'utf8')),
    )
    expect(exported.hub).toMatchObject({ name: sourceName, idPrefix: prefix })
    await expect(page.locator('[data-settings-status]')).toHaveText(
      `Exported ${sourceName} as ${download.suggestedFilename()}.`,
    )

    // A member may not create hubs (hub.create), so there is no New hub to import into.
    await page.goto('/')
    await expect(workspaceSection(page)).toBeVisible()
    await expect(
      workspaceSection(page).getByRole('button', { name: `New hub in ${WS_NAME}` }),
    ).toHaveCount(0)
  } finally {
    await cleanUp(() => removeHub(owner, hubId))
  }
})
