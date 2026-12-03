import {
  activityPageSchema,
  attributeSchema,
  commentWriteResultSchema,
  hubListEntrySchema,
  mentionsPageSchema,
  searchResultSchema,
  type ActivityEntry,
  type Item,
} from '@16bit/core'
import {
  commentBy,
  commentButton,
  commentsOf,
  commentsOn,
  composerOf,
  describeHub,
  descriptionOf,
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
import { connect, expectCall, mcpUrl } from './support/mcp.ts'
import {
  expect,
  expectStatus,
  people,
  test,
  uniqueHubName,
  uniquePrefix,
  uniqueTitle,
  type Client,
} from './support/roles.ts'

// The M6 exit (M6-13, BLD-51): comments end to end, in two parts.
//
// - Browser: a person opens a task with a description and comments, mentions an agent and a
//   person picked from the `@` list, reacts Agree and edits their own comment; a second browser
//   sees each change within 2 s (M3's check), and a viewer finds no composer.
// - MCP: two agent keys hand a task over through comments. A mentions B; B finds it with
//   `list_mentions`, replies mentioning A and claims the task; A finds the reply; `get_activity`
//   shows both comments and the claim in order; a person's browser shows B's reply live. Search
//   finds the task by a word from a comment (M6-07, BLD-45, D102), in its own test.
//
// The finer comment cases (Seen, taking a reaction back, deleting, each refusal, retries) are in
// item-comments.spec.ts; who may do what is in roles/comments.spec.ts.
//
// Every test builds its own hub, its "seeded" task included, and every browser is someone
// invited for the test: the feed allows 10 sockets per session (#171).

interface Hub {
  id: string
  title: string
  description: string
  stage: string
  claimedBy: string
  claimedAt: string
}

/**
 * A hub like the Build hub: Title, a rich text Brief set as the hub's description attribute,
 * Stage, and the claim pair D91 asks for.
 */
async function buildHub(owner: Client): Promise<Hub> {
  const res = await owner.post('/hubs', {
    name: uniqueHubName('m6 exit'),
    color: 'teal',
    idPrefix: uniquePrefix(),
  })
  await expectStatus(res, 201)
  const hub = hubListEntrySchema.parse(await res.json())
  const attr = async (body: Record<string, unknown>) => {
    const created = await owner.post(`/hubs/${hub.id}/attributes`, body)
    await expectStatus(created, 201)
    return attributeSchema.parse(await created.json()).id
  }
  const title = await attr({ name: 'Title', type: 'text', config: {} })
  // Not named "Description": the editor inside the Description section is a region named
  // after its attribute, so the two would share a name.
  const description = await attr({ name: 'Brief', type: 'rich_text', config: {} })
  const stage = await attr({
    name: 'Stage',
    type: 'select',
    config: {
      options: [
        { id: 'todo', label: 'To do', color: 'blue' },
        { id: 'doing', label: 'In progress', color: 'amber' },
      ],
    },
  })
  const claimedBy = await attr({ name: 'Claimed by', type: 'actor', config: { multiple: false } })
  const claimedAt = await attr({
    name: 'Claimed at',
    type: 'date',
    config: { includeTime: true, freshFor: 'PT2H' },
  })
  await expectStatus(
    await owner.put(`/folders/${hub.id}/attributes`, {
      version: (await describeHub(owner, hub.id)).hub.version,
      attributes: [title, description, stage, claimedBy, claimedAt].map((attributeId) => ({
        attributeId,
      })),
    }),
    200,
  )
  await expectStatus(
    await owner.patch(`/hubs/${hub.id}`, {
      version: (await describeHub(owner, hub.id)).hub.version,
      titleAttributeId: title,
      descriptionAttributeId: description,
    }),
    200,
  )
  return { id: hub.id, title, description, stage, claimedBy, claimedAt }
}

/** The random part of a name the fixtures gave ("E2E member 1a2b3c4d"), to type after `@`. */
const tagOf = (name: string) => name.split(' ').at(-1) ?? name

/** An activity entry as `kind:who`, so an order reads at a glance. */
function entryLabel(entry: ActivityEntry): string {
  return entry.kind === 'comment' ? `comment:${entry.comment.author}` : `${entry.op}:${entry.actor}`
}

test('a person finds a task’s description and comments, mentions, reacts and edits; a second browser sees each within 2 s; a viewer has no composer', async ({
  as,
  invite,
  pageWithSession,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const descText = `Export drops rows after 10,000 ${crypto.randomUUID().slice(0, 8)}`
  const task = await owner.createItem(hub.id, {
    [hub.title]: uniqueTitle('exit task'),
    [hub.description]: doc(descText),
    [hub.stage]: 'todo',
  })
  const agent = await agentKey({ hubId: hub.id, hubRole: 'commenter' })
  const author = await personOn(owner, hub.id, 'commenter', invite)
  const watcher = await personOn(owner, hub.id, 'commenter', invite)
  const viewer = await personOn(owner, hub.id, 'viewer', invite)
  // The task as it was left: a comment from the owner and one from an agent.
  const fromOwner = `Repro attached ${crypto.randomUUID().slice(0, 8)}`
  const fromAgent = `Triaged as a bug ${crypto.randomUUID().slice(0, 8)}`
  await postComment(owner, task.id, fromOwner)
  await postComment(agent.client, task.id, fromAgent)

  // The watcher's browser, live before anything changes.
  const b = await pageWithSession(watcher.sid)
  const feed = recordFeed(b)
  await b.goto(itemPath(task.id))
  await expect(descriptionOf(b)).toContainText(descText)
  await expect(commentBy(b, people.owner.name)).toContainText(fromOwner)
  await expect(commentBy(b, agent.key.name)).toContainText(fromAgent)
  await feed.live

  // The author finds the description, and the two comments in the order they were written.
  const a = await pageWithSession(author.sid)
  await a.goto(itemPath(task.id))
  await expect(descriptionOf(a).getByRole('heading', { name: 'Description' })).toBeVisible()
  await expect(descriptionOf(a)).toContainText(descText)
  const articles = commentsOn(a).getByRole('article')
  await expect(articles).toHaveCount(2)
  await expect(articles.nth(0)).toContainText(fromOwner)
  await expect(articles.nth(1)).toContainText(fromAgent)
  await expect(commentBy(a, agent.key.name).getByText('Agent', { exact: true })).toBeVisible()

  // A comment mentioning the agent (offered as it commented here) and the watcher, both
  // picked from the @ list.
  const text = `please confirm the fix ${crypto.randomUUID().slice(0, 8)}`
  const box = composerOf(a)
  await box.click()
  await a.keyboard.type('Over to ')
  await typeMention(a, tagOf(agent.key.name), agent.key.name)
  await a.keyboard.type(' and ')
  await typeMention(a, tagOf(watcher.name), watcher.name)
  await a.keyboard.type(`, ${text}`)
  await commentButton(a).click()
  await expect(box).toHaveText('')
  const mine = commentBy(a, author.name)
  await expect(mine).toContainText(text)
  await expect(mine).toContainText(agent.key.name)
  await expect(mine).toContainText(watcher.name)
  const theirs = commentBy(b, author.name)
  await expect(theirs).toContainText(text, LIVE)
  await expect(theirs).toContainText(agent.key.name)
  await expect(theirs).toContainText(watcher.name)

  // Stored with both mentions, and in the agent's inbox.
  const posted = (await commentsOf(owner, task.id)).at(-1)
  expect(posted?.author).toBe(author.principalId)
  expect(posted?.markdown).toContain(`<@${agent.key.id}>`)
  expect(posted?.markdown).toContain(`<@${watcher.principalId}>`)
  const inbox = async () => {
    const res = await agent.client.get('/mentions?after=0')
    await expectStatus(res, 200)
    return mentionsPageSchema.parse(await res.json()).mentions.map((m) => m.comment.id)
  }
  expect(await inbox()).toEqual([posted?.id])

  // React Agree.
  await mine.getByRole('button', { name: 'React', exact: true }).click()
  await mine.getByRole('button', { name: 'React with Agree' }).click()
  await expect(mine.getByRole('button', { name: 'Agree, 1 reaction' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(theirs.getByRole('button', { name: 'Agree, 1 reaction' })).toBeVisible(LIVE)

  // Edit their own comment, adding to the end: the mentions stay.
  const added = `Confirmed on staging ${crypto.randomUUID().slice(0, 8)}`
  await menuOf(mine, author.name).click()
  await a.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  const editBox = mine.getByRole('textbox', { name: 'Edit comment' })
  await editBox.click()
  await a.keyboard.press('ControlOrMeta+End')
  await a.keyboard.type(` ${added}`)
  await mine.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(editBox).toHaveCount(0)
  await expect(mine).toContainText(added)
  await expect(mine.getByText('edited', { exact: true })).toBeVisible()
  await expect(theirs).toContainText(added, LIVE)
  await expect(theirs.getByText('edited', { exact: true })).toBeVisible()
  await expect(theirs).toContainText(text)
  await expect(theirs).toContainText(agent.key.name)
  // The reaction survives the edit, and the agent's mention keeps its place in the inbox.
  await expect(theirs.getByRole('button', { name: 'Agree, 1 reaction' })).toBeVisible()
  expect(await inbox()).toEqual([posted?.id])

  // A viewer reads all of it and finds no composer.
  const v = await pageWithSession(viewer.sid)
  await v.goto(itemPath(task.id))
  await expect(descriptionOf(v)).toContainText(descText)
  const vc = commentsOn(v)
  await expect(vc.getByRole('article')).toHaveCount(3)
  await expect(commentBy(v, author.name)).toContainText(added)
  await expect(vc.getByRole('textbox', { name: 'Add a comment' })).toHaveCount(0)
  await expect(vc.getByRole('button', { name: 'Comment', exact: true })).toHaveCount(0)
  await expect(
    vc.getByText('You can read comments here but not add them. Commenters and up can comment.'),
  ).toBeVisible()
})

test('two agents hand a task over through comments and mentions over MCP, and the browser shows the reply live', async ({
  as,
  invite,
  agentKey,
  pageWithSession,
}) => {
  // Before anything is made, so a run pointed elsewhere fails with the reason up front.
  const url = mcpUrl()
  const owner = as('owner')
  const hub = await buildHub(owner)
  const task = await owner.createItem(hub.id, {
    [hub.title]: uniqueTitle('handoff task'),
    [hub.stage]: 'todo',
  })
  // A only comments; B also claims, which is a write.
  const keyA = await agentKey({ hubId: hub.id, hubRole: 'commenter' })
  const keyB = await agentKey({ hubId: hub.id, hubRole: 'editor' })
  const A = keyA.key.id
  const B = keyB.key.id

  // A person watching the task.
  const person = await personOn(owner, hub.id, 'viewer', invite)
  const page = await pageWithSession(person.sid)
  const feed = recordFeed(page)
  await page.goto(itemPath(task.id))
  await expect(commentsOn(page).getByText('No comments yet')).toBeVisible()
  await feed.live

  const a = await connect(url, keyA.secret, 'e2e-m6-exit-a')
  const b = await connect(url, keyB.secret, 'e2e-m6-exit-b')
  try {
    // 1. A comments on the task, mentioning B.
    const handoff = `<@${B}> can you take this? The CSV export drops rows past 10,000.`
    const first = commentWriteResultSchema.parse(
      await expectCall(
        a,
        'add_comment',
        { itemId: task.id, body: handoff, clientMutationId: crypto.randomUUID() },
        201,
      ),
    )
    expect(first.comment.author).toBe(A)
    expect(first.comment.markdown).toContain(`<@${B}>`)
    // The answer names B (D106), so A learns who it handed to.
    expect(first.principals).toContainEqual(
      expect.objectContaining({ id: B, name: keyB.key.name, kind: 'agent' }),
    )
    await expect(commentBy(page, keyA.key.name)).toContainText('can you take this?', LIVE)

    // 2. B's inbox has it, with the comment as it is now.
    const bInbox = mentionsPageSchema.parse(await expectCall(b, 'list_mentions', { after: 0 }))
    expect(bInbox.mentions.map((m) => m.comment.id)).toEqual([first.comment.id])
    const found = bInbox.mentions[0]?.comment
    expect(found?.itemId).toBe(task.id)
    expect(found?.author).toBe(A)
    expect(found?.markdown).toBe(first.comment.markdown)

    // B replies to the item the mention names, mentioning A, and the browser shows it live.
    const reply = commentWriteResultSchema.parse(
      await expectCall(
        b,
        'add_comment',
        {
          itemId: found?.itemId,
          body: `<@${A}> taking it; I'll look at the export batching.`,
          clientMutationId: crypto.randomUUID(),
        },
        201,
      ),
    )
    const replied = Date.now()
    const shown = commentBy(page, keyB.key.name)
    await expect(shown).toContainText('taking it', LIVE)
    test.info().annotations.push({
      type: 'reply shown live',
      description: `${String(Date.now() - replied)} ms after add_comment`,
    })
    // B is tagged Agent, and so is A in the mention, named on the page.
    await expect(shown).toContainText(keyA.key.name)
    await expect(shown.getByText('Agent', { exact: true })).toHaveCount(2)

    // Then B claims the task, saying why.
    const note = 'Claimed after the handoff from A'
    const claimed = await expectCall<Item>(b, 'claim_item', {
      itemId: task.id,
      actorAttributeId: hub.claimedBy,
      atAttributeId: hub.claimedAt,
      cause: { note },
    })
    expect(claimed.values[hub.claimedBy]).toEqual([B])
    await expect(detailsOf(page)).toContainText(keyB.key.name, LIVE)

    // B's own reply is not in B's inbox: nothing new after the first page.
    const bLater = mentionsPageSchema.parse(
      await expectCall(b, 'list_mentions', { after: bInbox.seq }),
    )
    expect(bLater.mentions).toEqual([])

    // 3. A's inbox has the reply.
    const aInbox = mentionsPageSchema.parse(await expectCall(a, 'list_mentions', { after: 0 }))
    expect(aInbox.mentions.map((m) => m.comment.id)).toEqual([reply.comment.id])
    expect(aInbox.mentions[0]?.comment.author).toBe(B)
    expect(aInbox.mentions[0]?.comment.itemId).toBe(task.id)

    // 4. get_activity, newest first: the claim, B's reply, A's comment, the owner's create.
    const activity = activityPageSchema.parse(
      await expectCall(a, 'get_activity', { itemId: task.id, limit: 10 }),
    )
    expect(activity.items.map(entryLabel)).toEqual([
      `update:${B}`,
      `comment:${B}`,
      `comment:${A}`,
      `create:${people.owner.id}`,
    ])
    const [claim, second, firstEntry] = activity.items
    expect(claim?.kind === 'revision' && claim.cause?.note).toBe(note)
    expect(second?.kind === 'comment' && second.comment.id).toBe(reply.comment.id)
    expect(firstEntry?.kind === 'comment' && firstEntry.comment.id).toBe(first.comment.id)
    const seqs = activity.items.map((e) => (e.kind === 'comment' ? e.comment.seq : e.seq))
    expect(seqs).toEqual([...seqs].sort((x, y) => y - x))
    // Both agents are named to A, the reader (D106).
    expect(activity.principals.map((p) => p.id)).toEqual(expect.arrayContaining([A, B]))
    // `include` narrows it to the comments, in the same order.
    const onlyComments = activityPageSchema.parse(
      await expectCall(a, 'get_activity', { itemId: task.id, limit: 10, include: ['comments'] }),
    )
    expect(onlyComments.items.map(entryLabel)).toEqual([`comment:${B}`, `comment:${A}`])
  } finally {
    await Promise.all([a.close(), b.close()])
  }
})

test('search finds a task by a word from an agent’s comment', async ({ as, agentKey }) => {
  // Search over comments (M6-07, BLD-45, D102).
  const url = mcpUrl()
  const owner = as('owner')
  const hub = await buildHub(owner)
  const title = uniqueTitle('search task')
  const task = await owner.createItem(hub.id, { [hub.title]: title, [hub.stage]: 'todo' })
  const key = await agentKey({ hubId: hub.id, hubRole: 'commenter' })
  const word = `zq${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`
  const agent = await connect(url, key.secret, 'e2e-m6-exit-search')
  try {
    await expectCall(
      agent,
      'add_comment',
      { itemId: task.id, body: `Seen again in ${word} logs.` },
      201,
    )
    // The search tool works, by title.
    const byTitle = searchResultSchema.parse(await expectCall(agent, 'search', { q: title }))
    expect(byTitle.items.map((i) => i.id)).toEqual([task.id])
    // And by the comment's word.
    const byComment = searchResultSchema.parse(await expectCall(agent, 'search', { q: word }))
    expect(byComment.items.map((i) => i.id)).toEqual([task.id])
  } finally {
    await agent.close()
  }
})

test('search finds a phrase across a bold mark in the brief, ranks title matches first, and drops a deleted comment', async ({
  as,
  agentKey,
}) => {
  // M6-07 (BLD-45, D102, Q10): QA's cases over MCP.
  const url = mcpUrl()
  const owner = as('owner')
  const hub = await buildHub(owner)
  const word = `zq${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`
  // The brief splits the phrase across a bold mark: "the **courier** <word> drop".
  const briefed = await owner.createItem(hub.id, {
    [hub.title]: uniqueTitle('brief task'),
    [hub.description]: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'the ' },
            { type: 'text', text: 'courier', marks: [{ type: 'bold' }] },
            { type: 'text', text: ` ${word} drop` },
          ],
        },
      ],
    },
  })
  // Both created after the brief's task, so newer; a title match still ranks first.
  const titled = await owner.createItem(hub.id, { [hub.title]: `Courier ${word} title` })
  const commented = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('quiet task') })
  const key = await agentKey({ hubId: hub.id, hubRole: 'commenter' })
  const agent = await connect(url, key.secret, 'e2e-m6-exit-search-rich')
  try {
    const search = async (q: string) =>
      searchResultSchema.parse(await expectCall(agent, 'search', { q })).items.map((i) => i.id)
    expect(await search(`COURIER ${word} DROP`)).toEqual([briefed.id])
    // Mark names are not text.
    expect(await search(`bold ${word}`)).toEqual([])

    const posted = commentWriteResultSchema.parse(
      await expectCall(
        agent,
        'add_comment',
        { itemId: commented.id, body: `the courier ${word} again` },
        201,
      ),
    )
    // The title match first, then the newer comment match, then the brief's.
    expect(await search(`courier ${word}`)).toEqual([titled.id, commented.id, briefed.id])

    // A deleted comment no longer matches.
    await expectCall(agent, 'delete_comment', { commentId: posted.comment.id }, 204)
    expect(await search(`courier ${word}`)).toEqual([titled.id, briefed.id])
  } finally {
    await agent.close()
  }
})
