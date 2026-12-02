import { neighboursSchema, type AttributeTypeName, type Neighbours } from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'
import { edgesStatement, ringStatement } from './neighbours.ts'

// Neighbours (D67, #206): `GET /items/:itemId/neighbours` over `link`, under row-level security.
//
// Hub `h` (own: hub admin, mem: editor) and hub `x` (own only, so hidden from mem). The graph:
//
//   a -dep-> b, a -dep-> c, a -rel-> d, a -hx-> x1     (hx: h into x, cross-hub)
//   b -dep-> e, e -dep-> f, c -dep-> a, g -rel-> a
//   x1 -xr-> a, x2 -xr-> b                             (xr: x into h, cross-hub)
//
// So for mem, x1 is both an `out` and an `in` neighbour of a (counted once), x2 is two links
// away, and f is three.

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
let owner: { cookie: string }
let member: { cookie: string }

const hub = (id: string, prefix: string) => ({
  workspace_id: 'w1',
  id,
  hub_id: id,
  parent_id: null,
  name: id.toUpperCase(),
  color: 'blue' as const,
  id_prefix: prefix,
})

const attribute = (
  id: string,
  hubId: string,
  type: AttributeTypeName,
  config: Record<string, unknown> = {},
) => ({ workspace_id: 'w1', id, hub_id: hubId, name: id, type, config, indexed: false })

const relation = (id: string, hubId: string, targetHubId: string) =>
  attribute(id, hubId, 'relation', {
    targetHubId,
    crossHub: targetHubId !== hubId,
    multiple: true,
  })

