import {
  attributeSchema,
  createdAgentKeySchema,
  hubDescriptionSchema,
  hubListEntrySchema,
} from '@16bit/core'
import type { Locator, Page } from '@playwright/test'
import { parseItemWrite } from './support/item-responses.ts'
import {
  expect,
  expectStatus,
  hubPath,
  test,
  uniqueHubName,
  uniquePrefix,
  uniqueTitle,
  type Client,
  type Invited,
} from './support/roles.ts'

// The `document`, `comments` and `activity` blocks in a root view (M6-10, BLD-48, PR 380), as
// people see them on the hub page: bound by item and by rule, their states, their headings in
// sections and columns, live comments in two browsers, "Show older" in both lists, which
// changes make a block read again, the #378 follow-ups inside a block, and 390px.
//
// Every test builds its own hub and view, and every browser is someone invited for the test
// with a grant there (the feed allows 10 sockets per session, #171). The owner writes through
// the API. The full M6 handoff journey is M6-13's.

const PHONE = { width: 390, height: 844 }
/** M3's live check: a change shows up in another browser within 2 s. */
const LIVE = { timeout: 2_000 }

interface Hub {
  id: string
  /** Text, the hub's title attribute. */
  title: string
  /** Rich text. */
  notes: string
  notesVersion: number
  /** Select, indexed: open, done, parked. */
  stage: string
}

async function hubVersion(owner: Client, hubId: string) {
  const res = await owner.get(`/hubs/${hubId}`)
  await expectStatus(res, 200)
  return hubDescriptionSchema.parse(await res.json()).hub.version
}

async function buildHub(owner: Client): Promise<Hub> {
  const res = await owner.post('/hubs', {
    name: uniqueHubName('entry blocks'),
    color: 'violet',
    idPrefix: uniquePrefix(),
  })
  await expectStatus(res, 201)
  const hub = hubListEntrySchema.parse(await res.json())
  const attr = async (body: Record<string, unknown>) => {
    const created = await owner.post(`/hubs/${hub.id}/attributes`, body)
    await expectStatus(created, 201)
    return attributeSchema.parse(await created.json())
  }
  const title = await attr({ name: 'Title', type: 'text', config: {} })
  const notes = await attr({ name: 'Notes', type: 'rich_text', config: {} })
  const stage = await attr({
    name: 'Stage',
    type: 'select',
    indexed: true,
    config: {
      options: [
        { id: 'open', label: 'Open', color: 'blue' },
        { id: 'done', label: 'Done', color: 'green' },
        { id: 'parked', label: 'Parked', color: 'grey' },
      ],
    },
  })
  await expectStatus(
    await owner.put(`/folders/${hub.id}/attributes`, {
      version: await hubVersion(owner, hub.id),
      attributes: [title, notes, stage].map((a) => ({ attributeId: a.id })),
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
  return {
    id: hub.id,
    title: title.id,
    notes: notes.id,
    notesVersion: notes.version,
    stage: stage.id,
  }
}

/** Stores the hub's root view: a page titled `title` with `children`. */
async function putView(owner: Client, hubId: string, title: string, children: unknown[]) {
  await expectStatus(
    await owner.put(`/folders/${hubId}/view`, {
      version: 0,
      tree: { schemaVersion: 1, root: { id: 'page', type: 'page', config: { title }, children } },
    }),
    200,
  )
}

async function personOn(
  owner: Client,
  hubId: string,
  hubRole: 'hub_admin' | 'editor' | 'commenter' | 'viewer',
  invite: (role: 'member') => Promise<Invited>,
): Promise<Invited> {
  const person = await invite('member')
  await expectStatus(
    await owner.put(`/hubs/${hubId}/grants/${person.principalId}`, { hubRole }),
    200,
  )
  return person
}

const fixed = (hub: Hub, itemId: string) => ({ by: 'item', folderId: hub.id, itemId })
const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
})
const tag = () => crypto.randomUUID().slice(0, 8)

async function postComment(client: Client, itemId: string, body: string) {
  const res = await client.post(`/items/${itemId}/comments`, { body })
  await expectStatus(res, 201)
  return ((await res.json()) as { comment: { id: string } }).comment
}

const blockOf = (page: Page, id: string) => page.locator(`[data-view-block="${id}"]`)
const commentBy = (scope: Locator, name: string) =>
  scope.getByRole('article', { name: `Comment by ${name}` })

/**
 * The page's GET requests for view data and for an item's comment list, and its feed: `live`
 * resolves once the feed has answered its first subscribe.
 */
function watchPage(page: Page) {
  const viewData: URL[] = []
  const commentReads: string[] = []
  page.on('request', (r) => {
    if (r.method() !== 'GET') return
    const url = new URL(r.url())
    if (url.pathname.endsWith('/view/data')) viewData.push(url)
    if (/\/items\/[^/]+\/comments$/.test(url.pathname)) commentReads.push(url.href)
  })
  let markLive: () => void = () => undefined
  const live = new Promise<void>((resolve) => {
    markLive = resolve
  })
  page.on('websocket', (ws) => {
    if (!ws.url().endsWith('/feed')) return
    ws.on('framereceived', (frame) => {
      if (String(frame.payload).includes('"type":"changes"')) markLive()
    })
  })
  return { viewData, commentReads, live }
}

const viewDataAnswer = (page: Page) =>
  page.waitForResponse((r) => r.request().method() === 'GET' && /\/view\/data\?/.test(r.url()))

async function expectNoOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
}

