import { attributeSchema, folderSchema, hubListEntrySchema } from '@16bit/core'
import type { Page } from '@playwright/test'
import {
  anyMenu,
  commentBy,
  commentButton,
  commentsOf,
  commentsOn,
  composerOf,
  descriptionOf,
  describeHub,
  detailsOf,
  doc,
  itemPath,
  LIVE,
  menuOf,
  personOn,
  postComment,
  recordFeed,
  typeMention,
} from './support/comments.ts'
import { parseItemRead } from './support/item-responses.ts'
import {
  expect,
  expectStatus,
  people,
  test,
  uniqueHubName,
  uniquePrefix,
  uniqueTitle,
  WS,
  type Client,
} from './support/roles.ts'

// The item page as the task mockup, with comments (M6-08, BLD-46, PR 378): the hub's Description
// attribute in settings, the page's layout at desktop and phone widths, comment actions by hub
// role, live updates in a second browser, each refusal in words, a retry after a lost answer,
// the item deleted while open, and agents named in History.
//
// Every test builds its own hub, and every browser is someone invited for the test with a grant
// there: the feed allows 10 sockets per session (#171), and the rest of the suite shares the
// seeded owner's. The owner, a hub admin of every hub, writes through the API. The M6 exit
// journey, the agent handoff included, is m6-exit.spec.ts (M6-13).

const PHONE = { width: 390, height: 844 }

interface Hub {
  id: string
  name: string
  /** Text, the hub's title attribute. */
  title: string
  /** Rich text, the hub's description attribute unless the test says otherwise. */
  notes: string
  /** Rich text, a field. */
  spec: string
  /** Number, a field. */
  size: string
}

/**
 * A hub with Title, Notes (rich text), Spec (rich text) and Size, all on its root folder. `notes`
 * names the Notes attribute otherwise, such as "Description" in the Build hub.
 */
async function buildHub(
  owner: Client,
  { description = true, notes: notesName = 'Notes' } = {},
): Promise<Hub> {
  const res = await owner.post('/hubs', {
    name: uniqueHubName('comments'),
    color: 'violet',
    idPrefix: uniquePrefix(),
  })
  await expectStatus(res, 201)
  const hub = hubListEntrySchema.parse(await res.json())
  const attr = async (name: string, type: string) => {
    const created = await owner.post(`/hubs/${hub.id}/attributes`, { name, type, config: {} })
    await expectStatus(created, 201)
    return attributeSchema.parse(await created.json()).id
  }
  const title = await attr('Title', 'text')
  const notes = await attr(notesName, 'rich_text')
  const spec = await attr('Spec', 'rich_text')
  const size = await attr('Size', 'number')
  await expectStatus(
    await owner.put(`/folders/${hub.id}/attributes`, {
      version: (await describeHub(owner, hub.id)).hub.version,
      attributes: [title, notes, spec, size].map((attributeId) => ({ attributeId })),
    }),
    200,
  )
  await expectStatus(
    await owner.patch(`/hubs/${hub.id}`, {
      version: (await describeHub(owner, hub.id)).hub.version,
      titleAttributeId: title,
      ...(description ? { descriptionAttributeId: notes } : {}),
    }),
    200,
  )
  return { id: hub.id, name: hub.name, title, notes, spec, size }
}

async function itemValues(client: Client, itemId: string): Promise<Record<string, unknown>> {
  const res = await client.get(`/items/${itemId}`)
  await expectStatus(res, 200)
  return parseItemRead(await res.json()).values
}

const settingsPath = (hubId: string, section: string) =>
  `/w/${WS}/hubs/${hubId}/settings/${section}`

/**
 * The page's feed through a route that can hold back what the server sends, so a write the
 * page has not heard of yet meets the page's next write: as when the feed is a moment late.
 * Call before the page opens.
 */
async function holdableFeed(page: Page) {
  let held = false
  let markLive: () => void = () => undefined
  const live = new Promise<void>((resolve) => {
    markLive = resolve
  })
  await page.routeWebSocket(/\/feed$/, (ws) => {
    const server = ws.connectToServer()
    server.onMessage((message) => {
      if (held) return
      if (String(message).includes('"type":"changes"')) markLive()
      ws.send(message)
    })
  })
  return {
    live,
    hold: () => {
      held = true
    },
  }
}

/** No sideways scroll. */
async function expectNoOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
}

