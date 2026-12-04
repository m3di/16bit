import { z } from 'zod'
import { changeSchema, commentChangeSchema } from './feed.ts'
import { cursorSchema, DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT, pageSchema, seqSchema } from './api.ts'
import { idSchema, timestampSchema } from './entities.ts'
import { noNul } from './nul.ts'

// Signed webhooks (D23, D109; M7-01). Shapes shared by `apps/api` and `apps/web`; served from
// M7-04 (routes and delivery) and M7-06 (hub settings). Routes, under
// `/v1/workspaces/:workspaceId`, all `webhook.manage` (hub admins; agents never, D28):
//
//   GET    /hubs/:hubId/webhooks?limit=&cursor=            newest first        webhookPageSchema
//   POST   /hubs/:hubId/webhooks                           createWebhookSchema  201 createdWebhookSchema
//   GET    /webhooks/:webhookId                                                 webhookSchema
//   PATCH  /webhooks/:webhookId                            patchWebhookSchema   webhookSchema
//   POST   /webhooks/:webhookId/rotate                     rotateWebhookSchema  createdWebhookSchema
//   DELETE /webhooks/:webhookId?version=                                        204
//   GET    /webhooks/:webhookId/deliveries?limit=&cursor=  newest first        webhookDeliveryPageSchema
//
// A webhook in a hub the caller can't read is 404, as the hub is (D27, D45); one in a hub where
// the caller is below hub admin is 403. A stale `version` is 409 `conflict` with `current`, the
// webhook as it is now.
//
// What is sent: one POST per change, in `seq` order per webhook, at least once (D109). The body
// is `webhookEventSchema` as compact JSON. `seq` is the workspace's counter, shared by every hub
// (D58, D93), so a webhook sees gaps: receivers order by it, dedupe on `(webhookId, seq)`, and
// never expect it to be dense.

/** Webhooks one hub holds. A create past it is 409 `limit_reached`. */
export const MAX_WEBHOOKS_PER_HUB = 20
/** Folders one webhook may name in `folderIds`. */
export const MAX_WEBHOOK_FOLDERS = 50
/** A webhook URL, as a URL value (`URL_MAX_LENGTH`). */
export const WEBHOOK_URL_MAX_LENGTH = 2048
/** A delivery's request, connection included, is abandoned after this long. */
export const WEBHOOK_TIMEOUT_MS = 10_000
/** A failing delivery is retried with backoff this long, then its webhook pauses itself. */
export const WEBHOOK_RETRY_HOURS = 24
/** After a rotation, the previous secret keeps signing, as a second `v1=`, this long. */
export const WEBHOOK_PREVIOUS_SECRET_HOURS = 24
/** Delivered deliveries are kept this long for the log. Pending ones are kept until sent. */
export const WEBHOOK_DELIVERY_RETENTION_DAYS = 7
/** Receivers reject a signature whose timestamp is further than this from their clock. */
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300

/**
 * The kinds of change a webhook can be sent, the changes `/changes` carries (D57, D96):
 *
 * - `item.created`, `item.changed`, `item.deleted`: one item revision, by its operation.
 * - `comment.created`: a comment whose `changed_seq` is still its `seq`.
 * - `comment.changed`: an edit, or a reaction added or removed. The comment row keeps only its
 *   latest `changed_seq` (D96), so an edit and a reaction can't be told apart afterwards.
 * - `comment.deleted`: a tombstone (D94).
 *
 * Several changes to one comment before the delivery loop reads them collapse to the latest,
 * as on the feed. Item revisions never collapse: each is its own event.
 */
export const WEBHOOK_EVENTS = [
  'item.created',
  'item.changed',
  'item.deleted',
  'comment.created',
  'comment.changed',
  'comment.deleted',
] as const
export const webhookEventKindSchema = z.enum(WEBHOOK_EVENTS)
export type WebhookEventKind = z.infer<typeof webhookEventKindSchema>

