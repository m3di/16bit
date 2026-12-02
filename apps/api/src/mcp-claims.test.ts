import { randomUUID } from 'node:crypto'
import { createdAgentKeySchema } from '@16bit/core'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'
import { claimAttributesProblem, claimPatch, runClaim } from './mcp-claims.ts'
import { MCP_SERVED_TOOLS } from './mcp.ts'

// The claim tools (D68, D91, #207) through the SDK's own client against a real Postgres: a hub
// with "Claimed by" (actor) and "Claimed at" (a date with time and `freshFor` PT2H), and two
// editor agent keys racing for one item. An expired claim is made by moving "Claimed at" back
// with `$now`, so no test waits for the clock.

const HOST = 'mcp.test:3000'
const BY = 'claimedBy'
const AT = 'claimedAt'
/** A date with time and no `freshFor`: the claim tools refuse it. */
const PLAIN = 'plainAt'
/** A calendar date with `freshFor`: refused, since it would be stale from its UTC midnight. */
const DAY = 'claimedOn'
/** An actor holding several principals: refused, a claim has one holder. */
const MANY = 'assignees'

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
let owner: { cookie: string }
const agents: Record<'a' | 'b' | 'viewer', { secret: string; principalId: string }> = {
  a: { secret: '', principalId: '' },
  b: { secret: '', principalId: '' },
  viewer: { secret: '', principalId: '' },
}
let a: Client
let b: Client
let viewer: Client

const send = (method: 'POST' | 'PUT', url: string, payload: object) =>
  app.inject({ method, url: `/v1/workspaces/w1${url}`, payload, headers: owner })

beforeAll(async () => {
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
  app = buildApp({ db: appDb, mcp: { allowedHosts: [HOST] } })

  const attributes = [
    { id: 'title', name: 'Title', type: 'text', indexed: true, config: {} },
    { id: BY, name: 'Claimed by', type: 'actor', indexed: false, config: { multiple: false } },
    {
      id: AT,
      name: 'Claimed at',
      type: 'date',
      indexed: false,
      config: { includeTime: true, freshFor: 'PT2H' },
    },
    { id: PLAIN, name: 'Plain', type: 'date', indexed: false, config: { includeTime: true } },
    {
      id: DAY,
      name: 'Claimed on',
      type: 'date',
      indexed: false,
      config: { includeTime: false, freshFor: 'PT2H' },
    },
    { id: MANY, name: 'Assignees', type: 'actor', indexed: false, config: { multiple: true } },
  ]
  for (const attribute of attributes) {
    const res = await send('POST', '/hubs/h/attributes', attribute)
    expect(res.statusCode, res.body).toBe(201)
  }
  const attached = await send('PUT', '/folders/h/attributes', {
    version: 0,
    attributes: attributes.map((x) => ({ attributeId: x.id })),
  })
  expect(attached.statusCode, attached.body).toBe(200)

  for (const [name, hubRole] of [
    ['a', 'editor'],
    ['b', 'editor'],
    ['viewer', 'viewer'],
  ] as const) {
    const res = await send('POST', '/hubs/h/agent-keys', { name: `agent-${name}`, hubRole })
    expect(res.statusCode, res.body).toBe(201)
    const created = createdAgentKeySchema.parse(res.json())
    // A key's ID is its agent principal's (D47).
    agents[name] = { secret: created.secret, principalId: created.key.id }
  }
  a = await connect(agents.a.secret)
  b = await connect(agents.b.secret)
  viewer = await connect(agents.viewer.secret)
}, 180_000)