test('blocks bound by item and by rule: their item, unresolved, not found, needs fixing, and heading levels', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const words = `Pack the cables first ${tag()}`
  const open = await owner.createItem(hub.id, {
    [hub.title]: uniqueTitle('open task'),
    [hub.notes]: doc(words),
    [hub.stage]: 'open',
  })
  // Done, with no Notes: the rule finds it, and its document is empty.
  const done = await owner.createItem(hub.id, {
    [hub.title]: uniqueTitle('done task'),
    [hub.stage]: 'done',
  })
  const doomed = await owner.createItem(hub.id, {
    [hub.title]: uniqueTitle('doomed task'),
    [hub.stage]: 'open',
  })
  const onDone = `Closed it ${tag()}`
  await postComment(owner, done.id, onDone)
  const rule = (value: string) => ({
    by: 'rule',
    folderId: hub.id,
    where: { attribute: hub.stage, op: 'eq', value },
  })
  await putView(owner, hub.id, 'Entry states', [
    {
      id: 'doc-open',
      type: 'document',
      config: { binding: fixed(hub, open.id), attribute: hub.notes },
    },
    { id: 'doc-done', type: 'document', config: { binding: rule('done'), attribute: hub.notes } },
    { id: 'talk-done', type: 'comments', config: { binding: rule('done') } },
    { id: 'log-parked', type: 'activity', config: { binding: rule('parked') } },
    {
      id: 'doc-gone',
      type: 'document',
      config: { binding: fixed(hub, doomed.id), attribute: hub.notes },
    },
    { id: 'talk-gone', type: 'comments', config: { binding: fixed(hub, doomed.id) } },
    {
      id: 'sec',
      type: 'section',
      config: { title: 'In a section' },
      children: [
        {
          id: 'doc-sec',
          type: 'document',
          config: { binding: fixed(hub, open.id), attribute: hub.notes },
        },
      ],
    },
    {
      id: 'cols',
      type: 'columns',
      config: {},
      children: [
        { id: 'talk-col', type: 'comments', config: { binding: fixed(hub, open.id) } },
        { id: 'log-col', type: 'activity', config: { binding: fixed(hub, open.id) } },
      ],
    },
    {
      id: 'sec-cols',
      type: 'section',
      config: { title: 'Columns in a section' },
      children: [
        {
          id: 'inner-cols',
          type: 'columns',
          config: {},
          children: [
            {
              id: 'doc-deep',
              type: 'document',
              config: { binding: fixed(hub, open.id), attribute: hub.notes },
            },
            {
              id: 'log-deep',
              type: 'activity',
              config: { binding: fixed(hub, open.id), include: ['revisions'] },
            },
          ],
        },
      ],
    },
  ])

  const viewer = await personOn(owner, hub.id, 'viewer', invite)
  const page = await pageWithSession(viewer.sid)
  const feed = watchPage(page)
  await page.goto(hubPath(hub.id))
  await expect(page.getByRole('heading', { level: 1, name: 'Entry states' })).toBeVisible()
  const block = (id: string) => blockOf(page, id)

  // By item and by rule; an empty document says so; a rule with no match is unresolved.
  await expect(block('doc-open')).toHaveAttribute('data-block-state', 'ready')
  await expect(block('doc-open').getByRole('heading', { level: 2, name: 'Notes' })).toBeVisible()
  await expect(block('doc-open')).toContainText(words)
  await expect(block('doc-done')).toHaveAttribute('data-block-state', 'ready')
  await expect(block('doc-done').getByRole('heading', { level: 2, name: 'Notes' })).toBeVisible()
  await expect(block('doc-done').getByText('Empty', { exact: true })).toBeVisible()
  await expect(block('talk-done')).toHaveAttribute('data-block-state', 'ready')
  await expect(block('talk-done')).toContainText(onDone)
  await expect(block('log-parked')).toHaveAttribute('data-block-state', 'unresolved')
  await expect(
    block('log-parked').getByRole('heading', { level: 2, name: 'Activity' }),
  ).toBeVisible()
  await expect(block('log-parked')).toContainText('No item matches this block.')
  await expect(block('doc-gone')).toHaveAttribute('data-block-state', 'ready')
  await expect(block('talk-gone')).toHaveAttribute('data-block-state', 'ready')

  // Headings: h3 under a titled section, h2 in columns at the top, h3 in columns in a section.
  await expect(block('doc-sec').getByRole('heading', { level: 3, name: 'Notes' })).toBeVisible()
  await expect(
    block('talk-col').getByRole('heading', { level: 2, name: 'Comments', exact: true }),
  ).toBeVisible()
  await expect(block('log-col').getByRole('heading', { level: 2, name: 'Activity' })).toBeVisible()
  await expect(block('doc-deep').getByRole('heading', { level: 3, name: 'Notes' })).toBeVisible()
  await expect(block('log-deep').getByRole('heading', { level: 3, name: 'History' })).toBeVisible()

  // A viewer reads comments in a block but has no composer.
  await expect(
    block('talk-col').getByText(
      'You can read comments here but not add them. Commenters and up can comment.',
    ),
  ).toBeVisible()
  await expect(block('talk-col').getByRole('textbox')).toHaveCount(0)
  await expect(page.locator('[data-block-broken]')).toHaveCount(0)
  await feed.live

  // The fixed item is deleted while the page is open: its blocks say it is not available.
  await expectStatus(
    await owner.delete(`/items/${doomed.id}?version=${String(doomed.version)}`),
    204,
  )
  for (const id of ['doc-gone', 'talk-gone']) {
    await expect(block(id)).toHaveAttribute('data-block-state', 'not-found')
    await expect(block(id)).toContainText('This item is not available')
  }
  // The rule's item is deleted: the rule finds nothing now.
  await expectStatus(await owner.delete(`/items/${done.id}?version=${String(done.version)}`), 204)
  for (const id of ['doc-done', 'talk-done']) {
    await expect(block(id)).toHaveAttribute('data-block-state', 'unresolved')
  }
  await expect(block('talk-done')).not.toContainText(onDone)

  // Notes is removed while the page is open: its document blocks need fixing, the rest stay.
  // (An attribute's type cannot change, D51, so removing it is the way a block loses it.)
  await expectStatus(
    await owner.delete(`/attributes/${hub.notes}?version=${String(hub.notesVersion)}&confirm=1`),
    204,
  )
  for (const id of ['doc-open', 'doc-sec', 'doc-deep']) {
    await expect(block(id)).toHaveAttribute('data-block-state', 'invalid')
    await expect(block(id)).toContainText('This block needs fixing')
  }
  await expect(block('doc-open')).not.toContainText(words)
  await expect(block('talk-col')).toHaveAttribute('data-block-state', 'ready')
  await expect(block('log-col')).toHaveAttribute('data-block-state', 'ready')
  await expect(page.locator('[data-block-broken]')).toHaveCount(0)
})

