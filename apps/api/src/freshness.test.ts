import {
  aggregateResultSchema,
  apiErrorSchema,
  attributeSchema,
  itemQueryResultSchema,
  itemWriteResultSchema,
  preconditionFailedErrorSchema,
  viewDataSchema,
  viewSchema,
} from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'
import { workspaceSnapshot } from './db/test-snapshot.ts'
import { conditionHolds, folderDefinitions } from './items.ts'
import { compileCondition } from './preconditions.ts'

// Freshness (D69, #208): `freshFor` on date attributes, stored, changed and cleared with a
// patch, and the `is_stale` filter, evaluated with the server clock: a read's `now()` in
// `/query` and `/aggregate`, the write's one clock reading in a precondition. Empty values are
// stale; a calendar date counts from its UTC midnight. Against a real Postgres.

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
let owner: { cookie: string }

beforeEach(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await db.insertInto('workspace').values({ id: 'w1', name: 'Alpha' }).execute()
  await db
    .insertInto('principal')
    .values({ workspace_id: 'w1', id: 'own', kind: 'user', name: 'Own', workspace_role: 'owner' })
    .execute()
  await db
    .insertInto('folder')
    .values({
      workspace_id: 'w1',
      id: 'h',
      hub_id: 'h',
      parent_id: null,
      name: 'H',
      color: 'blue',
      id_prefix: 'H',
    })
    .execute()
  await db
    .insertInto('hub_grant')
    .values({
      workspace_id: 'w1',
      hub_id: 'h',
      principal_id: 'own',
      principal_kind: 'user',
      hub_role: 'hub_admin',
    })
    .execute()
  owner = await sessionCookie(db, 'own')
  app = buildApp({ db: appDb })
})

