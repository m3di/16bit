import {
  can,
  aggregateRequestSchema,
  searchQuerySchema,
  neighboursQuerySchema,
  type Neighbours,
  viewDataQuerySchema,
  digestQuerySchema,
  type Digest,
  changeMemberRoleSchema,
  commentPageQuerySchema,
  createCommentSchema,
  deleteCommentBodySchema,
  editCommentSchema,
  mentionsQuerySchema,
  reactionKindSchema,
  type MentionsPage,
  activityQuerySchema,
  type ActivityPage,
  batchRequestSchema,
  changesQuerySchema,
  createAgentKeySchema,
  createAttributeSchema,
  createFolderSchema,
  createHubSchema,
  deleteAttributeQuerySchema,
  deleteFolderQuerySchema,
  createItemSchema,
  deleteItemBodySchema,
  deleteItemQuerySchema,
  EXTERNAL_KEY_MAX_LENGTH,
  externalKeySchema,
  getItemQuerySchema,
  idSchema,
  itemQuerySchema,
  pageQuerySchema,
  patchItemSchema,
  setFolderAttributesSchema,
  upsertItemSchema,
  setHubGrantSchema,
  updateAttributeSchema,
  updateFolderSchema,
  updateHubSchema,
  effectiveHubRole,
  type AggregateResult,
  type BatchResponse,
  type ChangesPage,
  type CommentPage,
  type CommentWriteResult,
  type ViewData,
  type Filter,
  type HubDescription,
  type HubListEntry,
  type ItemQueryResult,
  type ItemRead,
  type SearchResult,
  type Page,
  type Workspace,
} from '@16bit/core'
import type { BlockList } from 'node:net'
import websocket from '@fastify/websocket'
import Fastify, { LogController, type FastifyInstance, type FastifyRequest } from 'fastify'
import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'
import { createAgentKey, listAgentKeys, revokeAgentKey } from './agent-keys.ts'
import { aggregate } from './aggregate.ts'
import { InFlightLimit } from './in-flight.ts'
import { viewData } from './view-data.ts'
import { digest } from './digest.ts'
import { checkTimeZone, hasObjectOperands, resolveReadFilters } from './read-operands.ts'
import { checkHub, folderHub } from './access.ts'
import { readChanges } from './changes.ts'
import {
  createComment,
  deleteComment,
  editComment,
  listComments,
  listMentions,
  setReaction,
} from './comments.ts'
import { itemPrincipals } from './principal-refs.ts'
import { itemRevisions } from './revisions.ts'
import { itemActivity } from './activity.ts'
import { searchHub } from './search.ts'
import { readNeighbours } from './neighbours.ts'
import { Feed, type FeedOptions } from './feed/feed.ts'
import { registerFeedRoute } from './feed/route.ts'
import {
  registerAuthHook,
  requireIdentity,
  resolvePrincipal,
  accountMemberships,
} from './auth/auth.ts'
import {
  DEFAULT_SIGN_IN_LIMIT_PER_EMAIL,
  DEFAULT_SIGN_IN_LIMIT_PER_IP,
  RateLimiter,
  SIGN_IN_SCOPES,
  SIGN_IN_WINDOW_SECONDS,
  type RateLimitPolicy,
} from './auth/rate-limit.ts'
import { registerAuthRoutes, registerInviteRoutes } from './auth/routes.ts'
import { DEFAULT_SESSION_POLICY, type SessionPolicy } from './auth/session.ts'
import { isTrustedPeer, type TrustedHeaderOptions } from './auth/trusted-header.ts'
import type { Database } from './db/database.ts'
import { withScope, workspaceSeq } from './db/scope.ts'
import { decodeCursor, encodeCursor, HttpError, notFound, nulRefusal, parse } from './http.ts'
import {
  backlinks,
  expandItem,
  folderDefinitions,
  getItem,
  itemByKey,
  rerunOnKeyRace,
  queryItems,
} from './items.ts'
import { toAttribute, toFolder, toFolderAttribute, toHub } from './mappers.ts'
import { runBatch } from './batch.ts'
import {
  createWrite,
  deleteWrite,
  patchWrite,
  upsertWrite,
  type WriteContext,
} from './item-writes.ts'
import {
  changeMemberRole,
  createHub,
  listMembers,
  removeMember,
  requireMemberManager,
  revokeHubGrant,
  setHubGrant,
} from './members.ts'
import {
  attributeUsage,
  createAttribute,
  createFolder,
  deleteAttribute,
  deleteFolder,
  deleteHub,
  listHubGrants,
  setFolderAttributes,
  updateAttribute,
  updateFolder,
  updateHub,
} from './schema-writes.ts'
import { registerMcp, type McpOptions } from './mcp.ts'
import {
  createAppMetrics,
  loggerOptions,
  registerObservability,
  type LogLevel,
} from './observability.ts'
import { registerHubExportRoutes } from './hub-export.ts'
import { registerHubTemplateRoutes } from './hub-templates.ts'
import { registerViewRoutes } from './views.ts'
import { isAppRoute, registerWeb, sendAppShell } from './web.ts'
import { WebhookDelivery } from './webhooks/delivery.ts'
import { registerWebhookRoutes, type WebhookOptions } from './webhooks/routes.ts'

