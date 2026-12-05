import {
  WEBHOOK_DELIVERY_RETENTION_DAYS,
  WEBHOOK_ERROR_MAX_LENGTH,
  WEBHOOK_ID_HEADER,
  WEBHOOK_RETRY_HOURS,
  WEBHOOK_SEQ_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  type WebhookEventKind,
} from '@16bit/core'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../db/database.ts'
import { withScope } from '../db/scope.ts'
import { readWebhookChanges } from './events.ts'
import { decryptWebhookSecret, signWebhookBody } from './secret.ts'
import { sendWebhook, type Resolver, type WebhookRequest, type WebhookResponse } from './send.ts'

// The delivery loop (D109; ARCHITECTURE, webhooks): the API's first background work. Every
// instance runs one; they share the work through `webhook_lease()` (0022), which hands each
// webhook with work to one instance at a time, so none needs to lead. For each leased webhook:
//
//   1. As its `deliversAs`, under that principal's row-level security, read the hub's changes
//      after `cursor_seq` in one snapshot (events.ts), then in a second transaction enqueue the
//      wanted ones and move `cursor_seq` to the high-water mark, only if no one moved it since.
//   2. Delete its delivered rows older than `WEBHOOK_DELIVERY_RETENTION_DAYS` (a few per pass),
//      and read its oldest pending delivery.
//   3. If that one is due, send it outside any transaction, signed with the secrets the lease
//      returned, and record the attempt. A failure is retried with backoff and holds the
//      webhook back; after `WEBHOOK_RETRY_HOURS` of backoff, the webhook pauses (`failing`).
//      The send's DNS lookup, connection and answer share one 10-second deadline (send.ts).
//   4. Clear the lease.
//
// One delivery per webhook per lease keeps one webhook's deliveries in `seq` order whichever
// instance sends them. A lease outlives the work (`LEASE_SECONDS` against a 10-second send),
// and every write after the send is conditional, so an expired lease taken over by another
// instance can repeat a send (at least once), never reorder one.

/** How long one lease holds a webhook. Covers a pass: two short transactions and one send. */
export const LEASE_SECONDS = 60
/** Webhooks leased at once by one instance, worked side by side. */
export const LEASE_BATCH = 4
/** Revisions and comment changes read per pass. */
export const ENQUEUE_LIMIT = 200
/** Delivered rows past retention deleted per pass. */
const EXPIRE_BATCH = 100
/** Between passes when the last found no work. */
export const IDLE_POLL_MS = 2000
/** Between passes when the last found work. */
const BUSY_POLL_MS = 50

/** The wait before the next attempt after `attempts` failed ones: 30 s doubling, at most 1 h. */
export function backoffSeconds(attempts: number): number {
  return Math.min(30 * 2 ** Math.max(0, Math.min(attempts - 1, 20)), 3600)
}

/**
 * True once a delivery that failed `attempts` times has been failing for the retry window: the
 * backoffs between its attempts add up to `WEBHOOK_RETRY_HOURS` (31 attempts). Counted by
 * attempts, not from a timestamp, so it starts at the delivery's own first attempt (not when it
 * was queued behind another), never runs short, and restarts only when a resume or a new URL
 * queues the held delivery again (routes.ts), never on a rotation or another edit.
 */
export function retriesExhausted(attempts: number): boolean {
  let waited = 0
  for (let k = 1; k < attempts; k++) waited += backoffSeconds(k)
  return waited >= WEBHOOK_RETRY_HOURS * 3600
}

export interface DeliveryOptions {
  secretKey: Buffer
  allowPrivate: boolean
  /** Tests: a sender instead of the HTTPS one. */
  send?: (req: WebhookRequest) => Promise<WebhookResponse>
  /** Tests: a resolver instead of the system's. */
  resolve?: Resolver
  pollMs?: number
  /** Lowered in tests. */
  enqueueLimit?: number
}

interface Leased {
  workspace_id: string
  id: string
  hub_id: string
  delivers_as: string
  url: string
  events: WebhookEventKind[]
  folder_ids: string[]
  cursor_seq: number
  secret: Buffer
  previous_secret: Buffer | null
  /** The lease's end as Postgres wrote it: a JS Date would drop its microseconds. */
  lease: string
}

export class WebhookDelivery {
  readonly #db: Kysely<Database>
  readonly #options: DeliveryOptions
  #timer: NodeJS.Timeout | null = null
  #running: Promise<void> | null = null
  #closed = false

