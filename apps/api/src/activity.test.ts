import { activityPageSchema, type ActivityPage } from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'

// The activity stream (M6-06, D99) against a real Postgres, under row-level security.
//
// Workspace w1, hub h (title attribute) and hub x. own is hub admin of both, vw a viewer of h,
// out an editor of x only.

const WS = 'w1'

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
const cookies = new Map<string, { cookie: string }>()

type Who = 'own' | 'vw' | 'out'

const as = (who: Who, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object) =>
  app.inject({
    method,
    url: `/v1/workspaces/${WS}${url}`,
    headers: cookies.get(who),
    ...(body && { payload: body }),
  })

beforeAll(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await db.insertInto('workspace').values({ id: WS, name: 'Alpha' }).execute()
  await db
    .insertInto('principal')
    .values(
      (
        [
          ['own', 'Owner', 'owner'],
          ['vw', 'Viewer', 'member'],
          ['out', 'Outsider', 'member'],
        ] as const
      ).map(([id, name, role]) => ({
        workspace_id: WS,
        id,
        kind: 'user' as const,
        name,
        workspace_role: role,
      })),
    )
    .execute()
  await db
    .insertInto('folder')
    .values(
      ['h', 'x'].map((id) => ({
        workspace_id: WS,
        id,
        hub_id: id,
        parent_id: null,
        name: id.toUpperCase(),
        color: 'blue' as const,
        id_prefix: id.toUpperCase(),
      })),
    )
    .execute()
  await db
    .insertInto('attribute')
    .values({ workspace_id: WS, id: 'title', hub_id: 'h', name: 'Title', type: 'text', config: {} })
    .execute()
  await db
    .insertInto('folder_attribute')
    .values({ workspace_id: WS, hub_id: 'h', folder_id: 'h', attribute_id: 'title', position: 0 })
    .execute()
  await db
    .insertInto('hub_grant')
    .values(
      (
        [
          ['h', 'own', 'hub_admin'],
          ['x', 'own', 'hub_admin'],
          ['h', 'vw', 'viewer'],
          ['x', 'out', 'editor'],
        ] as const
      ).map(([hub_id, principal_id, hub_role]) => ({
        workspace_id: WS,
        hub_id,
        principal_id,
        hub_role,
      })),
    )
    .execute()
  for (const p of ['own', 'vw', 'out'] as const) cookies.set(p, await sessionCookie(db, p))
  app = buildApp({ db: appDb })
}, 180_000)