export interface AppOptions {
  /** Connects as the API's role, under row-level security (#44). */
  db: Kysely<Database>
  /** Cap on folders and on attributes in a hub description. Folder attributes get 10 times it. */
  maxHubEntries?: number
  /** Cap on linked items in one query or item response. Defaults to `MAX_LINKED_ITEMS`; lowered in tests. */
  maxLinkedItems?: number
  /** Cap on the `hidden` count of backlinks. Defaults to `MAX_HIDDEN_BACKLINKS`; lowered in tests. */
  maxHiddenBacklinks?: number
  /** Bytes of one `GET /changes` page. Defaults to `MAX_CHANGES_PAGE_BYTES`; lowered in tests. */
  maxChangesPageBytes?: number
  /** Directory of the built web app. When set, the API also serves the dashboard (D34). */
  webRoot?: string
  /** Session lifetimes. Defaults to 30 days absolute, 7 days idle. */
  session?: SessionPolicy
  /** Adds `Secure` to the session cookie. Off only for plain-HTTP local development. */
  secureCookies?: boolean
  /** Refuses sign-in with the seeds' published `DEV_PASSWORD`. Set from `devPasswordRefused`. */
  refuseDevPassword?: boolean
  /** Sign-in attempts per email. Defaults to 10 per 15 minutes. */
  loginPerEmail?: RateLimitPolicy
  /**
   * Sign-in and invite acceptance attempts per client IP, or per login when the login gateway
   * signs the request (#338). Defaults to 100 per 15 minutes.
   */
  loginPerIp?: RateLimitPolicy
  /**
   * The load balancers and gateways in front of the API (`TRUSTED_PROXIES`, D72, D107): from
   * these peers `X-Forwarded-For` is believed, so `request.ip` is the client's (Fastify also
   * believes `X-Forwarded-Host` and `-Proto` in `request.host` and `request.protocol`, which the
   * API doesn't read: the Origin checks use the `Host` header). Absent: none are.
   */
  trustedProxies?: BlockList
  /**
   * The change feed (D57, D58): `GET /feed` and its `LISTEN` connection. Without it the route
   * answers 404, and the app opens no connection outside the pool.
   */
  feed?: FeedOptions
  /** Statement timeout of `POST /aggregate`. Defaults to `AGGREGATE_TIMEOUT_MS`; lowered in tests. */
  aggregateTimeoutMs?: number
  /** Statement timeout of a search. Defaults to `SEARCH_TIMEOUT_MS`; lowered in tests. */
  searchTimeoutMs?: number
  /** Edges in one neighbours answer. Defaults to `MAX_NEIGHBOUR_EDGES`; lowered in tests. */
  maxNeighbourEdges?: number
  /** Cap on the `hidden` count of neighbours. Defaults to `MAX_HIDDEN_NEIGHBOURS`; lowered in tests. */
  maxHiddenNeighbours?: number
  /** View-data and aggregate requests one principal may have in flight (D83). Default 4. */
  viewRequestsInFlight?: number
  /** View data's whole-request deadline (D83). Defaults to `VIEW_DATA_DEADLINE_MS`; lowered in tests. */
  viewDataDeadlineMs?: number
  /** Items per view-data response. Defaults to `MAX_VIEW_DATA_ITEMS`; lowered in tests. */
  viewDataMaxItems?: number
  /** How long a hub export waits for its reader to drain. Defaults to `EXPORT_STALL_MS`; lowered in tests. */
  exportStallMs?: number
  /** The MCP server at `POST /mcp` (D87, mcp.ts). Without it the route answers 404. */
  mcp?: McpOptions
  /**
   * Trusted-header sign-in behind a login gateway (D72, auth/trusted-header.ts), for `/v1` only:
   * `/mcp` never reads it. Off when absent.
   */
  trustedHeader?: TrustedHeaderOptions
  /**
   * The request log (M7-03, observability.ts): one JSON line per request at `level`, to
   * `stream` (stdout by default). Off when absent, as in most tests.
   */
  log?: { level: LogLevel; stream?: { write(line: string): void } }
  /** When set, `GET /metrics` requires `Authorization: Bearer <metricsToken>` (M7-03). */
  metricsToken?: string | undefined
  /**
   * Webhooks (D109, webhooks/). The routes are always served; without `secretKey`, create and
   * rotate answer 500. With `deliver` and a key, this instance runs the delivery loop.
   */
  webhooks?: WebhookOptions
}

/** Default cap on folders and attributes returned by a hub description. */
export const MAX_HUB_ENTRIES = 1000

const nameCursorSchema = z.tuple([z.string(), z.string()])
const workspaceParams = z.object({ workspaceId: idSchema })
const hubParams = z.object({ workspaceId: idSchema, hubId: idSchema })
const itemParams = z.object({ workspaceId: idSchema, itemId: idSchema })
const keyParams = z.object({ workspaceId: idSchema, keyId: idSchema })
const commentParams = z.object({ workspaceId: idSchema, commentId: idSchema })
const reactionParams = commentParams.extend({ kind: reactionKindSchema })
const memberParams = z.object({ workspaceId: idSchema, principalId: idSchema })
const grantParams = z.object({ workspaceId: idSchema, hubId: idSchema, principalId: idSchema })
const folderParams = z.object({ workspaceId: idSchema, folderId: idSchema })
const attributeParams = z.object({ workspaceId: idSchema, attributeId: idSchema })
const keyedItemParams = z.object({ workspaceId: idSchema, hubId: idSchema, key: externalKeySchema })

