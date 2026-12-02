import { createdAgentKeySchema, DEFAULT_CHANGES_LIMIT, MCP_TOOLS } from '@16bit/core'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { MCP_SERVED_TOOLS } from './mcp.ts'
import { createSession, DEFAULT_SESSION_POLICY, SESSION_COOKIE } from './auth/session.ts'
import { parseProxies } from './auth/trusted-header.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { applySeed } from './demo-seed.ts'
import { DEV_OWNER } from './dev-accounts.ts'
import { applyProjectSeed, PARCEL_HUB, projectIds } from './project-seed.ts'

// The MCP server (#318, D87, D88), driven through the SDK's own client against a real Postgres:
// the seeded Parcel Tracker hub, its editor agent key and a viewer key made through the API.
// The client's fetch goes to `app.inject`, so every request passes the same Fastify routing,
// hooks and body parsing as one from the network.

const WS = PARCEL_HUB.workspaceId
const HUB = PARCEL_HUB.hubId
const { folders: F, attr: A } = projectIds(HUB)
const HOST = 'mcp.test:3000'

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
let editorKey: string
let viewerKey: string
let ownerCookie: string
/** An item in another hub of the workspace: hidden from the Parcel keys. */
let otherHubItem: string
/** Headers of every `/v1` request the app served, for the header test. */
const innerHeaders: Record<string, string | string[] | undefined>[] = []
/** And their URLs, in the same order. */
const innerUrls: string[] = []

beforeAll(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await applySeed(db)
  const seeded = await applyProjectSeed(db, { today: new Date() })
  editorKey = seeded.agentKey?.secret ?? ''
  app = buildApp({ db: appDb, mcp: { allowedHosts: [HOST] } })
  app.addHook('onRequest', (request, _reply, done) => {
    if (request.url.startsWith('/v1/')) {
      innerHeaders.push({ ...request.headers })
      innerUrls.push(request.url)
    }
    done()
  })
  const row = await db
    .selectFrom('principal')
    .select('account_id')
    .where('workspace_id', '=', WS)
    .where('id', '=', DEV_OWNER.id)
    .executeTakeFirstOrThrow()
  ownerCookie = `${SESSION_COOKIE}=${await createSession(db, row.account_id ?? '', DEFAULT_SESSION_POLICY)}`
  const created = await app.inject({
    method: 'POST',
    url: `/v1/workspaces/${WS}/hubs/${HUB}/agent-keys`,
    headers: { cookie: ownerCookie },
    payload: { name: 'mcp-viewer', hubRole: 'viewer' },
  })
  expect(created.statusCode, created.body).toBe(201)
  viewerKey = createdAgentKeySchema.parse(created.json()).secret
  const other = await db
    .selectFrom('item')
    .select('id')
    .where('workspace_id', '=', WS)
    .where('hub_id', '<>', HUB)
    .executeTakeFirstOrThrow()
  otherHubItem = other.id
}, 180_000)

afterAll(async () => {
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

/** The client transport's fetch, served by `app.inject`. */
function viaInject(target: FastifyInstance, extra: Record<string, string> = {}) {
  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(url, init)
    const headers: Record<string, string> = { host: HOST }
    request.headers.forEach((value, name) => {
      headers[name] = value
    })
    Object.assign(headers, extra)
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined
    const res = await target.inject({
      method: request.method as 'POST',
      url: new URL(request.url).pathname,
      headers,
      ...(body && { payload: body }),
    })
    const out = new Headers()
    for (const [name, value] of Object.entries(res.headers)) {
      if (value !== undefined)
        out.set(name, Array.isArray(value) ? value.join(', ') : String(value))
    }
    return new Response(res.rawPayload.length > 0 ? res.rawPayload : null, {
      status: res.statusCode,
      headers: out,
    })
  }
}

async function connect(
  key: string,
  options: {
    era?: 'modern' | 'legacy'
    target?: FastifyInstance
    extra?: Record<string, string>
  } = {},
): Promise<Client> {
  const client = new Client(
    { name: 'mcp-test', version: '1.0.0' },
    options.era === 'legacy' ? {} : { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  )
  const transport = new StreamableHTTPClientTransport(new URL(`http://${HOST}/mcp`), {
    fetch: viaInject(options.target ?? app, options.extra),
    requestInit: { headers: { authorization: `Bearer ${key}` } },
  })
  await client.connect(transport)
  return client
}

interface ToolAnswer {
  isError: boolean
  status: number | undefined
  body: Record<string, unknown>
  text: string
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  const content = result.content as { type: string; text: string }[]
  const answer: ToolAnswer = {
    isError: result.isError === true,
    status: (result._meta as { httpStatus?: number } | undefined)?.httpStatus,
    body: (result.structuredContent ?? {}) as Record<string, unknown>,
    text: content[0]?.text ?? '',
  }
  return answer
}

const raw = (
  headers: Record<string, string>,
  payload: object = { jsonrpc: '2.0', id: 1, method: 'tools/list' },
) =>
  app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      host: HOST,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...headers,
    },
    payload,
  })