afterAll(async () => {
  await Promise.all([a.close(), b.close(), viewer.close()])
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

/** The client transport's fetch, served by `target.inject`. */
async function viaInject(
  target: FastifyInstance,
  url: string | URL,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(url, init)
  const headers: Record<string, string> = { host: HOST }
  request.headers.forEach((value, name) => {
    headers[name] = value
  })
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined
  const res = await target.inject({
    method: request.method as 'POST',
    url: new URL(request.url).pathname,
    headers,
    ...(body && { payload: body }),
  })
  const out = new Headers()
  for (const [name, value] of Object.entries(res.headers)) {
    if (value !== undefined) out.set(name, Array.isArray(value) ? value.join(', ') : String(value))
  }
  return new Response(res.rawPayload.length > 0 ? res.rawPayload : null, {
    status: res.statusCode,
    headers: out,
  })
}

async function connect(key: string, target: FastifyInstance = app): Promise<Client> {
  const client = new Client(
    { name: 'mcp-claims-test', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  )
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://${HOST}/mcp`), {
      fetch: (url, init) => viaInject(target, url, init),
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  )
  return client
}

interface Answer {
  isError: boolean
  status: number | undefined
  body: Record<string, unknown>
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args })
  const answer: Answer = {
    isError: result.isError === true,
    status: (result._meta as { httpStatus?: number } | undefined)?.httpStatus,
    body: (result.structuredContent ?? {}) as Record<string, unknown>,
  }
  return answer
}

const claimArgs = (itemId: string, extra: Record<string, unknown> = {}) => ({
  itemId,
  actorAttributeId: BY,
  atAttributeId: AT,
  ...extra,
})

let itemId: string

beforeEach(async () => {
  const res = await send('POST', '/items', { folderId: 'h', values: { title: 'Task' } })
  expect(res.statusCode, res.body).toBe(201)
  itemId = res.json<{ id: string }>().id
})

/** The item's values and version as stored. */
async function stored(id: string) {
  const row = await db
    .selectFrom('item')
    .select(['values', 'version'])
    .where('workspace_id', '=', 'w1')
    .where('id', '=', id)
    .executeTakeFirstOrThrow()
  return { values: row.values as Record<string, unknown>, version: row.version }
}

/** Moves "Claimed at" back past its `freshFor`, as if the claim had been left for 3 hours. */
async function expire(id: string, by: Client) {
  const { version } = await stored(id)
  const res = await call(by, 'patch_item', {
    itemId: id,
    version,
    values: { [AT]: { $now: '-PT3H' } },
  })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
}

const revisions = async (id: string) =>
  (
    await db
      .selectFrom('revision')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('workspace_id', '=', 'w1')
      .where('item_id', '=', id)
      .executeTakeFirstOrThrow()
  ).n