afterEach(async () => {
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

const send = (method: 'POST' | 'PATCH' | 'PUT', url: string, payload: object) =>
  app.inject({ method, url: `/v1/workspaces/w1${url}`, payload, headers: owner })

interface DateAttribute {
  id: string
  includeTime: boolean
  indexed?: boolean
  freshFor?: string
}

/** Date attributes in hub h, all shown on its root folder, and a text `title`. */
async function attributes(dates: DateAttribute[]) {
  const created = []
  for (const { id, includeTime, indexed = true, freshFor } of dates) {
    const res = await send('POST', '/hubs/h/attributes', {
      id,
      name: id,
      type: 'date',
      indexed,
      config: { includeTime, ...(freshFor ? { freshFor } : {}) },
    })
    expect(res.statusCode, res.body).toBe(201)
    created.push(attributeSchema.parse(res.json()))
  }
  const title = await send('POST', '/hubs/h/attributes', {
    id: 'title',
    name: 'Title',
    type: 'text',
    indexed: true,
    config: {},
  })
  expect(title.statusCode, title.body).toBe(201)
  const attached = await send('PUT', '/folders/h/attributes', {
    version: 0,
    attributes: [...dates.map((d) => ({ attributeId: d.id })), { attributeId: 'title' }],
  })
  expect(attached.statusCode, attached.body).toBe(200)
  return created
}

async function create(title: string, values: object = {}) {
  const res = await send('POST', '/items', { folderId: 'h', values: { title, ...values } })
  expect(res.statusCode, res.body).toBe(201)
  return itemWriteResultSchema.parse(res.json())
}

async function titlesWhere(where: object): Promise<string[]> {
  const res = await send('POST', '/query', {
    from: 'h',
    where,
    sort: [{ attribute: 'title', direction: 'asc' }],
    limit: 50,
  })
  expect(res.statusCode, res.body).toBe(200)
  return itemQueryResultSchema
    .parse(res.json())
    .items.map((i) => i.values.title as string)
    .sort()
}

const stale = (attribute: string) => ({ attribute, op: 'is_stale' as const })

describe('freshFor (D69, D51)', () => {
  it('stores freshFor on a date attribute, and a patch changes and clears it', async () => {
    const [due] = await attributes([{ id: 'due', includeTime: true, freshFor: 'PT2H' }])
    expect(due?.config).toEqual({ includeTime: true, freshFor: 'PT2H' })
    const changed = await send('PATCH', '/attributes/due', { version: 0, freshFor: 'P1D' })
    expect(changed.statusCode).toBe(200)
    expect(changed.json()).toMatchObject({ version: 1, config: { freshFor: 'P1D' } })
    const cleared = await send('PATCH', '/attributes/due', { version: 1, freshFor: null })
    expect(cleared.json()).toMatchObject({ version: 2, config: { includeTime: true } })
    expect(cleared.json<{ config: object }>().config).not.toHaveProperty('freshFor')
  })

  it('rewrites no value when freshFor changes', async () => {
    await attributes([{ id: 'due', includeTime: true, freshFor: 'PT2H' }])
    await create('a', { due: '2026-11-01T10:00:00.000Z' })
    const before = await db
      .selectFrom('item')
      .select(['id', 'version', 'values'])
      .where('workspace_id', '=', 'w1')
      .execute()
    const revisions = await db.selectFrom('revision').select('item_id').execute()
    expect(
      (await send('PATCH', '/attributes/due', { version: 0, freshFor: 'P3D' })).statusCode,
    ).toBe(200)
    expect(
      await db
        .selectFrom('item')
        .select(['id', 'version', 'values'])
        .where('workspace_id', '=', 'w1')
        .execute(),
    ).toEqual(before)
    expect(await db.selectFrom('revision').select('item_id').execute()).toEqual(revisions)
  })

  it('refuses a freshFor out of range, or on another type', async () => {
    await attributes([{ id: 'due', includeTime: true }])
    const tooShort = await send('PATCH', '/attributes/due', { version: 0, freshFor: 'PT30S' })
    expect(tooShort.statusCode).toBe(400)
    const months = await send('PATCH', '/attributes/due', { version: 0, freshFor: 'P1M' })
    expect(months.statusCode).toBe(400)
    const text = await send('POST', '/hubs/h/attributes', {
      name: 'Note',
      type: 'text',
      config: { freshFor: 'PT2H' },
    })
    expect(text.statusCode).toBe(400)
  })
})

describe('is_stale in /query (D69)', () => {
  it('holds for an empty value and one older than the clock minus freshFor', async () => {
    await attributes([{ id: 'at', includeTime: true, freshFor: 'PT2H' }])
    await create('empty')
    await create('fresh', { at: { $now: '-PT1H' } })
    await create('nearly', { at: { $now: '-PT1H59M' } })
    // Written at the write's clock minus exactly 2 hours: the query's clock is later, so this
    // one is just past the boundary.
    await create('just-past', { at: { $now: '-PT2H' } })
    await create('old', { at: { $now: '-P3D' } })
    await create('future', { at: { $now: 'P1D' } })
    expect(await titlesWhere(stale('at'))).toEqual(['empty', 'just-past', 'old'])
    expect(
      await titlesWhere({ or: [stale('at'), { attribute: 'title', op: 'eq', value: 'fresh' }] }),
    ).toEqual(['empty', 'fresh', 'just-past', 'old'])
    expect(
      await titlesWhere({ and: [stale('at'), { attribute: 'at', op: 'is_not_empty' }] }),
    ).toEqual(['just-past', 'old'])
  })

  it('filters calendar dates', async () => {
    // P3D, so a run that crosses UTC midnight between write and query can't move "yesterday"
    // past it. The UTC-midnight rule itself is pinned with a fixed clock below.
    await attributes([{ id: 'day', includeTime: false, freshFor: 'P3D' }])
    await create('today', { day: { $now: 'PT0S' } })
    await create('yesterday', { day: { $now: '-P1D' } })
    await create('week', { day: { $now: '-P7D' } })
    await create('empty')
    expect(await titlesWhere(stale('day'))).toEqual(['empty', 'week'])
  })

  it('follows a changed freshFor without rewriting values', async () => {
    await attributes([{ id: 'at', includeTime: true, freshFor: 'PT2H' }])
    await create('hour', { at: { $now: '-PT1H' } })
    await create('day', { at: { $now: '-P1D' } })
    expect(await titlesWhere(stale('at'))).toEqual(['day'])
    await send('PATCH', '/attributes/at', { version: 0, freshFor: 'PT30M' })
    expect(await titlesWhere(stale('at'))).toEqual(['day', 'hour'])
    await send('PATCH', '/attributes/at', { version: 1, freshFor: 'P2D' })
    expect(await titlesWhere(stale('at'))).toEqual([])
  })

  it('refuses is_stale without freshFor, with a value, or on another type (400)', async () => {
    await attributes([
      { id: 'at', includeTime: true, freshFor: 'PT2H' },
      { id: 'due', includeTime: true },
    ])
    const query = (where: object) => send('POST', '/query', { from: 'h', where, limit: 10 })
    const message = async (where: object) => {
      const res = await query(where)
      expect(res.statusCode, res.body).toBe(400)
      const body = apiErrorSchema.parse(res.json())
      expect(body.error).toBe('invalid_request')
      return JSON.stringify(body)
    }
    expect(await message(stale('due'))).toMatch(/needs a freshFor on date attribute \\"due\\"/)
    expect(await message({ ...stale('at'), value: '2026-11-28' })).toMatch(/takes no value/)
    expect(await message(stale('title'))).toMatch(/not supported on text attribute/)
    expect(await message(stale('nope'))).toMatch(/nope/)

    // Clearing freshFor makes the same query a 400 again.
    expect((await query(stale('at'))).statusCode).toBe(200)
    await send('PATCH', '/attributes/at', { version: 0, freshFor: null })
    expect(await message(stale('at'))).toMatch(/needs a freshFor on date attribute \\"at\\"/)
  })

  it('refuses is_stale on a date that is not indexed, as any query filter', async () => {
    await attributes([{ id: 'at', includeTime: true, indexed: false, freshFor: 'PT2H' }])
    const res = await send('POST', '/query', { from: 'h', where: stale('at'), limit: 10 })
    expect(res.statusCode, res.body).toBe(400)
  })
})

describe('is_stale in /aggregate (D69)', () => {
  it('counts the same items /query finds', async () => {
    await attributes([{ id: 'at', includeTime: true, freshFor: 'PT2H' }])
    await create('empty')
    await create('fresh', { at: { $now: '-PT1H' } })
    await create('old', { at: { $now: '-PT3H' } })
    const count = async (where: object) => {
      const res = await send('POST', '/aggregate', {
        from: 'h',
        where,
        measures: [{ fn: 'count' }],
      })
      expect(res.statusCode, res.body).toBe(200)
      return aggregateResultSchema.parse(res.json()).groups[0]?.values[0]
    }
    expect(await count(stale('at'))).toBe(2)
    expect(await count({ and: [stale('at'), { attribute: 'at', op: 'is_not_empty' }] })).toBe(1)
    const unfresh = await send('POST', '/aggregate', {
      from: 'h',
      where: { attribute: 'title', op: 'is_stale' },
      measures: [{ fn: 'count' }],
    })
    expect(unfresh.statusCode).toBe(400)
  })
})

describe('is_stale in a write condition (D66, D69)', () => {
  // The claim from D91: take the item when "Claimed at" is stale. `lease` is not indexed, as a
  // condition may name any attribute of the folder.
  const take = (version: number) => ({
    version,
    values: { lease: { $now: 'PT0S' } },
    condition: stale('lease'),
  })

  it('writes when the value is empty or stale, and answers 412 while it is fresh', async () => {
    await attributes([{ id: 'lease', includeTime: true, indexed: false, freshFor: 'PT10M' }])
    const item = await create('job')
    const first = await send('PATCH', `/items/${item.id}`, take(1))
    expect(first.statusCode, first.body).toBe(200)

    const before = await workspaceSnapshot(db, 'w1')
    const second = await send('PATCH', `/items/${item.id}`, take(2))
    expect(second.statusCode, second.body).toBe(412)
    expect(preconditionFailedErrorSchema.parse(second.json()).current).toMatchObject({
      id: item.id,
      version: 2,
    })
    expect(await workspaceSnapshot(db, 'w1')).toEqual(before)

    // Eleven minutes ago, as if the lease ran out.
    await send('PATCH', `/items/${item.id}`, { version: 2, values: { lease: { $now: '-PT11M' } } })
    const third = await send('PATCH', `/items/${item.id}`, take(3))
    expect(third.statusCode, third.body).toBe(200)
    expect(third.json()).toMatchObject({ version: 4 })
  })

  it('holds on an upsert that creates the item, which has no value yet', async () => {
    await attributes([{ id: 'lease', includeTime: true, indexed: false, freshFor: 'PT10M' }])
    const url = '/hubs/h/items/by-key/job-1'
    const body = { folderId: 'h', values: { lease: { $now: 'PT0S' } }, condition: stale('lease') }
    const created = await send('PUT', url, body)
    expect(created.statusCode, created.body).toBe(201)
    const again = await send('PUT', url, body)
    expect(again.statusCode, again.body).toBe(412)
  })

  it('refuses is_stale without freshFor in a condition (400)', async () => {
    await attributes([{ id: 'lease', includeTime: true, indexed: false }])
    const item = await create('job')
    const res = await send('PATCH', `/items/${item.id}`, take(1))
    expect(res.statusCode, res.body).toBe(400)
    expect(res.body).toMatch(/needs a freshFor/)
  })

  it('is fresh at exactly freshFor old and stale a millisecond later, by the given clock', async () => {
    await attributes([{ id: 'lease', includeTime: true, indexed: false, freshFor: 'PT2H' }])
    const definitions = await folderDefinitions(db, 'w1', 'h')
    const now = new Date('2026-11-29T12:00:00.000Z')
    const where = compileCondition(definitions, stale('lease'), now)
    const holds = (lease: string | null) =>
      db
        .transaction()
        .execute((trx) =>
          conditionHolds(trx, 'w1', definitions, lease ? { lease } : {}, where, now),
        )
    expect(await holds('2026-11-29T10:00:00.000Z')).toBe(false)
    expect(await holds('2026-11-29T09:59:59.999Z')).toBe(true)
    expect(await holds('2026-11-29T11:59:00.000Z')).toBe(false)
    expect(await holds(null)).toBe(true)
  })

  it('counts a calendar date from its UTC midnight, by the given clock', async () => {
    await attributes([{ id: 'day', includeTime: false, indexed: false, freshFor: 'P2D' }])
    const definitions = await folderDefinitions(db, 'w1', 'h')
    const holds = (day: string, at: string) => {
      const now = new Date(at)
      const where = compileCondition(definitions, stale('day'), now)
      return db
        .transaction()
        .execute((trx) => conditionHolds(trx, 'w1', definitions, { day }, where, now))
    }
    // 2026-11-27 is 2026-11-27T00:00Z: fresh until exactly two days after that, whatever the
    // time of day the date was meant in.
    expect(await holds('2026-11-27', '2026-11-29T00:00:00.000Z')).toBe(false)
    expect(await holds('2026-11-27', '2026-11-29T00:00:00.001Z')).toBe(true)
    expect(await holds('2026-11-28', '2026-11-29T23:59:59.999Z')).toBe(false)
  })

  it('throws rather than read a second clock when a write passes none (D66)', async () => {
    await attributes([{ id: 'lease', includeTime: true, indexed: false, freshFor: 'PT2H' }])
    const definitions = await folderDefinitions(db, 'w1', 'h')
    const where = compileCondition(definitions, stale('lease'), new Date())
    const holds = (condition: typeof where) =>
      db
        .transaction()
        .execute((trx) => conditionHolds(trx, 'w1', definitions, {}, condition, undefined))
    await expect(holds(where)).rejects.toThrow(
      /is_stale in a write condition needs the write clock/,
    )
    // A condition without is_stale needs no clock.
    const plain = compileCondition(definitions, { attribute: 'lease', op: 'is_empty' }, new Date())
    expect(await holds(plain)).toBe(true)
  })

  it('takes the claim shape: is_stale inside an or (D91)', async () => {
    await attributes([{ id: 'lease', includeTime: true, indexed: false, freshFor: 'PT10M' }])
    const item = await create('job')
    // Take it if the lease is stale or the title says it is ours.
    const claim = (version: number, title: string) => ({
      version,
      values: { title, lease: { $now: 'PT0S' } },
      condition: { or: [stale('lease'), { attribute: 'title', op: 'eq', value: 'mine' }] },
    })
    expect((await send('PATCH', `/items/${item.id}`, claim(1, 'mine'))).statusCode).toBe(200)
    // Fresh, and ours: renewed.
    const renewed = await send('PATCH', `/items/${item.id}`, claim(2, 'theirs'))
    expect(renewed.statusCode, renewed.body).toBe(200)
    // Fresh, and someone else's: refused.
    const refused = await send('PATCH', `/items/${item.id}`, claim(3, 'mine'))
    expect(refused.statusCode, refused.body).toBe(412)
    // Run out: taken.
    await send('PATCH', `/items/${item.id}`, { version: 3, values: { lease: { $now: '-PT11M' } } })
    const taken = await send('PATCH', `/items/${item.id}`, claim(4, 'mine'))
    expect(taken.statusCode, taken.body).toBe(200)
  })
})

describe('is_stale in view data (D69, D79)', () => {
  it('filters a block, and makes it invalid once freshFor is cleared', async () => {
    await attributes([{ id: 'at', includeTime: true, freshFor: 'PT2H' }])
    await create('empty')
    await create('fresh', { at: { $now: '-PT1H' } })
    await create('old', { at: { $now: '-PT3H' } })
    const tree = {
      schemaVersion: 1,
      root: {
        id: 'page',
        type: 'page',
        config: { title: 'Home' },
        children: [
          {
            id: 't',
            type: 'table',
            config: { binding: { folderId: 'h', where: stale('at') } },
          },
        ],
      },
    }
    const put = await send('PUT', '/folders/h/view', { version: 0, tree })
    expect(put.statusCode, put.body).toBe(200)
    const read = async () => {
      const version = viewSchema.parse(
        (
          await app.inject({
            method: 'GET',
            url: '/v1/workspaces/w1/folders/h/view',
            headers: owner,
          })
        ).json(),
      ).version
      const res = await app.inject({
        method: 'GET',
        url: `/v1/workspaces/w1/folders/h/view/data?version=${String(version)}`,
        headers: owner,
      })
      expect(res.statusCode, res.body).toBe(200)
      return viewDataSchema.parse(res.json()).blocks.t
    }
    const block = await read()
    if (block?.status !== 'ok' || block.data.kind !== 'items')
      throw new Error(JSON.stringify(block))
    expect(block.data.items.map((i) => i.values.title as string).sort()).toEqual(['empty', 'old'])

    expect((await send('PATCH', '/attributes/at', { version: 0, freshFor: null })).statusCode).toBe(
      200,
    )
    expect((await read())?.status).toBe('invalid')
  })
})
