import { Readable } from 'node:stream'
import { MCP_M6_TOOLS, MCP_TOOLS, MCP_WAVE_1_TOOLS } from '@16bit/core'
import {
  createMcpHandler,
  McpServer,
  type AuthInfo,
  type CallToolResult,
  type ServerContext,
} from '@modelcontextprotocol/server'
import type { FastifyInstance, FastifyRequest, HTTPMethods } from 'fastify'
import type { Kysely } from 'kysely'
import { resolveAgentKey, type AgentIdentity } from './auth/agent-key.ts'
import { readCookie, SESSION_COOKIE } from './auth/session.ts'
import type { Database } from './db/database.ts'
import { HttpError } from './http.ts'
import { MCP_CLAIM_TOOLS, runClaim, type ClaimTool } from './mcp-claims.ts'
import type { Counter } from './metrics.ts'

// The MCP server (D22, D87, D88, #318): `POST /mcp` in the API process, Streamable HTTP,
// stateless, with the official SDK v2. Clients that open with a 2025-era `initialize` get the
// SDK's stateless legacy answer from the same tools.
//
// Only agent keys sign in, as `Authorization: Bearer`. The route sits outside `/v1`, so the
// `/v1` auth hook (sessions, and the trusted identity header of D72, #213) never runs on it,
// whatever TRUSTED_PROXIES says: this file reads the bearer token and nothing else. A session
// cookie is 401, a cookie with an `Authorization` header 400 (D49). `Host` must be in
// `MCP_ALLOWED_HOSTS` (DNS rebinding), and an `Origin`, which only browsers send, must be the
// app's own.
//
// Each tool runs its HTTP route in process with `app.inject` (D88). The inner request carries
// only the headers built here: the caller's `Authorization` and, with a body, the content
// type. Nothing of the outer request is copied, so `can()`, row-level security, the body limit,
// D83's in-flight count and deadline, and the error bodies are exactly the HTTP ones.

export interface McpOptions {
  /** `Host` values `/mcp` answers, `host:port` as the client sends it (`MCP_ALLOWED_HOSTS`). */
  allowedHosts: readonly string[]
}

/** The outer body may be a little larger than the inner route's limit, which then decides. */
const MCP_BODY_LIMIT = 1024 * 1024 + 64 * 1024

/** Server info sent in `initialize` and `server/discover`. */
const SERVER_INFO = { name: '16bit', version: '0.0.0' }

const INSTRUCTIONS =
  "Tools for the one hub your agent key belongs to, mirroring 16bit's HTTP API. Start with " +
  'describe_hub: every other tool names folders and attributes by the IDs it returns. Errors ' +
  'carry the API error body (409 conflict, 412 precondition_failed, ...).'

/** One inner request: a route of `/v1/workspaces/:workspaceId`. */
interface InnerRequest {
  method: Extract<HTTPMethods, 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'>
  /** Below `/v1/workspaces/:workspaceId`, with path segments already encoded. */
  path: string
  query?: Record<string, string | undefined>
  body?: unknown
}

type Args = Record<string, unknown>
const seg = (value: unknown) => encodeURIComponent(String(value))
const list = (value: unknown) =>
  Array.isArray(value) && value.length > 0 ? value.join(',') : undefined
const omit = (args: Args, ...keys: string[]) =>
  Object.fromEntries(Object.entries(args).filter(([k]) => !keys.includes(k)))

/**
 * The tools served as one route each: wave 1, plus each later tool once its route exists
 * (search, #210; digest, #319; neighbours, #206), and the comment tools (D103, M6-06).
 */
const MCP_ROUTE_TOOLS = [
  ...MCP_WAVE_1_TOOLS,
  'search',
  'digest',
  'neighbours',
  ...MCP_M6_TOOLS,
] as const

/** Every tool served: the route tools, and the claim tools over `patch_item`'s route (#207). */
export const MCP_SERVED_TOOLS = [...MCP_ROUTE_TOOLS, ...MCP_CLAIM_TOOLS] as const
const isClaimTool = (name: string): name is ClaimTool =>
  (MCP_CLAIM_TOOLS as readonly string[]).includes(name)

/**
 * Each served tool as its route (D88). `args` are the tool's input, already checked by the SDK
 * against the core schema; the route checks them again, as it checks any request.
 */
const ROUTES: Record<
  (typeof MCP_ROUTE_TOOLS)[number],
  (args: Args, hubId: string) => InnerRequest
