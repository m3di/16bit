import {
  commentPageSchema,
  commentWriteResultSchema,
  itemReadSchema,
  type CommentPage,
  type CommentWriteResult,
} from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { withScope } from './db/scope.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'

// Comments API (M6-02, D93 to D97, D106) against a real Postgres, under row-level security.
//
// Workspace w1, hub h (items made per test) and hub x (item x1). On h: own (owner) and ha are
// hub admins, ed editor, cm and rm commenters, vw viewer, capped a workspace viewer holding
// editor, and a commenter agent key ("Bot"). out holds a grant on x only; gone was removed.

const WS = 'w1'

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let ownerUrl: string
let app: FastifyInstance
const cookies = new Map<string, { cookie: string }>()
let agent: { id: string; headers: { authorization: string } }

const people = ['own', 'ha', 'ed', 'cm', 'rm', 'vw', 'capped', 'out', 'gone'] as const
type Person = (typeof people)[number]
type Who = Person | 'agent'

const headers = (who: Who) => (who === 'agent' ? agent.headers : cookies.get(who))

async function as(
  who: Who,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
) {
  return app.inject({
    method,
    url: `/v1/workspaces/${WS}${url}`,
    headers: headers(who),
    ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
  })
}

beforeEach(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  ownerUrl = test.url
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await db.insertInto('workspace').values({ id: WS, name: 'Alpha' }).execute()
  const member = (id: string, name: string, role: 'owner' | 'member' | 'viewer' = 'member') => ({
    workspace_id: WS,
    id,
    kind: 'user' as const,
    name,
    workspace_role: role,
  })
  await db
    .insertInto('principal')
    .values([
      member('own', 'Owner', 'owner'),
      member('ha', 'Hub Admin'),
      member('ed', 'Editor'),
      member('cm', 'Commenter'),
      member('rm', 'Leaver'),
      member('vw', 'Viewer'),
      member('capped', 'Capped', 'viewer'),
      member('out', 'Outsider'),
      member('gone', 'Gone'),
    ])
    .execute()
  const hub = (id: string, prefix: string) => ({
    workspace_id: WS,
    id,
    hub_id: id,
    parent_id: null,
    name: id.toUpperCase(),
    color: 'blue' as const,
    id_prefix: prefix,
  })
  await db
    .insertInto('folder')
    .values([hub('h', 'H'), hub('x', 'X')])
    .execute()
  await db
    .insertInto('attribute')
    .values([
      { workspace_id: WS, id: 'title', hub_id: 'h', name: 'Title', type: 'text', config: {} },
      {
        workspace_id: WS,
        id: 'who',
        hub_id: 'h',
        name: 'Owner',
        type: 'actor',
        config: { multiple: true },
      },
      { workspace_id: WS, id: 'xt', hub_id: 'x', name: 'Title', type: 'text', config: {} },
    ])
    .execute()
  await db
    .insertInto('folder_attribute')
    .values([
      { workspace_id: WS, hub_id: 'h', folder_id: 'h', attribute_id: 'title', position: 0 },
      { workspace_id: WS, hub_id: 'h', folder_id: 'h', attribute_id: 'who', position: 1 },
      { workspace_id: WS, hub_id: 'x', folder_id: 'x', attribute_id: 'xt', position: 0 },
    ])
    .execute()
  const grant = (
    hubId: string,
    principalId: string,
    hubRole: 'hub_admin' | 'editor' | 'commenter' | 'viewer',
  ) => ({ workspace_id: WS, hub_id: hubId, principal_id: principalId, hub_role: hubRole })
  await db
    .insertInto('hub_grant')
    .values([
      grant('h', 'own', 'hub_admin'),
      grant('x', 'own', 'hub_admin'),
      grant('h', 'ha', 'hub_admin'),
      grant('h', 'ed', 'editor'),
      grant('h', 'cm', 'commenter'),
      grant('h', 'rm', 'commenter'),
      grant('h', 'vw', 'viewer'),
      grant('h', 'capped', 'editor'),
      grant('x', 'out', 'editor'),
    ])
    .execute()
  for (const p of people) cookies.set(p, await sessionCookie(db, p))
  await db
    .updateTable('principal')
    .set({ removed_at: sql`now()`, account_id: null })
    .where('id', '=', 'gone')
    .execute()
  app = buildApp({ db: appDb })

  const key = await as('own', 'POST', '/hubs/h/agent-keys', { name: 'Bot', hubRole: 'commenter' })
  expect(key.statusCode, key.body).toBe(201)
  const created = key.json<{ secret: string; key: { id: string } }>()
  agent = { id: created.key.id, headers: { authorization: `Bearer ${created.secret}` } }
})