/** A JSON-RPC answer, sent as JSON or as one SSE `message` event. */
function rpc(body: string): Record<string, unknown> {
  const data = body
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .join('')
  return JSON.parse(data || body) as Record<string, unknown>
}

describe('tools', () => {
  it('lists the wave 1 tools and search with the contract titles, annotations and inputs', async () => {
    const client = await connect(editorKey)
    try {
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name).sort()).toEqual([...MCP_SERVED_TOOLS].sort())
      for (const tool of tools) {
        const contract = MCP_TOOLS[tool.name as (typeof MCP_SERVED_TOOLS)[number]]
        expect(tool.title).toBe(contract.title)
        expect(tool.description).toBe(contract.description)
        expect(tool.annotations).toMatchObject(contract.annotations)
        expect(tool.inputSchema.type).toBe('object')
        // The server fills these in from the key (D28, D88).
        expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain('workspaceId')
        expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain('hubId')
      }
    } finally {
      await client.close()
    }
  })

  it('serves a client on the 2025 handshake from the same tools', async () => {
    const client = await connect(editorKey, { era: 'legacy' })
    try {
      expect((await client.listTools()).tools).toHaveLength(MCP_SERVED_TOOLS.length)
      const hub = await call(client, 'describe_hub')
      expect(hub.isError).toBe(false)
      expect(hub.body).toMatchObject({ hub: { id: HUB } })
    } finally {
      await client.close()
    }
  })

  it('reads the hub, items, queries, aggregates and changes as HTTP does', async () => {
    const client = await connect(editorKey)
    try {
      const hub = await call(client, 'describe_hub')
      expect(hub).toMatchObject({
        isError: false,
        status: 200,
        body: { hub: { id: HUB }, hubRole: 'editor' },
      })
      // The same text alongside the structured content.
      expect(JSON.parse(hub.text)).toEqual(hub.body)

      const query = await call(client, 'query_items', {
        from: F.backlog,
        where: { attribute: A.stage, op: 'eq', value: 'done' },
        limit: 2,
      })
      expect(query.isError, query.text).toBe(false)
      const items = query.body['items'] as { id: string }[]
      expect(items).toHaveLength(2)
      expect(query.body['nextCursor']).toEqual(expect.any(String))

      const one = await call(client, 'get_item', { itemId: items[0]?.id, expand: [A.sprint] })
      expect(one).toMatchObject({ isError: false, status: 200, body: { id: items[0]?.id } })

      const agg = await call(client, 'aggregate', {
        from: F.backlog,
        groupBy: { attribute: A.stage },
        measures: [{ fn: 'count' }, { fn: 'sum', attribute: A.points }],
      })
      expect(agg.isError, agg.text).toBe(false)
      expect(agg.body['groups']).toEqual(expect.any(Array))

      const changes = await call(client, 'get_changes', { after: 0, limit: 3 })
      expect(changes.isError, changes.text).toBe(false)
      expect(changes.body).toMatchObject({ more: true, seq: expect.any(Number) as unknown })
      // Without `limit`, the route gets the contract's default, which the SDK filled in.
      const before = innerHeaders.length
      const defaulted = await call(client, 'get_changes', { after: 0 })
      expect(defaulted.isError, defaulted.text).toBe(false)
      expect(innerUrls.slice(before)).toEqual([
        `/v1/workspaces/${WS}/changes?after=0&limit=${String(DEFAULT_CHANGES_LIMIT)}`,
      ])
      expect((defaulted.body['changes'] as unknown[]).length).toBeGreaterThan(3)
    } finally {
      await client.close()
    }
  })

  it('answers a hidden or missing item with 404, and a bad filter with the route 400', async () => {
    const client = await connect(editorKey)
    try {
      const hidden = await call(client, 'get_item', { itemId: otherHubItem })
      const missing = await call(client, 'get_item', { itemId: 'no-such-item' })
      expect(hidden).toMatchObject({ isError: true, status: 404, body: { error: 'not_found' } })
      // A hidden item and a missing one can't be told apart.
      expect(hidden.body).toEqual(missing.body)
      const byKey = await call(client, 'get_item_by_key', { key: 'nobody/has-this' })
      expect(byKey).toMatchObject({ isError: true, status: 404, body: { error: 'not_found' } })

      const bad = await call(client, 'query_items', {
        from: F.backlog,
        where: { attribute: 'no-such-attribute', op: 'eq', value: 1 },
        limit: 1,
      })
      expect(bad).toMatchObject({ isError: true, status: 400, body: { error: 'invalid_request' } })
    } finally {
      await client.close()
    }
  })

  it('refuses arguments the contract refuses before any route runs', async () => {
    const client = await connect(editorKey)
    try {
      const before = innerHeaders.length
      const result = await client.callTool({ name: 'get_changes', arguments: { after: -1 } })
      expect(result.isError).toBe(true)
      // `hubId` is not an input: the key's hub is used, whatever the caller says.
      const extra = await client.callTool({ name: 'describe_hub', arguments: { hubId: 'other' } })
      expect(extra.isError).toBe(true)
      expect(innerHeaders.length).toBe(before)
    } finally {
      await client.close()
    }
  })

  it('returns comment changes from get_changes, the mutation ID to their author (D96)', async () => {
    const item = await db
      .selectFrom('item')
      .select('id')
      .where('workspace_id', '=', WS)
      .where('hub_id', '=', HUB)
      .executeTakeFirstOrThrow()
    const mutation = crypto.randomUUID()
    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/items/${item.id}/comments`,
      headers: { authorization: `Bearer ${editorKey}` },
      payload: { body: 'Picked up.', clientMutationId: mutation },
    })
    expect(res.statusCode, res.body).toBe(201)
    const { comment } = res.json<{ comment: { id: string; seq: number } }>()

    for (const [key, echoed] of [
      [editorKey, true],
      [viewerKey, false],
    ] as const) {
      const client = await connect(key)
      try {
        const changes = await call(client, 'get_changes', { after: comment.seq - 1 })
        expect(changes.isError, changes.text).toBe(false)
        expect(changes.body['comments']).toEqual([
          expect.objectContaining({
            seq: comment.seq,
            itemId: item.id,
            commentId: comment.id,
            comment: expect.objectContaining({ markdown: 'Picked up.' }) as unknown,
            ...(echoed && { clientMutationId: mutation }),
          }),
        ])
        if (!echoed) {
          expect(
            (changes.body['comments'] as Record<string, unknown>[])[0]?.['clientMutationId'],
          ).toBeUndefined()
        }
      } finally {
        await client.close()
      }
    }
  })

  it('reads a view: 409 stale answers the version, 422 for an unknown zone', async () => {
    const client = await connect(editorKey)
    try {
      const stale = await call(client, 'read_view', { folderId: F.home, version: 0 })
      expect(stale).toMatchObject({ isError: true, status: 409, body: { error: 'stale' } })
      const version = stale.body['version'] as number
      expect(version).toBeGreaterThan(0)

      const view = await call(client, 'read_view', { folderId: F.home, version, tz: 'Europe/Oslo' })
      expect(view.isError, view.text).toBe(false)
      expect(view.body).toMatchObject({ version, blocks: expect.any(Object) as unknown })

      const zone = await call(client, 'read_view', {
        folderId: F.home,
        version,
        tz: 'Mars/Olympus',
      })
      expect(zone).toMatchObject({
        isError: true,
        status: 422,
        body: { error: 'invalid_time_zone' },
      })
    } finally {
      await client.close()
    }
  })

  it('writes: create, replay by clientMutationId, 422, 409 conflict, 412 and delete', async () => {
    const client = await connect(editorKey)
    try {
      const args = {
        folderId: F.backlog,
        values: { [A.title]: 'From MCP', [A.stage]: 'to-do', [A.points]: 3 },
        clientMutationId: '31800000-0000-4000-8000-000000000001',
        cause: { note: 'Filed by the MCP test' },
      }
      const created = await call(client, 'create_item', args)
      expect(created).toMatchObject({ isError: false, status: 201 })
      const id = created.body['id'] as string
      const replay = await call(client, 'create_item', args)
      expect(replay).toMatchObject({ isError: false, status: 201, body: { id, version: 1 } })
      const count = await db
        .selectFrom('item')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('workspace_id', '=', WS)
        .where(sql<boolean>`values->>${A.title} = 'From MCP'`)
        .executeTakeFirstOrThrow()
      expect(Number(count.n)).toBe(1)

      const invalid = await call(client, 'create_item', {
        folderId: F.backlog,
        values: { [A.points]: 1000 },
      })
      expect(invalid).toMatchObject({
        isError: true,
        status: 422,
        body: { error: 'invalid_values' },
      })

      const patched = await call(client, 'patch_item', {
        itemId: id,
        version: 1,
        values: { [A.stage]: 'in-progress' },
        cause: { note: 'Started' },
      })
      expect(patched).toMatchObject({ isError: false, status: 200, body: { id, version: 2 } })

      const conflict = await call(client, 'patch_item', {
        itemId: id,
        version: 1,
        values: { [A.stage]: 'done' },
      })
      expect(conflict).toMatchObject({
        isError: true,
        status: 409,
        body: { error: 'conflict', current: { id, version: 2 } },
      })

      const failed = await call(client, 'patch_item', {
        itemId: id,
        version: 2,
        values: { [A.stage]: 'done' },
        condition: { attribute: A.stage, op: 'eq', value: 'to-do' },
      })
      expect(failed).toMatchObject({
        isError: true,
        status: 412,
        body: { error: 'precondition_failed', current: { id, version: 2 } },
      })

      const wrongVersion = await call(client, 'delete_item', { itemId: id, version: 1 })
      expect(wrongVersion).toMatchObject({
        isError: true,
        status: 409,
        body: { error: 'conflict' },
      })
      const deleted = await call(client, 'delete_item', {
        itemId: id,
        version: 2,
        clientMutationId: '31800000-0000-4000-8000-000000000002',
        cause: { note: 'Done with it' },
      })
      expect(deleted).toMatchObject({ isError: false, status: 204 })
      const again = await call(client, 'delete_item', {
        itemId: id,
        version: 2,
        clientMutationId: '31800000-0000-4000-8000-000000000002',
      })
      expect(again).toMatchObject({ isError: false, status: 204 })
      const cause = await db
        .selectFrom('revision')
        .select('cause')
        .where('workspace_id', '=', WS)
        .where('item_id', '=', id)
        .orderBy('seq', 'desc')
        .executeTakeFirstOrThrow()
      expect(cause.cause).toMatchObject({ note: 'Done with it' })
    } finally {
      await client.close()
    }
  })

  it('upserts by key in the key hub and batches with upserts that name no hub', async () => {
    const client = await connect(editorKey)
    try {
      const first = await call(client, 'upsert_item', {
        key: 'gh/318',
        folderId: F.backlog,
        values: { [A.title]: 'Issue 318' },
        clientMutationId: '31800000-0000-4000-8000-000000000003',
      })
      expect(first).toMatchObject({ isError: false, status: 201, body: { externalKey: 'gh/318' } })
      const replay = await call(client, 'upsert_item', {
        key: 'gh/318',
        folderId: F.backlog,
        values: { [A.title]: 'Issue 318' },
        clientMutationId: '31800000-0000-4000-8000-000000000003',
      })
      expect(replay).toMatchObject({ isError: false, status: 201, body: { id: first.body['id'] } })
      const second = await call(client, 'upsert_item', {
        key: 'gh/318',
        folderId: F.backlog,
        values: { [A.stage]: 'in-review' },
      })
      expect(second).toMatchObject({ isError: false, status: 200, body: { id: first.body['id'] } })
      const read = await call(client, 'get_item_by_key', { key: 'gh/318' })
      expect(read).toMatchObject({ isError: false, body: { id: first.body['id'] } })

      const batch = await call(client, 'batch_write', {
        operations: [
          {
            op: 'upsert',
            key: 'gh/319',
            folderId: F.backlog,
            values: { [A.title]: 'Issue 319' },
            clientMutationId: '31800000-0000-4000-8000-000000000004',
          },
          {
            op: 'create',
            folderId: F.backlog,
            values: { [A.title]: 'Linked', [A.points]: 1000 },
          },
        ],
      })
      expect(batch.isError, batch.text).toBe(false)
      const results = batch.body['results'] as { status: number }[]
      expect(results.map((r) => r.status)).toEqual([201, 422])
    } finally {
      await client.close()
    }
  })

  it("puts the inner request through the route's body limit", async () => {
    const client = await connect(editorKey)
    try {
      // Under the outer limit of /mcp, over the 1 MiB one of `POST /items`.
      const big = await call(client, 'create_item', {
        folderId: F.backlog,
        values: { [A.title]: 'x'.repeat(1_050_000) },
      })
      expect(big).toMatchObject({ isError: true, status: 413, body: { error: 'invalid_request' } })
    } finally {
      await client.close()
    }
  })

  it('refuses every write from a viewer key with 403 and still lets it read', async () => {
    const client = await connect(viewerKey)
    try {
      expect((await call(client, 'describe_hub')).body).toMatchObject({ hubRole: 'viewer' })
      const create = await call(client, 'create_item', {
        folderId: F.backlog,
        values: { [A.title]: 'Nope' },
      })
      expect(create).toMatchObject({ isError: true, status: 403, body: { error: 'forbidden' } })
      const upsert = await call(client, 'upsert_item', {
        key: 'gh/viewer',
        folderId: F.backlog,
        values: { [A.title]: 'Nope' },
      })
      expect(upsert).toMatchObject({ isError: true, status: 403 })
    } finally {
      await client.close()
    }
  })

  it('counts read_view in the same in-flight limit as view data over HTTP (D83)', async () => {
    const limited = buildApp({ db: appDb, mcp: { allowedHosts: [HOST] }, viewRequestsInFlight: 1 })
    const client = await connect(editorKey, { target: limited })
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let locked: () => void = () => undefined
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve
    })
    try {
      const stale = await call(client, 'read_view', { folderId: F.home, version: 0 })
      const version = stale.body['version'] as number
      // Hold the view table, so one HTTP request waits inside the agent's only slot.
      const lock = db.transaction().execute(async (trx) => {
        await sql`LOCK TABLE view IN ACCESS EXCLUSIVE MODE`.execute(trx)
        locked()
        await held
      })
      await isLocked
      const http = limited.inject({
        method: 'GET',
        url: `/v1/workspaces/${WS}/folders/${F.home}/view/data?version=${String(version)}`,
        headers: { authorization: `Bearer ${editorKey}` },
      })
      for (let i = 0; i < 50; i++) {
        const { rows } = await sql<{ n: number }>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND datname = current_database()
        `.execute(db)
        if ((rows[0]?.n ?? 0) >= 1) break
        await new Promise((r) => setTimeout(r, 50))
      }
      const refused = await call(client, 'read_view', { folderId: F.home, version })
      expect(refused).toMatchObject({ isError: true, status: 429, body: { error: 'rate_limited' } })
      release()
      await lock
      expect((await http).statusCode).toBe(200)
      const served = await call(client, 'read_view', { folderId: F.home, version })
      expect(served).toMatchObject({ isError: false, status: 200 })
    } finally {
      release()
      await client.close()
      await limited.close()
    }
  }, 30_000)

  it('sends a route only the headers the tool built, never the outer ones', async () => {
    const client = await connect(editorKey, {
      extra: {
        'x-forwarded-user': DEV_OWNER.id,
        'x-forwarded-for': '10.0.0.1',
        'sec-fetch-site': 'cross-site',
        'x-api-override': 'owner',
      },
    })
    try {
      const before = innerHeaders.length
      await call(client, 'describe_hub')
      await call(client, 'create_item', { folderId: F.backlog, values: { [A.title]: 'Headers' } })
      const seen = innerHeaders.slice(before)
      expect(seen).toHaveLength(2)
      const [get, post] = seen
      expect(Object.keys(get ?? {}).sort()).toEqual(['authorization', 'host', 'user-agent'])
      expect(Object.keys(post ?? {}).sort()).toEqual([
        'authorization',
        'content-length',
        'content-type',
        'host',
        'user-agent',
      ])
      expect(post?.['authorization']).toBe(`Bearer ${editorKey}`)
      expect(post?.['content-type']).toBe('application/json')
    } finally {
      await client.close()
    }
  })
})

