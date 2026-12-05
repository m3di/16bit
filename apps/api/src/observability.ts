import { createHash, timingSafeEqual } from 'node:crypto'
import type { Subject } from '@16bit/core'
import type { FastifyInstance, FastifyLoggerOptions, FastifyReply, FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { Identity } from './auth/auth.ts'
import { poolStats, type Database } from './db/database.ts'
import type { Feed } from './feed/feed.ts'
import { METRICS_CONTENT_TYPE, Registry, type Counter, type Histogram } from './metrics.ts'

// Probes, request logs and metrics (M7-03, backlog Q2).
//
// - `GET /health/live`: the process answers. Touches no database, so a slow or lost Postgres
//   never gets an instance restarted.
// - `GET /health/ready`: Postgres answers `SELECT 1` within `PROBE_TIMEOUT_MS`, and the
//   instance is not draining. `GET /health` is the same probe, kept for existing checks.
//   On SIGTERM, server.ts calls `app.startDraining()`: ready answers 503 at once while every
//   other route keeps serving for `SHUTDOWN_DRAIN_MS`, so a load balancer stops sending new
//   requests before the listener closes. Once `app.close()` starts, Fastify answers every
//   request with 503 (`return503OnClosing`).
// - One JSON line per request through Fastify's logger (pino): method, route pattern, status,
//   duration and the caller's principal ID. Never the URL, bodies, headers, cookies, keys or
//   emails: the URL can hold an invite token or a search, so only the route pattern is logged.
//   Probes and scrapes log at `debug`, so the default `info` level leaves them out.
// - `GET /metrics`: the Prometheus text format, for this one process. Open unless
//   `METRICS_TOKEN` is set; then it takes `Authorization: Bearer <token>`, compared in constant
//   time, and answers anything else 401. The header is never logged, like every header.

/** How long readiness waits for `SELECT 1` before answering 503. */
export const PROBE_TIMEOUT_MS = 2000

/** Routes polled every few seconds by infrastructure: logged at `debug`, not `info`. */
const QUIET_ROUTES = new Set(['/health', '/health/live', '/health/ready', '/metrics'])

/** The metrics label of a request no route matched, so unknown paths add no series. */
export const UNMATCHED_ROUTE = '(unmatched)'

/** Log levels `LOG_LEVEL` may name. */
export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const
export type LogLevel = (typeof LOG_LEVELS)[number]

declare module 'fastify' {
  interface FastifyInstance {
    /** Fails readiness from now on; everything else keeps serving (SIGTERM, before `close`). */
    startDraining(): void
  }
  interface FastifyRequest {
    /** Set by routes outside `/v1` that authenticate on their own (`/mcp`), for the log line. */
    logPrincipalId: string | null
  }
}

export interface AppMetrics {
  registry: Registry
  httpRequests: Counter
  httpDuration: Histogram
  mcpToolCalls: Counter
}

/** The registry of one app, with gauges read from `db`'s pool and `feed` when scraped. */
export function createAppMetrics(db: Kysely<Database>, feed: Feed | null): AppMetrics {
  const registry = new Registry()
  const httpRequests = registry.counter(
    'sixteenbit_http_requests_total',
    'HTTP requests answered, by method, route pattern and status. Includes the routes MCP tools run in process.',
    ['method', 'route', 'status'],
  )
  const httpDuration = registry.histogram(
    'sixteenbit_http_request_duration_seconds',
    'Time to answer an HTTP request, by method and route pattern.',
    ['method', 'route'],
  )
  const mcpToolCalls = registry.counter(
    'sixteenbit_mcp_tool_calls_total',
    'MCP tool calls, by tool and the HTTP status of the route it ran ("error" when it threw).',
    ['tool', 'status'],
  )
  registry.gauge('sixteenbit_feed_sockets', 'Change feed sockets open on this process.', [], () =>
    feed ? [{ value: feed.socketTotal }] : [],
  )
  registry.gauge(
    'sixteenbit_feed_listening',
    "1 while the feed's LISTEN connection is up, 0 while it reconnects.",
    [],
    () => (feed ? [{ value: feed.listening ? 1 : 0 }] : []),
  )
  const pool = () => poolStats(db)
  registry.gauge(
    'sixteenbit_db_pool_connections',
    'Pooled database connections, by state: in use or idle.',
    ['state'],
    () => {
      const p = pool()
      if (!p) return []
      return [
        { labels: { state: 'in_use' }, value: p.total - p.idle },
        { labels: { state: 'idle' }, value: p.idle },
      ]
    },
  )
  registry.gauge(
    'sixteenbit_db_pool_waiting',
    'Queries waiting for a pooled connection.',
    [],
    () => {
      const p = pool()
      return p ? [{ value: p.waiting }] : []
    },
  )
  registry.gauge('sixteenbit_db_pool_max', 'Most connections the pool opens.', [], () => {
    const p = pool()
    return p ? [{ value: p.max }] : []
  })
  registry.gauge('process_resident_memory_bytes', 'Resident memory size in bytes.', [], () => [
    { value: process.memoryUsage.rss() },
  ])
  registry.gauge('nodejs_heap_used_bytes', 'V8 heap in use, in bytes.', [], () => [
    { value: process.memoryUsage().heapUsed },
  ])
  const started = Date.now() / 1000 - process.uptime()
  registry.gauge(
    'process_start_time_seconds',
    'Start time of the process since the Unix epoch, in seconds.',
    [],
    () => [{ value: Math.round(started) }],
  )
  return { registry, httpRequests, httpDuration, mcpToolCalls }
}

/**
 * Errors as the logger writes them: name, message, code and stack only. pino's default also
 * copies every enumerable property, and a Postgres error's `detail` can quote row values such
 * as an email.
 */
export function serializeError(error: unknown): {
  type: string
  message: string
  stack: string
  code?: string | number
} {
  if (!(error instanceof Error)) return { type: typeof error, message: String(error), stack: '' }
  const code = (error as { code?: unknown }).code
  return {
    type: error.name,
    message: error.message,
    stack: error.stack ?? '',
    ...((typeof code === 'string' || typeof code === 'number') && { code }),
  }
}

/** Fastify's `logger` option for the server: JSON lines on stdout at `level`. */
export function loggerOptions(
  level: LogLevel,
  stream?: { write(line: string): void },
): FastifyLoggerOptions {
  return {
    level,
    serializers: { err: serializeError },
    ...(stream && { stream }),
  }
}

/** Longest `SHUTDOWN_DRAIN_MS` accepted: past it, an orchestrator has long since killed us. */
export const MAX_SHUTDOWN_DRAIN_MS = 120_000

/**
 * `SHUTDOWN_DRAIN_MS`: how long, after SIGTERM, the server keeps serving with readiness failed
 * before it stops listening. Default 0. Throws unless a whole number up to 120000.
 */
export function shutdownDrainMsFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env['SHUTDOWN_DRAIN_MS']?.trim()
  if (raw === undefined || raw === '') return 0
  const ms = /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isSafeInteger(ms) || ms > MAX_SHUTDOWN_DRAIN_MS) {
    throw new Error(
      `SHUTDOWN_DRAIN_MS must be a whole number of milliseconds from 0 to ${String(MAX_SHUTDOWN_DRAIN_MS)}, not "${raw}"`,
    )
  }
  return ms
}