test('a hub admin sets and clears the description attribute; others see it read-only; deleting it clears it', async ({
  page,
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner, { description: false })
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('settings item') })
  const descriptionId = async () => (await describeHub(owner, hub.id)).hub.descriptionAttributeId

  await page.goto(settingsPath(hub.id, 'general'))
  const general = page.getByRole('region', { name: 'General' })
  const select = general.getByRole('combobox', { name: 'Description attribute' })
  await expect(select).toHaveValue('')
  // Only rich text attributes are offered, after None.
  const offered = await select.getByRole('option').allTextContents()
  expect(offered[0]?.trim()).toBe('None: rich text shows as fields')
  expect(
    offered
      .slice(1)
      .map((o) => o.trim())
      .sort(),
  ).toEqual(['Notes', 'Spec'])

  await select.selectOption({ label: 'Notes' })
  await expect.poll(descriptionId).toBe(hub.notes)
  await expect(general.getByText('All changes saved')).toBeVisible()
  await select.selectOption('')
  await expect.poll(descriptionId).toBeUndefined()
  await select.selectOption({ label: 'Spec' })
  await expect.poll(descriptionId).toBe(hub.spec)
  await page.reload()
  await expect(
    page.getByRole('region', { name: 'General' }).getByRole('combobox', {
      name: 'Description attribute',
    }),
  ).toHaveValue(hub.spec)

  // An editor of the hub reads the setting and cannot change it.
  const editor = await personOn(owner, hub.id, 'editor', invite)
  const other = await pageWithSession(editor.sid)
  await other.goto(settingsPath(hub.id, 'general'))
  const readOnly = other.getByRole('region', { name: 'General' })
  await expect(readOnly.getByText('Description attribute')).toBeVisible()
  await expect(readOnly.getByText('Spec', { exact: true })).toBeVisible()
  await expect(readOnly.getByRole('combobox', { name: 'Description attribute' })).toHaveCount(0)

  // Spec is the item's Description; Notes stays a field.
  await other.goto(itemPath(item.id))
  await expect(descriptionOf(other).getByRole('textbox', { name: 'Spec' })).toBeVisible()
  await expect(detailsOf(other).getByRole('textbox', { name: 'Notes' })).toBeVisible()
  await expect(detailsOf(other).getByRole('textbox', { name: 'Spec' })).toHaveCount(0)

  // Deleting the attribute clears the setting, on the page as on the server.
  await page
    .getByRole('navigation', { name: 'Hub settings' })
    .getByRole('link', {
      name: 'Attributes',
    })
    .click()
  await page.getByRole('button', { name: 'Actions for Spec', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Delete attribute' }).click()
  const confirm = page.getByRole('dialog', { name: 'Delete Spec?', exact: true })
  await confirm.getByRole('button', { name: 'Delete attribute' }).click()
  await expect(confirm).toBeHidden()
  await expect.poll(descriptionId).toBeUndefined()
  await page
    .getByRole('navigation', { name: 'Hub settings' })
    .getByRole('link', {
      name: 'General',
    })
    .click()
  await expect(
    page.getByRole('region', { name: 'General' }).getByRole('combobox', {
      name: 'Description attribute',
    }),
  ).toHaveValue('')

  // The item page falls back to fields: no Description, and rich text in Details.
  await other.reload()
  await expect(detailsOf(other).getByRole('textbox', { name: 'Notes' })).toBeVisible()
  await expect(descriptionOf(other)).toHaveCount(0)
})