describe('signing in to /mcp', () => {
  it('takes an agent key only: no credentials, a bad key and a session are 401', async () => {
    expect((await raw({})).statusCode).toBe(401)
    expect((await raw({ authorization: 'Bearer 16b_not-a-key' })).statusCode).toBe(401)
    expect((await raw({ authorization: 'Basic abc' })).statusCode).toBe(401)
    const session = await raw({ cookie: ownerCookie })
    expect(session.statusCode).toBe(401)
    expect(session.json()).toMatchObject({ error: 'unauthorized' })
    // RFC 6750: a 401 names the scheme.
    expect(session.headers['www-authenticate']).toBe('Bearer realm="16bit"')
  })

  it('refuses a revoked key and an expired key with 401', async () => {
    const make = async (name: string) => {
      const res = await app.inject({
        method: 'POST',
        url: `/v1/workspaces/${WS}/hubs/${HUB}/agent-keys`,
        headers: { cookie: ownerCookie },
        payload: { name, hubRole: 'editor' },
      })
      expect(res.statusCode, res.body).toBe(201)
      return createdAgentKeySchema.parse(res.json())
    }
    const revoked = await make('mcp-revoked')
    expect((await raw({ authorization: `Bearer ${revoked.secret}` })).statusCode).toBe(200)
    const revoke = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/agent-keys/${revoked.key.id}/revoke`,
      headers: { cookie: ownerCookie },
    })
    expect(revoke.statusCode, revoke.body).toBe(200)
    const afterRevoke = await raw({ authorization: `Bearer ${revoked.secret}` })
    expect(afterRevoke.statusCode).toBe(401)
    expect(afterRevoke.json()).toMatchObject({ error: 'unauthorized' })

    const expired = await make('mcp-expired')
    expect((await raw({ authorization: `Bearer ${expired.secret}` })).statusCode).toBe(200)
    await db
      .updateTable('agent_key')
      .set({ expires_at: new Date(Date.now() - 60_000) })
      .where('workspace_id', '=', WS)
      .where('principal_id', '=', expired.key.id)
      .execute()
    const afterExpiry = await raw({ authorization: `Bearer ${expired.secret}` })
    expect(afterExpiry.statusCode).toBe(401)
    expect(afterExpiry.json()).toMatchObject({ error: 'unauthorized' })
  })

  it('refuses subscriptions/listen in-band, without opening a stream', async () => {
    const listen = await raw(
      {
        authorization: `Bearer ${editorKey}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'subscriptions/listen',
      },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'subscriptions/listen',
        params: {
          notifications: { toolsListChanged: true },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': { name: 'mcp-test', version: '1.0.0' },
          },
        },
      },
    )
    expect(listen.headers['content-type']).not.toMatch(/event-stream/)
    expect(rpc(listen.body)).toMatchObject({
      id: 7,
      error: { code: -32603, message: 'Subscription limit reached' },
    })
  })

  it('refuses a session cookie with an Authorization header with 400 (D49)', async () => {
    const both = await raw({ cookie: ownerCookie, authorization: `Bearer ${editorKey}` })
    expect(both.statusCode).toBe(400)
    expect(both.json()).toMatchObject({ error: 'invalid_request' })
  })

  it('never signs in by an identity header, even from a loopback address', async () => {
    // inject's peer is 127.0.0.1, the address a login gateway in front of the API would have.
    for (const name of [
      'x-forwarded-user',
      'x-remote-user',
      'remote-user',
      'x-auth-request-email',
    ]) {
      const res = await raw({ [name]: 'dev@example.com' })
      expect(res.statusCode, name).toBe(401)
    }
  })

  it('never signs in by the trusted header, with it on and the peer in TRUSTED_PROXIES (D87)', async () => {
    // The real setting (#213): the owner's account has the login, and 127.0.0.1, inject's peer,
    // is the gateway. /v1 believes the header; /mcp never reads it.
    const login = 'dev-gateway-login'
    const owner = await db
      .selectFrom('principal')
      .select('account_id')
      .where('workspace_id', '=', WS)
      .where('id', '=', DEV_OWNER.id)
      .executeTakeFirstOrThrow()
    await db
      .updateTable('account')
      .set({ external_login: login })
      .where('id', '=', owner.account_id ?? '')
      .execute()
    const gated = buildApp({
      db: appDb,
      mcp: { allowedHosts: [HOST] },
      trustedHeader: {
        header: 'x-forwarded-user',
        proxies: parseProxies('127.0.0.1,::1'),
        warn: () => undefined,
      },
    })
    try {
      const gateway = { 'x-forwarded-user': login }
      const me = await gated.inject({ url: '/v1/me', headers: { host: HOST, ...gateway } })
      expect(me.statusCode, 'the setting is live on /v1').toBe(200)

      const mcp = (headers: Record<string, string>) =>
        gated.inject({
          method: 'POST',
          url: '/mcp',
          headers: {
            host: HOST,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            ...headers,
          },
          payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        })
      expect((await mcp(gateway)).statusCode).toBe(401)
      expect((await mcp({ ...gateway, 'sec-fetch-site': 'same-origin' })).statusCode).toBe(401)
      // Beside a key the header is ignored, not a 400 as on /v1: the key alone decides.
      const withKey = await mcp({ ...gateway, authorization: `Bearer ${viewerKey}` })
      expect(withKey.statusCode).toBe(200)
      const v1WithKey = await gated.inject({
        url: '/v1/me',
        headers: { host: HOST, ...gateway, authorization: `Bearer ${viewerKey}` },
      })
      expect(v1WithKey.statusCode).toBe(400)
    } finally {
      await gated.close()
      await db
        .updateTable('account')
        .set({ external_login: null })
        .where('id', '=', owner.account_id ?? '')
        .execute()
    }
  })

  it('checks Host against MCP_ALLOWED_HOSTS and refuses another site origin', async () => {
    const auth = { authorization: `Bearer ${editorKey}` }
    expect((await raw({ ...auth })).statusCode).toBe(200)
    expect((await raw({ ...auth, host: 'evil.example:3000' })).statusCode).toBe(403)
    // Same name, another port: an exact match only.
    expect((await raw({ ...auth, host: 'mcp.test:3001' })).statusCode).toBe(403)
    expect((await raw({ ...auth, origin: 'http://evil.example' })).statusCode).toBe(403)
    expect((await raw({ ...auth, origin: 'null' })).statusCode).toBe(403)
    expect((await raw({ ...auth, origin: `http://${HOST}` })).statusCode).toBe(200)
  })

  it('serves POST only', async () => {
    const get = await app.inject({ method: 'GET', url: '/mcp', headers: { host: HOST } })
    expect(get.statusCode).toBe(405)
    expect(get.headers['allow']).toBe('POST')
  })

  it('answers the initialize handshake Claude Code sends, then lists the tools', async () => {
    const auth = { authorization: `Bearer ${editorKey}` }
    for (const protocolVersion of ['2025-06-18', '2025-11-25']) {
      const init = await raw(auth, {
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion,
          capabilities: { roots: {} },
          clientInfo: { name: 'claude-code', version: '2.1.0' },
        },
      })
      expect(init.statusCode, init.body).toBe(200)
      expect(rpc(init.body)).toMatchObject({
        id: 0,
        result: {
          protocolVersion,
          capabilities: { tools: expect.any(Object) as unknown },
          serverInfo: { name: '16bit' },
        },
      })
      const initialized = await raw(
        { ...auth, 'mcp-protocol-version': protocolVersion },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
      )
      expect(initialized.statusCode).toBe(202)
      const list = await raw({ ...auth, 'mcp-protocol-version': protocolVersion })
      expect(list.statusCode, list.body).toBe(200)
      const tools = (rpc(list.body)['result'] as { tools: { name: string }[] }).tools
      expect(tools.map((t) => t.name).sort()).toEqual([...MCP_SERVED_TOOLS].sort())
    }
  })
})