afterAll(async () => {
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

async function newItem(title: string): Promise<{ id: string; version: number }> {
  const res = await as('own', 'POST', '/items', { folderId: 'h', values: { title } })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

async function patch(item: { id: string; version: number }, title: string, note?: string) {
  const res = await as('own', 'PATCH', `/items/${item.id}`, {
    version: item.version,
    values: { title },
    ...(note && { cause: { note } }),
  })
  expect(res.statusCode, res.body).toBe(200)
  item.version = res.json<{ version: number }>().version
}

async function comment(itemId: string, body: string): Promise<string> {
  const res = await as('own', 'POST', `/items/${itemId}/comments`, { body })
  expect(res.statusCode, res.body).toBe(201)
  return res.json<{ comment: { id: string } }>().comment.id
}

async function activity(who: Who, itemId: string, query = ''): Promise<ActivityPage> {
  const res = await as(who, 'GET', `/items/${itemId}/activity${query}`)
  expect(res.statusCode, res.body).toBe(200)
  return activityPageSchema.parse(res.json())
}

/** Each entry as `r<version>` or `c:<markdown or deleted>`, in the order given. */
const shape = (page: ActivityPage) =>
  page.items.map((e) =>
    e.kind === 'revision' ? `r${String(e.version)}` : `c:${e.comment.markdown ?? 'deleted'}`,
  )

/** Every page from `query`, following `nextCursor`. */
async function allPages(itemId: string, query: string): Promise<ActivityPage['items']> {
  const out: ActivityPage['items'] = []
  let cursor: string | null = null
  for (let i = 0; i < 50; i++) {
    const sep = query === '' ? '?' : '&'
    const page = await activity(
      'own',
      itemId,
      cursor === null ? query : `${query}${sep}cursor=${cursor}`,
    )
    out.push(...page.items)
    cursor = page.nextCursor
    if (cursor === null) return out
  }
  throw new Error('too many pages')
}

describe('GET /items/:itemId/activity (D99)', () => {
  let item: { id: string; version: number }

  beforeAll(async () => {
    // r1, c:one, r2 (with a cause), c:two, c:three, r3
    item = await newItem('T')
    await comment(item.id, 'one')
    await patch(item, 'T2', 'Renamed')
    await comment(item.id, 'two')
    await comment(item.id, 'three')
    await patch(item, 'T3')
  })

  it('merges revisions and comments newest first, in seq order, naming their principals', async () => {
    const page = await activity('own', item.id)
    expect(shape(page)).toEqual(['r3', 'c:three', 'c:two', 'r2', 'c:one', 'r1'])
    const seqs = page.items.map((e) => (e.kind === 'revision' ? e.seq : e.comment.seq))
    expect(seqs).toEqual([...seqs].sort((x, y) => y - x))
    const r2 = page.items[3]
    expect(r2?.kind === 'revision' && r2.cause).toMatchObject({ note: 'Renamed' })
    expect(page.nextCursor).toBeNull()
    expect(page.seq).toBeGreaterThanOrEqual(seqs[0] ?? 0)
    expect(page.principals).toEqual([{ id: 'own', name: 'Owner', kind: 'user' }])
  })

  it('narrows to one kind with include', async () => {
    expect(shape(await activity('own', item.id, '?include=revisions'))).toEqual(['r3', 'r2', 'r1'])
    expect(shape(await activity('own', item.id, '?include=comments'))).toEqual([
      'c:three',
      'c:two',
      'c:one',
    ])
    expect(shape(await activity('own', item.id, '?include=comments,revisions'))).toHaveLength(6)
  })

  it.each([1, 2, 3, 4, 5])('pages at limit %i without gaps or repeats', async (limit) => {
    const full = shape(await activity('own', item.id))
    const paged = await allPages(item.id, `?limit=${String(limit)}`)
    expect(shape({ items: paged } as ActivityPage)).toEqual(full)
  })

  it('pages one kind alone', async () => {
    const revs = await allPages(item.id, '?limit=1&include=revisions')
    expect(shape({ items: revs } as ActivityPage)).toEqual(['r3', 'r2', 'r1'])
    const comments = await allPages(item.id, '?limit=2&include=comments')
    expect(shape({ items: comments } as ActivityPage)).toEqual(['c:three', 'c:two', 'c:one'])
  })

  it('keeps a deleted comment in its place', async () => {
    const other = await newItem('D')
    const id = await comment(other.id, 'gone soon')
    await patch(other, 'D2')
    expect((await as('own', 'DELETE', `/comments/${id}`)).statusCode).toBe(204)
    const page = await activity('own', other.id)
    expect(shape(page)).toEqual(['r2', 'c:deleted', 'r1'])
    const tomb = page.items[1]
    expect(tomb?.kind === 'comment' && tomb.comment.deletedBy).toBe('own')
  })

  it('is read by every hub role, a viewer included', async () => {
    expect(shape(await activity('vw', item.id))).toHaveLength(6)
  })

  it('is 404 exactly where the item read is', async () => {
    for (const url of [`/items/${item.id}`, `/items/${item.id}/activity`]) {
      expect((await as('out', 'GET', url)).statusCode).toBe(404)
    }
    expect((await as('own', 'GET', '/items/nope/activity')).statusCode).toBe(404)
    const doomed = await newItem('Gone')
    await comment(doomed.id, 'bye')
    const del = await as('own', 'DELETE', `/items/${doomed.id}?version=${String(doomed.version)}`)
    expect(del.statusCode, del.body).toBe(204)
    expect((await as('own', 'GET', `/items/${doomed.id}/activity`)).statusCode).toBe(404)
  })

  it.each([
    ['limit=0'],
    ['limit=101'],
    ['include=everything'],
    ['include='],
    ['include=comments,comments'],
    ['cursor=not-a-cursor'],
    [`cursor=${Buffer.from('[1]').toString('base64url')}`],
    ['other=1'],
  ])('refuses %s with 400', async (query) => {
    const res = await as('own', 'GET', `/items/${item.id}/activity?${query}`)
    expect(res.statusCode, res.body).toBe(400)
  })
})