test('the item page: Description above Comments, Details beside them, and at 390px', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const noteText = `Acceptance notes ${crypto.randomUUID().slice(0, 8)}`
  const item = await owner.createItem(hub.id, {
    [hub.title]: uniqueTitle('layout item'),
    [hub.notes]: doc(noteText),
  })
  const editor = await personOn(owner, hub.id, 'editor', invite)
  const page = await pageWithSession(editor.sid)
  await page.goto(itemPath(item.id))

  const description = descriptionOf(page)
  const comments = commentsOn(page)
  const details = detailsOf(page)
  // The heading names the editor; the attribute's name is read but not drawn.
  await expect(description.getByRole('heading', { name: 'Description' })).toBeVisible()
  const notes = description.getByRole('textbox', { name: 'Notes' })
  await expect(notes).toContainText(noteText)
  const label = description.getByText('Notes', { exact: true })
  expect((await label.boundingBox())?.width ?? 0).toBeLessThanOrEqual(1)
  // Not repeated among the fields.
  await expect(details.getByRole('textbox', { name: 'Notes' })).toHaveCount(0)
  await expect(details.getByRole('textbox', { name: 'Spec' })).toBeVisible()
  await expect(details.getByLabel('Size')).toBeVisible()
  await expect(comments.getByText('No comments yet')).toBeVisible()
  await expect(composerOf(page)).toBeVisible()

  // Desktop: Description over Comments on the left, Details on the right.
  const d = await description.boundingBox()
  const c = await comments.boundingBox()
  const a = await details.boundingBox()
  if (!d || !c || !a) throw new Error('A section has no box')
  expect(d.y + d.height).toBeLessThanOrEqual(c.y)
  expect(a.x).toBeGreaterThanOrEqual(d.x + d.width)

  // Edited in place: saved when it loses focus.
  const added = `edited ${crypto.randomUUID().slice(0, 8)}`
  await notes.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(` ${added}`)
  await page.getByRole('heading', { level: 1 }).click()
  await expect
    .poll(async () => JSON.stringify((await itemValues(owner, item.id))[hub.notes]))
    .toContain(added)
  await page.reload()
  await expect(descriptionOf(page).getByRole('textbox', { name: 'Notes' })).toContainText(added)

  // 390px: one column, Details under the comments, nothing scrolls sideways, and posting works.
  await page.setViewportSize(PHONE)
  await expect(composerOf(page)).toBeVisible()
  const cp = await commentsOn(page).boundingBox()
  const ap = await detailsOf(page).boundingBox()
  if (!cp || !ap) throw new Error('A section has no box')
  expect(ap.y).toBeGreaterThanOrEqual(cp.y + cp.height)
  await expectNoOverflow(page)
  const text = `From a phone ${crypto.randomUUID().slice(0, 8)}`
  await composerOf(page).click()
  await page.keyboard.type(text)
  await commentButton(page).click()
  await expect(commentBy(page, editor.name)).toContainText(text)
  await expect(composerOf(page)).toHaveText('')
  await expectNoOverflow(page)

  // A folder whose only attribute is the description says so in Details.
  const folderRes = await owner.post(`/hubs/${hub.id}/folders`, {
    parentId: hub.id,
    name: 'Notes only',
    color: 'blue',
  })
  await expectStatus(folderRes, 201)
  const folder = folderSchema.parse(await folderRes.json())
  await expectStatus(
    await owner.put(`/folders/${folder.id}/attributes`, {
      version: folder.version,
      attributes: [{ attributeId: hub.notes }],
    }),
    200,
  )
  const lone = await owner.createItem(folder.id, { [hub.notes]: doc('Only a description') })
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto(itemPath(lone.id))
  await expect(descriptionOf(page).getByRole('textbox', { name: 'Notes' })).toContainText(
    'Only a description',
  )
  await expect(
    detailsOf(page).getByText('This folder has no fields besides the description.'),
  ).toBeVisible()
})

test('a description attribute named Description is announced once: one region, the editor named by its heading (BLD-57)', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner, { notes: 'Description' })
  const text = `Named once ${crypto.randomUUID().slice(0, 8)}`
  const item = await owner.createItem(hub.id, {
    [hub.title]: uniqueTitle('named once'),
    [hub.notes]: doc(text),
  })
  for (const role of ['editor', 'viewer'] as const) {
    const person = await personOn(owner, hub.id, role, invite)
    const page = await pageWithSession(person.sid)
    await page.goto(itemPath(item.id))
    const description = descriptionOf(page)
    await expect(description).toContainText(text)
    // One "Description" region on the page, and inside it the heading is the only text that
    // says so: no hidden label, and read-only no second region with the same name.
    await expect(page.getByRole('region', { name: 'Description', exact: true })).toHaveCount(1)
    await expect(description.getByText('Description', { exact: true })).toHaveCount(1)
    await expect(description.getByRole('heading', { name: 'Description' })).toBeVisible()
    await expect(description.getByRole('region')).toHaveCount(0)
    if (role === 'editor') {
      // Still labelled: named by the heading, not unnamed.
      const box = description.getByRole('textbox', { name: 'Description', exact: true })
      await expect(box).toHaveCount(1)
      const headingId = await description
        .getByRole('heading', { name: 'Description' })
        .getAttribute('id')
      if (!headingId) throw new Error('The Description heading has no id')
      await expect(box).toHaveAttribute('aria-labelledby', headingId)
    } else {
      await expect(description.getByRole('textbox')).toHaveCount(0)
    }
  }
})