test('comments in a view: post, react, edit and delete; a second browser sees each within 2 s; composer: false hides the composer', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('live block') })
  await putView(owner, hub.id, 'Live blocks', [
    { id: 'talk', type: 'comments', config: { binding: fixed(hub, item.id), limit: 5 } },
    { id: 'log', type: 'activity', config: { binding: fixed(hub, item.id) } },
    { id: 'quiet', type: 'comments', config: { binding: fixed(hub, item.id), composer: false } },
  ])
  const author = await personOn(owner, hub.id, 'commenter', invite)
  const watcher = await personOn(owner, hub.id, 'commenter', invite)
  const admin = await personOn(owner, hub.id, 'hub_admin', invite)

  // composer: false hides the composer for a hub admin too; the other block has one.
  const h = await pageWithSession(admin.sid)
  await h.goto(hubPath(hub.id))
  await expect(blockOf(h, 'quiet')).toHaveAttribute('data-block-state', 'ready')
  await expect(blockOf(h, 'quiet').getByRole('textbox')).toHaveCount(0)
  await expect(blockOf(h, 'talk').getByRole('textbox', { name: 'Add a comment' })).toBeVisible()
  await h.close()

  const b = await pageWithSession(watcher.sid)
  const feed = watchPage(b)
  await b.goto(hubPath(hub.id))
  await expect(blockOf(b, 'talk').getByText('No comments yet')).toBeVisible()
  await expect(blockOf(b, 'log')).toContainText('created the item')
  await feed.live
  const a = await pageWithSession(author.sid)
  await a.goto(hubPath(hub.id))
  const talkA = blockOf(a, 'talk')
  await expect(talkA.getByText('No comments yet')).toBeVisible()
  await expect(blockOf(a, 'quiet').getByRole('textbox')).toHaveCount(0)

  // Post.
  const text = `Posted in the block ${tag()}`
  const box = talkA.getByRole('textbox', { name: 'Add a comment' })
  await box.click()
  await a.keyboard.type(text)
  await talkA.getByRole('button', { name: 'Comment', exact: true }).click()
  const mine = commentBy(talkA, author.name)
  await expect(mine).toContainText(text)
  await expect(box).toHaveText('')
  const theirs = commentBy(blockOf(b, 'talk'), author.name)
  await expect(theirs).toContainText(text, LIVE)
  await expect(commentBy(blockOf(b, 'quiet'), author.name)).toContainText(text, LIVE)
  const logged = blockOf(b, 'log').locator('[data-history-comment]')
  await expect(logged).toContainText(text, LIVE)

  // React.
  await mine.getByRole('button', { name: 'React', exact: true }).click()
  await mine.getByRole('button', { name: 'React with Agree' }).click()
  await expect(mine.getByRole('button', { name: 'Agree, 1 reaction' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(theirs.getByRole('button', { name: 'Agree, 1 reaction' })).toBeVisible(LIVE)

  // Edit.
  const edited = `Edited in the block ${tag()}`
  await mine.getByRole('button', { name: `Actions for the comment by ${author.name}` }).click()
  await a.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  const editBox = mine.getByRole('textbox', { name: 'Edit comment' })
  await editBox.click()
  await a.keyboard.press('ControlOrMeta+a')
  await a.keyboard.type(edited)
  await mine.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(editBox).toHaveCount(0)
  await expect(mine).toContainText(edited)
  await expect(theirs).toContainText(edited, LIVE)
  await expect(theirs.getByText('edited', { exact: true })).toBeVisible()
  await expect(logged).toContainText(edited, LIVE)
  await expect(logged).not.toContainText(text)

  // Delete.
  await mine.getByRole('button', { name: `Actions for the comment by ${author.name}` }).click()
  await a.getByRole('menuitem', { name: 'Delete', exact: true }).click()
  const confirm = a.getByRole('dialog', { name: 'Delete your comment?' })
  await confirm.getByRole('button', { name: 'Delete comment' }).click()
  await expect(confirm).toBeHidden()
  await expect(mine).toContainText('This comment was deleted.')
  await expect(theirs).toContainText('This comment was deleted.', LIVE)
  await expect(theirs).not.toContainText(edited)
  await expect(logged).toContainText('This comment was deleted', LIVE)
  await expect(logged).not.toContainText(edited)
  await expect(blockOf(b, 'quiet')).not.toContainText(edited, LIVE)
})

test('Show older comments: the block shows its newest, names a new agent from view data with no comment read, then shows all and keeps a later one in place', async ({
  as,
  invite,
  pageWithSession,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('many comments') })
  const author = await personOn(owner, hub.id, 'commenter', invite)
  const texts: string[] = []
  for (let i = 1; i <= 8; i++) {
    const t = `Comment number ${String(i)} ${tag()}`
    texts.push(t)
    await postComment(author.client, item.id, t)
  }
  await putView(owner, hub.id, 'Older comments', [
    { id: 'talk', type: 'comments', config: { binding: fixed(hub, item.id), limit: 5 } },
  ])
  const reader = await personOn(owner, hub.id, 'commenter', invite)
  const page = await pageWithSession(reader.sid)
  const seen = watchPage(page)
  await page.goto(hubPath(hub.id))
  const talk = blockOf(page, 'talk')
  const articles = talk.getByRole('article')
  await expect(articles).toHaveCount(5)
  await expect(articles.first()).toContainText(texts[3] ?? '')
  await expect(articles.last()).toContainText(texts[7] ?? '')
  await expect(talk).not.toContainText(texts[0] ?? '')
  const more = talk.locator('[data-comments-more]').getByRole('button', {
    name: 'Show older comments',
  })
  await expect(more).toBeVisible()
  await seen.live

  // An agent mentions another agent the page has never seen: view data names it, and the
  // comment list is not read.
  const speaker = await agentKey({ hubId: hub.id, hubRole: 'commenter' })
  const named = await agentKey({ hubId: hub.id, hubRole: 'commenter' })
  const ask = `Over to you ${tag()}`
  await postComment(speaker.client, item.id, `<@${named.key.id}> ${ask}`)
  const fromAgent = commentBy(talk, speaker.key.name)
  await expect(fromAgent).toContainText(ask)
  await expect(fromAgent).toContainText(named.key.name)
  await expect(fromAgent.locator('[data-kind="unknown"]')).toHaveCount(0)
  expect(seen.commentReads).toEqual([])

  // Expanded: every comment, oldest first, and the button goes.
  await more.click()
  await expect(articles).toHaveCount(9)
  await expect(articles.first()).toContainText(texts[0] ?? '')
  await expect(talk.locator('[data-comments-more]')).toHaveCount(0)
  expect(seen.commentReads.length).toBeGreaterThanOrEqual(1)

  // A comment arriving afterwards joins the end; the older ones stay.
  const later = `Arrived later ${tag()}`
  await postComment(author.client, item.id, later)
  await expect(articles).toHaveCount(10, LIVE)
  await expect(articles.last()).toContainText(later)
  await expect(articles.first()).toContainText(texts[0] ?? '')
  await expect(articles.nth(1)).toContainText(texts[1] ?? '')
})

