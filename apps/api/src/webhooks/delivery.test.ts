import { createHmac, randomBytes } from 'node:crypto'
import {
  createdWebhookSchema,
  parseWebhookSignature,
  webhookEventSchema,
  type CreatedWebhook,
  type WebhookEvent,
} from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../app.ts'
import { createDb, migrateToLatest, type Database } from '../db/database.ts'
import { createTestDatabase } from '../db/test-database.ts'
import { sessionCookie } from '../db/test-session.ts'
import { backoffSeconds, retriesExhausted, WebhookDelivery } from './delivery.ts'
import type { Resolver, WebhookRequest, WebhookResponse } from './send.ts'

// Integration tests for the delivery loop (D109, M7-04) against a real Postgres. Requests go to
// a recording sender instead of the network (send.test.ts covers the HTTPS sender itself).

const KEY = randomBytes(32)
const resolve: Resolver = () => Promise.resolve([{ address: '93.184.215.14', family: 4 }])

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
const sessions = new Map<string, { cookie: string }>()

/** What the receiver saw, and what it answers next. */
let sent: WebhookRequest[]
let answer: () => WebhookResponse
const send = (req: WebhookRequest) => {
  sent.push(req)
  return Promise.resolve(answer())
}
const loop = (key = KEY) =>
  new WebhookDelivery(appDb, { secretKey: key, allowPrivate: false, send })

/** w1: hub `build` with folder `bugs`; `ha` and `ha2` hub admins of it, `own` the owner. */
async function seed(): Promise<void> {
  await db.insertInto('workspace').values({ id: 'w1', name: 'One' }).execute()
  await db
    .insertInto('principal')
    .values(
      ['own', 'ha', 'ha2'].map((id) => ({
        workspace_id: 'w1',
        id,
        kind: 'user' as const,
        name: id,
        workspace_role: id === 'own' ? ('owner' as const) : ('member' as const),
      })),
    )
    .execute()
  const folder = (id: string, parent: string | null) => ({
    workspace_id: 'w1',
    id,
    hub_id: 'build',
    parent_id: parent,
    name: id,
    color: 'blue',
    id_prefix: 'B',
  })
  await db.insertInto('folder').values(folder('build', null)).execute()
  await db.insertInto('folder').values(folder('bugs', 'build')).execute()
  await db
    .insertInto('hub_grant')
    .values(
      ['ha', 'ha2'].map((principal_id) => ({
        workspace_id: 'w1',
        hub_id: 'build',
        principal_id,
        hub_role: 'hub_admin' as const,
      })),
    )
    .execute()
}

beforeEach(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await seed()
  app = buildApp({ db: appDb, webhooks: { secretKey: KEY, resolve } })
  sent = []
  answer = () => ({ status: 200 })
})

afterEach(async () => {
  await app.close()
  sessions.clear()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

async function person(who: string, method: string, url: string, payload?: object) {
  let session = sessions.get(who)
  if (!session) {
    session = await sessionCookie(db, who)
    sessions.set(who, session)
  }
  const res = await app.inject({
    method: method as 'GET',
    url: `/v1/workspaces/w1${url}`,
    headers: session,
    payload,
  })
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300)
  return res
}

const ALL = [
  'item.created',
  'item.changed',
  'item.deleted',
  'comment.created',
  'comment.changed',
  'comment.deleted',
]

async function webhook(body: object = {}): Promise<CreatedWebhook> {
  const res = await person('ha', 'POST', '/hubs/build/webhooks', {
    url: 'https://example.com/hook',
    events: ALL,
    ...body,
  })
  return createdWebhookSchema.parse(res.json())
}

async function item(folderId = 'bugs'): Promise<{ id: string; version: number }> {
  return (await person('ha', 'POST', '/items', { folderId, values: {} })).json()
}

/** Passes until one leases nothing. */
async function drain(d: WebhookDelivery, rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i++) if ((await d.tick()) === 0) return
  throw new Error('the loop kept finding work')
}