afterEach(async () => {
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

async function item(id: string, hubId = 'h', values: Record<string, unknown> = {}) {
  const res = await as('own', 'POST', '/items', {
    id,
    folderId: hubId,
    values: { [hubId === 'h' ? 'title' : 'xt']: id, ...values },
  })
  expect(res.statusCode, res.body).toBe(201)
}

async function comment(who: Who, itemId: string, body: unknown, clientMutationId?: string) {
  const res = await as(who, 'POST', `/items/${itemId}/comments`, {
    body,
    ...(clientMutationId && { clientMutationId }),
  })
  expect(res.statusCode, res.body).toBe(201)
  return commentWriteResultSchema.parse(res.json())
}

async function list(who: Who, itemId: string, query = ''): Promise<CommentPage> {
  const res = await as(who, 'GET', `/items/${itemId}/comments${query}`)
  expect(res.statusCode, res.body).toBe(200)
  return commentPageSchema.parse(res.json())
}

const mentionRows = (commentId: string) =>
  db
    .selectFrom('comment_mention')
    .select(['principal_id', 'seq'])
    .where('comment_id', '=', commentId)
    .orderBy('principal_id')
    .execute()

const names = (r: { principals: { id: string }[] }) => r.principals.map((p) => p.id).sort()

describe('POST /items/:itemId/comments', () => {
  it('takes a seq, stores the body, its plain text and its mentions, and names them', async () => {
    await item('i1')
    const before = await sql<{ n: number }>`
      SELECT next_revision_seq - 1 AS n FROM workspace WHERE id = ${WS}`.execute(db)
    const r = await comment('cm', 'i1', 'Over to <@ed>.\n\nAnd <@' + agentId() + '>')
    expect(r.comment.seq).toBe(Number(before.rows[0]?.n) + 1)
    expect(r.seq).toBe(r.comment.seq)
    expect(r.comment).toMatchObject({ itemId: 'i1', hubId: 'h', author: 'cm', reactions: [] })
    expect(r.comment.markdown).toBe(`Over to <@ed>.\n\nAnd <@${agentId()}>`)
    expect(r.comment.editedAt).toBeUndefined()
    expect(r.principals).toEqual(
      [
        { id: 'cm', name: 'Commenter', kind: 'user' },
        { id: 'ed', name: 'Editor', kind: 'user' },
        { id: agentId(), name: 'Bot', kind: 'agent' },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    )
    const row = await db
      .selectFrom('comment')
      .selectAll()
      .where('id', '=', r.comment.id)
      .executeTakeFirstOrThrow()
    expect(row.body_text).toBe(`Over to <@ed>.\nAnd <@${agentId()}>`)
    expect(row.changed_seq).toBe(row.seq)
    expect(await mentionRows(r.comment.id)).toEqual(
      [
        { principal_id: 'ed', seq: r.comment.seq },
        { principal_id: agentId(), seq: r.comment.seq },
      ].sort((a, b) => a.principal_id.localeCompare(b.principal_id)),
    )
  })

  it('takes a body as a document too, and answers the item revision counter unchanged', async () => {
    await item('i1')
    const version = itemReadSchema.parse((await as('own', 'GET', '/items/i1')).json()).version
    const body = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Hi', marks: [{ type: 'bold' }] }] },
      ],
    }
    const r = await comment('ed', 'i1', body)
    expect(r.comment.body).toEqual(body)
    expect(r.comment.markdown).toBe('**Hi**')
    // A comment is not a revision: the item keeps its version (D93).
    expect(itemReadSchema.parse((await as('own', 'GET', '/items/i1')).json()).version).toBe(version)
  })

  it('lets commenters and up comment, and no one else (D95)', async () => {
    await item('i1')
    for (const who of ['own', 'ha', 'ed', 'cm', 'agent'] as const) await comment(who, 'i1', who)
    for (const who of ['vw', 'capped'] as const) {
      const res = await as(who, 'POST', '/items/i1/comments', { body: 'no' })
      expect(res.statusCode, who).toBe(403)
    }
    // No grant on the hub: the item is hidden, as a missing one.
    const res = await as('out', 'POST', '/items/i1/comments', { body: 'no' })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toMatchObject({ error: 'not_found' })
    expect((await as('cm', 'POST', '/items/missing/comments', { body: 'no' })).statusCode).toBe(404)
    expect(await db.selectFrom('comment').select('id').execute()).toHaveLength(5)
  })

  it('refuses an unknown or removed mention with 422 invalid_mention, writing nothing', async () => {
    await item('i1')
    for (const id of ['nobody', 'gone']) {
      const res = await as('cm', 'POST', '/items/i1/comments', { body: `Hi <@${id}>` })
      expect(res.statusCode, id).toBe(422)
      expect(res.json()).toMatchObject({ error: 'invalid_mention', ids: [id] })
    }
    expect(await db.selectFrom('comment').select('id').execute()).toEqual([])
    const seq = await db
      .selectFrom('workspace')
      .select('next_revision_seq')
      .executeTakeFirstOrThrow()
    expect(seq.next_revision_seq).toBe(2) // only the item's create
  })

  it("refuses an agent's mention of a removed member as of an unknown one (D97)", async () => {
    await item('i1')
    for (const id of ['gone', 'nobody']) {
      const res = await as('agent', 'POST', '/items/i1/comments', { body: `Hi <@${id}>` })
      expect(res.statusCode, id).toBe(422)
      expect(res.json()).toMatchObject({ error: 'invalid_mention', ids: [id] })
    }
    const res = await as('agent', 'POST', '/items/i1/comments', {
      body: 'Hi <@gone> <@cm> <@nobody>',
    })
    expect(res.json()).toMatchObject({ error: 'invalid_mention', ids: ['gone', 'nobody'] })
    const ok = await comment('agent', 'i1', `Hi <@cm> and <@${agent.id}>`)
    expect(ok.principals.map((p) => p.id).sort()).toEqual([agent.id, 'cm'].sort())
    expect(await db.selectFrom('comment').select('id').execute()).toHaveLength(1)
  })

  it('refuses an edit that adds a removed member, for an agent too', async () => {
    await item('i1')
    const { comment: c } = await comment('agent', 'i1', 'Hi')
    const res = await as('agent', 'PATCH', `/comments/${c.id}`, { body: 'Hi <@gone>' })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ error: 'invalid_mention', ids: ['gone'] })
  })

  it('refuses an oversized, empty or malformed body with 400', async () => {
    await item('i1')
    for (const body of [
      'x'.repeat(16 * 1024 + 1),
      '   ',
      { type: 'doc', content: [] },
      { type: 'doc', content: [{ type: 'image' }] },
    ]) {
      const res = await as('cm', 'POST', '/items/i1/comments', { body })
      expect(res.statusCode).toBe(400)
      expect(res.json()).toMatchObject({ error: 'invalid_request' })
    }
    const res = await as('cm', 'POST', '/items/i1/comments', { body: 'x', cause: { note: 'no' } })
    expect(res.statusCode).toBe(400)
  })

  it('answers a retry with a known clientMutationId as the first attempt, and refuses reuse', async () => {
    await item('i1')
    await item('i2')
    const id = '6f1c1f4e-1111-4a4a-8b8b-000000000001'
    const first = await comment('cm', 'i1', 'Once', id)
    const again = await comment('cm', 'i1', 'Once', id)
    expect(again.comment).toEqual(first.comment)
    expect(again.seq).toBe(first.seq)
    expect(await db.selectFrom('comment').select('id').execute()).toHaveLength(1)

    for (const [itemId, body] of [
      ['i1', 'Twice'],
      ['i2', 'Once'],
    ] as const) {
      const res = await as('cm', 'POST', `/items/${itemId}/comments`, {
        body,
        clientMutationId: id,
      })
      expect(res.statusCode).toBe(422)
      expect(res.json()).toMatchObject({ error: 'mutation_id_reused' })
    }
    // Another author's ID space is its own (D59).
    await comment('ed', 'i1', 'Twice', id)

    // Two racing attempts make one comment, and both answer it.
    const raced = '6f1c1f4e-1111-4a4a-8b8b-000000000002'
    const [a, b] = await Promise.all([
      comment('cm', 'i1', 'Race', raced),
      comment('cm', 'i1', 'Race', raced),
    ])
    expect(a.comment.id).toBe(b.comment.id)
    expect(
      await db.selectFrom('comment').select('id').where('client_mutation_id', '=', raced).execute(),
    ).toHaveLength(1)
  })

  // #371's review: an edited or deleted comment no longer holds the body it was created with, so
  // a retry is compared by item only and answers the comment as it is now, whatever its body.
  it('replays an edited or deleted comment for any body, and still refuses another item', async () => {
    await item('i1')
    await item('i2')
    const edited = '6f1c1f4e-1111-4a4a-8b8b-000000000003'
    const first = await comment('cm', 'i1', 'Once', edited)
    const patched = await as('cm', 'PATCH', `/comments/${first.comment.id}`, { body: 'Edited' })
    expect(patched.statusCode, patched.body).toBe(200)
    const again = await comment('cm', 'i1', 'Something else', edited)
    expect(again.comment).toEqual(commentWriteResultSchema.parse(patched.json()).comment)

    const gone = '6f1c1f4e-1111-4a4a-8b8b-000000000004'
    const second = await comment('cm', 'i1', 'Twice', gone)
    const del = await as('cm', 'DELETE', `/comments/${second.comment.id}`)
    expect(del.statusCode, del.body).toBe(204)
    const tomb = await comment('cm', 'i1', 'Twice, then more', gone)
    expect(tomb.comment).toMatchObject({ id: second.comment.id, body: null, deletedBy: 'cm' })
    expect(await db.selectFrom('comment').select('id').execute()).toHaveLength(2)

    for (const id of [edited, gone]) {
      const res = await as('cm', 'POST', '/items/i2/comments', {
        body: 'Once',
        clientMutationId: id,
      })
      expect(res.statusCode).toBe(422)
      expect(res.json()).toMatchObject({ error: 'mutation_id_reused' })
    }
  })

  // #371's review: the first comment is in a hub the caller lost, so its replay finds nothing;
  // the insert meets the ID in the unique index all the same. 422, not a 404 for a readable item.
  it('refuses an ID first used in a hub the caller can no longer read with 422', async () => {
    await item('i1')
    await item('x1', 'x')
    await db
      .insertInto('hub_grant')
      .values({ workspace_id: WS, hub_id: 'x', principal_id: 'cm', hub_role: 'commenter' })
      .execute()
    const id = '6f1c1f4e-1111-4a4a-8b8b-000000000005'
    await comment('cm', 'x1', 'In x', id)
    await db
      .deleteFrom('hub_grant')
      .where('hub_id', '=', 'x')
      .where('principal_id', '=', 'cm')
      .execute()

    const res = await as('cm', 'POST', '/items/i1/comments', { body: 'In x', clientMutationId: id })
    expect(res.statusCode, res.body).toBe(422)
    expect(res.json()).toMatchObject({ error: 'mutation_id_reused' })
    expect(await db.selectFrom('comment').select('item_id').execute()).toEqual([{ item_id: 'x1' }])
  })

  it('sends the revision NOTIFY with its seq', async () => {
    await item('i1')
    const listener = new pg.Client({ connectionString: ownerUrl })
    await listener.connect()
    const heard: string[] = []
    listener.on('notification', (n) => heard.push(n.payload ?? ''))
    await listener.query('LISTEN revision')
    try {
      const r = await comment('cm', 'i1', 'Hi')
      for (let i = 0; heard.length === 0 && i < 200; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(heard).toEqual([`${WS}:${String(r.seq)}`])
    } finally {
      await listener.end()
    }
  })
})

