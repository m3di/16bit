import {
  commentWriteResultSchema,
  mentionsPageSchema,
  type CommentWriteResult,
  type MentionsPage,
} from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'

// Reactions and mentions (M6-04, D97, D98) against a real Postgres, under row-level security.
//
// Workspace w1, hubs h and x. On h: own (owner, hub admin), ed editor, cm commenter, vw viewer,
// and a commenter agent key ("Bot"). On x: own and out (editor); ed holds a grant on x until a
// test revokes it.

const WS = 'w1'

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let ownerUrl: string
let app: FastifyInstance
const cookies = new Map<string, { cookie: string }>()
let agent: { id: string; headers: { authorization: string } }

const people = ['own', 'ed', 'cm', 'vw', 'out'] as const
type Who = (typeof people)[number] | 'agent'

const headers = (who: Who) => (who === 'agent' ? agent.headers : cookies.get(who))

async function as(
  who: Who,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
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
  await db
    .insertInto('principal')
    .values(
      people.map((id) => ({
        workspace_id: WS,
        id,
        kind: 'user' as const,
        name: id.toUpperCase(),
        workspace_role: id === 'own' ? ('owner' as const) : ('member' as const),
      })),
    )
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
      { workspace_id: WS, id: 'xt', hub_id: 'x', name: 'Title', type: 'text', config: {} },
    ])
    .execute()
  await db
    .insertInto('folder_attribute')
    .values([
      { workspace_id: WS, hub_id: 'h', folder_id: 'h', attribute_id: 'title', position: 0 },
      { workspace_id: WS, hub_id: 'x', folder_id: 'x', attribute_id: 'xt', position: 0 },
    ])
    .execute()
  const grant = (
    hubId: string,
    principalId: string,
    hubRole: 'hub_admin' | 'editor' | 'commenter' | 'viewer',
  ) => ({
    workspace_id: WS,
    hub_id: hubId,
    principal_id: principalId,
    hub_role: hubRole,
  })
  await db
    .insertInto('hub_grant')
    .values([
      grant('h', 'own', 'hub_admin'),
      grant('x', 'own', 'hub_admin'),
      grant('h', 'ed', 'editor'),
      grant('h', 'cm', 'commenter'),
      grant('h', 'vw', 'viewer'),
      grant('x', 'out', 'editor'),
      grant('x', 'ed', 'editor'),
    ])
    .execute()
  for (const p of people) cookies.set(p, await sessionCookie(db, p))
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

async function item(id: string, hubId = 'h') {
  const res = await as('own', 'POST', '/items', {
    id,
    folderId: hubId,
    values: { [hubId === 'h' ? 'title' : 'xt']: id },
  })
  expect(res.statusCode, res.body).toBe(201)
}

async function comment(who: Who, itemId: string, body: string) {
  const res = await as(who, 'POST', `/items/${itemId}/comments`, { body })
  expect(res.statusCode, res.body).toBe(201)
  return commentWriteResultSchema.parse(res.json())
}

async function react(
  who: Who,
  commentId: string,
  kind: string,
  on = true,
): Promise<CommentWriteResult> {
  const res = await as(who, on ? 'PUT' : 'DELETE', `/comments/${commentId}/reactions/${kind}`)
  expect(res.statusCode, res.body).toBe(200)
  return commentWriteResultSchema.parse(res.json())
}

async function mentions(who: Who, after: number, limit?: number): Promise<MentionsPage> {
  const query = `?after=${String(after)}${limit === undefined ? '' : `&limit=${String(limit)}`}`
  const res = await as(who, 'GET', `/mentions${query}`)
  expect(res.statusCode, res.body).toBe(200)
  return mentionsPageSchema.parse(res.json())
}

const counter = async () =>
  Number(
    (
      await sql<{
        n: string
      }>`SELECT next_revision_seq - 1 AS n FROM workspace WHERE id = ${WS}`.execute(db)
    ).rows[0]?.n,
  )

const changedSeq = async (commentId: string) =>
  (
    await db
      .selectFrom('comment')
      .select('changed_seq')
      .where('id', '=', commentId)
      .executeTakeFirstOrThrow()
  ).changed_seq

