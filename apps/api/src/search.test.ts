import { searchResultSchema, type AttributeTypeName, type SearchResult } from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'

// Search (D70, #210; D102, M6-07): `GET /hubs/:hubId/search`, under row-level security.

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
let owner: { cookie: string }
let outsider: { cookie: string }

const hub = (id: string, prefix: string) => ({
  workspace_id: 'w1',
  id,
  hub_id: id,
  parent_id: null,
  name: id.toUpperCase(),
  color: 'blue' as const,
  id_prefix: prefix,
})

const attribute = (id: string, hubId: string, type: AttributeTypeName, indexed = false) => ({
  workspace_id: 'w1',
  id,
  hub_id: hubId,
  name: id,
  type,
  config: {},
  indexed,
})

beforeEach(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await db.insertInto('workspace').values({ id: 'w1', name: 'Alpha' }).execute()
  await db
    .insertInto('principal')
    .values([
      { workspace_id: 'w1', id: 'own', kind: 'user', name: 'Own', workspace_role: 'owner' },
      { workspace_id: 'w1', id: 'mem', kind: 'user', name: 'Mem', workspace_role: 'member' },
    ])
    .execute()
  await db
    .insertInto('folder')
    .values([hub('h', 'H'), hub('h2', 'HB')])
    .execute()
  await db
    .insertInto('folder')
    .values({ ...hub('sub', 'H'), hub_id: 'h', parent_id: 'h', name: 'Sub' })
    .execute()
  await db
    .insertInto('attribute')
    .values([
      attribute('title', 'h', 'text', true),
      attribute('notes', 'h', 'text'),
      attribute('site', 'h', 'url'),
      attribute('body', 'h', 'rich_text'),
      attribute('t2', 'h2', 'text', true),
    ])
    .execute()
  const attach = (folderId: string, hubId: string, ids: string[]) =>
    ids.map((attributeId, position) => ({
      workspace_id: 'w1',
      hub_id: hubId,
      folder_id: folderId,
      attribute_id: attributeId,
      position,
      required: false,
    }))
  await db
    .insertInto('folder_attribute')
    .values([
      ...attach('h', 'h', ['title', 'notes', 'site', 'body']),
      ...attach('sub', 'h', ['title', 'notes']),
      ...attach('h2', 'h2', ['t2']),
    ])
    .execute()
  await db
    .updateTable('folder')
    .set({ title_attribute_id: 'title' })
    .where('id', '=', 'h')
    .execute()
  await db
    .insertInto('hub_grant')
    .values([
      {
        workspace_id: 'w1',
        hub_id: 'h',
        principal_id: 'own',
        principal_kind: 'user',
        hub_role: 'hub_admin',
      },
      {
        workspace_id: 'w1',
        hub_id: 'h2',
        principal_id: 'own',
        principal_kind: 'user',
        hub_role: 'hub_admin',
      },
      {
        workspace_id: 'w1',
        hub_id: 'h2',
        principal_id: 'mem',
        principal_kind: 'user',
        hub_role: 'viewer',
      },
    ])
    .execute()
  owner = await sessionCookie(db, 'own')
  outsider = await sessionCookie(db, 'mem')
  app = buildApp({ db: appDb })
})

afterEach(async () => {
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

async function create(id: string, folderId: string, values: Record<string, unknown>) {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/workspaces/w1/items',
    headers: owner,
    payload: { id, folderId, values },
  })
  expect(res.statusCode, res.body).toBe(201)
}

/** Fixes `updated_at` so the ranking is known: a larger `minute` is more recent. */
async function updatedAt(id: string, minute: number, micros = '123456') {
  const at = `2026-11-01T12:${String(minute).padStart(2, '0')}:00.${micros}Z`
  await sql`UPDATE item SET updated_at = ${at}::timestamptz WHERE id = ${id}`.execute(db)
}

const search = (query: string, headers: Record<string, string> = owner, hubId = 'h') =>
  app.inject({ method: 'GET', url: `/v1/workspaces/w1/hubs/${hubId}/search?${query}`, headers })