describe('GET /items/:itemId/comments', () => {
  it('pages oldest first with tombstones in place, naming only the page’s principals', async () => {
    await item('i1')
    const a = await comment('cm', 'i1', 'one <@vw>')
    const b = await comment('ed', 'i1', 'two')
    const c = await comment('agent', 'i1', 'three')
    expect((await as('cm', 'DELETE', `/comments/${b.comment.id}`)).statusCode).toBe(403)
    expect((await as('ed', 'DELETE', `/comments/${b.comment.id}`)).statusCode).toBe(204)

    const first = await list('vw', 'i1', '?limit=2')
    expect(first.items.map((x) => x.id)).toEqual([a.comment.id, b.comment.id])
    expect(first.items[1]).toMatchObject({ body: null, markdown: null, deletedBy: 'ed' })
    expect(first.nextCursor).not.toBeNull()
    expect(names(first)).toEqual(['cm', 'ed', 'vw'])
    expect(first.seq).toBeGreaterThanOrEqual(c.seq)

    const second = await list('vw', 'i1', `?limit=2&cursor=${first.nextCursor ?? ''}`)
    expect(second.items.map((x) => x.id)).toEqual([c.comment.id])
    expect(second.nextCursor).toBeNull()
    // The agent is named, as an agent, and nobody else is.
    expect(second.principals).toEqual([{ id: agentId(), name: 'Bot', kind: 'agent' }])
  })

  it('names a removed member who commented, for a person and an agent alike', async () => {
    await item('i1')
    await comment('rm', 'i1', 'bye')
    expect((await as('own', 'DELETE', '/members/rm')).statusCode).toBe(204)
    for (const who of ['vw', 'agent'] as const) {
      const page = await list(who, 'i1')
      expect(page.items[0]?.author).toBe('rm')
      expect(page.principals).toEqual([{ id: 'rm', name: 'Leaver', kind: 'user' }])
    }
  })

  it('lists reactions by kind and names the reactors', async () => {
    await item('i1')
    const a = await comment('cm', 'i1', 'react')
    for (const [who, kind] of [
      ['ed', 'seen'],
      ['own', 'agree'],
      ['ed', 'agree'],
    ] as const) {
      await withScope(appDb, { workspaceId: WS, principalId: who }, (trx) =>
        sql`SELECT set_reaction(${a.comment.id}, ${kind}, true)`.execute(trx),
      )
    }
    const page = await list('vw', 'i1')
    expect(page.items[0]?.reactions).toEqual([
      { kind: 'agree', by: ['own', 'ed'] },
      { kind: 'seen', by: ['ed'] },
    ])
    expect(names(page)).toEqual(['cm', 'ed', 'own'])
  })

  it('is 404 where the item read is, and refuses a bad limit or cursor', async () => {
    await item('x1', 'x')
    expect((await as('cm', 'GET', '/items/x1/comments')).statusCode).toBe(404)
    expect((await as('cm', 'GET', '/items/missing/comments')).statusCode).toBe(404)
    await item('i1')
    expect((await as('cm', 'GET', '/items/i1/comments?limit=0')).statusCode).toBe(400)
    expect((await as('cm', 'GET', '/items/i1/comments?limit=101')).statusCode).toBe(400)
    expect((await as('cm', 'GET', '/items/i1/comments?cursor=nope')).statusCode).toBe(400)
  })

  it('loses an item’s comments, mentions and reactions with the item (D94)', async () => {
    await item('i1')
    const a = await comment('cm', 'i1', 'gone soon <@ed>')
    await withScope(appDb, { workspaceId: WS, principalId: 'ed' }, (trx) =>
      sql`SELECT set_reaction(${a.comment.id}, 'seen', true)`.execute(trx),
    )
    const read = itemReadSchema.parse((await as('own', 'GET', '/items/i1')).json())
    const res = await as('own', 'DELETE', `/items/i1?version=${String(read.version)}`)
    expect(res.statusCode, res.body).toBe(204)
    for (const table of ['comment', 'comment_mention', 'comment_reaction'] as const) {
      expect(await db.selectFrom(table).select('workspace_id').execute(), table).toEqual([])
    }
    expect((await as('cm', 'GET', '/items/i1/comments')).statusCode).toBe(404)
  })
})