/**
 * Why a webhook is paused: a hub admin paused it, its oldest delivery kept failing for
 * `WEBHOOK_RETRY_HOURS`, or the hub admin it delivers as (`deliversAs`) is no longer one.
 */
export const WEBHOOK_PAUSE_REASONS = ['manual', 'failing', 'access_lost'] as const
export const webhookPauseReasonSchema = z.enum(WEBHOOK_PAUSE_REASONS)
export type WebhookPauseReason = z.infer<typeof webhookPauseReasonSchema>

export const WEBHOOK_STATUSES = ['active', 'paused'] as const
export const webhookStatusSchema = z.enum(WEBHOOK_STATUSES)
export type WebhookStatus = z.infer<typeof webhookStatusSchema>

/**
 * A webhook's URL: absolute `https`, no user name or password, no fragment, at most 2,048
 * characters. That its host resolves only to public addresses is the API's check, at create
 * and again before every request (422 `invalid_webhook_url`; D109).
 *
 * Parsing gives the URL normalised (WHATWG `href`): scheme and host lowercased, the default
 * port dropped, an empty path made `/`. The API stores that, so `HTTPS://Example.com` is
 * stored as `https://example.com/` and meets the table's case-sensitive `^https://` check
 * instead of failing it with a 500. The 2,048 characters are checked again after
 * normalising, since percent-encoding can lengthen it.
 */
export const webhookUrlSchema = z
  .url({ protocol: /^https$/ })
  .max(WEBHOOK_URL_MAX_LENGTH)
  .refine(...noNul)
  .refine(
    (url) => {
      // Zod runs this even after the URL check failed; that failure is reported already.
      if (!URL.canParse(url)) return true
      const u = new URL(url)
      return u.username === '' && u.password === '' && u.hash === ''
    },
    { message: 'A webhook URL has no user name, password or fragment' },
  )
  .transform((url) => new URL(url).href)
  .pipe(z.string().max(WEBHOOK_URL_MAX_LENGTH))

/** Distinct event kinds, at least one. */
const eventsSchema = z
  .array(webhookEventKindSchema)
  .min(1)
  .max(WEBHOOK_EVENTS.length)
  .refine((events) => new Set(events).size === events.length, {
    message: 'Each event kind once',
  })

/** Folders of the hub whose changes are sent; empty sends every folder's. Distinct. */
const folderIdsSchema = z
  .array(idSchema)
  .max(MAX_WEBHOOK_FOLDERS)
  .refine((ids) => new Set(ids).size === ids.length, { message: 'Each folder once' })

/**
 * A webhook as hub admins see it. The secret is never part of it: it is shown once, on create
 * and on rotate.
 *
 * - `status` and `pausedReason`: `pausedReason` and `pausedAt` are set exactly when paused.
 * - `deliversAs`: the hub admin whose reach the delivery loop reads with (D109): its creator,
 *   then whoever resumed it last. Deliveries carry only what this principal can read.
 * - `previousSecretUntil`: after a rotation, until when the previous secret still signs.
 */
export const webhookSchema = z.strictObject({
  workspaceId: idSchema,
  id: idSchema,
  hubId: idSchema,
  url: webhookUrlSchema,
  events: z.array(webhookEventKindSchema),
  folderIds: z.array(idSchema),
  status: webhookStatusSchema,
  pausedReason: webhookPauseReasonSchema.nullable(),
  pausedAt: timestampSchema.nullable(),
  deliversAs: idSchema,
  createdBy: idSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  previousSecretUntil: timestampSchema.nullable(),
  version: z.int().min(1),
})
export type Webhook = z.infer<typeof webhookSchema>

/** `GET /hubs/:hubId/webhooks`: newest first, `pageQuerySchema`. */
export const webhookPageSchema = pageSchema(webhookSchema)
export type WebhookPage = z.infer<typeof webhookPageSchema>

