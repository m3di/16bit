import { randomUUID } from 'node:crypto'
import {
  can,
  createWebhookSchema,
  deleteWebhookQuerySchema,
  idSchema,
  MAX_WEBHOOKS_PER_HUB,
  pageQuerySchema,
  patchWebhookSchema,
  rotateWebhookSchema,
  WEBHOOK_PREVIOUS_SECRET_HOURS,
  webhookDeliveryQuerySchema,
  type CreatedWebhook,
  type Page,
  type Subject,
  type Webhook,
  type WebhookDelivery,
} from '@16bit/core'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { sql, type Kysely, type Selectable, type Transaction, type UpdateObject } from 'kysely'
import { z } from 'zod'
import { ownGrant } from '../access.ts'
import type { Database, WebhookDeliveryTable, WebhookTable } from '../db/database.ts'
import { withScope, workspaceSeq } from '../db/scope.ts'
import {
  decodeCursor,
  encodeCursor,
  enforce,
  HttpError,
  notFound,
  parse,
  schemaConflict,
} from '../http.ts'
import { encryptWebhookSecret, newWebhookSecret } from './secret.ts'
import {
  resolveWebhookAddress,
  WebhookAddressError,
  type Resolver,
  type WebhookRequest,
  type WebhookResponse,
} from './send.ts'

// Webhooks over HTTP (D109, M7-04): the routes listed in packages/core/src/webhook.ts, all
// `webhook.manage`, hub admins only (docs/ROLES.md). Row-level security admits only hub admins
// of the webhook's hub to `webhook` and `webhook_delivery` (0022), so a webhook in a hub where
// the caller isn't one reads as missing (404); the hub routes answer 403 for a lower grant, as
// `can()` decides. Agents are refused (403) before anything is read (D28).
//
// Lock order of a write: the caller's grant FOR SHARE (a revoke waits for the write), then, on
// create, the hub's webhook lock (an advisory lock, so two creates can't both pass the cap), or
// the webhook row FOR UPDATE.
//
// A URL is checked against DNS (422 `invalid_webhook_url`) before the write's transaction, so
// no connection is held during a lookup; the delivery loop checks it again before every send.

type Db = Kysely<Database>
type Trx = Transaction<Database>

export interface WebhookOptions {
  /** `WEBHOOK_SECRET_KEY`. Without it, create and rotate answer 500 and nothing is delivered. */
  secretKey: Buffer | null
  /** `WEBHOOK_ALLOW_PRIVATE=1`: URLs may resolve to private, loopback and link-local addresses. */
  allowPrivate?: boolean
  /** Runs the delivery loop in this instance (delivery.ts). The server sets it; tests don't. */
  deliver?: boolean
  /** Tests only: a resolver instead of the system's. */
  resolve?: Resolver
  /** How long a URL check's DNS lookup may take: `WEBHOOK_TIMEOUT_MS` unless lowered in tests. */
  dnsTimeoutMs?: number
  /** Tests only: the delivery loop's sender instead of the HTTPS one. */
  send?: (req: WebhookRequest) => Promise<WebhookResponse>
}

/** Every `webhook` column the API role may read: never `secret` or `previous_secret` (0022). */
const WEBHOOK_COLUMNS = [
  'workspace_id',
  'id',
  'hub_id',
  'url',
  'events',
  'folder_ids',
  'previous_secret_until',
  'status',
  'paused_reason',
  'paused_at',
  'delivers_as',
  'created_by',
  'created_at',
  'updated_at',
  'version',
] as const

type WebhookRow = Pick<Selectable<WebhookTable>, (typeof WEBHOOK_COLUMNS)[number]>

export const toWebhook = (row: WebhookRow): Webhook => ({
  workspaceId: row.workspace_id,
  id: row.id,
  hubId: row.hub_id,
  url: row.url,
  events: row.events,
  folderIds: row.folder_ids,
  status: row.status,
  pausedReason: row.paused_reason,
  pausedAt: row.paused_at?.toISOString() ?? null,
  deliversAs: row.delivers_as,
  createdBy: row.created_by,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
  previousSecretUntil: row.previous_secret_until?.toISOString() ?? null,
  version: row.version,
})

type DeliveryRow = Omit<Selectable<WebhookDeliveryTable>, 'workspace_id' | 'hub_id' | 'body'>