> = {
  describe_hub: (_args, hubId) => ({ method: 'GET', path: `/hubs/${seg(hubId)}` }),
  get_item: (args) => ({
    method: 'GET',
    path: `/items/${seg(args['itemId'])}`,
    query: { expand: list(args['expand']) },
  }),
  get_item_by_key: (args, hubId) => ({
    method: 'GET',
    path: `/hubs/${seg(hubId)}/items/by-key/${seg(args['key'])}`,
    query: { expand: list(args['expand']) },
  }),
  query_items: (args) => ({ method: 'POST', path: '/query', body: args }),
  aggregate: (args) => ({ method: 'POST', path: '/aggregate', body: args }),
  read_view: (args) => ({
    method: 'GET',
    path: `/folders/${seg(args['folderId'])}/view/data`,
    query: {
      version: String(args['version']),
      blocks: list(args['blocks']),
      tz: args['tz'] as string | undefined,
    },
  }),
  get_changes: (args) => ({
    method: 'GET',
    path: '/changes',
    query: { after: String(args['after']), limit: String(args['limit']) },
  }),
  create_item: (args) => ({ method: 'POST', path: '/items', body: args }),
  patch_item: (args) => ({
    method: 'PATCH',
    path: `/items/${seg(args['itemId'])}`,
    body: omit(args, 'itemId'),
  }),
  delete_item: (args) => ({
    method: 'DELETE',
    path: `/items/${seg(args['itemId'])}`,
    query: {
      version: String(args['version']),
      clientMutationId: args['clientMutationId'] as string | undefined,
    },
    ...(args['cause'] !== undefined && { body: { cause: args['cause'] } }),
  }),
  upsert_item: (args, hubId) => ({
    method: 'PUT',
    path: `/hubs/${seg(hubId)}/items/by-key/${seg(args['key'])}`,
    body: omit(args, 'key'),
  }),
  batch_write: (args, hubId) => ({
    method: 'POST',
    path: '/items/batch',
    body: {
      operations: (args['operations'] as Args[]).map((op) =>
        op['op'] === 'upsert' ? { ...op, hubId } : op,
      ),
    },
  }),
  digest: (args) => ({
    method: 'GET',
    path: `/folders/${seg(args['folderId'])}/view/digest`,
    query: {
      version: typeof args['version'] === 'number' ? String(args['version']) : undefined,
      tz: args['tz'] as string | undefined,
    },
  }),
  neighbours: (args) => ({
    method: 'GET',
    path: `/items/${seg(args['itemId'])}/neighbours`,
    query: {
      depth: String(args['depth']),
      direction: args['direction'] as string | undefined,
      attributes: list(args['attributes']),
      limit: String(args['limit']),
    },
  }),
  search: (args, hubId) => ({
    method: 'GET',
    path: `/hubs/${seg(hubId)}/search`,
    query: {
      q: String(args['q']),
      limit: String(args['limit']),
      cursor: args['cursor'] as string | undefined,
    },
  }),
  list_comments: (args) => ({
    method: 'GET',
    path: `/items/${seg(args['itemId'])}/comments`,
    query: { limit: String(args['limit']), cursor: args['cursor'] as string | undefined },
  }),
  add_comment: (args) => ({
    method: 'POST',
    path: `/items/${seg(args['itemId'])}/comments`,
    body: omit(args, 'itemId'),
  }),
  edit_comment: (args) => ({
    method: 'PATCH',
    path: `/comments/${seg(args['commentId'])}`,
    body: omit(args, 'commentId'),
  }),
  delete_comment: (args) => ({
    method: 'DELETE',
    path: `/comments/${seg(args['commentId'])}`,
    ...(args['cause'] !== undefined && { body: { cause: args['cause'] } }),
  }),
  react: (args) => ({
    method: 'PUT',
    path: `/comments/${seg(args['commentId'])}/reactions/${seg(args['kind'])}`,
  }),
  unreact: (args) => ({
    method: 'DELETE',
    path: `/comments/${seg(args['commentId'])}/reactions/${seg(args['kind'])}`,
  }),
  get_activity: (args) => ({
    method: 'GET',
    path: `/items/${seg(args['itemId'])}/activity`,
    query: {
      limit: String(args['limit']),
      cursor: args['cursor'] as string | undefined,
      include: list(args['include']),
    },
  }),
  // The route reads only the caller's own mention rows, one range of comment_mention's key,
  // so unlike get_changes it has no scan cap (#373): `limit` alone bounds it.
  list_mentions: (args) => ({
    method: 'GET',
    path: '/mentions',
    query: { after: String(args['after']), limit: String(args['limit']) },
  }),
}