test('activity Show older with limit 5 and limit 50: one click shows older entries, a failed read says so and can be retried, and the button goes at the end', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  let item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('busy item r0') })
  // 60 revisions: more than either block shows, and more than one page of the route (50).
  for (let i = 1; i < 60; i++) {
    const res = await owner.patch(`/items/${item.id}`, {
      version: item.version,
      values: { [hub.title]: `busy item r${String(i)}` },
    })
    await expectStatus(res, 200)
    item = parseItemWrite(await res.json())
  }
  await putView(owner, hub.id, 'Busy activity', [
    { id: 'log5', type: 'activity', config: { binding: fixed(hub, item.id), limit: 5 } },
    { id: 'log50', type: 'activity', config: { binding: fixed(hub, item.id), limit: 50 } },
  ])
  const reader = await personOn(owner, hub.id, 'viewer', invite)
  const page = await pageWithSession(reader.sid)
  const activityReads: string[] = []
  let failNext = true
  await page.route(`**/items/${item.id}/activity**`, async (route) => {
    activityReads.push(route.request().url())
    if (failNext) {
      failNext = false
      return route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'internal', message: 'Something went wrong.' } }),
      })
    }
    return route.continue()
  })
  await page.goto(hubPath(hub.id))
  const entries = (id: string) => blockOf(page, id).locator('[data-history-entry]')
  const older = (id: string) => blockOf(page, id).getByRole('button', { name: 'Show older' })
  await expect(entries('log5')).toHaveCount(5)
  await expect(entries('log50')).toHaveCount(50)

  // limit 5: the first read fails; the notice shows, the entries and the button stay.
  await older('log5').click()
  await expect(blockOf(page, 'log5').locator('[data-history-more-error]')).toContainText(
    'Older changes could not be loaded.',
  )
  await expect(entries('log5')).toHaveCount(5)
  await expect(older('log5')).toBeEnabled()
  // Again: it works, and shows the route's first page.
  await older('log5').click()
  await expect(entries('log5')).toHaveCount(50)
  await expect(blockOf(page, 'log5').locator('[data-history-more-error]')).toHaveCount(0)
  await expect(blockOf(page, 'log5')).not.toContainText('created the item')
  // The route has 10 more after its first page, so a cursor remains: one more click ends it.
  await older('log5').click()
  await expect(entries('log5')).toHaveCount(60)
  await expect(blockOf(page, 'log5')).toContainText('created the item')
  await expect(older('log5')).toHaveCount(0)

  // limit 50: the route's first page holds only what is shown, so one click reads on.
  const before = activityReads.length
  await older('log50').click()
  await expect(entries('log50')).toHaveCount(60)
  await expect(older('log50')).toHaveCount(0)
  await expect(blockOf(page, 'log50')).toContainText('created the item')
  expect(activityReads.length - before).toBe(2)
  for (const url of activityReads) expect(url).toContain('include=revisions%2Ccomments')
})