test('a description attribute named "description" in lower case is named once too, and still edits and saves at 390px (BLD-57)', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner, { notes: 'description' })
  const text = `Lower case ${crypto.randomUUID().slice(0, 8)}`
  const item = await owner.createItem(hub.id, {
    [hub.title]: uniqueTitle('lower case'),
    [hub.notes]: doc(text),
  })
  const editor = await personOn(owner, hub.id, 'editor', invite)
  const page = await pageWithSession(editor.sid)
  await page.setViewportSize(PHONE)
  await page.goto(itemPath(item.id))

  const description = descriptionOf(page)
  await expect(page.getByRole('region', { name: 'Description', exact: true })).toHaveCount(1)
  await expect(description.getByText(/^description$/i)).toHaveCount(1)
  await expect(description.getByRole('region')).toHaveCount(0)
  // Named by the heading ("Description"), so not by the attribute's lower-case name.
  const box = description.getByRole('textbox', { name: 'Description', exact: true })
  await expect(box).toContainText(text)
  await expect(description.getByRole('toolbar', { name: 'description formatting' })).toBeVisible()

  // The editor named by the heading still saves when it loses focus, and keeps its name after.
  const added = `edited ${crypto.randomUUID().slice(0, 8)}`
  await box.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(` ${added}`)
  await page.getByRole('heading', { level: 1 }).click()
  await expect
    .poll(async () => JSON.stringify((await itemValues(owner, item.id))[hub.notes]))
    .toContain(added)
  await page.reload()
  const reloaded = descriptionOf(page).getByRole('textbox', { name: 'Description', exact: true })
  await expect(reloaded).toContainText(added)
  await expect(descriptionOf(page).getByText(/^description$/i)).toHaveCount(1)
  await expectNoOverflow(page)
})

