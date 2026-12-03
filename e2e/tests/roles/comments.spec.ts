import {
  attributeSchema,
  commentWriteResultSchema,
  hubListEntrySchema,
  type Comment,
  type HubRole,
} from '@16bit/core'
import type { Page } from '@playwright/test'
import { commentsOf, describeHub, grant, personOn, postComment } from '../support/comments.ts'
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
} from '../support/roles.ts'

// docs/ROLES.md, the comment rows of "Hub actions" (M6, D94, D95) and what "Agent keys" says
// about comments and mentions:
//
// | Read comments, reactions and activity        | hub admin, editor, commenter, viewer |
// | Comment, and react to comments               | hub admin, editor, commenter         |
// | Edit or delete one's own comment             | hub admin, editor, commenter         |
// | Delete anyone's comment (a tombstone)        | hub admin                            |
//
// The effective hub role decides: a grant capped by the workspace role, and a grant lowered
// later. Keys are never hub admin. Without a grant, it is all 404. The browser side of each row
// (composer, React, the comment menu) is in item-comments.spec.ts.

interface Hub {
  id: string
  title: string
}

async function buildHub(owner: Client): Promise<Hub> {
  const res = await owner.post('/hubs', {
    name: uniqueHubName('comment roles'),
    color: 'violet',
    idPrefix: uniquePrefix(),
  })
  await expectStatus(res, 201)
  const hub = hubListEntrySchema.parse(await res.json())
  const created = await owner.post(`/hubs/${hub.id}/attributes`, {
    name: 'Title',
    type: 'text',
    config: {},
  })
  await expectStatus(created, 201)
  const title = attributeSchema.parse(await created.json()).id
  await expectStatus(
    await owner.put(`/folders/${hub.id}/attributes`, {
      version: (await describeHub(owner, hub.id)).hub.version,
      attributes: [{ attributeId: title }],
    }),
    200,
  )
  await expectStatus(
    await owner.patch(`/hubs/${hub.id}`, {
      version: (await describeHub(owner, hub.id)).hub.version,
      titleAttributeId: title,
    }),
    200,
  )
  return { id: hub.id, title }
}

const reactPath = (c: Comment, kind = 'agree') => `/comments/${c.id}/reactions/${kind}`

/** The comment as the owner reads it now. */
async function current(owner: Client, c: Comment): Promise<Comment | undefined> {
  return (await commentsOf(owner, c.itemId)).find((x) => x.id === c.id)
}

/** Every read the first row allows: the comments, and the activity stream. */
async function expectReads(client: Client, itemId: string, status: number) {
  await expectStatus(await client.get(`/items/${itemId}/comments`), status)
  await expectStatus(await client.get(`/items/${itemId}/activity`), status)
}

/**
 * Commenter and up: comment, react and take it back, edit and delete their own. Their own
 * comment is edited and then deleted, so it ends as a tombstone.
 */
async function expectCommenterRights(client: Client, owner: Client, itemId: string, by: string) {
  const res = await client.post(`/items/${itemId}/comments`, { body: 'Mine' })
  await expectStatus(res, 201)
  const own = commentWriteResultSchema.parse(await res.json()).comment
  expect(own.author).toBe(by)

  const reacted = await client.put(reactPath(own))
  await expectStatus(reacted, 200)
  expect(commentWriteResultSchema.parse(await reacted.json()).comment.reactions).toEqual([
    { kind: 'agree', by: [by] },
  ])
  await expectStatus(await client.delete(reactPath(own)), 200)

  await expectStatus(await client.patch(`/comments/${own.id}`, { body: 'Mine, edited' }), 200)
  const edited = await current(owner, own)
  expect(edited?.markdown).toBe('Mine, edited')
  expect(edited?.editedAt).toBeDefined()
  await expectStatus(await client.delete(`/comments/${own.id}`), 204)
  const gone = await current(owner, own)
  expect(gone?.deletedBy).toBe(by)
  expect(gone?.body).toBeNull()
}

/** What nobody below commenter may do, refused with 403 and nothing changed. */
async function expectNoCommenting(client: Client, owner: Client, someone: Comment) {
  const before = (await commentsOf(owner, someone.itemId)).length
  await expectStatus(await client.post(`/items/${someone.itemId}/comments`, { body: 'no' }), 403)
  await expectStatus(await client.put(reactPath(someone)), 403)
  await expectStatus(await client.put(reactPath(someone, 'seen')), 403)
  await expectStatus(await client.delete(reactPath(someone)), 403)
  expect(await commentsOf(owner, someone.itemId)).toHaveLength(before)
  expect((await current(owner, someone))?.reactions).toEqual(someone.reactions)
}