/**
 * `POST /hubs/:hubId/webhooks`. The webhook starts active, at the workspace's `seq` now: it is
 * sent changes made after it was created, never earlier ones. `folderIds` must be folders of
 * the hub (422 `invalid_request` otherwise).
 */
export const createWebhookSchema = z.strictObject({
  url: webhookUrlSchema,
  events: eventsSchema,
  folderIds: folderIdsSchema.default([]),
})
export type CreateWebhook = z.input<typeof createWebhookSchema>

/**
 * A webhook's signing secret: `whsec_` and 32 random bytes in base64url. Shown once; stored
 * encrypted with the operator's `WEBHOOK_SECRET_KEY` (AES-256-GCM, D109), never hashed, since
 * signing needs it.
 */
export const webhookSecretSchema = z.string().regex(/^whsec_[A-Za-z0-9_-]{43}$/)

/** The answer to a create (201) and a rotate (200). `secret` is shown this once. */
export const createdWebhookSchema = z.strictObject({
  webhook: webhookSchema,
  secret: webhookSecretSchema,
})
export type CreatedWebhook = z.infer<typeof createdWebhookSchema>

/**
 * `PATCH /webhooks/:webhookId` at `version`. Changes at least one field. `status: "paused"`
 * pauses it (`pausedReason: "manual"`); `status: "active"` resumes it from its oldest pending
 * delivery, and makes the caller its `deliversAs`. A URL, event or folder change applies to
 * changes enqueued after it; pending deliveries keep their body and go to the new URL.
 */
export const patchWebhookSchema = z
  .strictObject({
    version: z.int().min(1),
    url: webhookUrlSchema.optional(),
    events: eventsSchema.optional(),
    folderIds: folderIdsSchema.optional(),
    status: webhookStatusSchema.optional(),
  })
  .refine(
    (p) =>
      p.url !== undefined ||
      p.events !== undefined ||
      p.folderIds !== undefined ||
      p.status !== undefined,
    { message: 'A patch changes at least one field' },
  )
export type PatchWebhook = z.input<typeof patchWebhookSchema>

/**
 * `POST /webhooks/:webhookId/rotate` at `version`: a new secret, shown once. The one it
 * replaces keeps signing as a second `v1=` for `WEBHOOK_PREVIOUS_SECRET_HOURS`; rotating again
 * within that time drops the oldest.
 */
export const rotateWebhookSchema = z.strictObject({ version: z.int().min(1) })
export type RotateWebhook = z.infer<typeof rotateWebhookSchema>

/** `DELETE /webhooks/:webhookId?version=`: the webhook and its deliveries go. */
export const deleteWebhookQuerySchema = z.strictObject({ version: z.coerce.number().int().min(1) })

export const WEBHOOK_DELIVERY_STATUSES = ['pending', 'delivered'] as const
export const webhookDeliveryStatusSchema = z.enum(WEBHOOK_DELIVERY_STATUSES)

/** A delivery's last error, as the log shows it. */
export const WEBHOOK_ERROR_MAX_LENGTH = 500

/**
 * One delivery, for the log in hub settings. The body itself is not listed: it is the change
 * as it was when enqueued, and the item or comment says the rest.
 *
 * - `status`: `pending` until a 2xx answer, then `delivered`. A failing one stays pending,
 *   holding its webhook back, and is retried with backoff (`nextAttemptAt`).
 * - `responseStatus`: the receiver's last HTTP status, or null when no answer came (`error`
 *   says why: a timeout, a refused address, a TLS failure).
 */
export const webhookDeliverySchema = z.strictObject({
  webhookId: idSchema,
  seq: seqSchema,
  event: webhookEventKindSchema,
  status: webhookDeliveryStatusSchema,
  attempts: z.int().min(0),
  createdAt: timestampSchema,
  lastAttemptAt: timestampSchema.nullable(),
  nextAttemptAt: timestampSchema.nullable(),
  deliveredAt: timestampSchema.nullable(),
  responseStatus: z.int().min(100).max(599).nullable(),
  error: z.string().max(WEBHOOK_ERROR_MAX_LENGTH).nullable(),
})
export type WebhookDelivery = z.infer<typeof webhookDeliverySchema>