describe('neighbours (#206)', () => {
  it("reads an item's graph as the route does, and refuses what the contract refuses", async () => {
    const link = await db
      .selectFrom('link')
      .select('to_item')
      .where('workspace_id', '=', WS)
      .where('attribute_id', '=', A.epic)
      .orderBy('to_item')
      .executeTakeFirstOrThrow()
    const epic = link.to_item
    const client = await connect(editorKey)
    try {
      const args = { itemId: epic, direction: 'in', attributes: [A.epic], limit: 2 }
      const result = await call(client, 'neighbours', args)
      expect(result).toMatchObject({ isError: false, status: 200 })
      const body = result.body as {
        nodes: { depth: number; item: { id: string } }[]
        edges: { from: string; attributeId: string; to: string }[]
        hidden: number
      }
      expect(body.nodes[0]).toMatchObject({ depth: 0, item: { id: epic } })
      expect(body.nodes.length).toBeGreaterThan(1)
      expect(body.nodes.length).toBeLessThanOrEqual(3)
      expect(body.edges.every((e) => e.attributeId === A.epic && e.to === epic)).toBe(true)
      expect(body.hidden).toBe(0)
      const http = await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${WS}/items/${epic}/neighbours?direction=in&attributes=${A.epic}&limit=2`,
        headers: { authorization: `Bearer ${editorKey}` },
      })
      expect(http.statusCode).toBe(200)
      expect(result.body).toEqual(http.json())

      const missing = await call(client, 'neighbours', { itemId: 'nope' })
      expect(missing).toMatchObject({ isError: true, status: 404 })
      const deep = await client.callTool({
        name: 'neighbours',
        arguments: { itemId: epic, depth: 3 },
      })
      expect(deep.isError).toBe(true)
    } finally {
      await client.close()
    }
  })
})

describe('search (#210)', () => {
  it("searches the key's own hub, title matches first, with cursor paging", async () => {
    const client = await connect(editorKey)
    try {
      const page = await call(client, 'search', { q: 'courier', limit: 2 })
      expect(page).toMatchObject({ isError: false, status: 200 })
      const items = page.body['items'] as { id: string; hubId: string }[]
      expect(items).toHaveLength(2)
      expect(items.every((i) => i.hubId === HUB)).toBe(true)
      const cursor = page.body['nextCursor'] as string
      expect(typeof cursor).toBe('string')
      const next = await call(client, 'search', { q: 'courier', limit: 2, cursor })
      expect(next.isError, next.text).toBe(false)
      const ids = (next.body['items'] as { id: string }[]).map((i) => i.id)
      expect(ids.length).toBeGreaterThan(0)
      expect(ids.some((id) => items.some((i) => i.id === id))).toBe(false)
      // `q` under 2 characters is refused by the contract, before the route.
      expect((await client.callTool({ name: 'search', arguments: { q: 'c' } })).isError).toBe(true)
    } finally {
      await client.close()
    }
  })

  it('never reaches another hub: a key whose hub is hidden is 401, not a 404 search', async () => {
    // The tool takes no hub: it is the key's (D28). A hub hidden from the key means its grant is
    // gone, and then the key itself no longer signs in, so the route's 404 can't be reached.
    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/hubs/${HUB}/agent-keys`,
      headers: { cookie: ownerCookie },
      payload: { name: 'mcp-search-hidden', hubRole: 'viewer' },
    })
    const { key, secret } = createdAgentKeySchema.parse(res.json())
    const client = await connect(secret)
    try {
      expect((await call(client, 'search', { q: 'courier' })).isError).toBe(false)
    } finally {
      await client.close()
    }
    // The API never removes an agent's grant (only its key is revoked), so as the owner here.
    const removed = await db
      .deleteFrom('hub_grant')
      .where('workspace_id', '=', WS)
      .where('principal_id', '=', key.id)
      .executeTakeFirst()
    expect(Number(removed.numDeletedRows)).toBe(1)
    const refused = await raw(
      { authorization: `Bearer ${secret}` },
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search', arguments: { q: 'courier' } },
      },
    )
    expect(refused.statusCode).toBe(401)
  })

  it('passes a 503 timeout through as isError', async () => {
    const slow = buildApp({ db: appDb, mcp: { allowedHosts: [HOST] }, searchTimeoutMs: 50 })
    const client = await connect(editorKey, { target: slow })
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let locked: () => void = () => undefined
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve
    })
    try {
      // Only the search statement reads `item`, and its timeout counts the wait for the lock.
      const lock = db.transaction().execute(async (trx) => {
        await sql`LOCK TABLE item IN ACCESS EXCLUSIVE MODE`.execute(trx)
        locked()
        await held
      })
      await isLocked
      const timedOut = await call(client, 'search', { q: 'courier' })
      release()
      await lock
      expect(timedOut).toMatchObject({ isError: true, status: 503, body: { error: 'timeout' } })
    } finally {
      release()
      await client.close()
      await slow.close()
    }
  }, 30_000)
})