test('a changes-only activity block is headed History, leaves comments out and is not read again for a comment', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const x = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('changes only') })
  const y = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('talked about') })
  await putView(owner, hub.id, 'Changes only', [
    {
      id: 'hist',
      type: 'activity',
      config: { binding: fixed(hub, x.id), include: ['revisions'] },
    },
    { id: 'talk', type: 'comments', config: { binding: fixed(hub, y.id) } },
  ])
  const reader = await personOn(owner, hub.id, 'viewer', invite)
  const page = await pageWithSession(reader.sid)
  const seen = watchPage(page)
  await page.goto(hubPath(hub.id))
  const hist = blockOf(page, 'hist')
  await expect(hist.getByRole('heading', { level: 2, name: 'History' })).toBeVisible()
  await expect(hist).toContainText('created the item')
  await expect(blockOf(page, 'talk').getByText('No comments yet')).toBeVisible()
  await seen.live
  const first = seen.viewData.length

  // A comment on X, then one on Y: only the comments block is read again.
  const onX = `On the history item ${tag()}`
  const onY = `On the talked about item ${tag()}`
  await postComment(owner, x.id, onX)
  const refetch = viewDataAnswer(page)
  await postComment(owner, y.id, onY)
  await expect(blockOf(page, 'talk')).toContainText(onY, LIVE)
  await refetch
  const after = seen.viewData.slice(first)
  expect(after.length).toBeGreaterThanOrEqual(1)
  for (const url of after) expect(url.searchParams.get('blocks')).toBe('talk')
  await expect(hist).not.toContainText(onX)
  await expect(hist.locator('[data-history-comment]')).toHaveCount(0)

  // A change to X is read again, with its cause.
  const note = `Renamed for the history ${tag()}`
  await expectStatus(
    await owner.patch(`/items/${x.id}`, {
      version: x.version,
      values: { [hub.title]: uniqueTitle('changes only, renamed') },
      cause: { note },
    }),
    200,
  )
  await expect(hist).toContainText(note, LIVE)
  await expect(hist).not.toContainText(onX)
})