/** `LOG_LEVEL`, default `info`. Throws on a level pino doesn't know. */
export function logLevelFromEnv(env: NodeJS.ProcessEnv): LogLevel {
  const raw = env['LOG_LEVEL']?.trim().toLowerCase()
  if (raw === undefined || raw === '') return 'info'
  if (!(LOG_LEVELS as readonly string[]).includes(raw)) {
    throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, not "${raw}"`)
  }
  return raw as LogLevel
}

/** Who made the request, as IDs only: the principal, or for a person outside a workspace route, the account. */
function caller(request: FastifyRequest): { principalId: string | null; accountId?: string } {
  // `principal` and `identity` are decorated inside `/v1` only, so read them loosely.
  const loose = request as unknown as {
    principal?: Subject | null
    identity?: Identity | null
    logPrincipalId: string | null
  }
  if (loose.principal) return { principalId: loose.principal.id }
  const identity = loose.identity
  if (identity?.kind === 'agent') return { principalId: identity.principalId }
  if (loose.logPrincipalId) return { principalId: loose.logPrincipalId }
  if (identity?.kind === 'person') return { principalId: null, accountId: identity.accountId }
  return { principalId: null }
}

function logRequest(request: FastifyRequest, reply: FastifyReply, metrics: AppMetrics): void {
  const route = request.routeOptions.url
  const status = reply.statusCode
  const elapsed = reply.elapsedTime
  const label = route ?? UNMATCHED_ROUTE
  metrics.httpRequests.inc({ method: request.method, route: label, status: String(status) })
  metrics.httpDuration.observe({ method: request.method, route: label }, elapsed / 1000)
  const line = {
    method: request.method,
    route: route ?? null,
    status,
    durationMs: Math.round(elapsed * 10) / 10,
    ...caller(request),
  }
  if (route !== undefined && QUIET_ROUTES.has(route)) request.log.debug(line, 'request')
  else request.log.info(line, 'request')
}

export interface ObservabilityOptions {
  db: Kysely<Database>
  metrics: AppMetrics
  /** Defaults to `PROBE_TIMEOUT_MS`; lowered in tests. */
  probeTimeoutMs?: number
  /** When set, `/metrics` requires `Authorization: Bearer <metricsToken>` (`METRICS_TOKEN`). */
  metricsToken?: string | undefined
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest()

/**
 * Whether `header` is `Bearer <token>`. Both sides are hashed first, so the constant-time
 * comparison always sees equal lengths and the time taken says nothing about the token.
 */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const sent = header === undefined ? undefined : /^Bearer (.+)$/i.exec(header)?.[1]
  const matches = timingSafeEqual(sha256(sent ?? ''), sha256(token))
  return sent !== undefined && matches
}

/** `METRICS_TOKEN`, trimmed, or undefined when unset or blank (then `/metrics` is open). */
export function metricsTokenFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env['METRICS_TOKEN']?.trim()
  return raw === undefined || raw === '' ? undefined : raw
}

/** The request log hook, the probes and `/metrics`. Call before any other route or plugin. */
export function registerObservability(app: FastifyInstance, options: ObservabilityOptions): void {
  const { db, metrics } = options
  const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS
  let draining = false
  app.decorate('startDraining', () => {
    draining = true
  })
  app.decorateRequest('logPrincipalId', null)
  app.addHook('onResponse', (request, reply, done) => {
    logRequest(request, reply, metrics)
    done()
  })

  app.get('/health/live', () => ({ status: 'ok' }))

  /** Whether Postgres answers `SELECT 1` within the probe's timeout. */
  const databaseAnswers = async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        resolve(false)
      }, probeTimeoutMs)
    })
    const query = sql`SELECT 1`.execute(db).then(
      () => true,
      () => false,
    )
    const answered = await Promise.race([query, timeout])
    clearTimeout(timer)
    return answered
  }
  const ready = async (_request: FastifyRequest, reply: FastifyReply) => {
    if (draining) return reply.status(503).send({ status: 'draining' })
    if (await databaseAnswers()) return { status: 'ok' }
    return reply.status(503).send({ status: 'unavailable' })
  }
  app.get('/health/ready', ready)
  app.get('/health', ready)

  const { metricsToken } = options
  app.get('/metrics', (request, reply) => {
    if (metricsToken !== undefined && !bearerMatches(request.headers.authorization, metricsToken)) {
      return reply
        .status(401)
        .header('www-authenticate', 'Bearer realm="metrics"')
        .send({ error: 'unauthorized', message: 'A valid metrics token is required' })
    }
    return reply.header('content-type', METRICS_CONTENT_TYPE).send(metrics.registry.render())
  })
}