const events = () => sent.map((r) => webhookEventSchema.parse(JSON.parse(r.body)))
const summary = (list: WebhookEvent[]) => list.map((e) => `${e.event} ${e.change.itemId}`)

const hmac = (secret: string, t: number, body: string) =>
  createHmac('sha256', secret)
    .update(`${String(t)}.${body}`)
    .digest('hex')

const webhookRow = (id: string) =>
  db.selectFrom('webhook').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
const deliveries = (id: string) =>
  db
    .selectFrom('webhook_delivery')
    .selectAll()
    .where('webhook_id', '=', id)
    .orderBy('seq')
    .execute()

describe('the delivery loop', () => {
  it('sends each change made after the webhook, signed, in seq order', async () => {
    await item() // before the webhook: never sent
    const { webhook: hook, secret } = await webhook()
    const a = await item()
    await person('ha', 'PATCH', `/items/${a.id}`, { version: 1, values: {}, externalKey: 'k1' })
    await person('ha', 'POST', `/items/${a.id}/comments`, { body: 'Hello' })
    const b = await item('build')
    await person('ha', 'DELETE', `/items/${b.id}?version=1`)

    await drain(loop())
    const list = events()
    expect(summary(list)).toEqual([
      `item.created ${a.id}`,
      `item.changed ${a.id}`,
      `comment.created ${a.id}`,
      `item.created ${b.id}`,
      `item.deleted ${b.id}`,
    ])
    // Revisions don't collapse; each carries the item as it is now.
    const seqs = list.map((e) => e.seq)
    expect([...seqs].sort((x, y) => x - y)).toEqual(seqs)
    expect(new Set(seqs).size).toBe(seqs.length)
    expect(list[0]).toMatchObject({ webhookId: hook.id, workspaceId: 'w1', hubId: 'build' })
    expect(list[0]?.event.startsWith('item') && list[0].change).toMatchObject({
      item: { id: a.id, version: 2 },
    })
    expect(list[4]?.event === 'item.deleted' && list[4].change).toMatchObject({ item: null })

    for (const req of sent) {
      expect(req.url).toBe('https://example.com/hook')
      expect(req.headers['16bit-Webhook-Id']).toBe(hook.id)
      expect(req.headers['16bit-Seq']).toBe(String((JSON.parse(req.body) as { seq: number }).seq))
      const sig = parseWebhookSignature(req.headers['16bit-Signature'] ?? '')
      expect(sig?.signatures).toEqual([hmac(secret, sig?.timestamp ?? 0, req.body)])
      expect(Math.abs((sig?.timestamp ?? 0) - Date.now() / 1000)).toBeLessThan(300)
    }
    const rows = await deliveries(hook.id)
    expect(rows).toHaveLength(5)
    for (const row of rows) {
      expect(row).toMatchObject({ attempts: 1, response_status: 200, error: null })
      expect(row.delivered_at).not.toBeNull()
      expect(row.next_attempt_at).toBeNull()
    }
    expect((await webhookRow(hook.id)).delivering_until).toBeNull()
    expect((await webhookRow(hook.id)).version).toBe(1)
  })

  it('sends only the events and folders asked for, deleted items included', async () => {
    const { webhook: hook } = await webhook({ events: ['item.deleted'], folderIds: ['bugs'] })
    const inBugs = await item('bugs')
    const inRoot = await item('build')
    await person('ha', 'DELETE', `/items/${inBugs.id}?version=1`)
    await person('ha', 'DELETE', `/items/${inRoot.id}?version=1`)
    await drain(loop())
    expect(summary(events())).toEqual([`item.deleted ${inBugs.id}`])
    // The cursor passed the changes it didn't want, so nothing is leased for them again.
    expect((await webhookRow(hook.id)).cursor_seq).toBeGreaterThan(0)
    expect(await loop().tick()).toBe(0)
  })

  it('holds the webhook back on a failure and retries it first, with backoff', async () => {
    const { webhook: hook } = await webhook()
    const a = await item()
    const b = await item()
    answer = () => ({ status: 500 })
    const d = loop()
    await drain(d)
    expect(summary(events())).toEqual([`item.created ${a.id}`])
    let rows = await deliveries(hook.id)
    expect(rows.map((r) => [r.attempts, r.error, r.response_status])).toEqual([
      [1, 'HTTP 500', 500],
      [0, null, null],
    ])
    const wait = (rows[0]?.next_attempt_at?.getTime() ?? 0) - Date.now()
    expect(wait).toBeGreaterThan(20_000)
    expect(wait).toBeLessThan(40_000)

    // Not due yet: nothing is sent.
    expect(await d.tick()).toBe(0)
    await sql`UPDATE webhook_delivery SET next_attempt_at = now()
              WHERE delivered_at IS NULL`.execute(db)
    answer = () => ({ status: null, error: 'Timed out' })
    await drain(d)
    rows = await deliveries(hook.id)
    expect(rows[0]).toMatchObject({ attempts: 2, error: 'Timed out', response_status: null })

    await sql`UPDATE webhook_delivery SET next_attempt_at = now()
              WHERE delivered_at IS NULL`.execute(db)
    answer = () => ({ status: 204 })
    await drain(d)
    expect(summary(events())).toEqual([
      `item.created ${a.id}`,
      `item.created ${a.id}`,
      `item.created ${a.id}`,
      `item.created ${b.id}`,
    ])
    rows = await deliveries(hook.id)
    expect(rows.every((r) => r.delivered_at !== null)).toBe(true)
    expect(rows[0]).toMatchObject({ attempts: 3, error: null, response_status: 204 })
  })

  it('treats a redirect as a failure', async () => {
    const { webhook: hook } = await webhook()
    await item()
    answer = () => ({ status: 302 })
    await drain(loop())
    expect((await deliveries(hook.id))[0]).toMatchObject({ error: 'HTTP 302', delivered_at: null })
  })

  it('pauses the webhook after failing for the retry window', async () => {
    const { webhook: hook } = await webhook()
    await item()
    answer = () => ({ status: 503 })
    const d = loop()
    await drain(d)
    expect((await webhookRow(hook.id)).status).toBe('active')
    // 29 more failures on the backoff schedule: just short of 24 hours of retrying.
    await sql`UPDATE webhook_delivery SET attempts = 29, next_attempt_at = now()`.execute(db)
    await drain(d)
    expect((await webhookRow(hook.id)).status).toBe('active')
    // A rotation doesn't restart the window.
    await person('ha', 'POST', `/webhooks/${hook.id}/rotate`, { version: 1 })
    await sql`UPDATE webhook_delivery SET next_attempt_at = now()`.execute(db)
    await drain(d)
    expect(await webhookRow(hook.id)).toMatchObject({
      status: 'paused',
      paused_reason: 'failing',
      version: 3,
    })
    expect((await deliveries(hook.id))[0]?.attempts).toBe(31)
    // Paused: not leased again.
    expect(await d.tick()).toBe(0)

    // A resume gives the held delivery a fresh window: one more failure doesn't pause it.
    await person('ha', 'PATCH', `/webhooks/${hook.id}`, { version: 3, status: 'active' })
    await drain(d)
    expect((await webhookRow(hook.id)).status).toBe('active')
    expect((await deliveries(hook.id))[0]?.attempts).toBe(1)
  })

  it('counts the retry window in attempts on the backoff schedule', () => {
    expect([1, 2, 7, 8].map(backoffSeconds)).toEqual([30, 60, 1920, 3600])
    expect(retriesExhausted(30)).toBe(false)
    expect(retriesExhausted(31)).toBe(true)
  })

  it('pauses instead of delivering when deliversAs is no longer a hub admin', async () => {
    const { webhook: hook } = await webhook()
    await item()
    await db.deleteFrom('hub_grant').where('principal_id', '=', 'ha').execute()
    await drain(loop())
    expect(sent).toEqual([])
    expect(await webhookRow(hook.id)).toMatchObject({
      status: 'paused',
      paused_reason: 'access_lost',
    })
  })

  it('resumes a paused webhook from where it stopped, as the resumer', async () => {
    const { webhook: hook } = await webhook()
    await person('ha', 'PATCH', `/webhooks/${hook.id}`, { version: 1, status: 'paused' })
    const a = await item()
    const d = loop()
    expect(await d.tick()).toBe(0)
    await person('ha2', 'PATCH', `/webhooks/${hook.id}`, { version: 2, status: 'active' })
    await drain(d)
    expect(summary(events())).toEqual([`item.created ${a.id}`])
  })

  it('signs with both secrets after a rotation', async () => {
    const { webhook: hook, secret: old } = await webhook()
    const res = await person('ha', 'POST', `/webhooks/${hook.id}/rotate`, { version: 1 })
    const { secret } = createdWebhookSchema.parse(res.json())
    await item()
    await drain(loop())
    const req = sent[0] as WebhookRequest
    const sig = parseWebhookSignature(req.headers['16bit-Signature'] ?? '')
    const t = sig?.timestamp ?? 0
    expect(sig?.signatures).toEqual([hmac(secret, t, req.body), hmac(old, t, req.body)])

    // Once the old one stops signing, only the new one does.
    await sql`UPDATE webhook SET previous_secret_until = now() - interval '1 second'`.execute(db)
    await item()
    await drain(loop())
    const later = sent[1] as WebhookRequest
    expect(parseWebhookSignature(later.headers['16bit-Signature'] ?? '')?.signatures).toHaveLength(
      1,
    )
  })

  it('records an attempt without sending when the secret cannot be decrypted', async () => {
    const { webhook: hook } = await webhook()
    await item()
    await drain(loop(randomBytes(32)))
    expect(sent).toEqual([])
    const [row] = await deliveries(hook.id)
    expect(row).toMatchObject({ attempts: 1, delivered_at: null })
    expect(row?.error).toContain('WEBHOOK_SECRET_KEY')
  })

  it('deletes delivered rows older than the retention as it goes', async () => {
    const { webhook: hook } = await webhook()
    await sql`INSERT INTO webhook_delivery (workspace_id, hub_id, webhook_id, seq, event, body,
                attempts, last_attempt_at, next_attempt_at, delivered_at)
              VALUES ('w1', 'build', ${hook.id}, 1, 'item.created', '{}', 1, now(), NULL,
                      now() - interval '8 days'),
                     ('w1', 'build', ${hook.id}, 2, 'item.created', '{}', 1, now(), NULL,
                      now() - interval '6 days')`.execute(db)
    await item()
    await drain(loop())
    expect((await deliveries(hook.id)).map((r) => r.seq).slice(0, 1)).toEqual([2])
  })

  it('never sends one webhook out of order or twice across instances', async () => {
    const { webhook: hook } = await webhook()
    for (let i = 0; i < 6; i++) await item()
    const one = loop()
    const two = loop()
    for (let i = 0; i < 20; i++) {
      const [x, y] = await Promise.all([one.tick(), two.tick()])
      if (x + y === 0) break
    }
    const seqs = events().map((e) => e.seq)
    expect(seqs).toHaveLength(6)
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs)
    expect(new Set(seqs).size).toBe(6)
    expect((await deliveries(hook.id)).every((r) => r.attempts === 1)).toBe(true)
  })

  it('starts with the app when asked to deliver, and stops with it', async () => {
    const { webhook: hook } = await webhook()
    await item()
    const running = buildApp({
      db: appDb,
      webhooks: { secretKey: KEY, resolve, deliver: true, send },
    })
    await running.ready()
    for (let i = 0; i < 100 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 50))
    expect(sent).toHaveLength(1)
    await running.close()
    // Closed: its lease is cleared, and a change made now isn't sent by it.
    expect((await webhookRow(hook.id)).delivering_until).toBeNull()
    await item()
    await new Promise((r) => setTimeout(r, 300))
    expect(sent).toHaveLength(1)
    // Without `deliver`, the app runs no loop.
    await app.ready()
    await new Promise((r) => setTimeout(r, 300))
    expect(sent).toHaveLength(1)
  })
})