test('several comments blocks on one item: one comment is one view-data request and no comment-list read', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('three blocks') })
  const ids = ['c1', 'c2', 'c3']
  await putView(
    owner,
    hub.id,
    'Three comment blocks',
    ids.map((id) => ({ id, type: 'comments', config: { binding: fixed(hub, item.id) } })),
  )
  const reader = await personOn(owner, hub.id, 'commenter', invite)
  const page = await pageWithSession(reader.sid)
  const seen = watchPage(page)
  await page.goto(hubPath(hub.id))
  for (const id of ids) await expect(blockOf(page, id).getByText('No comments yet')).toBeVisible()
  await seen.live
  const first = seen.viewData.length

  const text = `One comment, three blocks ${tag()}`
  const refetch = viewDataAnswer(page)
  await postComment(owner, item.id, text)
  for (const id of ids) await expect(blockOf(page, id)).toContainText(text, LIVE)
  await refetch
  expect(seen.viewData.length - first).toBe(1)
  expect(seen.commentReads).toEqual([])
})

test('in a comments block: a delete from elsewhere closes the editor with a notice, and an invalid_mention refusal names people or shows short IDs', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('editing block') })
  const commenter = await personOn(owner, hub.id, 'commenter', invite)
  // Two people who were members and are no longer: `known` commented here first, so the block's
  // data names them; nothing on the page names `gone`.
  const known = await personOn(owner, hub.id, 'commenter', invite)
  const gone = await invite('member')
  await postComment(known.client, item.id, `Before I left ${tag()}`)
  await expectStatus(await owner.delete(`/members/${known.principalId}`), 204)
  await expectStatus(await owner.delete(`/members/${gone.principalId}`), 204)
  const target = await postComment(commenter.client, item.id, 'Edit me in the block')
  await putView(owner, hub.id, 'Editing in a block', [
    { id: 'talk', type: 'comments', config: { binding: fixed(hub, item.id) } },
  ])

  const page = await pageWithSession(commenter.sid)
  const feed = watchPage(page)
  await page.goto(hubPath(hub.id))
  const talk = blockOf(page, 'talk')
  const mine = commentBy(talk, commenter.name).filter({ hasText: 'Edit me in the block' })
  await expect(mine).toBeVisible()
  await expect(commentBy(talk, known.name)).toBeVisible()
  await feed.live

  // The editor is open with a change typed when the owner deletes the comment.
  await mine.getByRole('button', { name: `Actions for the comment by ${commenter.name}` }).click()
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  const editBox = talk.getByRole('textbox', { name: 'Edit comment' })
  await editBox.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('Edited too late')
  await expectStatus(await owner.delete(`/comments/${target.id}`), 204)
  await expect(editBox).toHaveCount(0, LIVE)
  await expect(
    talk.getByRole('alert').filter({ hasText: 'The comment was deleted in the meantime.' }),
  ).toHaveText(/Your change was not saved\. The comment was deleted in the meantime\./)
  await expect(talk).not.toContainText('Edited too late')
  await expect(
    commentBy(talk, commenter.name).filter({ hasText: 'This comment was deleted by' }),
  ).toHaveCount(1)
  await talk.getByRole('button', { name: 'Dismiss' }).click()

  // Mentions of the two removed members are refused; the known one is named.
  const box = talk.getByRole('textbox', { name: 'Add a comment' })
  const mention = async (id: string) => {
    await page.keyboard.type(`@${id}`)
    const options = talk
      .getByRole('listbox', { name: 'Mention in Add a comment' })
      .getByRole('option')
    await expect(options).toHaveCount(1)
    await page.keyboard.press('Enter')
  }
  await box.click()
  await page.keyboard.type('Ping ')
  await mention(known.principalId)
  await page.keyboard.type(' and ')
  await mention(gone.principalId)
  await talk.getByRole('button', { name: 'Comment', exact: true }).click()
  const alert = talk.getByRole('alert')
  await expect(alert).toContainText(
    'Your comment was not posted. It mentions someone who is not an active member or agent of this workspace',
  )
  await expect(alert).toContainText(known.name)
  await expect(alert).not.toContainText(known.principalId)
  await expect(alert).toContainText(gone.principalId.slice(0, 8))
  await expect(alert).not.toContainText(gone.principalId)
  await expect(box.locator('[data-type="mention"]')).toHaveCount(2)
})