describe('PUT and DELETE /comments/:commentId/reactions/:kind', () => {
  it('lets two principals react to the same comment, and names them', async () => {
    await item('i1')
    const c = await comment('cm', 'i1', 'Ready for review')
    const r1 = await react('ed', c.comment.id, 'agree')
    expect(r1.seq).toBeGreaterThan(c.seq)
    expect(await changedSeq(c.comment.id)).toBe(r1.seq)
    const r2 = await react('agent', c.comment.id, 'agree')
    expect(r2.seq).toBe(r1.seq + 1)
    const r3 = await react('cm', c.comment.id, 'seen')
    expect(r3.comment.reactions).toEqual([
      { kind: 'agree', by: ['ed', agent.id] },
      { kind: 'seen', by: ['cm'] },
    ])
    expect(r3.comment.seq).toBe(c.comment.seq)
    expect(r3.principals.map((p) => p.id).sort()).toEqual(['cm', 'ed', agent.id].sort())
    expect(r3.principals.find((p) => p.id === agent.id)).toEqual({
      id: agent.id,
      name: 'Bot',
      kind: 'agent',
    })

    const off = await react('ed', c.comment.id, 'agree', false)
    expect(off.seq).toBe(r3.seq + 1)
    expect(off.comment.reactions).toEqual([
      { kind: 'agree', by: [agent.id] },
      { kind: 'seen', by: ['cm'] },
    ])
  })

  it('treats a repeat as a no-op that takes no seq and sends no NOTIFY', async () => {
    await item('i1')
    const c = await comment('cm', 'i1', 'Twice')
    const listener = new pg.Client({ connectionString: ownerUrl })
    await listener.connect()
    const heard: string[] = []
    listener.on('notification', (n) => heard.push(n.payload ?? ''))
    await listener.query('LISTEN revision')
    try {
      const first = await react('ed', c.comment.id, 'seen')
      const again = await react('ed', c.comment.id, 'seen')
      expect(again.seq).toBe(first.seq)
      expect(await counter()).toBe(first.seq)
      expect(again.comment.reactions).toEqual([{ kind: 'seen', by: ['ed'] }])

      const removed = await react('ed', c.comment.id, 'seen', false)
      const removedAgain = await react('ed', c.comment.id, 'seen', false)
      expect(removedAgain.seq).toBe(removed.seq)
      expect(await changedSeq(c.comment.id)).toBe(removed.seq)
      // Removing a reaction never made is a no-op too.
      const never = await react('ed', c.comment.id, 'agree', false)
      expect(never.seq).toBe(removed.seq)
      expect(never.comment.reactions).toEqual([])

      for (let i = 0; heard.length < 2 && i < 200; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(heard).toEqual([`${WS}:${String(first.seq)}`, `${WS}:${String(removed.seq)}`])
    } finally {
      await listener.end()
    }
  })

  it('is 403 for a viewer, 404 for a hidden or missing comment, 400 for an unknown kind', async () => {
    await item('i1')
    const c = await comment('cm', 'i1', 'Hi')
    const before = await counter()
    for (const method of ['PUT', 'DELETE'] as const) {
      const vw = await as('vw', method, `/comments/${c.comment.id}/reactions/agree`)
      expect(vw.statusCode).toBe(403)
      expect(vw.json()).toMatchObject({ error: 'forbidden' })
      const out = await as('out', method, `/comments/${c.comment.id}/reactions/agree`)
      expect(out.statusCode).toBe(404)
      expect(out.json()).toMatchObject({ error: 'not_found' })
      expect((await as('cm', method, '/comments/missing/reactions/agree')).statusCode).toBe(404)
      const bad = await as('cm', method, `/comments/${c.comment.id}/reactions/love`)
      expect(bad.statusCode).toBe(400)
      expect(bad.json()).toMatchObject({ error: 'invalid_request' })
    }
    expect(await db.selectFrom('comment_reaction').select('kind').execute()).toEqual([])
    expect(await counter()).toBe(before)
  })

  it('refuses a reaction on a tombstone with 409 deleted', async () => {
    await item('i1')
    const c = await comment('cm', 'i1', 'Soon gone')
    await react('ed', c.comment.id, 'agree')
    expect((await as('cm', 'DELETE', `/comments/${c.comment.id}`)).statusCode).toBe(204)
    const before = await counter()
    for (const method of ['PUT', 'DELETE'] as const) {
      const res = await as('ed', method, `/comments/${c.comment.id}/reactions/agree`)
      expect(res.statusCode).toBe(409)
      expect(res.json()).toMatchObject({ error: 'deleted' })
    }
    expect(await db.selectFrom('comment_reaction').select('kind').execute()).toEqual([])
    expect(await counter()).toBe(before)
  })
})

describe('GET /mentions', () => {
  it('lists a mention after its after, and not from at or past it', async () => {
    await item('i1')
    const start = await counter()
    const c = await comment('cm', 'i1', 'Over to <@ed>')
    await comment('cm', 'i1', 'Not for ed')

    const page = await mentions('ed', start)
    expect(page.mentions).toEqual([{ seq: c.seq, comment: c.comment }])
    expect(page.mentions[0]?.comment.itemId).toBe('i1')
    expect(page.seq).toBe(await counter())
    expect(page.more).toBe(false)
    expect(page.principals.map((p) => p.id).sort()).toEqual(['cm', 'ed'])

    expect((await mentions('ed', c.seq)).mentions).toEqual([])
    expect((await mentions('ed', page.seq)).mentions).toEqual([])
    // The author and others aren't mentioned.
    expect((await mentions('cm', start)).mentions).toEqual([])
  })

  it('lists only the caller’s own mentions, an agent’s included', async () => {
    await item('i1')
    const c = await comment('cm', 'i1', `For <@${agent.id}>, cc <@vw>`)
    const forAgent = await mentions('agent', 0)
    expect(forAgent.mentions.map((m) => m.comment.id)).toEqual([c.comment.id])
    expect(forAgent.principals.find((p) => p.id === agent.id)?.kind).toBe('agent')
    expect((await mentions('vw', 0)).mentions.map((m) => m.comment.id)).toEqual([c.comment.id])
    expect((await mentions('ed', 0)).mentions).toEqual([])
  })

  it('pages oldest first, with a high-water seq and more', async () => {
    await item('i1')
    const made: CommentWriteResult[] = []
    for (const n of [1, 2, 3]) made.push(await comment('cm', 'i1', `${String(n)} <@ed>`))
    const first = await mentions('ed', 0, 2)
    expect(first.mentions.map((m) => m.seq)).toEqual([made[0]?.seq, made[1]?.seq])
    expect(first.more).toBe(true)
    expect(first.seq).toBe(made[1]?.seq)
    const second = await mentions('ed', first.seq, 2)
    expect(second.mentions.map((m) => m.seq)).toEqual([made[2]?.seq])
    expect(second.more).toBe(false)
    expect(second.seq).toBe(await counter())
  })

  it('does not list a mention in a hub the caller can’t read', async () => {
    await item('x1', 'x')
    await item('i1')
    const hidden = await comment('out', 'x1', 'Ping <@cm>')
    const seen = await comment('ed', 'i1', 'Ping <@cm>')
    const page = await mentions('cm', 0)
    expect(page.mentions.map((m) => m.comment.id)).toEqual([seen.comment.id])
    expect(page.principals.map((p) => p.id)).not.toContain('out')
    // The high-water mark still moves past the hidden one.
    expect(page.seq).toBeGreaterThanOrEqual(hidden.seq)

    // A grant revoked: the hub's mentions go with it.
    const x = await comment('out', 'x1', 'And <@ed>')
    expect((await mentions('ed', 0)).mentions.map((m) => m.comment.id)).toEqual([x.comment.id])
    await db
      .deleteFrom('hub_grant')
      .where('hub_id', '=', 'x')
      .where('principal_id', '=', 'ed')
      .execute()
    expect((await mentions('ed', 0)).mentions).toEqual([])
  })

  it('drops a mention an edit removes, and one cleared with its deleted comment', async () => {
    await item('i1')
    const a = await comment('cm', 'i1', 'For <@ed> and <@vw>')
    const b = await comment('cm', 'i1', 'Also <@ed>')
    const edit = await as('cm', 'PATCH', `/comments/${a.comment.id}`, { body: 'For <@vw>' })
    expect(edit.statusCode, edit.body).toBe(200)
    expect((await mentions('ed', 0)).mentions.map((m) => m.comment.id)).toEqual([b.comment.id])
    expect((await mentions('vw', 0)).mentions.map((m) => m.seq)).toEqual([a.seq])

    expect((await as('cm', 'DELETE', `/comments/${b.comment.id}`)).statusCode).toBe(204)
    expect((await mentions('ed', 0)).mentions).toEqual([])
  })

  it('lists a mention an edit adds after the reader’s after, and not the unchanged ones', async () => {
    await item('i1')
    const a = await comment('cm', 'i1', 'For <@ed>')
    const read = await mentions('ed', 0)
    expect(read.mentions.map((m) => m.seq)).toEqual([a.seq])
    const readVw = await mentions('vw', 0)
    expect(readVw.mentions).toEqual([])

    const res = await as('cm', 'PATCH', `/comments/${a.comment.id}`, {
      body: 'For <@ed> and <@vw>',
    })
    expect(res.statusCode, res.body).toBe(200)
    const edit = commentWriteResultSchema.parse(res.json())

    // ed already had it: the edit doesn't bring it back.
    expect((await mentions('ed', read.seq)).mentions).toEqual([])
    // vw's is new, at the edit's seq, past what vw had read.
    const vw = await mentions('vw', readVw.seq)
    expect(vw.mentions.map((m) => [m.seq, m.comment.id])).toEqual([[edit.seq, a.comment.id]])
    expect(vw.mentions[0]?.comment.markdown).toBe('For <@ed> and <@vw>')
  })

  it('refuses a bad after or limit with 400', async () => {
    for (const query of ['', '?after=-1', '?after=x', '?after=0&limit=0', '?after=0&limit=201']) {
      const res = await as('ed', 'GET', `/mentions${query}`)
      expect(res.statusCode, query).toBe(400)
    }
    const ahead = await mentions('ed', 1_000_000)
    expect(ahead).toMatchObject({ mentions: [], more: false, seq: await counter() })
  })
})