/**
 * Someone else's comment: nobody edits it, and only a hub admin deletes it. Each call gets a
 * fresh comment of the owner's, so a tombstone from the last one can't answer 409 instead.
 */
async function expectOnOthers(client: Client, owner: Client, itemId: string, deletes: boolean) {
  const theirs = await postComment(owner, itemId, `The owner's ${crypto.randomUUID().slice(0, 8)}`)
  await expectStatus(await client.patch(`/comments/${theirs.id}`, { body: 'Rewritten' }), 403)
  await expectStatus(await client.delete(`/comments/${theirs.id}`), deletes ? 204 : 403)
  const now = await current(owner, theirs)
  if (deletes) {
    expect(now?.deletedAt).toBeDefined()
    expect(now?.body).toBeNull()
  } else {
    expect(now?.deletedAt).toBeUndefined()
    expect(now?.markdown).toBe(theirs.markdown)
  }
}

test('each hub role reads, comments, reacts, edits and deletes as docs/ROLES.md says', async ({
  as,
  invite,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('comment roles') })
  const anchor = await postComment(owner, item.id, 'An anchor for reactions')

  const rows: [HubRole, { comments: boolean; deletesAny: boolean }][] = [
    ['hub_admin', { comments: true, deletesAny: true }],
    ['editor', { comments: true, deletesAny: false }],
    ['commenter', { comments: true, deletesAny: false }],
    ['viewer', { comments: false, deletesAny: false }],
  ]
  for (const [hubRole, can] of rows) {
    await test.step(hubRole, async () => {
      const person = await personOn(owner, hub.id, hubRole, invite)
      await expectReads(person.client, item.id, 200)
      if (can.comments)
        await expectCommenterRights(person.client, owner, item.id, person.principalId)
      else await expectNoCommenting(person.client, owner, anchor)
      await expectOnOthers(person.client, owner, item.id, can.deletesAny)
    })
  }
})

test('a commenter lowered to viewer still reads, but can no longer edit or delete their own comment', async ({
  as,
  invite,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('lowered') })
  const person = await personOn(owner, hub.id, 'commenter', invite)
  const own = await postComment(person.client, item.id, 'Written as a commenter')

  await grant(owner, hub.id, person.principalId, 'viewer')
  await expectReads(person.client, item.id, 200)
  await expectStatus(await person.client.patch(`/comments/${own.id}`, { body: 'Later' }), 403)
  await expectStatus(await person.client.delete(`/comments/${own.id}`), 403)
  await expectNoCommenting(person.client, owner, own)
  const now = await current(owner, own)
  expect(now?.markdown).toBe('Written as a commenter')
  expect(now?.deletedAt).toBeUndefined()
})

test('the workspace role caps the hub role for comments; without a grant it is all 404', async ({
  as,
}) => {
  const owner = as('owner')
  const launch = await owner.createItem('launch', { 'launch-title': uniqueTitle('capped') })
  const support = await owner.createItem('support', { 'support-title': uniqueTitle('capped') })
  const onLaunch = await postComment(owner, launch.id, 'On Launch')
  const onSupport = await postComment(owner, support.id, 'On Support')

  // Ivy's editor grant on Launch acts as viewer (workspace viewer); Noor, finance, is a viewer of
  // Support. Both read and cannot comment.
  for (const [person, comment] of [
    ['ivy', onLaunch],
    ['noor', onSupport],
  ] as const) {
    await expectReads(as(person), comment.itemId, 200)
    await expectNoCommenting(as(person), owner, comment)
  }

  // Leo, a member, is commenter on Support: he comments, and only on his own comment can he
  // act; the owner's he can neither edit nor delete.
  await expectCommenterRights(as('leo'), owner, support.id, people.leo.id)
  await expectStatus(await as('leo').patch(`/comments/${onSupport.id}`, { body: 'x' }), 403)
  await expectStatus(await as('leo').delete(`/comments/${onSupport.id}`), 403)

  // Leo has no grant on a new hub, so its comments and activity are 404, as the item is, and
  // so is every write.
  const hub = await buildHub(owner)
  const hidden = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('no grant') })
  const there = await postComment(owner, hidden.id, 'Not for Leo')
  const leo = as('leo')
  await expectStatus(await leo.get(`/items/${hidden.id}`), 404)
  await expectReads(leo, hidden.id, 404)
  await expectStatus(await leo.post(`/items/${hidden.id}/comments`, { body: 'x' }), 404)
  await expectStatus(await leo.put(reactPath(there)), 404)
  await expectStatus(await leo.patch(`/comments/${there.id}`, { body: 'x' }), 404)
  await expectStatus(await leo.delete(`/comments/${there.id}`), 404)
  expect((await current(owner, there))?.reactions).toEqual([])
})