test('at 390px nothing scrolls sideways, with a long mention and long evidence links in the blocks', async ({
  as,
  invite,
  pageWithSession,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('narrow') })
  const longName = `Agent${'x'.repeat(120)}`
  const created = await owner.post(`/hubs/${hub.id}/agent-keys`, {
    name: longName,
    hubRole: 'commenter',
  })
  await expectStatus(created, 201)
  const agent = createdAgentKeySchema.parse(await created.json()).key
  try {
    const author = await personOn(owner, hub.id, 'commenter', invite)
    await postComment(author.client, item.id, `<@${agent.id}> check this`)
    const evidence = `https://example.com/${'deep/'.repeat(60)}end`
    await expectStatus(
      await owner.patch(`/items/${item.id}`, {
        version: item.version,
        values: { [hub.notes]: doc('A note') },
        cause: { note: 'Evidence attached', evidence: [evidence, evidence] },
      }),
      200,
    )
    await putView(owner, hub.id, 'Narrow blocks', [
      {
        id: 'notes',
        type: 'document',
        config: { binding: fixed(hub, item.id), attribute: hub.notes },
      },
      { id: 'talk', type: 'comments', config: { binding: fixed(hub, item.id) } },
      { id: 'log', type: 'activity', config: { binding: fixed(hub, item.id) } },
    ])
    const page = await pageWithSession(author.sid, PHONE)
    await page.goto(hubPath(hub.id))
    await expect(blockOf(page, 'talk')).toContainText(longName)
    await expect(blockOf(page, 'log').locator('[data-history-comment]')).toContainText(longName)
    await expect(blockOf(page, 'log').locator('[data-history-evidence]')).toHaveCount(2)
    await expect(blockOf(page, 'notes')).toContainText('A note')
    await expectNoOverflow(page)
  } finally {
    await expectStatus(await owner.post(`/agent-keys/${agent.id}/revoke`), 200)
  }
})