test('a commenter posts with a mention, reacts, edits and deletes; a second browser sees each within 2 s', async ({
  as,
  invite,
  pageWithSession,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('live comments') })
  const author = await personOn(owner, hub.id, 'commenter', invite)
  const watcher = await personOn(owner, hub.id, 'commenter', invite)
  const a = await pageWithSession(author.sid)
  const b = await pageWithSession(watcher.sid)
  const feed = recordFeed(b)
  await b.goto(itemPath(item.id))
  await expect(commentsOn(b).getByText('No comments yet')).toBeVisible()
  await feed.live
  await a.goto(itemPath(item.id))

  // Post, with Leo picked from the @ list.
  const text = `Can you check the export? ${crypto.randomUUID().slice(0, 8)}`
  const box = composerOf(a)
  await box.click()
  await a.keyboard.type('Leo, ')
  await typeMention(a, 'Leo', 'Leo Varga')
  await a.keyboard.type(text)
  await commentButton(a).click()
  const mine = commentBy(a, author.name)
  await expect(mine).toContainText(text)
  await expect(mine).toContainText('Leo Varga')
  await expect(box).toHaveText('')
  const theirs = commentBy(b, author.name)
  await expect(theirs).toContainText(text, LIVE)
  await expect(theirs).toContainText('Leo Varga')
  const [posted] = await commentsOf(owner, item.id)
  expect(posted?.markdown).toContain(`<@${people.leo.id}>`)

  // React with Agree and Seen, then take Agree back.
  await mine.getByRole('button', { name: 'React', exact: true }).click()
  await mine.getByRole('button', { name: 'React with Agree' }).click()
  const agree = mine.getByRole('button', { name: 'Agree, 1 reaction' })
  await expect(agree).toHaveAttribute('aria-pressed', 'true')
  await expect(theirs.getByRole('button', { name: 'Agree, 1 reaction' })).toBeVisible(LIVE)
  await mine.getByRole('button', { name: 'React', exact: true }).click()
  await mine.getByRole('button', { name: 'React with Seen' }).click()
  await expect(mine.getByRole('button', { name: 'Seen, 1 reaction' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(theirs.getByRole('button', { name: 'Seen, 1 reaction' })).toBeVisible(LIVE)
  await agree.click()
  await expect(mine.getByRole('button', { name: /^Agree, / })).toHaveCount(0)
  await expect(theirs.getByRole('button', { name: /^Agree, / })).toHaveCount(0, LIVE)
  await expect(theirs.getByRole('button', { name: 'Seen, 1 reaction' })).toBeVisible()

  // Edit in place; "edited" shows on both.
  const edited = `Export checked ${crypto.randomUUID().slice(0, 8)}`
  await menuOf(mine, author.name).click()
  await a.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  const editBox = mine.getByRole('textbox', { name: 'Edit comment' })
  await editBox.click()
  await a.keyboard.press('ControlOrMeta+a')
  await a.keyboard.type(edited)
  await mine.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(editBox).toHaveCount(0)
  await expect(mine).toContainText(edited)
  await expect(mine.getByText('edited', { exact: true })).toBeVisible()
  await expect(theirs).toContainText(edited, LIVE)
  await expect(theirs.getByText('edited', { exact: true })).toBeVisible()
  await expect(theirs).not.toContainText(text)

  // An agent's comment is named, with the Agent tag, on both pages.
  const agent = await agentKey({ hubId: hub.id, hubRole: 'commenter' })
  const agentText = `Agent here ${crypto.randomUUID().slice(0, 8)}`
  await postComment(agent.client, item.id, agentText)
  for (const page of [b, a]) {
    const fromAgent = commentBy(page, agent.key.name)
    await expect(fromAgent).toContainText(agentText, LIVE)
    await expect(fromAgent.getByText('Agent', { exact: true })).toBeVisible()
  }

  // Delete, behind a confirm: a tombstone on both, and focus on the composer.
  await menuOf(mine, author.name).click()
  await a.getByRole('menuitem', { name: 'Delete', exact: true }).click()
  const confirm = a.getByRole('dialog', { name: 'Delete your comment?' })
  await confirm.getByRole('button', { name: 'Delete comment' }).click()
  await expect(confirm).toBeHidden()
  await expect(mine).toContainText('This comment was deleted.')
  await expect(mine).not.toContainText(edited)
  await expect(box).toBeFocused()
  await expect(theirs).toContainText('This comment was deleted.', LIVE)
  await expect(theirs).not.toContainText(edited)
  await expect(theirs.getByRole('button')).toHaveCount(0)
})

test('comment actions by role: a hub admin moderates, a commenter acts on their own, a viewer reads', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('rights') })
  const commenter = await personOn(owner, hub.id, 'commenter', invite)
  const admin = await personOn(owner, hub.id, 'hub_admin', invite)
  const viewer = await personOn(owner, hub.id, 'viewer', invite)
  const fromCommenter = `By the commenter ${crypto.randomUUID().slice(0, 8)}`
  const fromAdmin = `By the admin ${crypto.randomUUID().slice(0, 8)}`
  const doomed = `To be moderated ${crypto.randomUUID().slice(0, 8)}`
  const first = await postComment(commenter.client, item.id, fromCommenter)
  await postComment(admin.client, item.id, fromAdmin)
  await postComment(commenter.client, item.id, doomed)
  await expectStatus(await commenter.client.put(`/comments/${first.id}/reactions/agree`), 200)

  // A commenter has a menu on their own comments only, offering Edit and Delete.
  const c = await pageWithSession(commenter.sid)
  await c.goto(itemPath(item.id))
  const own = commenter.name
  await expect(commentBy(c, own).filter({ hasText: fromCommenter })).toBeVisible()
  await expect(anyMenu(commentBy(c, admin.name))).toHaveCount(0)
  await menuOf(commentBy(c, own).filter({ hasText: fromCommenter }), own).click()
  await expect(c.getByRole('menuitem')).toHaveText(['Edit', 'Delete'])
  await c.keyboard.press('Escape')

  // A viewer: no composer, no React, no menus, and the note saying why. Pills are text.
  const v = await pageWithSession(viewer.sid)
  await v.goto(itemPath(item.id))
  const vc = commentsOn(v)
  await expect(vc.getByRole('article')).toHaveCount(3)
  await expect(
    vc.getByText('You can read comments here but not add them. Commenters and up can comment.'),
  ).toBeVisible()
  await expect(vc.getByRole('textbox')).toHaveCount(0)
  await expect(vc.getByRole('button', { name: 'React', exact: true })).toHaveCount(0)
  await expect(anyMenu(vc)).toHaveCount(0)
  await expect(vc.getByRole('button')).toHaveCount(0)
  await expect(vc.getByRole('article').first()).toContainText('Agree, 1 reaction')
  await expectStatus(await viewer.client.post(`/items/${item.id}/comments`, { body: 'no' }), 403)

  // A hub admin deletes someone else's comment but can't edit it.
  const h = await pageWithSession(admin.sid)
  await h.goto(itemPath(item.id))
  const target = commentBy(h, own).filter({ hasText: doomed })
  await menuOf(target, own).click()
  await expect(h.getByRole('menuitem')).toHaveText(['Delete'])
  await h.getByRole('menuitem', { name: 'Delete', exact: true }).click()
  const confirm = h.getByRole('dialog', { name: `Delete the comment by ${own}?` })
  await confirm.getByRole('button', { name: 'Delete comment' }).click()
  await expect(confirm).toBeHidden()
  const tombstone = commentBy(h, own).filter({
    hasText: `This comment was deleted by ${admin.name}.`,
  })
  await expect(tombstone).toHaveCount(1)
  await expect(commentsOn(h)).not.toContainText(doomed)
  // The commenter's page agrees, and the server refuses the commenter an edit of it.
  await expect(
    commentBy(c, own).filter({ hasText: `This comment was deleted by ${admin.name}.` }),
  ).toHaveCount(1, LIVE)
  const deleted = (await commentsOf(owner, item.id)).find((x) => x.deletedAt !== undefined)
  expect(deleted?.deletedBy).toBe(admin.principalId)
})

