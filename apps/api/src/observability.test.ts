import { createdAgentKeySchema } from '@16bit/core'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'
import { countToolCall } from './mcp.ts'
import { Registry } from './metrics.ts'
import {
  createAppMetrics,
  bearerMatches,
  logLevelFromEnv,
  metricsTokenFromEnv,
  registerObservability,
  serializeError,
  shutdownDrainMsFromEnv,
} from './observability.ts'

// Probes, request logs and metrics (M7-03) against a real Postgres: one workspace with an owner,
// a hub made through the API and an agent key for it.

const WS = 'w1'
const OWNER = 'obs-owner'
const HOST = 'mcp.test:3000'

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
let cookie: string
let agentKey: string
let agentPrincipal: string
/** Every line the app logged, parsed. */
const lines: Record<string, unknown>[] = []

beforeAll(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await db.insertInto('workspace').values({ id: WS, name: 'Alpha' }).execute()
  await db
    .insertInto('principal')
    .values({ workspace_id: WS, id: OWNER, kind: 'user', name: 'Owner', workspace_role: 'owner' })
    .execute()
  cookie = (await sessionCookie(db, OWNER)).cookie
  app = buildApp({
    db: appDb,
    mcp: { allowedHosts: [HOST] },
    log: {
      level: 'info',
      stream: {
        write: (line: string) => {
          lines.push(JSON.parse(line) as Record<string, unknown>)
        },
      },
    },
  })
  const hub = await app.inject({
    method: 'POST',
    url: `/v1/workspaces/${WS}/hubs`,
    headers: { cookie },
    payload: { id: 'h1', name: 'Hub', color: 'blue', idPrefix: 'HUB' },
  })
  expect(hub.statusCode, hub.body).toBe(201)
  const key = await app.inject({
    method: 'POST',
    url: `/v1/workspaces/${WS}/hubs/h1/agent-keys`,
    headers: { cookie },
    payload: { name: 'obs-agent', hubRole: 'editor' },
  })
  expect(key.statusCode, key.body).toBe(201)
  const created = createdAgentKeySchema.parse(key.json())
  agentKey = created.secret
  agentPrincipal = created.key.id
}, 60_000)