const toDelivery = (row: DeliveryRow): WebhookDelivery => ({
  webhookId: row.webhook_id,
  seq: row.seq,
  event: row.event,
  status: row.delivered_at === null ? 'pending' : 'delivered',
  attempts: row.attempts,
  createdAt: row.created_at.toISOString(),
  lastAttemptAt: row.last_attempt_at?.toISOString() ?? null,
  nextAttemptAt: row.next_attempt_at?.toISOString() ?? null,
  deliveredAt: row.delivered_at?.toISOString() ?? null,
  responseStatus: row.response_status,
  error: row.error,
})

/**
 * 403 before any row is read for whoever can't manage webhooks in any hub: agents (D28), and
 * workspace viewers and finance, who act as viewers whatever their grant.
 */
function refuseAgents(actor: Subject): void {
  enforce(can(actor, 'webhook.manage', { hubGrant: 'hub_admin' }), 'Webhook')
}

/** 404 without a grant on the hub (D45), 403 below hub admin. `share` holds the grant. */
async function requireManage(
  trx: Trx,
  workspaceId: string,
  actor: Subject,
  hubId: string,
  share = false,
): Promise<void> {
  const hubGrant = await ownGrant(trx, workspaceId, hubId, actor.id, share ? 'share' : undefined)
  enforce(can(actor, 'webhook.manage', { hubGrant }), 'Hub')
}

/** The webhook as the caller may read it, or 404. `lock` takes the row FOR UPDATE. */
async function findWebhook(
  trx: Trx,
  workspaceId: string,
  webhookId: string,
  lock = false,
): Promise<WebhookRow> {
  let q = trx
    .selectFrom('webhook')
    .select(WEBHOOK_COLUMNS)
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', webhookId)
  if (lock) q = q.forUpdate()
  const row = await q.executeTakeFirst()
  if (!row) throw notFound('Webhook')
  return row
}

function requireKey(options: WebhookOptions): Buffer {
  if (!options.secretKey) {
    throw new HttpError(
      'internal',
      'Webhooks are not set up on this server: the operator must set WEBHOOK_SECRET_KEY',
    )
  }
  return options.secretKey
}

/** 422 `invalid_webhook_url` unless the URL's host resolves only to addresses it may reach. */
async function checkUrl(url: string, options: WebhookOptions): Promise<void> {
  try {
    await resolveWebhookAddress(new URL(url), {
      allowPrivate: options.allowPrivate ?? false,
      resolve: options.resolve,
      timeoutMs: options.dnsTimeoutMs,
    })
  } catch (error) {
    if (error instanceof WebhookAddressError) {
      throw new HttpError('invalid_webhook_url', error.message)
    }
    throw error
  }
}

/** 400 unless every ID is a folder of the hub (the hub's own root included). */
async function checkFolders(
  trx: Trx,
  workspaceId: string,
  hubId: string,
  folderIds: readonly string[],
): Promise<void> {
  if (folderIds.length === 0) return
  const rows = await trx
    .selectFrom('folder')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('hub_id', '=', hubId)
    .where('id', 'in', [...folderIds])
    .execute()
  const found = new Set(rows.map((r) => r.id))
  const missing = folderIds.find((id) => !found.has(id))
  if (missing !== undefined) {
    throw new HttpError('invalid_request', `folderIds: ${missing} is not a folder of this hub`)
  }
}

// Written as ISO with microseconds, so the cursor neither skips nor repeats webhooks made in
// the same millisecond (as agent keys do).
const listCursorSchema = z.tuple([z.iso.datetime(), idSchema])
const deliveryCursorSchema = z.tuple([z.int().min(1)])