test('each refusal is said in words and keeps the draft', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('refusals') })
  const commenter = await personOn(owner, hub.id, 'commenter', invite)
  // Two people who were members and are no longer. The page knows `known` by name, since the
  // item read names its last editor (Q14); nothing on the page names `gone`.
  const gone = await invite('member')
  const known = await personOn(owner, hub.id, 'editor', invite)
  await expectStatus(
    await known.client.patch(`/items/${item.id}`, {
      version: item.version,
      values: { [hub.title]: uniqueTitle('refusals, edited') },
    }),
    200,
  )
  await expectStatus(await owner.delete(`/members/${gone.principalId}`), 204)
  await expectStatus(await owner.delete(`/members/${known.principalId}`), 204)

  const page = await pageWithSession(commenter.sid)
  await page.goto(itemPath(item.id))
  const box = composerOf(page)
  const alert = commentsOn(page).getByRole('alert')
  const articles = commentsOn(page).getByRole('article')
  await expect(commentsOn(page).getByText('No comments yet')).toBeVisible()

  // More than 20 mentions: 21 IDs nobody here is known by.
  await box.click()
  await page.keyboard.type('Too many: ')
  for (let i = 0; i < 21; i++) {
    const id = `qx${crypto.randomUUID().replaceAll('-', '').slice(0, 14)}`
    await typeMention(page, id, 'Mention by ID')
  }
  await expect(box.locator('[data-type="mention"]')).toHaveCount(21)
  await commentButton(page).click()
  await expect(alert).toHaveText(
    'Your comment was not posted. A comment can mention at most 20 people or agents, and this one mentions 21.',
  )
  await expect(box.locator('[data-type="mention"]')).toHaveCount(21)
  await expect(box).toContainText('Too many:')

  // A body over 16 KiB.
  await box.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText('x'.repeat(17_000))
  await commentButton(page).click()
  await expect(alert).toHaveText(
    /^Your comment was not posted\. A comment can be at most 16 KiB, and this one is 16\.\d KiB\. Shorten it, or put long text in the item's description\.$/,
  )
  await expect(box).toContainText('x'.repeat(100))

  // Mentions of removed members (422 invalid_mention): the one the page knows is named, the
  // other is its short ID, never the raw ID.
  await box.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await page.keyboard.type('Ping ')
  await typeMention(page, known.principalId, /Mention by ID|E2E member/)
  await page.keyboard.type(' and ')
  await typeMention(page, gone.principalId, /Mention by ID|E2E member/)
  await commentButton(page).click()
  await expect(alert).toContainText(
    'Your comment was not posted. It mentions someone who is not an active member or agent of this workspace',
  )
  await expect(alert).toContainText(known.name)
  await expect(alert).not.toContainText(known.principalId.slice(0, 8))
  await expect(alert).toContainText(gone.principalId.slice(0, 8))
  await expect(alert).not.toContainText(gone.principalId)
  await expect(alert).toContainText('Remove the mention and try again.')
  await expect(box).toContainText('Ping')
  await expect(box.locator('[data-type="mention"]')).toHaveCount(2)

  // Nothing was posted.
  await expect(articles).toHaveCount(0)
  expect(await commentsOf(owner, item.id)).toHaveLength(0)
})