describe('claim tools (D68, D91)', () => {
  it('serves the three claim tools', async () => {
    const { tools } = await a.listTools()
    const names = tools.map((t) => t.name)
    expect(names).toEqual(expect.arrayContaining(['claim_item', 'renew_claim', 'release_claim']))
    expect(names.sort()).toEqual([...MCP_SERVED_TOOLS].sort())
  })

  it('claims an empty claim: the caller and the server clock, with one revision', async () => {
    const before = await revisions(itemId)
    const t0 = Date.now()
    const res = await call(a, 'claim_item', claimArgs(itemId, { cause: { note: 'Taking it' } }))
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const values = res.body['values'] as Record<string, unknown>
    expect(values[BY]).toEqual([agents.a.principalId])
    const at = Date.parse(String(values[AT]))
    expect(Math.abs(at - t0)).toBeLessThan(60_000)
    expect(await revisions(itemId)).toBe(before + 1)
    const cause = await db
      .selectFrom('revision')
      .select('cause')
      .where('workspace_id', '=', 'w1')
      .where('item_id', '=', itemId)
      .orderBy('seq', 'desc')
      .executeTakeFirstOrThrow()
    expect(cause.cause).toMatchObject({ note: 'Taking it' })
  })

  it('two agents racing for one claim: exactly one wins, the other gets 412', async () => {
    const results = await Promise.all([
      call(a, 'claim_item', claimArgs(itemId)),
      call(b, 'claim_item', claimArgs(itemId)),
    ])
    const statuses = results.map((r) => r.status).sort()
    expect(statuses, JSON.stringify(results.map((r) => r.body))).toEqual([200, 412])
    const winner = results[0].status === 200 ? agents.a : agents.b
    const loser = results.find((r) => r.status === 412)
    expect(loser?.isError).toBe(true)
    expect(loser?.body).toMatchObject({
      error: 'precondition_failed',
      current: { id: itemId, values: { [BY]: [winner.principalId] } },
    })
    expect((await stored(itemId)).values[BY]).toEqual([winner.principalId])
  })

  it('races of many claims on many items: one winner per item', async () => {
    const items: string[] = []
    for (let i = 0; i < 5; i++) {
      const res = await send('POST', '/items', {
        folderId: 'h',
        values: { title: `R${String(i)}` },
      })
      items.push(res.json<{ id: string }>().id)
    }
    const results = await Promise.all(
      items.flatMap((id) => [
        call(a, 'claim_item', claimArgs(id)),
        call(b, 'claim_item', claimArgs(id)),
      ]),
    )
    for (let i = 0; i < items.length; i++) {
      const pair = [results[2 * i]?.status, results[2 * i + 1]?.status].sort()
      expect(pair).toEqual([200, 412])
    }
  })

  it("claims again when the claim is already the caller's, moving Claimed at", async () => {
    expect((await call(a, 'claim_item', claimArgs(itemId))).status).toBe(200)
    await expire(itemId, a)
    const old = Date.parse(String((await stored(itemId)).values[AT]))
    const again = await call(a, 'claim_item', claimArgs(itemId))
    expect(again.status).toBe(200)
    expect(
      Date.parse(String((again.body['values'] as Record<string, unknown>)[AT])),
    ).toBeGreaterThan(old)
  })

  it("refuses a live claim of someone else's with 412 and writes nothing", async () => {
    expect((await call(a, 'claim_item', claimArgs(itemId))).status).toBe(200)
    const before = await stored(itemId)
    const res = await call(b, 'claim_item', claimArgs(itemId))
    expect(res.status).toBe(412)
    expect(res.body).toMatchObject({ error: 'precondition_failed' })
    expect(await stored(itemId)).toEqual(before)
  })

  it('takes an expired claim of someone else', async () => {
    expect((await call(a, 'claim_item', claimArgs(itemId))).status).toBe(200)
    await expire(itemId, a)
    const res = await call(b, 'claim_item', claimArgs(itemId))
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect((res.body['values'] as Record<string, unknown>)[BY]).toEqual([agents.b.principalId])
    // And the first holder can no longer renew or release it.
    expect((await call(a, 'renew_claim', claimArgs(itemId))).status).toBe(412)
    expect((await call(a, 'release_claim', claimArgs(itemId))).status).toBe(412)
  })

  it('takes a claim whose Claimed by is set but Claimed at is empty', async () => {
    const { version } = await stored(itemId)
    const set = await call(a, 'patch_item', {
      itemId,
      version,
      values: { [BY]: [agents.a.principalId] },
    })
    expect(set.status).toBe(200)
    expect((await call(b, 'claim_item', claimArgs(itemId))).status).toBe(200)
  })

  it("renews the caller's claim, even an expired one, and only Claimed at moves", async () => {
    expect((await call(a, 'claim_item', claimArgs(itemId))).status).toBe(200)
    await expire(itemId, a)
    const old = Date.parse(String((await stored(itemId)).values[AT]))
    const res = await call(a, 'renew_claim', claimArgs(itemId))
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const values = res.body['values'] as Record<string, unknown>
    expect(values[BY]).toEqual([agents.a.principalId])
    expect(Date.parse(String(values[AT]))).toBeGreaterThan(old)
  })

  it('renew and release by a non-holder are 412 and write nothing, live or expired', async () => {
    expect((await call(a, 'claim_item', claimArgs(itemId))).status).toBe(200)
    for (const state of ['live', 'expired']) {
      if (state === 'expired') await expire(itemId, a)
      const before = await stored(itemId)
      for (const tool of ['renew_claim', 'release_claim']) {
        const res = await call(b, tool, claimArgs(itemId))
        expect(res.status, `${tool} on a ${state} claim`).toBe(412)
        expect(res.isError).toBe(true)
        expect(res.body).toMatchObject({
          error: 'precondition_failed',
          current: { values: { [BY]: [agents.a.principalId] } },
        })
      }
      expect(await stored(itemId)).toEqual(before)
    }
  })

  it('renew and release of an empty claim are 412', async () => {
    expect((await call(a, 'renew_claim', claimArgs(itemId))).status).toBe(412)
    expect((await call(a, 'release_claim', claimArgs(itemId))).status).toBe(412)
  })

  it('releases the claim: both attributes cleared, and anyone may claim it', async () => {
    expect((await call(a, 'claim_item', claimArgs(itemId))).status).toBe(200)
    const res = await call(a, 'release_claim', claimArgs(itemId))
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const values = res.body['values'] as Record<string, unknown>
    expect(values[BY]).toBeUndefined()
    expect(values[AT]).toBeUndefined()
    expect((await call(b, 'claim_item', claimArgs(itemId))).status).toBe(200)
  })

  it('a retry with the same clientMutationId writes nothing more', async () => {
    const args = claimArgs(itemId, { clientMutationId: randomUUID() })
    expect((await call(a, 'claim_item', args)).status).toBe(200)
    const before = await stored(itemId)
    const retry = await call(a, 'claim_item', args)
    expect(retry.status).toBe(200)
    expect(await stored(itemId)).toEqual(before)
  })

  it('a date attribute without freshFor is a 400 for every claim tool', async () => {
    for (const tool of ['claim_item', 'renew_claim', 'release_claim']) {
      const res = await call(a, tool, claimArgs(itemId, { atAttributeId: PLAIN }))
      expect(res.status, tool).toBe(400)
      expect(res.body).toMatchObject({ error: 'invalid_request' })
      expect(String(res.body['message'])).toContain('freshFor')
    }
  })

  it('a missing item is 404', async () => {
    for (const tool of ['claim_item', 'renew_claim', 'release_claim']) {
      const res = await call(a, tool, claimArgs('no-such-item'))
      expect(res.status, tool).toBe(404)
      expect(res.body).toMatchObject({ error: 'not_found' })
    }
  })

  it('a viewer key may not claim (403), and an attribute of the wrong type is refused', async () => {
    const denied = await call(viewer, 'claim_item', claimArgs(itemId))
    expect(denied.status).toBe(403)
    // A text attribute as the actor.
    const wrong = await call(a, 'claim_item', claimArgs(itemId, { actorAttributeId: 'title' }))
    expect(wrong.status).toBe(400)
    expect(wrong.body).toMatchObject({ error: 'invalid_request' })
    expect(String(wrong.body['message'])).toContain('not an actor')
    expect((await stored(itemId)).values['title']).toBe('Task')
  })

  const refused = async (args: Record<string, unknown>, message: string) => {
    for (const tool of ['claim_item', 'renew_claim', 'release_claim']) {
      const before = await stored(itemId)
      const res = await call(a, tool, claimArgs(itemId, args))
      expect(res.status, tool).toBe(400)
      expect(res.isError).toBe(true)
      expect(res.body).toMatchObject({ error: 'invalid_request' })
      expect(String(res.body['message']), tool).toContain(message)
      expect(await stored(itemId)).toEqual(before)
    }
  }

  it('a date without time as Claimed at is a 400 for every claim tool', async () => {
    await refused({ atAttributeId: DAY }, 'a date without time')
  })

  it('a multi-valued actor as Claimed by is a 400 for every claim tool', async () => {
    await refused({ actorAttributeId: MANY }, 'holds several actors')
  })

  it('the same attribute as Claimed by and Claimed at is a 400', async () => {
    await refused({ actorAttributeId: AT }, 'two different attributes')
    await refused({ atAttributeId: BY }, 'two different attributes')
  })

  it('an attribute the hub does not have is a 400', async () => {
    await refused({ atAttributeId: 'no-such-attribute' }, 'no attribute')
  })

  it('says the attribute list was cut when a claim attribute is past the cap (#340)', async () => {
    // One attribute per hub description: "Assignees", first by name. "Claimed by" is past the cut.
    const capped = buildApp({ db: appDb, maxHubEntries: 1, mcp: { allowedHosts: [HOST] } })
    const client = await connect(agents.a.secret, capped)
    try {
      for (const tool of ['claim_item', 'renew_claim', 'release_claim']) {
        const before = await stored(itemId)
        const res = await call(client, tool, claimArgs(itemId))
        expect(res.status, tool).toBe(400)
        expect(res.body).toMatchObject({ error: 'invalid_request' })
        const message = String(res.body['message'])
        expect(message, tool).toContain(`actorAttributeId: "${BY}" is not among the first 1`)
        expect(message, tool).toContain('was cut')
        expect(message, tool).not.toContain('no attribute')
        expect(await stored(itemId)).toEqual(before)
      }
    } finally {
      await client.close()
      await capped.close()
    }
  })

  it('the SDK refuses arguments outside the contract, such as a duration', async () => {
    const res = await a.callTool({
      name: 'claim_item',
      arguments: claimArgs(itemId, { duration: 'PT1H' }),
    })
    expect(res.isError).toBe(true)
    expect((await stored(itemId)).values[BY]).toBeUndefined()
  })
})