export async function listWebhooks(
  trx: Trx,
  workspaceId: string,
  actor: Subject,
  hubId: string,
  { limit, cursor }: { limit: number; cursor?: string | undefined },
): Promise<Page<Webhook>> {
  await requireManage(trx, workspaceId, actor, hubId)
  let q = trx
    .selectFrom('webhook')
    .select(WEBHOOK_COLUMNS)
    .select(
      sql<string>`to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        'cursor_at',
      ),
    )
    .where('workspace_id', '=', workspaceId)
    .where('hub_id', '=', hubId)
  if (cursor) {
    const [at, id] = decodeCursor(listCursorSchema, cursor)
    q = q.where(sql<boolean>`(created_at, id) < (${at}::timestamptz, ${id})`)
  }
  const rows = await q
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(limit + 1)
    .execute()
  const items = rows.slice(0, limit)
  const last = items.at(-1)
  return {
    items: items.map(toWebhook),
    nextCursor: rows.length > limit && last ? encodeCursor([last.cursor_at, last.id]) : null,
  }
}

export async function createWebhook(
  trx: Trx,
  workspaceId: string,
  actor: Subject,
  hubId: string,
  input: z.output<typeof createWebhookSchema>,
  key: Buffer,
): Promise<CreatedWebhook> {
  await requireManage(trx, workspaceId, actor, hubId, true)
  const lockKey = sql`hashtextextended(${`16bit.hub-webhooks:${workspaceId}:${hubId}`}, 0)`
  await sql`SELECT pg_advisory_xact_lock(${lockKey})`.execute(trx)
  const { count } = await trx
    .selectFrom('webhook')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('workspace_id', '=', workspaceId)
    .where('hub_id', '=', hubId)
    .executeTakeFirstOrThrow()
  if (count >= MAX_WEBHOOKS_PER_HUB) {
    throw new HttpError(
      'limit_reached',
      `A hub has at most ${String(MAX_WEBHOOKS_PER_HUB)} webhooks`,
    )
  }
  await checkFolders(trx, workspaceId, hubId, input.folderIds)

  const id = randomUUID()
  const secret = newWebhookSecret()
  const row = await trx
    .insertInto('webhook')
    .values({
      workspace_id: workspaceId,
      id,
      hub_id: hubId,
      url: input.url,
      events: input.events,
      folder_ids: input.folderIds,
      secret: encryptWebhookSecret(key, workspaceId, id, secret),
      delivers_as: actor.id,
      // Changes made from now on: the workspace row is not held here, so a write committing
      // just after this read is past the cursor and is sent.
      cursor_seq: await workspaceSeq(trx, workspaceId),
      created_by: actor.id,
      created_at: sql<Date>`now()`,
      updated_at: sql<Date>`now()`,
    })
    .returning(WEBHOOK_COLUMNS)
    .executeTakeFirstOrThrow()
  return { webhook: toWebhook(row), secret }
}

/** Reads one webhook: 404 when it is missing or the caller isn't a hub admin of its hub. */
export async function getWebhook(
  trx: Trx,
  workspaceId: string,
  actor: Subject,
  webhookId: string,
): Promise<Webhook> {
  refuseAgents(actor)
  return toWebhook(await findWebhook(trx, workspaceId, webhookId))
}

/** The row locked at `version`, with the caller's grant held, or 404 / 409. */
async function lockAtVersion(
  trx: Trx,
  workspaceId: string,
  actor: Subject,
  webhookId: string,
  version: number,
): Promise<WebhookRow> {
  refuseAgents(actor)
  const visible = await findWebhook(trx, workspaceId, webhookId)
  await requireManage(trx, workspaceId, actor, visible.hub_id, true)
  const row = await findWebhook(trx, workspaceId, webhookId, true)
  if (row.version !== version) throw schemaConflict('webhook', toWebhook(row))
  return row
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i])

export async function patchWebhook(
  trx: Trx,
  workspaceId: string,
  actor: Subject,
  webhookId: string,
  patch: z.output<typeof patchWebhookSchema>,
): Promise<Webhook> {
  const row = await lockAtVersion(trx, workspaceId, actor, webhookId, patch.version)
  const set: UpdateObject<Database, 'webhook'> = {}
  if (patch.url !== undefined && patch.url !== row.url) set.url = patch.url
  if (patch.events !== undefined && !sameList(patch.events, row.events)) set.events = patch.events
  if (patch.folderIds !== undefined && !sameList(patch.folderIds, row.folder_ids)) {
    await checkFolders(trx, workspaceId, row.hub_id, patch.folderIds)
    set.folder_ids = patch.folderIds
  }
  const resuming = patch.status === 'active' && row.status === 'paused'
  if (patch.status === 'paused' && row.status === 'active') {
    set.status = 'paused'
    set.paused_reason = 'manual'
    set.paused_at = sql<Date>`now()`
  } else if (resuming) {
    // The caller becomes who it delivers as (D109): the webhook_guard trigger allows only that.
    set.status = 'active'
    set.paused_reason = null
    set.paused_at = null
    set.delivers_as = actor.id
  }
  // Nothing changes: no write, no new version (the guard refuses a version bump without a change).
  if (Object.keys(set).length === 0) return toWebhook(row)
  // A previous secret that no longer signs goes with the next change. Only once expired: the
  // API can't read the secrets, so it can null them but never copy one.
  if (row.previous_secret_until !== null && row.previous_secret_until.getTime() <= Date.now()) {
    set.previous_secret = null
    set.previous_secret_until = null
  }

  const updated = await trx
    .updateTable('webhook')
    .set({ ...set, version: row.version + 1, updated_at: sql<Date>`now()` })
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', webhookId)
    .returning(WEBHOOK_COLUMNS)
    .executeTakeFirstOrThrow()
  if (resuming || set.url !== undefined) await rearmHeldDelivery(trx, workspaceId, webhookId)
  return toWebhook(updated)
}

/**
 * A resume or a new URL gives the held delivery (the one pending row already tried) a fresh
 * start: due now, its retry window counted again from zero (delivery.ts counts the window by
 * attempts). It is queued again at the same `seq` with the same body; only its attempt record
 * starts over, since `webhook_delivery_guard` lets attempts only grow. Nothing else restarts
 * the window, so a webhook edited or rotated while failing still pauses after 24 hours.
 */
async function rearmHeldDelivery(trx: Trx, workspaceId: string, webhookId: string) {
  const held = await trx
    .deleteFrom('webhook_delivery')
    .where('workspace_id', '=', workspaceId)
    .where('webhook_id', '=', webhookId)
    .where('delivered_at', 'is', null)
    .where('attempts', '>', 0)
    .returning(['hub_id', 'seq', 'event', 'body'])
    .execute()
  if (held.length === 0) return
  await trx
    .insertInto('webhook_delivery')
    .values(
      held.map((row) => ({
        workspace_id: workspaceId,
        hub_id: row.hub_id,
        webhook_id: webhookId,
        seq: row.seq,
        event: row.event,
        body: JSON.stringify(row.body),
        created_at: sql<Date>`now()`,
      })),
    )
    .execute()
}

/**
 * A new secret, shown once. The `webhook_rotate` trigger (0024) moves the replaced one to
 * `previous_secret`, which signs as a second `v1=` until `previousSecretUntil`.
 */
export async function rotateWebhook(
  trx: Trx,
  workspaceId: string,
  actor: Subject,
  webhookId: string,
  version: number,
  key: Buffer,
): Promise<CreatedWebhook> {
  const row = await lockAtVersion(trx, workspaceId, actor, webhookId, version)
  const secret = newWebhookSecret()
  const updated = await trx
    .updateTable('webhook')
    .set({
      secret: encryptWebhookSecret(key, workspaceId, webhookId, secret),
      previous_secret_until: sql<Date>`now() + make_interval(hours => ${WEBHOOK_PREVIOUS_SECRET_HOURS})`,
      version: row.version + 1,
      updated_at: sql<Date>`now()`,
    })
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', webhookId)
    .returning(WEBHOOK_COLUMNS)
    .executeTakeFirstOrThrow()
  return { webhook: toWebhook(updated), secret }
}

/** The webhook and its deliveries go (the deliveries' foreign key cascades). */
export async function deleteWebhook(
  trx: Trx,
  workspaceId: string,
  actor: Subject,
  webhookId: string,
  version: number,
): Promise<void> {
  await lockAtVersion(trx, workspaceId, actor, webhookId, version)
  await trx
    .deleteFrom('webhook')
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', webhookId)
    .execute()
}

/** The delivery log, newest first. */
export async function listDeliveries(
  trx: Trx,
  workspaceId: string,
  actor: Subject,
  webhookId: string,
  { limit, cursor }: { limit: number; cursor?: string | undefined },
): Promise<Page<WebhookDelivery>> {
  refuseAgents(actor)
  await findWebhook(trx, workspaceId, webhookId)
  let q = trx
    .selectFrom('webhook_delivery')
    .select([
      'webhook_id',
      'seq',
      'event',
      'attempts',
      'created_at',
      'last_attempt_at',
      'next_attempt_at',
      'delivered_at',
      'response_status',
      'error',
    ])
    .where('workspace_id', '=', workspaceId)
    .where('webhook_id', '=', webhookId)
  if (cursor) q = q.where('seq', '<', decodeCursor(deliveryCursorSchema, cursor)[0])
  const rows = await q
    .orderBy('seq', 'desc')
    .limit(limit + 1)
    .execute()
  const items = rows.slice(0, limit)
  const last = items.at(-1)
  return {
    items: items.map(toDelivery),
    nextCursor: rows.length > limit && last ? encodeCursor([last.seq]) : null,
  }
}

const hubParams = z.object({ workspaceId: idSchema, hubId: idSchema })
const webhookParams = z.object({ workspaceId: idSchema, webhookId: idSchema })

export function registerWebhookRoutes(ws: FastifyInstance, db: Db, options: WebhookOptions): void {
  const scoped = <T>(request: FastifyRequest, workspaceId: string, fn: (trx: Trx) => Promise<T>) =>
    withScope(db, { workspaceId, principalId: request.principal.id }, fn)

  ws.get('/hubs/:hubId/webhooks', async (request): Promise<Page<Webhook>> => {
    const { workspaceId, hubId } = parse(hubParams, request.params)
    const query = parse(pageQuerySchema, request.query)
    return scoped(request, workspaceId, (trx) =>
      listWebhooks(trx, workspaceId, request.principal, hubId, query),
    )
  })

  ws.post('/hubs/:hubId/webhooks', async (request, reply) => {
    const { workspaceId, hubId } = parse(hubParams, request.params)
    const body = parse(createWebhookSchema, request.body)
    const key = requireKey(options)
    // Who may create is settled before the lookup, so no one else can probe DNS through it.
    await scoped(request, workspaceId, (trx) =>
      requireManage(trx, workspaceId, request.principal, hubId),
    )
    await checkUrl(body.url, options)
    const created = await scoped(request, workspaceId, (trx) =>
      createWebhook(trx, workspaceId, request.principal, hubId, body, key),
    )
    return reply.status(201).header('cache-control', 'no-store').send(created)
  })

  ws.get('/webhooks/:webhookId', async (request): Promise<Webhook> => {
    const { workspaceId, webhookId } = parse(webhookParams, request.params)
    return scoped(request, workspaceId, (trx) =>
      getWebhook(trx, workspaceId, request.principal, webhookId),
    )
  })

  ws.patch('/webhooks/:webhookId', async (request): Promise<Webhook> => {
    const { workspaceId, webhookId } = parse(webhookParams, request.params)
    const body = parse(patchWebhookSchema, request.body)
    if (body.url !== undefined) {
      await scoped(request, workspaceId, (trx) =>
        getWebhook(trx, workspaceId, request.principal, webhookId),
      )
      await checkUrl(body.url, options)
    }
    return scoped(request, workspaceId, (trx) =>
      patchWebhook(trx, workspaceId, request.principal, webhookId, body),
    )
  })

  ws.post('/webhooks/:webhookId/rotate', async (request, reply) => {
    const { workspaceId, webhookId } = parse(webhookParams, request.params)
    const { version } = parse(rotateWebhookSchema, request.body)
    const key = requireKey(options)
    const rotated = await scoped(request, workspaceId, (trx) =>
      rotateWebhook(trx, workspaceId, request.principal, webhookId, version, key),
    )
    return reply.header('cache-control', 'no-store').send(rotated)
  })

  ws.delete('/webhooks/:webhookId', async (request, reply) => {
    const { workspaceId, webhookId } = parse(webhookParams, request.params)
    const { version } = parse(deleteWebhookQuerySchema, request.query)
    await scoped(request, workspaceId, (trx) =>
      deleteWebhook(trx, workspaceId, request.principal, webhookId, version),
    )
    return reply.status(204).send()
  })

  ws.get('/webhooks/:webhookId/deliveries', async (request): Promise<Page<WebhookDelivery>> => {
    const { workspaceId, webhookId } = parse(webhookParams, request.params)
    const query = parse(webhookDeliveryQuerySchema, request.query)
    return scoped(request, workspaceId, (trx) =>
      listDeliveries(trx, workspaceId, request.principal, webhookId, query),
    )
  })
}