  constructor(db: Kysely<Database>, options: DeliveryOptions) {
    this.#db = db
    this.#options = options
  }

  start(): void {
    if (this.#closed || this.#timer || this.#running) return
    this.#schedule(0)
  }

  /** Stops the loop and waits for the pass in flight, whose leases then expire or are cleared. */
  async close(): Promise<void> {
    this.#closed = true
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = null
    await this.#running
  }

  #schedule(ms: number): void {
    if (this.#closed) return
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.#running = this.tick()
        .then((worked) => (worked > 0 ? BUSY_POLL_MS : (this.#options.pollMs ?? IDLE_POLL_MS)))
        .catch((error: unknown) => {
          console.error(`webhooks: delivery pass failed: ${(error as Error).message}`)
          return this.#options.pollMs ?? IDLE_POLL_MS
        })
        .then((next) => {
          this.#running = null
          this.#schedule(next)
        })
    }, ms)
    this.#timer.unref()
  }

  /** One pass: lease, work each leased webhook, and answer how many were leased. */
  async tick(): Promise<number> {
    const { rows } = await sql<Leased>`
      SELECT workspace_id, id, hub_id, delivers_as, url, events, folder_ids, cursor_seq, secret,
             previous_secret, delivering_until::text AS lease
      FROM webhook_lease(${LEASE_SECONDS}, ${LEASE_BATCH})`.execute(this.#db)
    await Promise.all(
      rows.map((w) =>
        this.#work(w).catch((error: unknown) => {
          console.error(
            `webhooks: webhook ${w.id} in workspace ${w.workspace_id}: ${(error as Error).message}`,
          )
        }),
      ),
    )
    return rows.length
  }

  async #work(w: Leased): Promise<void> {
    const scope = { workspaceId: w.workspace_id, principalId: w.delivers_as }
    const ws = w.workspace_id
    try {
      await this.#enqueue(w)
      const next = await withScope(this.#db, scope, async (trx) => {
        await sql`
          DELETE FROM webhook_delivery
          WHERE (workspace_id, webhook_id, seq) IN (
            SELECT workspace_id, webhook_id, seq FROM webhook_delivery
            WHERE workspace_id = ${ws} AND webhook_id = ${w.id}
              AND delivered_at < now() - make_interval(days => ${WEBHOOK_DELIVERY_RETENTION_DAYS})
            ORDER BY delivered_at LIMIT ${EXPIRE_BATCH})`.execute(trx)
        const delivery = await trx
          .selectFrom('webhook_delivery')
          .select(['seq', 'body', 'attempts'])
          .select(sql<boolean>`next_attempt_at <= now()`.as('due'))
          .where('workspace_id', '=', ws)
          .where('webhook_id', '=', w.id)
          .where('delivered_at', 'is', null)
          .orderBy('seq')
          .limit(1)
          .executeTakeFirst()
        if (!delivery?.due) return null
        // Read now, not at lease time: a hub admin may have changed the URL or paused it since.
        const hook = await trx
          .selectFrom('webhook')
          .select(['url', 'status'])
          .where('workspace_id', '=', ws)
          .where('id', '=', w.id)
          .executeTakeFirst()
        return hook?.status === 'active' ? { delivery, hook } : null
      })
      if (next) await this.#deliver(w, next.hook, next.delivery)
    } finally {
      await withScope(this.#db, scope, (trx) =>
        trx
          .updateTable('webhook')
          .set({ delivering_until: null })
          .where('workspace_id', '=', ws)
          .where('id', '=', w.id)
          .where('delivering_until', '=', sql<Date>`${w.lease}::timestamptz`)
          .execute(),
      )
    }
  }

  /** Step 1: the changes past `cursor_seq` into the outbox, and the cursor to the mark. */
  async #enqueue(w: Leased): Promise<void> {
    const scope = { workspaceId: w.workspace_id, principalId: w.delivers_as }
    const read = await withScope(
      this.#db,
      scope,
      (trx) =>
        readWebhookChanges(trx, w.workspace_id, {
          webhookId: w.id,
          hubId: w.hub_id,
          principalId: w.delivers_as,
          after: w.cursor_seq,
          limit: this.#options.enqueueLimit ?? ENQUEUE_LIMIT,
          events: w.events,
          folderIds: w.folder_ids,
        }),
      { snapshot: true },
    )
    if (read.seq <= w.cursor_seq) return
    await withScope(this.#db, scope, async (trx) => {
      const moved = await trx
        .updateTable('webhook')
        .set({ cursor_seq: read.seq })
        .where('workspace_id', '=', w.workspace_id)
        .where('id', '=', w.id)
        .where('cursor_seq', '=', w.cursor_seq)
        .where('status', '=', 'active')
        .executeTakeFirst()
      // Paused, deleted, or another instance got here first: its enqueue stands.
      if (Number(moved.numUpdatedRows) !== 1 || read.events.length === 0) return
      await trx
        .insertInto('webhook_delivery')
        .values(
          read.events.map((event) => ({
            workspace_id: w.workspace_id,
            hub_id: w.hub_id,
            webhook_id: w.id,
            seq: event.seq,
            event: event.event,
            body: JSON.stringify(event),
            created_at: sql<Date>`now()`,
          })),
        )
        .onConflict((oc) => oc.columns(['workspace_id', 'webhook_id', 'seq']).doNothing())
        .execute()
    })
  }

  /** Step 3: one send and its record. */
  async #deliver(
    w: Leased,
    hook: { url: string },
    delivery: { seq: number; body: unknown; attempts: number },
  ): Promise<void> {
    // The stored jsonb, serialised the same way every time, so a retry sends the same bytes.
    const body = JSON.stringify(delivery.body)
    let response: WebhookResponse = {
      status: null,
      error: 'The signing secret can not be decrypted: was WEBHOOK_SECRET_KEY changed?',
    }
    let secrets: string[] | null = null
    try {
      secrets = [w.secret, w.previous_secret]
        .filter((s): s is Buffer => s !== null)
        .map((s) => decryptWebhookSecret(this.#options.secretKey, w.workspace_id, w.id, s))
    } catch {
      // Recorded as a failed attempt, nothing sent.
    }
    if (secrets) {
      const request: WebhookRequest = {
        url: hook.url,
        headers: {
          [WEBHOOK_ID_HEADER]: w.id,
          [WEBHOOK_SEQ_HEADER]: String(delivery.seq),
          [WEBHOOK_SIGNATURE_HEADER]: signWebhookBody(secrets, Math.floor(Date.now() / 1000), body),
        },
        body,
      }
      response = await (this.#options.send
        ? this.#options.send(request)
        : sendWebhook(request, {
            allowPrivate: this.#options.allowPrivate,
            resolve: this.#options.resolve,
          }))
    }
    await this.#record(w, delivery, response)
  }

  async #record(
    w: Leased,
    delivery: { seq: number; attempts: number },
    response: WebhookResponse,
  ): Promise<void> {
    const status =
      response.status !== null && response.status >= 100 && response.status <= 599
        ? response.status
        : null
    const ok = status !== null && status >= 200 && status < 300
    const error = ok
      ? null
      : (response.status === null
          ? response.error
          : status === null
            ? `Invalid HTTP status ${String(response.status)}`
            : `HTTP ${String(status)}`
        ).slice(0, WEBHOOK_ERROR_MAX_LENGTH)
    await withScope(
      this.#db,
      { workspaceId: w.workspace_id, principalId: w.delivers_as },
      async (trx) => {
        const updated = await trx
          .updateTable('webhook_delivery')
          .set((eb) => ({
            attempts: eb('attempts', '+', 1),
            last_attempt_at: sql<Date>`now()`,
            response_status: status,
            error,
            ...(ok
              ? { delivered_at: sql<Date>`now()`, next_attempt_at: null }
              : {
                  next_attempt_at: sql<Date>`now() + make_interval(secs => ${backoffSeconds(
                    delivery.attempts + 1,
                  )})`,
                }),
          }))
          .where('workspace_id', '=', w.workspace_id)
          .where('webhook_id', '=', w.id)
          .where('seq', '=', delivery.seq)
          .where('delivered_at', 'is', null)
          // Not if a resume or a new URL queued it again meanwhile (routes.ts).
          .where('attempts', '=', delivery.attempts)
          .executeTakeFirst()
        if (ok || Number(updated.numUpdatedRows) !== 1) return
        // Failing for the retry window: the webhook pauses itself.
        if (!retriesExhausted(delivery.attempts + 1)) return
        await trx
          .updateTable('webhook')
          .set((eb) => ({
            status: 'paused',
            paused_reason: 'failing',
            paused_at: sql<Date>`now()`,
            updated_at: sql<Date>`now()`,
            version: eb('version', '+', 1),
          }))
          .where('workspace_id', '=', w.workspace_id)
          .where('id', '=', w.id)
          .where('status', '=', 'active')
          .execute()
      },
    )
  }
}