async function found(
  query: string,
  headers: Record<string, string> = owner,
  hubId = 'h',
): Promise<SearchResult> {
  const res = await search(query, headers, hubId)
  expect(res.statusCode, res.body).toBe(200)
  return searchResultSchema.parse(res.json())
}

const ids = (result: SearchResult) => result.items.map((i) => i.id)

describe('search (D70)', () => {
  beforeEach(async () => {
    await create('a', 'h', { title: 'Fix the Parcel scanner' })
    await create('b', 'sub', { title: 'Unrelated', notes: 'the parcel label printer' })
    await create('c', 'sub', { title: 'PARCEL tracking page' })
    await create('d', 'h', { title: 'Other', site: 'https://example.com/parcel' })
    await create('e', 'h', { title: 'Nothing here' })
    await create('x', 'h2', { t2: 'parcel in another hub' })
    await db
      .updateTable('item')
      .set({
        values: {
          title: 'Rich',
          body: {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'parcel' }] }],
          },
        },
      })
      .where('id', '=', 'e')
      .execute()
    await updatedAt('a', 1)
    await updatedAt('b', 9)
    await updatedAt('c', 5)
  })

  it('ranks title matches first, then the newest, across folders, ignoring case', async () => {
    const result = await found('q=parcel')
    // c and a match on the title (c is newer); e (created last, so newest) in rich text, b in
    // notes. The url and the other hub's item are not searched.
    expect(ids(result)).toEqual(['c', 'a', 'e', 'b'])
    expect(result.nextCursor).toBeNull()
    expect(result.items[0]).toMatchObject({ id: 'c', folderId: 'sub', hubId: 'h' })
    const seq = await db
      .selectFrom('workspace')
      .select('next_revision_seq')
      .executeTakeFirstOrThrow()
    expect(result.seq).toBe(seq.next_revision_seq - 1)
  })

  it('trims q, and matches a text attribute that is not indexed or attached', async () => {
    expect(ids(await found('q=%20%20LABEL%20'))).toEqual(['b'])
    await db.deleteFrom('folder_attribute').where('attribute_id', '=', 'notes').execute()
    expect(ids(await found('q=label'))).toEqual(['b'])
  })

  it('takes %, _ and backslash as plain characters', async () => {
    await create('p', 'h', { title: '100% done' })
    await create('u', 'h', { title: 'snake_case name' })
    // What `_` and `\` would match as LIKE wildcards or escapes.
    await create('w', 'h', { title: 'snakeXcase name' })
    await create('s', 'h', { title: 'path a\\b here' })
    expect(ids(await found(`q=${encodeURIComponent('0%')}`))).toEqual(['p'])
    expect(ids(await found(`q=${encodeURIComponent('%%')}`))).toEqual([])
    expect(ids(await found('q=e_c'))).toEqual(['u'])
    expect(ids(await found('q=e__c'))).toEqual([])
    expect(ids(await found(`q=${encodeURIComponent('\\')}x`))).toEqual([])
    expect(ids(await found(`q=${encodeURIComponent('a\\b')}`))).toEqual(['s'])
  })

  it('pages with a cursor in the same ranking, ties ending on item ID', async () => {
    // b2 and b3 share a timestamp a microsecond-blind cursor would also give b.
    await updatedAt('b', 5)
    await create('b2', 'h', { notes: 'parcel again' })
    await create('b3', 'sub', { notes: 'parcel once more' })
    await updatedAt('b2', 5, '123789')
    await updatedAt('b3', 5, '123789')
    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const result: SearchResult = await found(
        `q=parcel&limit=1${cursor ? `&cursor=${cursor}` : ''}`,
      )
      seen.push(...ids(result))
      cursor = result.nextCursor
      pages++
    } while (cursor && pages < 10)
    // Microsecond timestamps survive the cursor; b3 and b2 tie and order by ID. e matches in
    // rich text.
    expect(seen).toEqual(['c', 'a', 'e', 'b3', 'b2', 'b'])
    expect(pages).toBe(6)
  })

  it('answers an empty page for a hub with no text attributes', async () => {
    await db.insertInto('folder').values(hub('h3', 'HC')).execute()
    await db
      .insertInto('hub_grant')
      .values({
        workspace_id: 'w1',
        hub_id: 'h3',
        principal_id: 'own',
        principal_kind: 'user',
        hub_role: 'viewer',
      })
      .execute()
    expect(await found('q=parcel', owner, 'h3')).toMatchObject({ items: [], nextCursor: null })
  })

  it('refuses a q, limit or cursor out of bounds with 400', async () => {
    for (const query of [
      '',
      'q=%20a%20',
      `q=${'a'.repeat(201)}`,
      'q=ab&limit=0',
      'q=ab&limit=51',
      'q=ab&limit=many',
      'q=ab&cursor=not-a-cursor',
      `q=ab&cursor=${Buffer.from(JSON.stringify([2, 'x', 'a'])).toString('base64url')}`,
      'q=ab&other=1',
      // Dates that don't exist: Postgres can't cast them.
      `q=ab&cursor=${Buffer.from(JSON.stringify([0, '2026-13-45T00:00:00.000000Z', 'a'])).toString('base64url')}`,
      `q=ab&cursor=${Buffer.from(JSON.stringify([0, '2026-02-30T00:00:00.000000Z', 'a'])).toString('base64url')}`,
      `q=a${encodeURIComponent('\u0000')}b`,
    ]) {
      const res = await search(query)
      expect(res.statusCode, query).toBe(400)
      expect(res.json(), query).toMatchObject({ error: 'invalid_request' })
    }
    expect((await found(`q=${'a'.repeat(200)}&limit=50`)).items).toEqual([])
  })

  it('answers 404 alike for a missing hub and one the caller cannot read', async () => {
    const hidden = await search('q=parcel', outsider)
    const missing = await search('q=parcel', owner, 'nope')
    const folder = await search('q=parcel', owner, 'sub')
    expect(hidden.statusCode).toBe(404)
    expect(missing.statusCode).toBe(404)
    expect(hidden.json()).toEqual(missing.json())
    // A subfolder is not a hub.
    expect(folder.statusCode).toBe(404)
    expect(ids(await found('q=parcel', outsider, 'h2'))).toEqual(['x'])
    const anonymous = await app.inject({
      method: 'GET',
      url: '/v1/workspaces/w1/hubs/h/search?q=parcel',
    })
    expect(anonymous.statusCode).toBe(401)
  })

  it('lets an agent key search its own hub only', async () => {
    const key = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/w1/hubs/h2/agent-keys',
      headers: owner,
      payload: { name: 'Bot', hubRole: 'viewer' },
    })
    expect(key.statusCode, key.body).toBe(201)
    const headers = { authorization: `Bearer ${key.json<{ secret: string }>().secret}` }
    expect(ids(await found('q=parcel', headers, 'h2'))).toEqual(['x'])
    expect((await search('q=parcel', headers, 'h')).statusCode).toBe(404)
  })

  const text = (t: string, bold = false) =>
    bold ? { type: 'text', text: t, marks: [{ type: 'bold' }] } : { type: 'text', text: t }
  const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content })

  async function comment(itemId: string, body: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/w1/items/${itemId}/comments`,
      headers: owner,
      payload: { body },
    })
    expect(res.statusCode, res.body).toBe(201)
    return res.json<{ comment: { id: string } }>().comment.id
  }

  it('matches a phrase across marks in rich text, its text nodes joined in order (D102)', async () => {
    await create('r', 'h', {
      title: 'Rich one',
      body: {
        type: 'doc',
        content: [
          paragraph(text('the courier '), text('drop', true), text(' point moved')),
          {
            type: 'bulletList',
            content: [{ type: 'listItem', content: [paragraph(text('second'), text('ary hub'))] }],
          },
          paragraph(text('end')),
          paragraph(text('start')),
        ],
      },
    })
    expect(ids(await found('q=COURIER%20DROP%20point'))).toEqual(['r'])
    expect(ids(await found('q=secondary%20hub'))).toEqual(['r'])
    // Accepted (Q10): the join can't see block boundaries.
    expect(ids(await found('q=endstart'))).toEqual(['r'])
    // Mark names and node types are not text.
    expect(ids(await found('q=bold'))).toEqual([])
    expect(ids(await found('q=bulletList'))).toEqual([])
  })

  it('matches an item by a live comment, below title matches (D102)', async () => {
    await create('k', 'h', { title: 'Quiet' })
    await comment('k', 'The PARCEL came back damaged.')
    // k is the newest of all, yet a comment match is not a title match.
    await updatedAt('k', 30)
    await updatedAt('e', 2)
    expect(ids(await found('q=parcel'))).toEqual(['c', 'a', 'k', 'b', 'e'])
    expect(ids(await found('q=came%20back'))).toEqual(['k'])
    // Pages through comment matches with the same cursor.
    const first = await found('q=parcel&limit=3')
    expect(ids(first)).toEqual(['c', 'a', 'k'])
    expect(ids(await found(`q=parcel&limit=3&cursor=${first.nextCursor ?? ''}`))).toEqual([
      'b',
      'e',
    ])
  })

  it('does not match a deleted comment, nor a comment in another hub (D102)', async () => {
    await create('k', 'h', { title: 'Quiet' })
    const id = await comment('k', 'a walrus on the loading dock')
    await comment('x', 'a narwhal on the loading dock')
    expect(ids(await found('q=walrus'))).toEqual(['k'])
    expect(ids(await found('q=narwhal'))).toEqual([])
    expect(ids(await found('q=narwhal', owner, 'h2'))).toEqual(['x'])
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/w1/comments/${id}`,
      headers: owner,
    })
    expect(res.statusCode, res.body).toBe(204)
    expect(ids(await found('q=walrus'))).toEqual([])
  })

  it('answers 404 for a hidden hub whose comments match (D102)', async () => {
    await create('k', 'h', { title: 'Quiet' })
    await comment('k', 'a walrus on the loading dock')
    const hidden = await search('q=walrus', outsider)
    expect(hidden.statusCode).toBe(404)
    expect(hidden.json()).toEqual((await search('q=walrus', owner, 'nope')).json())
  })

  it('matches comments and rich text in a hub with no text attributes', async () => {
    await db.deleteFrom('folder_attribute').where('hub_id', '=', 'h').execute()
    await db.updateTable('folder').set({ title_attribute_id: null }).where('id', '=', 'h').execute()
    await db.deleteFrom('attribute').where('id', 'in', ['title', 'notes']).execute()
    await comment('a', 'a walrus on the loading dock')
    expect(ids(await found('q=walrus'))).toEqual(['a'])
    expect(ids(await found('q=parcel'))).toEqual(['e'])
  })

  it('answers 503 timeout past its statement timeout', async () => {
    // Enough rows, each with two long texts, that the scan can't finish within a millisecond.
    await sql`
      INSERT INTO item (workspace_id, id, hub_id, folder_id, seq_id, values, updated_by)
      SELECT 'w1', 'g' || n, 'h', 'h', 100 + n,
        jsonb_build_object('title', 'Item ' || n, 'notes', repeat('courier depot ', 80)), 'own'
      FROM generate_series(1, 5000) n
    `.execute(db)
    const slow = buildApp({ db: appDb, searchTimeoutMs: 1 })
    try {
      const res = await slow.inject({
        method: 'GET',
        url: '/v1/workspaces/w1/hubs/h/search?q=no%20such%20words',
        headers: owner,
      })
      expect(res.statusCode, res.body).toBe(503)
      expect(res.json()).toMatchObject({ error: 'timeout' })
    } finally {
      await slow.close()
    }
    // The default timeout answers the same search.
    expect((await found('q=no%20such%20words')).items).toEqual([])
  }, 30_000)
})