/** Query string of the delivery log: newest first, `limit` 1 to 200 (default 50). */
export const webhookDeliveryQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  cursor: cursorSchema.optional(),
})
export type WebhookDeliveryQuery = z.input<typeof webhookDeliveryQuerySchema>

export const webhookDeliveryPageSchema = pageSchema(webhookDeliverySchema)
export type WebhookDeliveryPage = z.infer<typeof webhookDeliveryPageSchema>

const eventFields = {
  /** The webhook it was sent for; with `seq`, the delivery's identity. */
  webhookId: idSchema,
  workspaceId: idSchema,
  hubId: idSchema,
  /** The change's `seq`: the revision's, or the comment's `changed_seq` (D96). */
  seq: seqSchema.min(1),
}

/**
 * The body of a webhook request (D109). `change` is the change in the shape `/changes` gives
 * it (D58, D96), as the delivery loop read it when it enqueued the delivery, with the reach of
 * the webhook's `deliversAs`. A retry sends the same body.
 */
export const webhookEventSchema = z.discriminatedUnion('event', [
  z.strictObject({
    ...eventFields,
    event: z.enum(['item.created', 'item.changed', 'item.deleted']),
    change: changeSchema,
  }),
  z.strictObject({
    ...eventFields,
    event: z.enum(['comment.created', 'comment.changed', 'comment.deleted']),
    change: commentChangeSchema,
  }),
])
export type WebhookEvent = z.infer<typeof webhookEventSchema>

// Signing (D109). Every request carries:
//
//   16bit-Webhook-Id: <webhookId>
//   16bit-Seq: <seq>
//   16bit-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>[,v1=<hex, previous secret>]
//
// The HMAC is over `webhookSignedPayload(t, body)`, `<t>.<body>`, with the secret's full text
// (`whsec_` included) as the key. A receiver recomputes it with its secret, accepts when any
// `v1=` matches (compared in constant time), and rejects a `t` further than
// `WEBHOOK_SIGNATURE_TOLERANCE_SECONDS` from its clock. The HMAC itself is computed in the API;
// core holds no crypto (it runs in Node and the browser alike).

export const WEBHOOK_ID_HEADER = '16bit-Webhook-Id'
export const WEBHOOK_SEQ_HEADER = '16bit-Seq'
export const WEBHOOK_SIGNATURE_HEADER = '16bit-Signature'

/** What the HMAC signs: the timestamp, a dot, and the exact body bytes sent. */
export function webhookSignedPayload(timestamp: number, body: string): string {
  return `${String(timestamp)}.${body}`
}

/** `t=…,v1=…[,v1=…]` from a timestamp and one or two hex signatures, newest secret first. */
export function formatWebhookSignature(timestamp: number, signatures: readonly string[]): string {
  return [`t=${String(timestamp)}`, ...signatures.map((s) => `v1=${s}`)].join(',')
}

/**
 * The timestamp and `v1` signatures of a `16bit-Signature` header, or null when it is not one:
 * exactly one `t` (whole seconds), at least one `v1` (64 lowercase hex characters). Unknown
 * schemes are skipped, so a later `v2` doesn't break a `v1` receiver.
 */
export function parseWebhookSignature(
  header: string,
): { timestamp: number; signatures: string[] } | null {
  let timestamp: number | null = null
  const signatures: string[] = []
  for (const part of header.split(',')) {
    const eq = part.indexOf('=')
    if (eq <= 0) return null
    const key = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (key === 't') {
      if (timestamp !== null || !/^\d{1,12}$/.test(value)) return null
      timestamp = Number(value)
    } else if (key === 'v1') {
      if (!/^[0-9a-f]{64}$/.test(value)) return null
      signatures.push(value)
    }
  }
  return timestamp === null || signatures.length === 0 ? null : { timestamp, signatures }
}