/** Runs one inner request as the caller and turns the HTTP answer into a tool result. */
async function runRoute(
  app: FastifyInstance,
  caller: { token: string; agent: AgentIdentity },
  inner: InnerRequest,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const query = new URLSearchParams()
  for (const [k, v] of Object.entries(inner.query ?? {})) if (v !== undefined) query.set(k, v)
  const qs = query.size > 0 ? `?${query.toString()}` : ''
  const hasBody = inner.body !== undefined
  const res = await app.inject({
    method: inner.method,
    url: `/v1/workspaces/${seg(caller.agent.workspaceId)}${inner.path}${qs}`,
    // Only these: nothing a client sends reaches the route except the tool's arguments.
    headers: {
      authorization: `Bearer ${caller.token}`,
      ...(hasBody && { 'content-type': 'application/json' }),
    },
    ...(hasBody && { payload: JSON.stringify(inner.body) }),
    // A client that hangs up cancels the inner request too.
    signal,
  })
  const status = res.statusCode
  const _meta = { httpStatus: status }
  const failed = status >= 400 && { isError: true }
  // 204 (a delete, or its retry) has no body to mirror.
  if (res.body === '') {
    return { content: [{ type: 'text', text: `HTTP ${String(status)}` }], ...failed, _meta }
  }
  let json: unknown
  try {
    json = JSON.parse(res.body)
  } catch {
    json = undefined
  }
  const structured =
    json !== null && typeof json === 'object' && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : undefined
  return {
    content: [{ type: 'text', text: res.body }],
    ...(structured && { structuredContent: structured }),
    ...failed,
    _meta,
  }
}

/** Counts one tool call by the HTTP status of its route, or `error` when it threw. */
export async function countToolCall(
  toolCalls: Counter | undefined,
  tool: string,
  call: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    const result = await call()
    const status = (result._meta as { httpStatus?: unknown } | undefined)?.httpStatus
    toolCalls?.inc({ tool, status: typeof status === 'number' ? String(status) : 'none' })
    return result
  } catch (error) {
    toolCalls?.inc({ tool, status: 'error' })
    throw error
  }
}

function buildServer(
  app: FastifyInstance,
  caller: { token: string; agent: AgentIdentity },
  toolCalls: Counter | undefined,
): McpServer {
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS })
  for (const name of MCP_SERVED_TOOLS) {
    const tool = MCP_TOOLS[name]
    server.registerTool(
      name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        annotations: { title: tool.title, ...tool.annotations },
      },
      (args: Args, ctx: ServerContext) => {
        const signal = ctx.mcpReq.signal
        return countToolCall(toolCalls, name, () => {
          if (isClaimTool(name)) {
            const run = (inner: InnerRequest) => runRoute(app, caller, inner, signal)
            return runClaim(run, name, args, caller.agent.principalId, caller.agent.hubId)
          }
          return runRoute(app, caller, ROUTES[name](args, caller.agent.hubId), signal)
        })
      },
    )
  }
  return server
}

/** `Host` as the allowlist compares it: lowercased, as sent. */
const normaliseHost = (host: string) => host.trim().toLowerCase()

/**
 * `MCP_ALLOWED_HOSTS`: comma-separated `host:port` values. Unset, the API's own loopback
 * addresses on its port.
 */
export function mcpAllowedHostsFromEnv(env: NodeJS.ProcessEnv, port: number): string[] {
  const raw = env['MCP_ALLOWED_HOSTS']
  if (raw === undefined || raw.trim() === '') {
    return [`localhost:${String(port)}`, `127.0.0.1:${String(port)}`, `[::1]:${String(port)}`]
  }
  return raw
    .split(',')
    .map(normaliseHost)
    .filter((h) => h !== '')
}