describe('claimPatch', () => {
  it('builds the D91 conditions', () => {
    expect(claimPatch('claim_item', BY, AT, 'me')).toEqual({
      values: { [BY]: ['me'], [AT]: { $now: 'PT0S' } },
      condition: {
        or: [
          { attribute: BY, op: 'is_empty' },
          { attribute: AT, op: 'is_stale' },
          { attribute: BY, op: 'in', value: ['me'] },
        ],
      },
    })
    const mine = { attribute: BY, op: 'in', value: ['me'] }
    expect(claimPatch('renew_claim', BY, AT, 'me')).toEqual({
      values: { [AT]: { $now: 'PT0S' } },
      condition: mine,
    })
    expect(claimPatch('release_claim', BY, AT, 'me')).toEqual({
      values: { [BY]: null, [AT]: null },
      condition: mine,
    })
  })
})

describe('claimAttributesProblem', () => {
  it('says "no attribute" only when the attribute list is whole', () => {
    expect(claimAttributesProblem([], BY, AT)).toBe(
      `actorAttributeId: no attribute "${BY}" in this hub`,
    )
    expect(claimAttributesProblem([], BY, AT, true)).toBe(
      `actorAttributeId: "${BY}" is not among the first 0 attributes of this hub; ` +
        'the hub description was cut there, so the claim tools cannot check it',
    )
  })
})