describe('PATCH /comments/:commentId', () => {
  it('lets the author edit, and keeps, adds and drops mentions by the edit rule (D97)', async () => {
    await item('i1')
    const a = await comment('cm', 'i1', 'For <@ed>')
    const edit = async (body: string): Promise<CommentWriteResult> => {
      const res = await as('cm', 'PATCH', `/comments/${a.comment.id}`, { body })
      expect(res.statusCode, res.body).toBe(200)
      return commentWriteResultSchema.parse(res.json())
    }
    const e1 = await edit('For <@ed> and <@vw>')
    expect(e1.comment.seq).toBe(a.comment.seq)
    expect(e1.seq).toBeGreaterThan(a.seq)
    expect(e1.comment.editedAt).toBeDefined()
    expect(e1.comment.markdown).toBe('For <@ed> and <@vw>')
    expect(names(e1)).toEqual(['cm', 'ed', 'vw'])
    expect(await mentionRows(a.comment.id)).toEqual([
      { principal_id: 'ed', seq: a.seq },
      { principal_id: 'vw', seq: e1.seq },
    ])

    const e2 = await edit('Only <@vw>')
    expect(await mentionRows(a.comment.id)).toEqual([{ principal_id: 'vw', seq: e1.seq }])
    const row = await db
      .selectFrom('comment')
      .select(['changed_seq', 'body_text'])
      .where('id', '=', a.comment.id)
      .executeTakeFirstOrThrow()
    expect(row).toEqual({ changed_seq: e2.seq, body_text: 'Only <@vw>' })

    // An invalid mention writes nothing.
    const bad = await as('cm', 'PATCH', `/comments/${a.comment.id}`, { body: '<@nobody>' })
    expect(bad.statusCode).toBe(422)
    expect(bad.json()).toMatchObject({ error: 'invalid_mention' })
    expect(await mentionRows(a.comment.id)).toEqual([{ principal_id: 'vw', seq: e1.seq }])
  })

  it('is 403 for anyone else who can read it, 404 for who can’t, 409 on a tombstone', async () => {
    await item('i1')
    const a = await comment('cm', 'i1', 'mine')
    for (const who of ['own', 'ha', 'ed', 'vw', 'agent'] as const) {
      const res = await as(who, 'PATCH', `/comments/${a.comment.id}`, { body: 'theirs' })
      expect(res.statusCode, who).toBe(403)
    }
    expect((await as('out', 'PATCH', `/comments/${a.comment.id}`, { body: 'x' })).statusCode).toBe(
      404,
    )
    expect((await as('cm', 'PATCH', '/comments/missing', { body: 'x' })).statusCode).toBe(404)
    expect((await as('cm', 'PATCH', `/comments/${a.comment.id}`, { body: '' })).statusCode).toBe(
      400,
    )
    expect(
      (await as('cm', 'PATCH', `/comments/${a.comment.id}`, { body: 'x', clientMutationId: 'y' }))
        .statusCode,
    ).toBe(400)

    expect((await as('cm', 'DELETE', `/comments/${a.comment.id}`)).statusCode).toBe(204)
    const res = await as('cm', 'PATCH', `/comments/${a.comment.id}`, { body: 'back' })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'deleted' })
  })
})