/** Who calls `/mcp`, or a 400, 401 or 403. Checked before the SDK sees the request. */
async function authenticate(
  db: Kysely<Database>,
  request: FastifyRequest,
  allowed: ReadonlySet<string>,
): Promise<{ token: string; agent: AgentIdentity }> {
  const host = request.headers.host
  if (host === undefined || !allowed.has(normaliseHost(host))) {
    throw new HttpError('forbidden', 'Host not allowed for MCP')
  }
  // Browsers send `Origin`; MCP clients outside a browser don't. One that isn't this host's own
  // origin is another site's page.
  const origin = request.headers.origin
  if (origin !== undefined) {
    // `null`, `file:` and other opaque origins have an empty host.
    const originHost = URL.canParse(origin) ? new URL(origin).host : ''
    if (originHost === '' || normaliseHost(originHost) !== normaliseHost(host)) {
      throw new HttpError('forbidden', 'Cross-origin request refused')
    }
  }
  const cookie = readCookie(request.headers.cookie, SESSION_COOKIE)
  const header = request.headers.authorization
  if (cookie !== undefined && header !== undefined) {
    throw new HttpError(
      'invalid_request',
      'Send either a session cookie or a bearer token, not both',
    )
  }
  if (cookie !== undefined) {
    throw new HttpError('unauthorized', 'MCP takes an agent key, not a session')
  }
  const token = header === undefined ? undefined : /^Bearer (.+)$/i.exec(header)?.[1]
  const agent = token === undefined ? null : await resolveAgentKey(db, token)
  if (!token || !agent) throw new HttpError('unauthorized', 'A valid agent key is required')
  return { token, agent }
}

/** Headers the SDK reads to serve the protocol (never passed on to a route). */
function protocolHeaders(request: FastifyRequest): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    if (name === 'accept' || name === 'content-type' || name.startsWith('mcp-')) {
      headers.set(name, Array.isArray(value) ? value.join(', ') : value)
    }
  }
  return headers
}

/** `toolCalls` counts each tool call for `/metrics` (M7-03). */
export function registerMcp(
  app: FastifyInstance,
  db: Kysely<Database>,
  options: McpOptions,
  toolCalls?: Counter,
): void {
  const allowed = new Set(options.allowedHosts.map(normaliseHost))
  const handler = createMcpHandler(
    ({ authInfo }) => {
      const caller = authInfo?.extra?.['caller'] as
        { token: string; agent: AgentIdentity } | undefined
      // Unreachable: the route authenticates before the handler runs.
      if (!caller) throw new Error('MCP request without a caller')
      return buildServer(app, caller, toolCalls)
    },
    // `maxSubscriptions: 0` refuses every `subscriptions/listen` in-band (-32603): nothing here
    // publishes list changes, and a long-lived stream would outlive its key's revocation, since
    // only new requests are authenticated. No tool sends progress or log notifications, so a
    // tool call is answered with one JSON body.
    { maxRequestBodySize: MCP_BODY_LIMIT, maxSubscriptions: 0 },
  )
  app.addHook('preClose', () => handler.close())

  app.post('/mcp', { bodyLimit: MCP_BODY_LIMIT }, async (request, reply) => {
    let caller: { token: string; agent: AgentIdentity }
    try {
      caller = await authenticate(db, request, allowed)
    } catch (error) {
      // RFC 6750: a 401 names the scheme it wants.
      if (error instanceof HttpError && error.status === 401) {
        reply.header('www-authenticate', 'Bearer realm="16bit"')
      }
      throw error
    }
    request.logPrincipalId = caller.agent.principalId
    // A client that hangs up aborts the exchange, and with it any inner request (`toNodeHandler`
    // does the same).
    const abort = new AbortController()
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) abort.abort()
    })
    const authInfo: AuthInfo = {
      token: caller.token,
      clientId: caller.agent.principalId,
      scopes: [],
      extra: { caller },
    }
    const response = await handler.fetch(
      new Request(`http://${request.headers.host ?? 'localhost'}/mcp`, {
        method: 'POST',
        headers: protocolHeaders(request),
        signal: abort.signal,
      }),
      { authInfo, parsedBody: request.body },
    )
    reply.status(response.status)
    response.headers.forEach((value, name) => {
      if (name !== 'content-length') reply.header(name, value)
    })
    if (!response.body) return reply.send()
    return reply.send(Readable.fromWeb(response.body))
  })

  // Stateless: no session stream (GET) and no session to end (DELETE).
  app.route({
    method: ['GET', 'DELETE'],
    url: '/mcp',
    handler: (_request, reply) =>
      reply
        .status(405)
        .header('allow', 'POST')
        .send({ error: 'invalid_request', message: 'MCP is served over POST only' }),
  })
}