test('agent keys: editor and commenter keys comment, a viewer key reads, and no key moderates', async ({
  as,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('key comments') })
  const anchor = await postComment(owner, item.id, 'From the owner')

  for (const hubRole of ['editor', 'commenter'] as const) {
    const key = await agentKey({ hubId: hub.id, hubRole })
    await expectReads(key.client, item.id, 200)
    await expectCommenterRights(key.client, owner, item.id, key.key.id)
    // Keys are never hub admin (D28): no deleting someone else's comment.
    await expectOnOthers(key.client, owner, item.id, false)
  }
  const viewerKey = await agentKey({ hubId: hub.id, hubRole: 'viewer' })
  await expectReads(viewerKey.client, item.id, 200)
  await expectNoCommenting(viewerKey.client, owner, anchor)

  // A key's comments stay in its hub: another hub's item is 404.
  const other = await buildHub(owner)
  const elsewhere = await owner.createItem(other.id, { [other.title]: uniqueTitle('elsewhere') })
  const key = await agentKey({ hubId: hub.id, hubRole: 'commenter' })
  await expectReads(key.client, elsewhere.id, 404)
  await expectStatus(await key.client.post(`/items/${elsewhere.id}/comments`, { body: 'x' }), 404)
})

test('mentions reveal names: a commenter key mentions any active member by ID, and an unknown ID is refused', async ({
  as,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await buildHub(owner)
  const item = await owner.createItem(hub.id, { [hub.title]: uniqueTitle('mentions') })
  const key = await agentKey({ hubId: hub.id, hubRole: 'commenter' })

  // Noor holds no grant on this hub; the answer still names her (D106).
  const res = await key.client.post(`/items/${item.id}/comments`, {
    body: `<@${people.noor.id}> for the invoice`,
  })
  await expectStatus(res, 201)
  const posted = commentWriteResultSchema.parse(await res.json())
  expect(posted.principals).toContainEqual({
    id: people.noor.id,
    name: people.noor.name,
    kind: 'person',
  })
  // The mention is in Noor's inbox only while she can read the hub: none here.
  const inbox = await as('noor').get('/mentions?after=0')
  await expectStatus(inbox, 200)
  expect(JSON.stringify(await inbox.json())).not.toContain(posted.comment.id)

  // An unknown ID: 422 invalid_mention, and nothing posted (D97).
  const before = (await commentsOf(owner, item.id)).length
  const unknown = await key.client.post(`/items/${item.id}/comments`, {
    body: `<@qx${crypto.randomUUID().replaceAll('-', '').slice(0, 14)}> anyone?`,
  })
  await expectStatus(unknown, 422)
  expect(((await unknown.json()) as { error: string }).error).toBe('invalid_mention')
  expect(await commentsOf(owner, item.id)).toHaveLength(before)

  // A viewer key cannot mention at all: it cannot comment.
  const viewerKey = await agentKey({ hubId: hub.id, hubRole: 'viewer' })
  await expectStatus(
    await viewerKey.client.post(`/items/${item.id}/comments`, { body: `<@${people.leo.id}>` }),
    403,
  )
})

// "What each role can do" (issue 138) is generated from can(), so its comment rows must agree
// with the API checks above.
function hubCell(page: Page, row: string, column: string) {
  return page
    .getByRole('table', { name: 'What each hub role can do inside a hub' })
    .locator(`tr[data-matrix-row="${row}"] [data-cell="${column}"]`)
}

test('the hub role table shows the comment rows as docs/ROLES.md has them', async ({ pageAs }) => {
  const page = await pageAs('leo')
  await page.goto(`/w/${WS}/settings/members`)
  const expected: Record<string, [string, string, string, string]> = {
    'comment.read': ['Yes', 'Yes', 'Yes', 'Yes'],
    'comment.create': ['Yes', 'Yes', 'Yes', 'No'],
    'comment.editOwn': ['Yes', 'Yes', 'Yes', 'No'],
    'comment.delete': ['Yes', 'No', 'No', 'No'],
  }
  const labels: Record<string, string> = {
    'comment.read': 'Read comments, reactions and activity',
    'comment.create': 'Comment, and react to comments',
    'comment.editOwn': 'Edit or delete one’s own comment',
    'comment.delete': 'Delete anyone’s comment',
  }
  const columns = ['hub_admin', 'editor', 'commenter', 'viewer']
  for (const [row, cells] of Object.entries(expected)) {
    await expect(
      page
        .getByRole('table', { name: 'What each hub role can do inside a hub' })
        .locator(`tr[data-matrix-row="${row}"]`),
    ).toContainText(labels[row] ?? row)
    for (const [i, column] of columns.entries()) {
      await expect(hubCell(page, row, column), `${row} / ${column}`).toHaveText(cells[i] ?? '')
    }
  }
})