afterAll(async () => {
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

/** The request lines logged since `from`. */
const requestLines = (from: number) => lines.slice(from).filter((l) => l['msg'] === 'request')

describe('probes', () => {
  it('answers live and ready while the database is up; /health is ready', async () => {
    for (const url of ['/health/live', '/health/ready', '/health']) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode, url).toBe(200)
      expect(res.json()).toEqual({ status: 'ok' })
    }
  })

  it('stays live but not ready when the database is down', async () => {
    const dead = createDb('postgres://nobody:wrong@127.0.0.1:1/none')
    const deadApp = buildApp({ db: dead })
    try {
      expect((await deadApp.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200)
      for (const url of ['/health/ready', '/health']) {
        const res = await deadApp.inject({ method: 'GET', url })
        expect(res.statusCode, url).toBe(503)
        expect(res.json()).toEqual({ status: 'unavailable' })
      }
    } finally {
      await deadApp.close()
      await dead.destroy()
    }
  })

  it('answers 503 within the timeout when the database hangs', async () => {
    // Accepts the connection and never answers, so the pool's connect never completes.
    const sockets: Socket[] = []
    const silent: Server = createServer((socket) => sockets.push(socket))
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    const port = (silent.address() as { port: number }).port
    const hung = createDb(`postgres://nobody:wrong@127.0.0.1:${String(port)}/none`)
    const bare = Fastify()
    registerObservability(bare, {
      db: hung,
      metrics: createAppMetrics(hung, null),
      probeTimeoutMs: 100,
    })
    try {
      const started = Date.now()
      const res = await bare.inject({ method: 'GET', url: '/health/ready' })
      expect(res.statusCode).toBe(503)
      expect(Date.now() - started).toBeLessThan(2000)
      expect((await bare.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200)
    } finally {
      await bare.close()
      for (const s of sockets) s.destroy()
      await hung.destroy().catch(() => undefined)
      await new Promise((resolve) => silent.close(resolve))
    }
  })

  it('fails only readiness while draining, and keeps serving the rest', async () => {
    const drainingApp = buildApp({ db: appDb })
    try {
      drainingApp.startDraining()
      for (const url of ['/health/ready', '/health']) {
        const res = await drainingApp.inject({ method: 'GET', url })
        expect(res.statusCode, url).toBe(503)
        expect(res.json()).toEqual({ status: 'draining' })
      }
      expect((await drainingApp.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(
        200,
      )
      const hub = await drainingApp.inject({
        method: 'GET',
        url: `/v1/workspaces/${WS}/hubs/h1`,
        headers: { cookie },
      })
      expect(hub.statusCode).toBe(200)
    } finally {
      await drainingApp.close()
    }
  })

  it('reads SHUTDOWN_DRAIN_MS and refuses a bad one', () => {
    expect(shutdownDrainMsFromEnv({})).toBe(0)
    expect(shutdownDrainMsFromEnv({ SHUTDOWN_DRAIN_MS: ' 5000 ' })).toBe(5000)
    for (const bad of ['-1', '1.5', '5s', '120001']) {
      expect(() => shutdownDrainMsFromEnv({ SHUTDOWN_DRAIN_MS: bad }), bad).toThrow(
        /SHUTDOWN_DRAIN_MS/,
      )
    }
  })

  it('answers 503 once the app is closing', async () => {
    const closingApp = buildApp({ db: appDb })
    let during: number | undefined
    closingApp.addHook('preClose', async () => {
      const { port } = closingApp.server.address() as AddressInfo
      const res = await fetch(`http://127.0.0.1:${String(port)}/health/ready`)
      during = res.status
    })
    await closingApp.listen({ port: 0, host: '127.0.0.1' })
    await closingApp.close()
    expect(during).toBe(503)
  })
})

describe('request log', () => {
  it('writes one line per request with the route pattern, status, duration and principal', async () => {
    const from = lines.length
    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${WS}/hubs/h1?secret=s3cr3t`,
      headers: { cookie },
    })
    expect(res.statusCode).toBe(200)
    const logged = requestLines(from)
    expect(logged).toHaveLength(1)
    const [line] = logged
    expect(line).toMatchObject({
      level: 30,
      msg: 'request',
      method: 'GET',
      route: '/v1/workspaces/:workspaceId/hubs/:hubId',
      status: 200,
      principalId: OWNER,
    })
    expect(typeof line?.['durationMs']).toBe('number')
    const text = JSON.stringify(line)
    // Neither the URL nor anything the client sent: no query, cookie, or session token.
    expect(text).not.toContain('s3cr3t')
    expect(text).not.toContain(cookie.split('=')[1] ?? 'unused')
    expect(text).not.toContain('@test.invalid')
    expect(line).not.toHaveProperty('url')
    expect(line).not.toHaveProperty('req')
    expect(line).not.toHaveProperty('res')
  })

  it("logs an agent's principal and never its key", async () => {
    const from = lines.length
    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${WS}/hubs/h1`,
      headers: { authorization: `Bearer ${agentKey}` },
    })
    expect(res.statusCode).toBe(200)
    const [line] = requestLines(from)
    expect(line).toMatchObject({ principalId: agentPrincipal, status: 200 })
    expect(JSON.stringify(lines.slice(from))).not.toContain(agentKey)
  })

  it('logs the account outside a workspace route, and nothing for an anonymous caller', async () => {
    const from = lines.length
    await app.inject({ method: 'GET', url: '/v1/me', headers: { cookie } })
    await app.inject({ method: 'GET', url: '/v1/me' })
    const [me, anonymous] = requestLines(from)
    expect(me).toMatchObject({ route: '/v1/me', status: 200, principalId: null })
    expect(me?.['accountId']).toBe(`acct-${OWNER}`)
    expect(anonymous).toMatchObject({ route: '/v1/me', status: 401, principalId: null })
    expect(anonymous).not.toHaveProperty('accountId')
  })

  it('logs the route pattern of an invite, never its token', async () => {
    const from = lines.length
    const token = 'inv_never_logged_token'
    const res = await app.inject({
      method: 'POST',
      url: `/v1/auth/invites/${token}`,
      payload: { email: 'someone@example.com', password: 'whatever-password', name: 'X' },
    })
    expect(res.statusCode).toBeGreaterThanOrEqual(400)
    const [line] = requestLines(from)
    expect(line).toMatchObject({ method: 'POST', route: '/v1/auth/invites/:token' })
    const text = JSON.stringify(lines.slice(from))
    expect(text).not.toContain(token)
    expect(text).not.toContain('someone@example.com')
    expect(text).not.toContain('whatever-password')
  })

  it('logs an unknown path with no route, and a 409 conflict with its status', async () => {
    const from = lines.length
    await app.inject({ method: 'GET', url: '/nowhere/at/all' })
    const created = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/items`,
      headers: { cookie },
      payload: { folderId: 'h1', values: {} },
    })
    expect(created.statusCode, created.body).toBe(201)
    const item = created.json<{ id: string }>()
    const stale = await app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${WS}/items/${item.id}`,
      headers: { cookie },
      payload: { version: 99, externalKey: 'stale-write' },
    })
    expect(stale.statusCode).toBe(409)
    const logged = requestLines(from)
    expect(logged[0]).toMatchObject({ route: null, status: 404 })
    expect(logged[2]).toMatchObject({
      method: 'PATCH',
      route: '/v1/workspaces/:workspaceId/items/:itemId',
      status: 409,
      principalId: OWNER,
    })
    expect(JSON.stringify(logged)).not.toContain('/nowhere')
  })

  it('logs probes and scrapes below info', async () => {
    const from = lines.length
    await app.inject({ method: 'GET', url: '/health/live' })
    await app.inject({ method: 'GET', url: '/health/ready' })
    await app.inject({ method: 'GET', url: '/metrics' })
    expect(requestLines(from)).toEqual([])
  })

  it('logs the agent behind an /mcp request, and not the key', async () => {
    const from = lines.length
    await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        host: HOST,
        authorization: `Bearer ${agentKey}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    })
    const mcp = requestLines(from).find((l) => l['route'] === '/mcp')
    expect(mcp).toMatchObject({ method: 'POST', principalId: agentPrincipal })
    expect(JSON.stringify(lines.slice(from))).not.toContain(agentKey)
  })

  it('logs an unhandled 500 through the error serialiser, without a Postgres detail', async () => {
    const own: Record<string, unknown>[] = []
    const failing = buildApp({
      db: appDb,
      log: {
        level: 'info',
        stream: {
          write: (line: string) => {
            own.push(JSON.parse(line) as Record<string, unknown>)
          },
        },
      },
    })
    failing.get('/test-only/boom', () => {
      throw Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
        detail: 'Key (email)=(leak@example.com) already exists.',
        table: 'account',
      })
    })
    try {
      const res = await failing.inject({ method: 'GET', url: '/test-only/boom' })
      expect(res.statusCode).toBe(500)
      expect(res.json()).toEqual({ error: 'internal', message: 'Internal error' })
      const logged = own.find((l) => l['msg'] === 'unhandled error')
      expect(logged).toMatchObject({
        level: 50,
        err: {
          type: 'Error',
          message: 'duplicate key value violates unique constraint',
          code: '23505',
        },
      })
      const err = logged?.['err'] as Record<string, unknown>
      expect(Object.keys(err).sort()).toEqual(['code', 'message', 'stack', 'type'])
      expect(own.filter((l) => l['msg'] === 'request')).toMatchObject([
        { route: '/test-only/boom', status: 500 },
      ])
      expect(JSON.stringify(own)).not.toContain('leak@example.com')
    } finally {
      await failing.close()
    }
  })

  it('serialises errors without extra properties such as a Postgres detail', () => {
    const error = Object.assign(new Error('duplicate key value'), {
      code: '23505',
      detail: 'Key (email)=(someone@example.com) already exists.',
    })
    const out = serializeError(error)
    expect(out).toMatchObject({ type: 'Error', message: 'duplicate key value', code: '23505' })
    expect(JSON.stringify(out)).not.toContain('someone@example.com')
    expect(serializeError('plain')).toMatchObject({ type: 'string', message: 'plain' })
  })

  it('reads LOG_LEVEL and refuses an unknown one', () => {
    expect(logLevelFromEnv({})).toBe('info')
    expect(logLevelFromEnv({ LOG_LEVEL: ' Debug ' })).toBe('debug')
    expect(() => logLevelFromEnv({ LOG_LEVEL: 'loud' })).toThrow(/LOG_LEVEL/)
  })
})

describe('metrics', () => {
  it('needs no token while METRICS_TOKEN is unset', async () => {
    const res = await app.inject({ method: 'GET', url: '/metrics' })
    expect(res.statusCode).toBe(200)
    // A header sent anyway changes nothing.
    const withHeader = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: 'Bearer anything' },
    })
    expect(withHeader.statusCode).toBe(200)
  })

  it('takes only the right bearer token once METRICS_TOKEN is set, and never logs it', async () => {
    const token = 'metrics-token-never-logged-0123456789'
    const own: string[] = []
    const guarded = buildApp({
      db: appDb,
      metricsToken: token,
      log: { level: 'trace', stream: { write: (line: string) => own.push(line) } },
    })
    try {
      const scrape = (authorization?: string) =>
        guarded.inject({
          method: 'GET',
          url: '/metrics',
          ...(authorization !== undefined && { headers: { authorization } }),
        })
      for (const authorization of [
        undefined,
        'Bearer wrong',
        `Bearer ${token}x`,
        `Bearer ${token.slice(0, -1)}`,
        `Basic ${token}`,
        token,
        'Bearer ',
      ]) {
        const res = await scrape(authorization)
        expect(res.statusCode, String(authorization)).toBe(401)
        expect(res.json()).toEqual({
          error: 'unauthorized',
          message: 'A valid metrics token is required',
        })
        expect(res.headers['www-authenticate']).toBe('Bearer realm="metrics"')
        expect(res.body).not.toContain('sixteenbit_')
      }
      const ok = await scrape(`Bearer ${token}`)
      expect(ok.statusCode).toBe(200)
      expect(ok.body).toContain('# TYPE sixteenbit_http_requests_total counter')
      // The scheme is case-insensitive, as for agent keys.
      expect((await scrape(`bearer ${token}`)).statusCode).toBe(200)
      // The probes stay open.
      expect((await guarded.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200)
      // Logged at every level, the token appears nowhere.
      expect(own.length).toBeGreaterThan(0)
      expect(own.join('\n')).not.toContain(token)
    } finally {
      await guarded.close()
    }
  })

  it('reads METRICS_TOKEN and compares bearer tokens', () => {
    expect(metricsTokenFromEnv({})).toBeUndefined()
    expect(metricsTokenFromEnv({ METRICS_TOKEN: '   ' })).toBeUndefined()
    expect(metricsTokenFromEnv({ METRICS_TOKEN: ' s3cret ' })).toBe('s3cret')
    expect(bearerMatches('Bearer s3cret', 's3cret')).toBe(true)
    expect(bearerMatches(undefined, 's3cret')).toBe(false)
    expect(bearerMatches('Bearer s3cre', 's3cret')).toBe(false)
    expect(bearerMatches('Bearer s3cret2', 's3cret')).toBe(false)
  })

  it('counts requests by method, route pattern and status, in the text format', async () => {
    await app.inject({ method: 'GET', url: '/health/live' })
    await app.inject({ method: 'GET', url: '/health/live' })
    await app.inject({ method: 'GET', url: `/v1/workspaces/${WS}/hubs/nope`, headers: { cookie } })
    const res = await app.inject({ method: 'GET', url: '/metrics' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('text/plain; version=0.0.4; charset=utf-8')
    const body = res.body
    expect(body).toMatch(
      /^sixteenbit_http_requests_total\{method="GET",route="\/health\/live",status="200"\} [1-9]\d*$/m,
    )
    expect(body).toContain(
      'sixteenbit_http_requests_total{method="GET",route="/v1/workspaces/:workspaceId/hubs/:hubId",status="404"}',
    )
    expect(body).toContain('# TYPE sixteenbit_http_request_duration_seconds histogram')
    expect(body).toMatch(
      /^sixteenbit_http_request_duration_seconds_count\{method="GET",route="\/health\/live"\} \d+$/m,
    )
    // Unknown paths share one series, so a scan adds none.
    expect(body).not.toContain('/nowhere')
    expect(body).toContain('route="(unmatched)"')
    // The pool's gauges.
    expect(body).toMatch(/^sixteenbit_db_pool_max 10$/m)
    expect(body).toMatch(/^sixteenbit_db_pool_connections\{state="idle"\} \d+$/m)
    expect(body).toMatch(/^sixteenbit_db_pool_waiting \d+$/m)
    // No feed in this app: its gauges have no samples.
    expect(body).toContain('# TYPE sixteenbit_feed_sockets gauge')
    expect(body).not.toMatch(/^sixteenbit_feed_sockets /m)
    expect(body).toMatch(/^process_resident_memory_bytes \d+$/m)
    expect(body.endsWith('\n')).toBe(true)
  })

  it('counts MCP tool calls by tool and status', async () => {
    const call = (id: number, name: string, args: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          host: HOST,
          authorization: `Bearer ${agentKey}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': '2025-06-18',
        },
        payload: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
      })
    const ok = await call(1, 'describe_hub', {})
    expect(ok.statusCode, ok.body).toBe(200)
    const missing = await call(2, 'get_item', { itemId: 'no-such-item' })
    expect(missing.statusCode, missing.body).toBe(200)
    const body = (await app.inject({ method: 'GET', url: '/metrics' })).body
    expect(body).toMatch(/^sixteenbit_mcp_tool_calls_total\{tool="describe_hub",status="200"\} 1$/m)
    expect(body).toMatch(/^sixteenbit_mcp_tool_calls_total\{tool="get_item",status="404"\} 1$/m)
  })

  it('counts a tool call that throws as status "error", and rethrows', async () => {
    const registry = new Registry()
    const toolCalls = registry.counter('calls_total', 'Tool calls.', ['tool', 'status'])
    const failure = new Error('inner request aborted')
    await expect(countToolCall(toolCalls, 'get_item', () => Promise.reject(failure))).rejects.toBe(
      failure,
    )
    await countToolCall(toolCalls, 'get_item', () =>
      Promise.resolve({ content: [], _meta: { httpStatus: 200 } }),
    )
    const text = registry.render()
    expect(text).toContain('calls_total{tool="get_item",status="error"} 1')
    expect(text).toContain('calls_total{tool="get_item",status="200"} 1')
  })

  it('escapes label values and renders histogram buckets cumulatively', () => {
    const registry = new Registry()
    const c = registry.counter('c_total', 'A counter.', ['l'])
    c.inc({ l: 'a"b\\c\nd' }, 2)
    const h = registry.histogram('h_seconds', 'A histogram.', [])
    h.observe({}, 0.003)
    h.observe({}, 0.2)
    h.observe({}, 60)
    const text = registry.render()
    expect(text).toContain('c_total{l="a\\"b\\\\c\\nd"} 2')
    expect(text).toContain('h_seconds_bucket{le="0.005"} 1')
    expect(text).toContain('h_seconds_bucket{le="0.25"} 2')
    expect(text).toContain('h_seconds_bucket{le="10"} 2')
    expect(text).toContain('h_seconds_bucket{le="+Inf"} 3')
    expect(text).toContain('h_seconds_count 3')
    expect(() => registry.counter('c_total', 'Again.')).toThrow(/twice/)
  })
})