test('a reaction and an edit on a comment deleted meanwhile are refused in words', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('deleted meanwhile') })
  const commenter = await personOn(owner, hub.id, 'commenter', invite)
  const ownerName = people.owner.name
  const forEdit = await postComment(commenter.client, item.id, 'Edit me')

  const page = await pageWithSession(commenter.sid)
  const feed = await holdableFeed(page)
  await page.goto(itemPath(item.id))
  const mine = commentBy(page, commenter.name)
  const editTarget = mine.filter({ hasText: 'Edit me' })
  await expect(editTarget).toBeVisible()
  await feed.live
  const draft = `A draft in progress ${crypto.randomUUID().slice(0, 8)}`
  await composerOf(page).click()
  await page.keyboard.type(draft)

  // The edit is open with a change typed when the hub admin deletes the comment; the page has
  // not heard of the delete yet.
  await menuOf(editTarget, commenter.name).click()
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  const editBox = editTarget.getByRole('textbox', { name: 'Edit comment' })
  await editBox.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('Edited too late')
  feed.hold()
  await expectStatus(await owner.delete(`/comments/${forEdit.id}`), 204)

  await page
    .getByRole('article', { name: `Comment by ${commenter.name}` })
    .getByRole('button', { name: 'Save', exact: true })
    .click()
  // The editor closes, the tombstone shows, and the notice above the composer says why.
  await expect(page.getByRole('textbox', { name: 'Edit comment' })).toHaveCount(0)
  const notice = commentsOn(page)
    .getByRole('alert')
    .filter({ hasText: 'The comment was deleted in the meantime.' })
  await expect(notice).toHaveText(
    /Your change was not saved\. The comment was deleted in the meantime\./,
  )
  await expect(mine.filter({ hasText: `This comment was deleted by ${ownerName}.` })).toHaveCount(1)
  await expect(commentsOn(page)).not.toContainText('Edited too late')
  await expect(composerOf(page)).toContainText(draft)
  expect((await commentsOf(owner, item.id)).find((x) => x.id === forEdit.id)?.body).toBeNull()

  // The reaction: a second comment, deleted after it was shown and before the page heard of it.
  await commentsOn(page).getByRole('button', { name: 'Dismiss' }).click()
  await expect(notice).toHaveCount(0)
  const another = await postComment(commenter.client, item.id, 'React to me')
  await page.reload()
  const target = mine.filter({ hasText: 'React to me' })
  await expect(target).toBeVisible()
  await expectStatus(await owner.delete(`/comments/${another.id}`), 204)
  await target.getByRole('button', { name: 'React', exact: true }).click()
  await target.getByRole('button', { name: 'React with Agree' }).click()
  await expect(
    commentsOn(page).getByRole('alert').filter({ hasText: 'Your reaction was not saved.' }),
  ).toHaveText(/Your reaction was not saved\. The comment was deleted in the meantime\./)
  await expect(mine.filter({ hasText: `This comment was deleted by ${ownerName}.` })).toHaveCount(2)
  expect((await commentsOf(owner, item.id)).find((x) => x.id === another.id)?.reactions).toEqual([])
})

test('a comment deleted in a second browser while it is being edited closes the editor with a notice', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('edit vs delete') })
  const commenter = await personOn(owner, hub.id, 'commenter', invite)
  const admin = await personOn(owner, hub.id, 'hub_admin', invite)
  await postComment(commenter.client, item.id, 'Being edited')

  // The editor's page hears of the delete through the feed (follow-up 1 from #378), not a 409.
  const page = await pageWithSession(commenter.sid)
  const feed = recordFeed(page)
  await page.goto(itemPath(item.id))
  const mine = commentBy(page, commenter.name).filter({ hasText: 'Being edited' })
  await expect(mine).toBeVisible()
  await feed.live
  const draft = `Kept draft ${crypto.randomUUID().slice(0, 8)}`
  await composerOf(page).click()
  await page.keyboard.type(draft)
  await menuOf(mine, commenter.name).click()
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  const editBox = commentsOn(page).getByRole('textbox', { name: 'Edit comment' })
  await editBox.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('Not saved in time')

  const other = await pageWithSession(admin.sid)
  await other.goto(itemPath(item.id))
  const theirs = commentBy(other, commenter.name).filter({ hasText: 'Being edited' })
  await menuOf(theirs, commenter.name).click()
  await other.getByRole('menuitem', { name: 'Delete', exact: true }).click()
  await other
    .getByRole('dialog', { name: `Delete the comment by ${commenter.name}?` })
    .getByRole('button', { name: 'Delete comment' })
    .click()

  await expect(editBox).toHaveCount(0, LIVE)
  await expect(
    commentsOn(page)
      .getByRole('alert')
      .filter({ hasText: 'The comment was deleted in the meantime.' }),
  ).toHaveText(/Your change was not saved\. The comment was deleted in the meantime\./)
  await expect(
    commentBy(page, commenter.name).filter({
      hasText: `This comment was deleted by ${admin.name}.`,
    }),
  ).toHaveCount(1)
  await expect(commentsOn(page)).not.toContainText('Not saved in time')
  await expect(composerOf(page)).toContainText(draft)
})