describe('runClaim', () => {
  const conflict = (version: number) => ({
    content: [],
    isError: true,
    structuredContent: { error: 'conflict', current: { version } },
  })
  const hub = {
    content: [],
    structuredContent: {
      attributes: [
        { id: BY, type: 'actor', config: { multiple: false } },
        { id: AT, type: 'date', config: { includeTime: true, freshFor: 'PT2H' } },
      ],
      truncated: { folders: false, attributes: false, folderAttributes: false },
    },
  }
  const args = { itemId: 'i', actorAttributeId: BY, atAttributeId: AT }

  it('reads the hub, then the item, and patches again at the version a 409 carries', async () => {
    const sent: { path: string; body?: unknown }[] = []
    const answers = [
      hub,
      { content: [], structuredContent: { version: 1 } },
      conflict(2),
      { content: [], isError: true, structuredContent: { error: 'precondition_failed' } },
    ]
    const result = await runClaim(
      (inner) => {
        sent.push(inner)
        return Promise.resolve(answers.shift() ?? conflict(0))
      },
      'claim_item',
      args,
      'me',
      'h',
    )
    expect(result.structuredContent).toEqual({ error: 'precondition_failed' })
    expect(sent.map((s) => s.path)).toEqual(['/hubs/h', '/items/i', '/items/i', '/items/i'])
    expect(sent.map((s) => (s.body as { version?: number } | undefined)?.version)).toEqual([
      undefined,
      undefined,
      1,
      2,
    ])
  })

  it('answers the 409 after 3 more attempts', async () => {
    let patches = 0
    const result = await runClaim(
      (inner) => {
        if (inner.path === '/hubs/h') return Promise.resolve(hub)
        if (inner.method === 'GET') {
          return Promise.resolve({ content: [], structuredContent: { version: 1 } })
        }
        patches++
        return Promise.resolve(conflict(patches + 1))
      },
      'renew_claim',
      args,
      'me',
      'h',
    )
    expect(patches).toBe(4)
    expect(result.structuredContent).toMatchObject({ error: 'conflict' })
  })
})