describe('DELETE /comments/:commentId', () => {
  it('lets a hub admin delete anyone’s, leaving a tombstone with its reason (D94)', async () => {
    await item('i1')
    const a = await comment('cm', 'i1', 'rude <@ed>')
    await withScope(appDb, { workspaceId: WS, principalId: 'ed' }, (trx) =>
      sql`SELECT set_reaction(${a.comment.id}, 'agree', true)`.execute(trx),
    )
    for (const who of ['ed', 'vw', 'agent'] as const) {
      expect((await as(who, 'DELETE', `/comments/${a.comment.id}`)).statusCode, who).toBe(403)
    }
    expect((await as('out', 'DELETE', `/comments/${a.comment.id}`)).statusCode).toBe(404)

    const res = await as('ha', 'DELETE', `/comments/${a.comment.id}`, {
      cause: { note: 'Off topic' },
    })
    expect(res.statusCode, res.body).toBe(204)
    const row = await db
      .selectFrom('comment')
      .selectAll()
      .where('id', '=', a.comment.id)
      .executeTakeFirstOrThrow()
    expect(row).toMatchObject({
      body: null,
      body_text: null,
      deleted_by: 'ha',
      deleted_cause: { note: 'Off topic' },
    })
    expect(row.changed_seq).toBeGreaterThan(row.seq)
    expect(await mentionRows(a.comment.id)).toEqual([])
    expect(
      await db
        .selectFrom('comment_reaction')
        .select('kind')
        .where('comment_id', '=', a.comment.id)
        .execute(),
    ).toEqual([])

    const page = await list('cm', 'i1')
    expect(page.items).toEqual([
      expect.objectContaining({ id: a.comment.id, body: null, deletedBy: 'ha', reactions: [] }),
    ])
    expect(names(page)).toEqual(['cm', 'ha'])

    const again = await as('ha', 'DELETE', `/comments/${a.comment.id}`)
    expect(again.statusCode).toBe(409)
    expect(again.json()).toMatchObject({ error: 'deleted' })
  })

  it('lets an author, an agent included, delete its own', async () => {
    await item('i1')
    for (const who of ['cm', 'agent'] as const) {
      const a = await comment(who, 'i1', 'oops')
      expect((await as(who, 'DELETE', `/comments/${a.comment.id}`)).statusCode).toBe(204)
    }
    const page = await list('vw', 'i1')
    expect(page.items.map((c) => c.deletedBy)).toEqual(['cm', agentId()])
  })

  it('refuses a cause naming a revision the caller can’t read, and a bad body', async () => {
    await item('i1')
    await item('x1', 'x')
    const hidden = await db
      .selectFrom('revision')
      .select('seq')
      .where('item_id', '=', 'x1')
      .executeTakeFirstOrThrow()
    const a = await comment('cm', 'i1', 'keep')
    const res = await as('cm', 'DELETE', `/comments/${a.comment.id}`, {
      cause: { causedBy: hidden.seq },
    })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ error: 'invalid_cause' })
    expect((await as('cm', 'DELETE', `/comments/${a.comment.id}`, { why: 1 })).statusCode).toBe(400)
    expect((await list('cm', 'i1')).items[0]?.body).not.toBeNull()
  })
})

describe('GET /items/:itemId names its principals (D106)', () => {
  it('names the actor values and updatedBy, for a person and an agent, by ID and by key', async () => {
    const created = await as('own', 'POST', '/items', {
      id: 'i1',
      folderId: 'h',
      externalKey: 'gh/1',
      values: { title: 'i1', who: ['ed', 'rm'] },
    })
    expect(created.statusCode, created.body).toBe(201)
    expect((await as('own', 'DELETE', '/members/rm')).statusCode).toBe(204)
    for (const who of ['vw', 'agent'] as const) {
      for (const url of ['/items/i1', `/hubs/h/items/by-key/${encodeURIComponent('gh/1')}`]) {
        const res = await as(who, 'GET', url)
        expect(res.statusCode, `${who} ${url}`).toBe(200)
        const read = itemReadSchema.parse(res.json())
        expect(read.id).toBe('i1')
        expect(read.principals).toEqual([
          { id: 'ed', name: 'Editor', kind: 'user' },
          { id: 'own', name: 'Owner', kind: 'user' },
          { id: 'rm', name: 'Leaver', kind: 'user' },
        ])
      }
    }
  })
})

function agentId(): string {
  return agent.id
}