test('a post whose answer is lost is retried once, and exactly one comment exists', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('retry') })
  const commenter = await personOn(owner, hub.id, 'commenter', invite)
  const page = await pageWithSession(commenter.sid)
  const sent: { clientMutationId?: string }[] = []
  const answered: number[] = []
  // The first POST reaches the server and is stored; its answer never reaches the page.
  await page.route(`**/items/${item.id}/comments`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    sent.push(route.request().postDataJSON() as { clientMutationId?: string })
    if (sent.length > 1) return route.continue()
    const response = await route.fetch()
    answered.push(response.status())
    return route.abort('internetdisconnected')
  })
  await page.goto(itemPath(item.id))
  await expect(commentsOn(page).getByText('No comments yet')).toBeVisible()

  const text = `Posted once ${crypto.randomUUID().slice(0, 8)}`
  await composerOf(page).click()
  await page.keyboard.type(text)
  await commentButton(page).click()
  await expect(commentsOn(page).getByRole('alert')).toHaveText(
    'Your comment was not posted. The server could not be reached. Try again.',
  )
  expect(answered).toEqual([201])
  await expect(composerOf(page)).toHaveText(text)

  await commentButton(page).click()
  await expect(composerOf(page)).toHaveText('')
  await expect(commentsOn(page).getByRole('alert')).toHaveCount(0)
  await expect(commentsOn(page).getByRole('article')).toHaveCount(1)
  await expect(commentBy(page, commenter.name)).toContainText(text)
  expect(sent).toHaveLength(2)
  expect(sent[0]?.clientMutationId).toBeTruthy()
  expect(sent[1]?.clientMutationId).toBe(sent[0]?.clientMutationId)
  expect(await commentsOf(owner, item.id)).toHaveLength(1)

  // A reload shows the one comment too.
  await page.reload()
  await expect(commentsOn(page).getByRole('article')).toHaveCount(1)
})

test('an item deleted while open elsewhere takes its comments with it, and nothing comes back', async ({
  as,
  invite,
  pageWithSession,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('doomed item') })
  const commenter = await personOn(owner, hub.id, 'commenter', invite)
  const agent = await agentKey({ hubId: hub.id, hubRole: 'commenter' })
  await postComment(commenter.client, item.id, 'Before the delete')

  const page = await pageWithSession(commenter.sid)
  const feed = recordFeed(page)
  await page.goto(itemPath(item.id))
  await expect(commentBy(page, commenter.name)).toContainText('Before the delete')
  await feed.live

  await expectStatus(await owner.delete(`/items/${item.id}?version=${String(item.version)}`), 204)
  await expect(page.getByText('This item is not available')).toBeVisible(LIVE)
  await expect(commentsOn(page)).toHaveCount(0)
  await expect(page.getByText('Before the delete')).toHaveCount(0)

  // Later writes for it are refused, and a later change in the hub brings nothing back.
  await expectStatus(
    await agent.client.post(`/items/${item.id}/comments`, { body: 'Too late' }),
    404,
  )
  await expectStatus(await commenter.client.get(`/items/${item.id}/comments`), 404)
  const later = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('after the delete') })
  await expect.poll(() => feed.frames.some((f) => f.includes(later.id))).toBe(true)
  await expect(page.getByText('This item is not available')).toBeVisible()
  await expect(commentsOn(page)).toHaveCount(0)
  await expect(page.getByText('Before the delete')).toHaveCount(0)
})

test('History and Details name an agent who changed a field, with the Agent tag', async ({
  as,
  invite,
  pageWithSession,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('agent history') })
  const viewer = await personOn(owner, hub.id, 'viewer', invite)
  const agent = await agentKey({ hubId: hub.id, hubRole: 'editor' })
  const renamed = uniqueTitle('renamed by agent')
  await expectStatus(
    await agent.client.patch(`/items/${item.id}`, {
      version: item.version,
      values: { [hub.title]: renamed },
      cause: { note: 'Renamed by the agent' },
    }),
    200,
  )

  const page = await pageWithSession(viewer.sid)
  await page.goto(itemPath(item.id))
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(renamed)
  const history = page.getByRole('region', { name: 'History' })
  const change = history.locator('[data-history-entry]').filter({ hasText: 'Renamed by the agent' })
  await expect(change).toContainText(agent.key.name)
  await expect(change.getByText('Agent', { exact: true })).toBeVisible()
  await expect(change).not.toContainText('name not available')
  const updatedBy = detailsOf(page).getByRole('definition').filter({ hasText: agent.key.name })
  await expect(updatedBy.getByText('Agent', { exact: true })).toBeVisible()
  // The creator is named as before.
  await expect(
    history.locator('[data-history-entry]').filter({ hasText: 'created the item' }),
  ).toContainText(people.owner.name)
})