/** See `routerOptions` in `buildApp`. */
const MAX_PATH_PARAM_LENGTH = EXTERNAL_KEY_MAX_LENGTH * 4

export function buildApp(options: AppOptions): FastifyInstance {
  const { db } = options
  const maxHubEntries = options.maxHubEntries ?? MAX_HUB_ENTRIES
  const faCap = maxHubEntries * 10
  const { maxLinkedItems, maxHiddenBacklinks, aggregateTimeoutMs, searchTimeoutMs } = options
  const inFlight = new InFlightLimit(options.viewRequestsInFlight)
  const trustedProxies = options.trustedProxies
  const app = Fastify({
    logger: options.log ? loggerOptions(options.log.level, options.log.stream) : false,
    // Fastify's own request lines carry the URL; observability.ts writes one line per request,
    // with the route pattern instead.
    logController: new LogController({ disableRequestLogging: true }),
    // Fastify asks about each hop of `X-Forwarded-For`, the socket's peer first, and stops at
    // the first untrusted one: that one is `request.ip`.
    ...(trustedProxies && {
      trustProxy: (address: string) => isTrustedPeer(address, trustedProxies),
    }),
    // A path parameter's longest decoded form, in UTF-16 code units. A valid external key
    // (D64) is up to 400 of them (200 code points); find-my-way's default, 100, would refuse it
    // before the route. Some room past that, so a key a little too long is a 400 from
    // `externalKeySchema`, not a 404 from the router.
    routerOptions: { maxParamLength: MAX_PATH_PARAM_LENGTH },
  })
  const auth = {
    db,
    session: options.session ?? DEFAULT_SESSION_POLICY,
    secureCookies: options.secureCookies ?? true,
    trustedHeader: options.trustedHeader,
  }
  // In Postgres, shared by every instance (D107).
  const emailLimiter = new RateLimiter(
    db,
    SIGN_IN_SCOPES.email,
    options.loginPerEmail ?? {
      max: DEFAULT_SIGN_IN_LIMIT_PER_EMAIL,
      windowSeconds: SIGN_IN_WINDOW_SECONDS,
    },
  )
  const clientPolicy = options.loginPerIp ?? {
    max: DEFAULT_SIGN_IN_LIMIT_PER_IP,
    windowSeconds: SIGN_IN_WINDOW_SECONDS,
  }
  const ipLimiter = new RateLimiter(db, SIGN_IN_SCOPES.ip, clientPolicy)
  const loginLimiter = new RateLimiter(db, SIGN_IN_SCOPES.login, clientPolicy)

  const feed = options.feed ? new Feed(db, auth.session, options.feed) : null
  const metrics = createAppMetrics(db, feed)
  // First, so its request hook sees every route.
  registerObservability(app, { db, metrics, metricsToken: options.metricsToken })

  // Before every route, so it can take over upgrades (its README). Frames past `maxPayload`
  // close the socket (1009); between `MAX_CLIENT_MESSAGE_BYTES` and it they answer
  // `message_too_large` (D57).
  void app.register(websocket, { options: { maxPayload: 64 * 1024 } })
  if (feed) {
    app.addHook('onReady', () => feed.start())
    // Before @fastify/websocket's own close, so sockets get a going-away code and reason.
    app.addHook('preClose', () => feed.close())
  }
  const webhooks = options.webhooks ?? { secretKey: null }
  if (webhooks.deliver && webhooks.secretKey) {
    const delivery = new WebhookDelivery(db, {
      secretKey: webhooks.secretKey,
      allowPrivate: webhooks.allowPrivate ?? false,
      ...(webhooks.send && { send: webhooks.send }),
      ...(webhooks.resolve && { resolve: webhooks.resolve }),
    })
    app.addHook('onReady', () => {
      delivery.start()
    })
    app.addHook('preClose', () => delivery.close())
  }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) return reply.status(error.status).send(error.body())
    // U+0000 in a field the core schemas don't check (#221).
    const nul = nulRefusal(error, `${request.method} ${request.routeOptions.url ?? '(no route)'}`)
    if (nul) return reply.status(nul.status).send(nul.body())
    // Fastify's own client errors keep their status: 400 malformed JSON, 413 body too large,
    // 415 unsupported content type, and so on.
    const status = (error as { statusCode?: number }).statusCode
    if (status !== undefined && status >= 400 && status < 500) {
      const message = (error as Error).message
      return reply.status(status).send({ error: 'invalid_request', message })
    }
    // Without the request log (most tests), still on stderr.
    if (options.log) request.log.error({ err: error }, 'unhandled error')
    else console.error(error)
    return reply.status(500).send({ error: 'internal', message: 'Internal error' })
  })
  const webRoot = options.webRoot
  if (webRoot) registerWeb(app, webRoot)

  app.setNotFoundHandler((request, reply) => {
    if (webRoot && isAppRoute(request)) return sendAppShell(reply)
    return reply.status(404).send({ error: 'not_found', message: 'Route not found' })
  })

  // Outside `/v1`: it signs in with agent keys only, never through the `/v1` auth hook.
  if (options.mcp) registerMcp(app, db, options.mcp, metrics.mcpToolCalls)

  void app.register(
    (v1, _opts, done) => {
      registerAuthHook(v1, auth)
      registerAuthRoutes(v1, {
        ...auth,
        emailLimiter,
        ipLimiter,
        loginLimiter,
        refuseDevPassword: options.refuseDevPassword ?? false,
      })

      v1.get('/workspaces', async (request): Promise<Page<Workspace>> => {
        const identity = requireIdentity(request)
        const { limit, cursor } = parse(pageQuerySchema, request.query)
        const after = cursor ? decodeCursor(nameCursorSchema, cursor) : null
        if (identity.kind === 'person') {
          // Only through the membership lookup: it runs before any workspace is set, so a
          // direct read of `workspace` here would come back empty under row-level security.
          let q = accountMemberships(db, identity.accountId)
          if (after)
            q = q.where(
              sql<boolean>`(m.workspace_name, m.workspace_id) > (${after[0]}, ${after[1]})`,
            )
          const rows = await q
            .orderBy('m.workspace_name')
            .orderBy('m.workspace_id')
            .limit(limit + 1)
            .execute()
          const workspaces = rows.map((r): Workspace => ({
            id: r.workspace_id,
            name: r.workspace_name,
            createdAt: r.workspace_created_at.toISOString(),
          }))
          return page(workspaces, limit, (w) => [w.name, w.id])
        }
        // An agent has exactly one workspace, its key's, taken from the key lookup (RLS-safe
        // like the branch above). One row never yields a next cursor, so any cursor is past it.
        const workspace: Workspace = {
          id: identity.workspaceId,
          name: identity.workspaceName,
          createdAt: identity.workspaceCreatedAt.toISOString(),
        }
        return page(after ? [] : [workspace], limit, (w) => [w.name, w.id])
      })

      void v1.register(
        (ws, _o, wsDone) => {
          /** Runs a handler's queries in the caller's RLS scope: one transaction per request. */
          const scoped = <T>(
            request: FastifyRequest,
            fn: (trx: Transaction<Database>) => Promise<T>,
          ): Promise<T> =>
            withScope(
              db,
              {
                workspaceId: parse(workspaceParams, request.params).workspaceId,
                principalId: request.principal.id,
              },
              fn,
            )
          /**
           * `scoped`, in one `REPEATABLE READ READ ONLY` transaction, for reads that carry the
           * workspace `seq`: it and the rows come from one snapshot (D58).
           */
          const snapshot = <T>(
            request: FastifyRequest,
            fn: (trx: Transaction<Database>) => Promise<T>,
          ): Promise<T> =>
            withScope(
              db,
              {
                workspaceId: parse(workspaceParams, request.params).workspaceId,
                principalId: request.principal.id,
              },
              fn,
              { snapshot: true },
            )

          // A workspace exists for the caller only if the caller is a principal in it.
          ws.addHook('preHandler', async (request) => {
            const { workspaceId } = parse(workspaceParams, request.params)
            request.principal = await resolvePrincipal(db, requireIdentity(request), workspaceId)
          })

          registerInviteRoutes(ws, db)
          if (feed) registerFeedRoute(ws, feed)

          ws.get('/hubs', async (request): Promise<Page<HubListEntry>> => {
            const { workspaceId } = parse(workspaceParams, request.params)
            const { limit, cursor } = parse(pageQuerySchema, request.query)
            const me = request.principal
            // Owners and admins see every hub's name; everyone else, agents included, only
            // the hubs they hold a grant on (docs/ROLES.md).
            const listAll = can(me, 'hub.listAll') === 'allow'
            const q = (trx: Transaction<Database>) =>
              trx
                .selectFrom('folder as f')
                .leftJoin('hub_grant as g', (j) =>
                  j
                    .onRef('g.workspace_id', '=', 'f.workspace_id')
                    .onRef('g.hub_id', '=', 'f.id')
                    .on('g.principal_id', '=', me.id),
                )
                .selectAll('f')
                .select('g.hub_role')
                .where('f.workspace_id', '=', workspaceId)
                .where('f.parent_id', 'is', null)
            const after = cursor ? decodeCursor(nameCursorSchema, cursor) : null
            const rows = await scoped(request, (trx) => {
              let sel = q(trx)
              if (!listAll) sel = sel.where('g.principal_id', 'is not', null)
              if (after) sel = sel.where(sql<boolean>`(f.name, f.id) > (${after[0]}, ${after[1]})`)
              return sel
                .orderBy('f.name')
                .orderBy('f.id')
                .limit(limit + 1)
                .execute()
            })
            const hubs = rows.map(({ hub_role, ...row }): HubListEntry => {
              const hubRole = effectiveHubRole(me, hub_role)
              if (hubRole) return { ...toFolder(row), access: 'granted', hubRole }
              // Name only: not even the item count of a hub the caller can't see into.
              return {
                access: 'none',
                workspaceId: row.workspace_id,
                id: row.id,
                name: row.name,
                color: toFolder(row).color,
              }
            })
            return page(hubs, limit, (h) => [h.name, h.id])
          })

          ws.post('/hubs', async (request, reply) => {
            const { workspaceId } = parse(workspaceParams, request.params)
            const body = parse(createHubSchema, request.body)
            const hub = await scoped(request, (trx) =>
              createHub(trx, workspaceId, request.principal, body),
            )
            return reply.status(201).send(hub)
          })

          ws.put('/hubs/:hubId/grants/:principalId', async (request) => {
            const { workspaceId, hubId, principalId } = parse(grantParams, request.params)
            const { hubRole } = parse(setHubGrantSchema, request.body)
            return scoped(request, (trx) =>
              setHubGrant(trx, workspaceId, request.principal, hubId, principalId, hubRole),
            )
          })

          ws.delete('/hubs/:hubId/grants/:principalId', async (request, reply) => {
            const { workspaceId, hubId, principalId } = parse(grantParams, request.params)
            await scoped(request, (trx) =>
              revokeHubGrant(trx, workspaceId, request.principal, hubId, principalId),
            )
            return reply.status(204).send()
          })

          ws.get('/members', async (request) => {
            const { workspaceId } = parse(workspaceParams, request.params)
            const query = parse(pageQuerySchema, request.query)
            return scoped(request, (trx) => listMembers(trx, workspaceId, request.principal, query))
          })

          ws.patch('/members/:principalId', async (request) => {
            const { workspaceId, principalId } = parse(memberParams, request.params)
            const { workspaceRole } = parse(changeMemberRoleSchema, request.body)
            // Non-managers are refused before the transaction (#71 review): no owner rows locked.
            requireMemberManager(request.principal)
            return scoped(request, (trx) =>
              changeMemberRole(trx, workspaceId, request.principal, principalId, workspaceRole),
            )
          })

          ws.delete('/members/:principalId', async (request, reply) => {
            const { workspaceId, principalId } = parse(memberParams, request.params)
            requireMemberManager(request.principal)
            await scoped(request, (trx) =>
              removeMember(trx, workspaceId, request.principal, principalId),
            )
            return reply.status(204).send()
          })

          ws.get('/hubs/:hubId', async (request): Promise<HubDescription> => {
            const { workspaceId, hubId } = parse(hubParams, request.params)
            return snapshot(request, async (db) => {
              const hubRole = await checkHub(
                db,
                workspaceId,
                request.principal,
                hubId,
                'hub.read',
                'Hub',
              )
              const folders = await db
                .selectFrom('folder')
                .selectAll()
                .where('workspace_id', '=', workspaceId)
                .where('hub_id', '=', hubId)
                .orderBy(sql`parent_id IS NULL`, 'desc')
                .orderBy('name')
                .orderBy('id')
                .limit(maxHubEntries + 2)
                .execute()
              const hub = folders[0]
              if (hub?.id !== hubId) throw notFound('Hub')
              const [attributes, folderAttributes] = await Promise.all([
                db
                  .selectFrom('attribute')
                  .selectAll()
                  .where('workspace_id', '=', workspaceId)
                  .where('hub_id', '=', hubId)
                  .orderBy('name')
                  .orderBy('id')
                  .limit(maxHubEntries + 1)
                  .execute(),
                db
                  .selectFrom('folder_attribute')
                  .selectAll()
                  .where('workspace_id', '=', workspaceId)
                  .where('hub_id', '=', hubId)
                  .orderBy('folder_id')
                  .orderBy('position')
                  .limit(faCap + 1)
                  .execute(),
              ])
              // Each list is fetched with one extra row, which only says whether it was cut off.
              const subfolders = folders.slice(1)
              return {
                hub: toHub(hub),
                hubRole,
                folders: subfolders.slice(0, maxHubEntries).map(toFolder),
                attributes: attributes.slice(0, maxHubEntries).map(toAttribute),
                folderAttributes: folderAttributes.slice(0, faCap).map(toFolderAttribute),
                truncated: {
                  folders: subfolders.length > maxHubEntries,
                  attributes: attributes.length > maxHubEntries,
                  folderAttributes: folderAttributes.length > faCap,
                },
                seq: await workspaceSeq(db, workspaceId),
              }
            })
          })

          ws.post('/query', async (request) => {
            const { workspaceId } = parse(workspaceParams, request.params)
            const query = parse(itemQuerySchema, request.body)
            return snapshot(request, async (trx): Promise<ItemQueryResult> => {
              const hubId = await folderHub(trx, workspaceId, query.from)
              await checkHub(trx, workspaceId, request.principal, hubId, 'hub.read', 'Folder')
              if (query.tz !== undefined) await checkTimeZone(trx, query.tz)
              // `$me` and `$now` (D79) resolve before the query is compiled.
              let where: Filter | null | undefined = query.where
              if (hasObjectOperands(where)) {
                const definitions = await folderDefinitions(trx, workspaceId, query.from)
                ;[where] = await resolveReadFilters(
                  trx,
                  definitions.map((d) => d.attribute),
                  request.principal.id,
                  query.tz ?? 'UTC',
                  [{ where, path: 'where' }],
                )
              }
              const result = await queryItems(
                trx,
                workspaceId,
                request.principal,
                { ...query, where: where ?? null },
                { maxLinkedItems },
              )
              return { ...result, seq: await workspaceSeq(trx, workspaceId) }
            })
          })

          // Aggregates (D80, aggregate.ts): as the caller, in the request's snapshot.
          ws.post('/aggregate', async (request) => {
            const { workspaceId } = parse(workspaceParams, request.params)
            const body = parse(aggregateRequestSchema, request.body)
            return inFlight.run(workspaceId, request.principal.id, () =>
              snapshot(request, async (trx): Promise<AggregateResult> => {
                const result = await aggregate(trx, workspaceId, request.principal, body, {
                  timeoutMs: aggregateTimeoutMs,
                })
                return { ...result, seq: await workspaceSeq(trx, workspaceId) }
              }),
            )
          })

          // View data (D83, view-data.ts): every data block of the folder's view in one
          // snapshot, sharing the per-principal limit with `/aggregate`.
          ws.get('/folders/:folderId/view/data', async (request): Promise<ViewData> => {
            const { workspaceId, folderId } = parse(folderParams, request.params)
            const query = parse(viewDataQuerySchema, request.query)
            return inFlight.run(workspaceId, request.principal.id, () =>
              snapshot(request, (trx) =>
                viewData(
                  trx,
                  workspaceId,
                  request.principal,
                  { folderId, ...query },
                  { deadlineMs: options.viewDataDeadlineMs, maxItems: options.viewDataMaxItems },
                ),
              ),
            )
          })

          // The digest (D86, digest.ts): the view data above as Markdown, from the same code
          // path, snapshot, deadline and in-flight count. `version` is optional.
          ws.get('/folders/:folderId/view/digest', async (request): Promise<Digest> => {
            const { workspaceId, folderId } = parse(folderParams, request.params)
            const query = parse(digestQuerySchema, request.query)
            return inFlight.run(workspaceId, request.principal.id, () =>
              snapshot(request, (trx) =>
                digest(
                  trx,
                  workspaceId,
                  request.principal,
                  { folderId, ...query },
                  { deadlineMs: options.viewDataDeadlineMs, maxItems: options.viewDataMaxItems },
                ),
              ),
            )
          })

          // Item writes check the caller's grant in the write's own transaction and hold it
          // (FOR SHARE) until commit, so a revoke can't land between the check and the write.
          // With a `clientMutationId`, a retry answers as the first attempt did and writes
          // nothing (D59, mutations.ts). A write's `seq` is read in its own transaction, which
          // still holds the workspace row: it is the write's own revision. A `condition` (D66)
          // that fails is a 412 and writes nothing, so its mutation ID is not recorded and a
          // retry is evaluated again.

          const run =
            (request: FastifyRequest) =>
            <R>(fn: (trx: Transaction<Database>) => Promise<R>) =>
              scoped(request, fn)

          /** The caller and its scope, for the item writes in item-writes.ts. */
          const writer = (request: FastifyRequest): WriteContext => ({
            run: run(request),
            workspaceId: parse(workspaceParams, request.params).workspaceId,
            principal: request.principal,
          })

          ws.post('/items', async (request, reply) => {
            const body = parse(createItemSchema, request.body)
            return reply.status(201).send(await createWrite(writer(request), body))
          })

          // Batch writes (D65, batch.ts): the body is checked whole, then each operation runs on
          // its own, in order, and answers as its route would.
          ws.post('/items/batch', async (request): Promise<BatchResponse> => {
            const { operations } = parse(batchRequestSchema, request.body)
            return { results: await runBatch(writer(request), operations) }
          })

          ws.get('/changes', async (request): Promise<ChangesPage> => {
            const { workspaceId } = parse(workspaceParams, request.params)
            const { after, limit } = parse(changesQuerySchema, request.query)
            // Every hub the caller can read, as row-level security decides; an agent's is its own.
            return snapshot(request, (trx) =>
              readChanges(trx, workspaceId, {
                principalId: request.principal.id,
                after,
                limit,
                maxBytes: options.maxChangesPageBytes,
              }),
            )
          })

          ws.get('/items/:itemId', async (request): Promise<ItemRead> => {
            const { workspaceId, itemId } = parse(itemParams, request.params)
            const { expand } = parse(getItemQuerySchema, request.query)
            return snapshot(request, async (trx) => {
              const item = await getItem(trx, workspaceId, itemId)
              await checkHub(trx, workspaceId, request.principal, item.hubId, 'hub.read', 'Item')
              const seq = await workspaceSeq(trx, workspaceId)
              // The item's actor values and updatedBy, named (D106).
              const principals = await itemPrincipals(trx, workspaceId, item)
              if (expand.length === 0) return { ...item, principals, seq }
              const read = await expandItem(trx, workspaceId, request.principal, item, expand, {
                maxLinkedItems,
              })
              return { ...read, principals, seq }
            })
          })

          // Comments (D93 to D97, comments.ts). The list reads one snapshot; each write runs in
          // one transaction with comment writes' lock order. Every answer names its principals
          // (D106).

          ws.get('/items/:itemId/comments', async (request): Promise<CommentPage> => {
            const { workspaceId, itemId } = parse(itemParams, request.params)
            const page = parse(commentPageQuerySchema, request.query)
            return snapshot(request, (trx) =>
              listComments(trx, workspaceId, request.principal, itemId, page),
            )
          })

          ws.post('/items/:itemId/comments', async (request, reply) => {
            const { itemId } = parse(itemParams, request.params)
            const body = parse(createCommentSchema, request.body)
            return reply.status(201).send(await createComment(writer(request), itemId, body))
          })

          ws.patch('/comments/:commentId', async (request): Promise<CommentWriteResult> => {
            const { commentId } = parse(commentParams, request.params)
            const { body } = parse(editCommentSchema, request.body)
            return editComment(writer(request), commentId, body)
          })

          ws.delete('/comments/:commentId', async (request, reply) => {
            const { commentId } = parse(commentParams, request.params)
            const { cause } = parse(deleteCommentBodySchema, request.body)
            await deleteComment(writer(request), commentId, cause)
            return reply.status(204).send()
          })

          // Reactions (D98): the caller's own, idempotent, through set_reaction.
          for (const [method, on] of [
            ['put', true],
            ['delete', false],
          ] as const) {
            ws[method](
              '/comments/:commentId/reactions/:kind',
              async (request): Promise<CommentWriteResult> => {
                const { commentId, kind } = parse(reactionParams, request.params)
                return setReaction(writer(request), commentId, kind, on)
              },
            )
          }

          // The caller's mentions (D97), an agent's inbox: one snapshot, as /changes.
          ws.get('/mentions', async (request): Promise<MentionsPage> => {
            const { workspaceId } = parse(workspaceParams, request.params)
            const page = parse(mentionsQuerySchema, request.query)
            return snapshot(request, (trx) =>
              listMentions(trx, workspaceId, request.principal, page),
            )
          })

          ws.get('/items/:itemId/backlinks', async (request) => {
            const { workspaceId, itemId } = parse(itemParams, request.params)
            const page = parse(pageQuerySchema, request.query)
            return scoped(request, (trx) =>
              backlinks(trx, workspaceId, request.principal, itemId, page, maxHiddenBacklinks),
            )
          })

          // Neighbours (D67, neighbours.ts): the item's graph over `link`, in one snapshot with `seq`.
          ws.get('/items/:itemId/neighbours', async (request): Promise<Neighbours> => {
            const { workspaceId, itemId } = parse(itemParams, request.params)
            const query = parse(neighboursQuerySchema, request.query)
            return snapshot(request, (trx) =>
              readNeighbours(trx, workspaceId, request.principal, itemId, query, {
                maxEdges: options.maxNeighbourEdges,
                maxHidden: options.maxHiddenNeighbours,
              }),
            )
          })

          ws.get('/items/:itemId/revisions', async (request) => {
            const { workspaceId, itemId } = parse(itemParams, request.params)
            const page = parse(pageQuerySchema, request.query)
            // One snapshot, as for GET /items/:itemId: the 404 check and the page agree.
            return snapshot(request, (trx) =>
              itemRevisions(trx, workspaceId, request.principal, itemId, page),
            )
          })

          // An item's revisions and comments merged by `seq`, newest first (D99, activity.ts).
          ws.get('/items/:itemId/activity', async (request): Promise<ActivityPage> => {
            const { workspaceId, itemId } = parse(itemParams, request.params)
            const page = parse(activityQuerySchema, request.query)
            return snapshot(request, (trx) =>
              itemActivity(trx, workspaceId, request.principal, itemId, page),
            )
          })

          ws.patch('/items/:itemId', async (request) => {
            const { itemId } = parse(itemParams, request.params)
            const body = parse(patchItemSchema, request.body)
            return patchWrite(writer(request), itemId, body)
          })

          ws.delete('/items/:itemId', async (request, reply) => {
            const { itemId } = parse(itemParams, request.params)
            const { version, clientMutationId } = parse(deleteItemQuerySchema, request.query)
            const { cause } = parse(deleteItemBodySchema, request.body)
            // The first delete answered 204; so does its retry.
            await deleteWrite(writer(request), itemId, { version, clientMutationId, cause })
            return reply.status(204).send()
          })

          // By external key (D64). The key is the last path segment, URL-encoded, so it may hold
          // `/`, `?`, `#` and `%`. A hub the caller can't read is 404, as is a key no item of
          // it holds.
          ws.get('/hubs/:hubId/items/by-key/:key', async (request): Promise<ItemRead> => {
            const { workspaceId, hubId, key } = parse(keyedItemParams, request.params)
            const { expand } = parse(getItemQuerySchema, request.query)
            return snapshot(request, async (trx) => {
              await checkHub(trx, workspaceId, request.principal, hubId, 'hub.read', 'Item')
              const item = await itemByKey(trx, workspaceId, hubId, key)
              if (!item) throw notFound('Item')
              const seq = await workspaceSeq(trx, workspaceId)
              const principals = await itemPrincipals(trx, workspaceId, item)
              if (expand.length === 0) return { ...item, principals, seq }
              const read = await expandItem(trx, workspaceId, request.principal, item, expand, {
                maxLinkedItems,
              })
              return { ...read, principals, seq }
            })
          })

          // Creates (201) or patches (200) the item holding the key. Two upserts racing on a
          // new key both miss it; the one whose insert loses to the unique index reruns, finds
          // the winner's item and patches it. A retry with a known `clientMutationId` answers
          // as its first attempt did, whichever of the two that was (D59).
          ws.put('/hubs/:hubId/items/by-key/:key', async (request, reply) => {
            const { hubId, key } = parse(keyedItemParams, request.params)
            const body = parse(upsertItemSchema, request.body)
            const { created, result } = await rerunOnKeyRace(() =>
              upsertWrite(writer(request), hubId, key, body),
            )
            return reply.status(created ? 201 : 200).send(result)
          })

          // Search (D70, D102): text, rich text and live comments, in one snapshot with `seq`.
          ws.get('/hubs/:hubId/search', async (request): Promise<SearchResult> => {
            const { workspaceId, hubId } = parse(hubParams, request.params)
            const query = parse(searchQuerySchema, request.query)
            return snapshot(request, (trx) =>
              searchHub(trx, workspaceId, request.principal, hubId, query, searchTimeoutMs),
            )
          })

          ws.post('/hubs/:hubId/agent-keys', async (request, reply) => {
            const { workspaceId, hubId } = parse(hubParams, request.params)
            const body = parse(createAgentKeySchema, request.body)
            const created = await scoped(request, (trx) =>
              createAgentKey(trx, workspaceId, request.principal, hubId, body),
            )
            return reply.status(201).header('cache-control', 'no-store').send(created)
          })

          ws.get('/hubs/:hubId/agent-keys', async (request) => {
            const { workspaceId, hubId } = parse(hubParams, request.params)
            const query = parse(pageQuerySchema, request.query)
            return scoped(request, (trx) =>
              listAgentKeys(trx, workspaceId, request.principal, hubId, query),
            )
          })

          ws.post('/agent-keys/:keyId/revoke', async (request) => {
            const { workspaceId, keyId } = parse(keyParams, request.params)
            return scoped(request, (trx) =>
              revokeAgentKey(trx, workspaceId, request.principal, keyId),
            )
          })

          // Schema writes for hub settings (#112, schema-writes.ts).

          ws.patch('/hubs/:hubId', async (request) => {
            const { workspaceId, hubId } = parse(hubParams, request.params)
            const body = parse(updateHubSchema, request.body)
            return scoped(request, (trx) =>
              updateHub(trx, workspaceId, request.principal, hubId, body),
            )
          })

          ws.delete('/hubs/:hubId', async (request, reply) => {
            const { workspaceId, hubId } = parse(hubParams, request.params)
            const { version } = parse(deleteFolderQuerySchema, request.query)
            await scoped(request, (trx) =>
              deleteHub(trx, workspaceId, request.principal, hubId, version),
            )
            return reply.status(204).send()
          })

          ws.get('/hubs/:hubId/grants', async (request) => {
            const { workspaceId, hubId } = parse(hubParams, request.params)
            const query = parse(pageQuerySchema, request.query)
            return scoped(request, (trx) =>
              listHubGrants(trx, workspaceId, request.principal, hubId, query),
            )
          })

          ws.post('/hubs/:hubId/folders', async (request, reply) => {
            const { workspaceId, hubId } = parse(hubParams, request.params)
            const body = parse(createFolderSchema, request.body)
            const folder = await scoped(request, (trx) =>
              createFolder(trx, workspaceId, request.principal, hubId, body),
            )
            return reply.status(201).send(folder)
          })

          ws.patch('/folders/:folderId', async (request) => {
            const { workspaceId, folderId } = parse(folderParams, request.params)
            const body = parse(updateFolderSchema, request.body)
            return scoped(request, (trx) =>
              updateFolder(trx, workspaceId, request.principal, folderId, body),
            )
          })

          ws.delete('/folders/:folderId', async (request, reply) => {
            const { workspaceId, folderId } = parse(folderParams, request.params)
            const { version } = parse(deleteFolderQuerySchema, request.query)
            await scoped(request, (trx) =>
              deleteFolder(trx, workspaceId, request.principal, folderId, version),
            )
            return reply.status(204).send()
          })

          ws.put('/folders/:folderId/attributes', async (request) => {
            const { workspaceId, folderId } = parse(folderParams, request.params)
            const body = parse(setFolderAttributesSchema, request.body)
            return scoped(request, (trx) =>
              setFolderAttributes(trx, workspaceId, request.principal, folderId, body),
            )
          })

          ws.post('/hubs/:hubId/attributes', async (request, reply) => {
            const { workspaceId, hubId } = parse(hubParams, request.params)
            const body = parse(createAttributeSchema, request.body)
            const attribute = await scoped(request, (trx) =>
              createAttribute(trx, workspaceId, request.principal, hubId, body),
            )
            return reply.status(201).send(attribute)
          })

          ws.get('/attributes/:attributeId/usage', async (request) => {
            const { workspaceId, attributeId } = parse(attributeParams, request.params)
            return scoped(request, (trx) =>
              attributeUsage(trx, workspaceId, request.principal, attributeId),
            )
          })

          ws.patch('/attributes/:attributeId', async (request) => {
            const { workspaceId, attributeId } = parse(attributeParams, request.params)
            const body = parse(updateAttributeSchema, request.body)
            return scoped(request, (trx) =>
              updateAttribute(trx, workspaceId, request.principal, attributeId, body),
            )
          })

          ws.delete('/attributes/:attributeId', async (request, reply) => {
            const { workspaceId, attributeId } = parse(attributeParams, request.params)
            const query = parse(deleteAttributeQuerySchema, request.query)
            await scoped(request, (trx) =>
              deleteAttribute(trx, workspaceId, request.principal, attributeId, query),
            )
            return reply.status(204).send()
          })

          // Root views (D76 to D79, views.ts).
          registerViewRoutes(ws, db)

          // Hub templates (D71, hub-templates.ts).
          registerHubTemplateRoutes(ws, db)

          // Webhooks (D109, webhooks/routes.ts).
          registerWebhookRoutes(ws, db, webhooks)

          // Full hub export (D110, hub-export.ts).
          registerHubExportRoutes(ws, db, options.exportStallMs)

          wsDone()
        },
        { prefix: '/workspaces/:workspaceId' },
      )

      done()
    },
    { prefix: '/v1' },
  )

  return app
}

/** Rows were fetched with `limit + 1`; the extra row only says whether there is a next page. */
function page<T>(rows: T[], limit: number, key: (row: T) => string[]): Page<T> {
  const items = rows.slice(0, limit)
  const last = items.at(-1)
  return {
    items,
    nextCursor: rows.length > limit && last ? encodeCursor(key(last)) : null,
  }
}