const grant = (hubId: string, principalId: string, role: 'hub_admin' | 'editor') => ({
  workspace_id: 'w1',
  hub_id: hubId,
  principal_id: principalId,
  principal_kind: 'user' as const,
  hub_role: role,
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
    .values([hub('h', 'H'), hub('x', 'X')])
    .execute()
  await db
    .insertInto('attribute')
    .values([
      attribute('title', 'h', 'text'),
      relation('dep', 'h', 'h'),
      relation('rel', 'h', 'h'),
      relation('hx', 'h', 'x'),
      attribute('xt', 'x', 'text'),
      relation('xr', 'x', 'h'),
    ])
    .execute()
  const attach = (hubId: string, ids: string[]) =>
    ids.map((attributeId, position) => ({
      workspace_id: 'w1',
      hub_id: hubId,
      folder_id: hubId,
      attribute_id: attributeId,
      position,
      required: false,
    }))
  await db
    .insertInto('folder_attribute')
    .values([...attach('h', ['title', 'dep', 'rel', 'hx']), ...attach('x', ['xt', 'xr'])])
    .execute()
  await db
    .insertInto('hub_grant')
    .values([
      grant('h', 'own', 'hub_admin'),
      grant('x', 'own', 'hub_admin'),
      grant('h', 'mem', 'editor'),
    ])
    .execute()
  owner = await sessionCookie(db, 'own')
  member = await sessionCookie(db, 'mem')
  app = buildApp({ db: appDb })

  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) await create(id, 'h', { title: id })
  for (const id of ['x1', 'x2']) await create(id, 'x', { xt: id })
  await link('a', { dep: ['b', 'c'], rel: ['d'], hx: ['x1'] })
  await link('b', { dep: ['e'] })
  await link('e', { dep: ['f'] })
  await link('c', { dep: ['a'] })
  await link('g', { rel: ['a'] })
  await link('x1', { xr: ['a'] })
  await link('x2', { xr: ['b'] })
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

async function link(id: string, values: Record<string, string[]>) {
  const res = await app.inject({
    method: 'PATCH',
    url: `/v1/workspaces/w1/items/${id}`,
    headers: owner,
    payload: { version: 1, values },
  })
  expect(res.statusCode, res.body).toBe(200)
}

async function neighbours(
  who: { cookie: string },
  id: string,
  qs = '',
  on: FastifyInstance = app,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await on.inject({
    method: 'GET',
    url: `/v1/workspaces/w1/items/${id}/neighbours${qs}`,
    headers: who,
  })
  return { status: res.statusCode, body: res.json() }
}

async function read(who: { cookie: string }, id: string, qs = '', on?: FastifyInstance) {
  const res = await neighbours(who, id, qs, on)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return neighboursSchema.parse(res.body)
}

const listed = (n: Neighbours) => n.nodes.map((node) => `${String(node.depth)}:${node.item.id}`)
const edges = (n: Neighbours) => n.edges.map((e) => `${e.from}-${e.attributeId}-${e.to}`)

describe('neighbours (D67)', () => {
  it('reads depth 1 in both directions by default, with every link between listed items', async () => {
    const n = await read(owner, 'a')
    expect(listed(n)).toEqual(['0:a', '1:b', '1:c', '1:d', '1:g', '1:x1'])
    expect(n.nodes[0]?.item).toMatchObject({ id: 'a', values: { title: 'a' } })
    expect(edges(n)).toEqual([
      'a-dep-b',
      'a-dep-c',
      'a-hx-x1',
      'a-rel-d',
      'c-dep-a',
      'g-rel-a',
      'x1-xr-a',
    ])
    expect(n.truncated).toBe(false)
    expect(n.hidden).toBe(0)
    const { rows } = await sql<{ seq: string }>`
      SELECT next_revision_seq - 1 AS seq FROM workspace WHERE id = 'w1'
    `.execute(db)
    expect(n.seq).toBe(Number(rows[0]?.seq))
  })

  it('counts hidden neighbours once, never names them, and does not walk past them', async () => {
    const n = await read(member, 'a')
    // x1 is both an out and an in neighbour of a: one hidden item.
    expect(listed(n)).toEqual(['0:a', '1:b', '1:c', '1:d', '1:g'])
    expect(n.hidden).toBe(1)
    // a's own value still holds x1, as its reader already sees; no node or edge names it.
    const named = (r: Neighbours) => JSON.stringify([r.nodes.map((node) => node.item.id), r.edges])
    expect(named(n)).not.toContain('x1')
    expect(edges(n)).toEqual(['a-dep-b', 'a-dep-c', 'a-rel-d', 'c-dep-a', 'g-rel-a'])

    const deep = await read(member, 'a', '?depth=2')
    expect(listed(deep)).toEqual(['0:a', '1:b', '1:c', '1:d', '1:g', '2:e'])
    // x1 from a, x2 from b; f is three links away.
    expect(deep.hidden).toBe(2)
    expect(named(deep)).not.toMatch(/x1|x2/)
    expect(edges(deep)).toContain('b-dep-e')
  })

  it('follows one direction at a time', async () => {
    const out = await read(member, 'a', '?direction=out')
    expect(listed(out)).toEqual(['0:a', '1:b', '1:c', '1:d'])
    expect(out.hidden).toBe(1)
    // Edges are every link between listed nodes, whichever way it points (to be confirmed by
    // the maintainer at merge, #352): c -> a is listed though the walk went out.
    expect(edges(out)).toEqual(['a-dep-b', 'a-dep-c', 'a-rel-d', 'c-dep-a'])
    const into = await read(member, 'a', '?direction=in')
    expect(listed(into)).toEqual(['0:a', '1:c', '1:g'])
    expect(into.hidden).toBe(1)
    // And a -> c is listed though the walk went in.
    expect(edges(into)).toEqual(['a-dep-c', 'c-dep-a', 'g-rel-a'])
    // b has no readable item linking to it but a, and one hidden one, x2.
    const intoB = await read(member, 'b', '?direction=in')
    expect(listed(intoB)).toEqual(['0:b', '1:a'])
    expect(intoB.hidden).toBe(1)
    const deepOut = await read(member, 'a', '?direction=out&depth=2')
    expect(listed(deepOut)).toEqual(['0:a', '1:b', '1:c', '1:d', '2:e'])
  })

  it('filters by relation attribute, edges included', async () => {
    const n = await read(member, 'a', '?attributes=dep')
    expect(listed(n)).toEqual(['0:a', '1:b', '1:c'])
    expect(edges(n)).toEqual(['a-dep-b', 'a-dep-c', 'c-dep-a'])
    expect(n.hidden).toBe(0)
    const two = await read(owner, 'a', '?attributes=rel,xr')
    expect(listed(two)).toEqual(['0:a', '1:d', '1:g', '1:x1'])
    expect(edges(two)).toEqual(['a-rel-d', 'g-rel-a', 'x1-xr-a'])
  })

  it('cuts depth 2 at the node cap, breadth first by depth then ID', async () => {
    // Depth 1 fills the cap exactly; depth 2 has e left over.
    const full = await read(member, 'a', '?depth=2&limit=4')
    expect(listed(full)).toEqual(['0:a', '1:b', '1:c', '1:d', '1:g'])
    expect(full.truncated).toBe(true)
    expect(full.hidden).toBe(2)
    // Depth 1 is cut, so depth 2 isn't walked.
    const cut = await read(member, 'a', '?depth=2&limit=3')
    expect(listed(cut)).toEqual(['0:a', '1:b', '1:c', '1:d'])
    expect(cut.truncated).toBe(true)
    expect(cut.hidden).toBe(1)
    expect(edges(cut)).toEqual(['a-dep-b', 'a-dep-c', 'a-rel-d', 'c-dep-a'])
    const fits = await read(member, 'a', '?depth=2&limit=5')
    expect(fits.truncated).toBe(false)
  })

  it('cuts edges and the hidden count at their caps', async () => {
    const capped = buildApp({ db: appDb, maxNeighbourEdges: 2, maxHiddenNeighbours: 1 })
    try {
      const n = await read(member, 'a', '?depth=2', capped)
      expect(edges(n)).toEqual(['a-dep-b', 'a-dep-c'])
      expect(n.truncated).toBe(true)
      expect(n.hidden).toBe(1)
    } finally {
      await capped.close()
    }
  })

  it('answers an item with no links with itself alone', async () => {
    await create('lone', 'h', { title: 'lone' })
    const n = await read(member, 'lone', '?depth=2')
    expect(listed(n)).toEqual(['0:lone'])
    expect(n.edges).toEqual([])
    expect(n.hidden).toBe(0)
  })

  it('is 404 for a missing or hidden item, before the attributes are checked', async () => {
    for (const [who, id] of [
      [member, 'x1'],
      [member, 'nope'],
      [owner, 'nope'],
    ] as const) {
      const res = await neighbours(who, id, '?attributes=nope')
      expect(res.status).toBe(404)
      expect(res.body).toMatchObject({ error: 'not_found', message: 'Item not found' })
    }
  })

  it('is 400 for an attribute that is not a relation the caller can read, alike', async () => {
    const bodies = []
    for (const id of ['xr', 'nope']) {
      const res = await neighbours(member, 'a', `?attributes=dep,${id}`)
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({
        error: 'invalid_request',
        errors: [{ path: 'attributes.1' }],
      })
      bodies.push(JSON.stringify(res.body).replaceAll(id, 'ID'))
    }
    expect(bodies[0]).toBe(bodies[1])
    expect((await neighbours(member, 'a', '?attributes=title')).status).toBe(400)
    // The owner reads hub x, so xr is a relation it may follow.
    expect((await neighbours(owner, 'a', '?attributes=xr')).status).toBe(200)
  })

  it('is 400 for an invalid query', async () => {
    for (const qs of [
      '?depth=3',
      '?depth=0',
      '?limit=0',
      '?limit=501',
      '?direction=up',
      '?attributes=dep,dep',
      '?attributes=',
      '?other=1',
    ]) {
      expect((await neighbours(member, 'a', qs)).status, qs).toBe(400)
    }
  })

  it('counts nothing for an item the caller cannot read, when asked directly', async () => {
    const counts = await appDb.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.workspace_id', 'w1', true),
                       set_config('app.principal_id', 'mem', true)`.execute(trx)
      const { rows } = await sql<{ x1: number; a: number; xr: number }>`
        SELECT hidden_neighbours(ARRAY['x1', 'x2'], true, true, NULL, 10) AS x1,
               hidden_neighbours(ARRAY['a'], true, true, NULL, 10) AS a,
               -- xr is an attribute of hub x, which mem can't read: it follows nothing.
               hidden_neighbours(ARRAY['a'], false, true, ARRAY['xr'], 10) AS xr
      `.execute(trx)
      return rows[0]
    })
    expect(counts).toEqual({ x1: 0, a: 1, xr: 0 })
  })

  it('runs hidden_neighbours as its owner with a pinned search_path, and PUBLIC cannot call it', async () => {
    const { rows } = await sql<{
      prosecdef: boolean
      proconfig: string[]
      public_exec: boolean
      app_exec: boolean
    }>`
      SELECT prosecdef, proconfig,
             has_function_privilege('public', oid, 'EXECUTE') AS public_exec,
             has_function_privilege('sixteenbit_app', oid, 'EXECUTE') AS app_exec
      FROM pg_proc WHERE proname = 'hidden_neighbours'
    `.execute(db)
    expect(rows).toEqual([
      {
        prosecdef: true,
        proconfig: ['search_path=public, pg_temp'],
        public_exec: false,
        app_exec: true,
      },
    ])
  })
})

describe('neighbours plans at D75 sizes', () => {
  it('reads each ring and the edges through link and item indexes', async () => {
    // 2,000 items in h, each linking to the next three through dep (D75's largest hub).
    const n = 2_000
    const id = (i: number) => `n${String(i).padStart(4, '0')}`
    const items = Array.from({ length: n }, (_, i) => ({
      workspace_id: 'w1',
      id: id(i),
      hub_id: 'h',
      folder_id: 'h',
      seq_id: 100 + i,
      values: JSON.stringify({ title: id(i) }),
      updated_by: 'own',
    }))
    for (let i = 0; i < n; i += 500)
      await db
        .insertInto('item')
        .values(items.slice(i, i + 500))
        .execute()
    const links = items.flatMap((_, i) =>
      [1, 2, 3]
        .filter((k) => i + k < n)
        .map((k) => ({
          workspace_id: 'w1',
          from_item: id(i),
          attribute_id: 'dep',
          to_item: id(i + k),
        })),
    )
    for (let i = 0; i < links.length; i += 1_000) {
      await db
        .insertInto('link')
        .values(links.slice(i, i + 1_000))
        .execute()
    }
    await sql`ANALYZE item`.execute(db)
    await sql`ANALYZE link`.execute(db)

    const frontier = Array.from({ length: 100 }, (_, i) => id(500 + i))
    const statements = [
      ringStatement('w1', [id(1000)], [id(1000)], 'both', null, 100),
      ringStatement('w1', frontier, frontier, 'both', ['dep'], 400),
      ringStatement('w1', frontier, frontier, 'out', null, 400),
      edgesStatement('w1', frontier, null, 5_000),
    ]
    // As the API's role, so the plan includes row-level security's filters.
    const explain = (statement: (typeof statements)[number], indexesOnly: boolean) =>
      appDb.transaction().execute(async (trx) => {
        await sql`SELECT set_config('app.workspace_id', 'w1', true),
                         set_config('app.principal_id', 'mem', true)`.execute(trx)
        if (indexesOnly) await sql`SET LOCAL enable_seqscan = off`.execute(trx)
        const { rows } = await sql<{ 'QUERY PLAN': string }>`EXPLAIN ${statement}`.execute(trx)
        return rows.map((r) => r['QUERY PLAN']).join('\n')
      })
    for (const statement of statements) {
      // Postgres's own choice: the walk reads `link` through its indexes. For a 100-item
      // frontier it may rightly hash-join a whole 2,000-row `item` instead of 300 lookups.
      const plan = await explain(statement, false)
      expect(plan).not.toMatch(/Seq Scan on link/)
      expect(plan).toMatch(/link_pkey|link_to_idx/)
      // With sequential scans priced out, every table is read through an index.
      expect(await explain(statement, true)).not.toMatch(/Seq Scan/)
    }
  })
})
