import { randomBytes } from 'node:crypto'
import {
  createdWebhookSchema,
  MAX_WEBHOOKS_PER_HUB,
  webhookDeliveryPageSchema,
  webhookPageSchema,
  webhookSchema,
  type CreatedWebhook,
} from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../app.ts'
import { createDb, migrateToLatest, type Database } from '../db/database.ts'
import { createTestDatabase } from '../db/test-database.ts'
import { sessionCookie } from '../db/test-session.ts'
import { decryptWebhookSecret } from './secret.ts'
import type { Resolver } from './send.ts'

// Integration tests for the webhook routes (D109, M7-04) against a real Postgres: who may manage
// webhooks, what create, patch, rotate and delete write, and their failure paths.

const KEY = randomBytes(32)

/** Names the tests resolve without DNS. */
const resolve: Resolver = (host) => {
  const table: Record<string, string[]> = {
    'example.com': ['93.184.215.14'],
    'hooks.example.org': ['2606:2800:21f:cb07:6820:80da:af6b:8b2c'],
    'internal.test': ['10.0.0.5'],
    'mixed.test': ['93.184.215.14', '127.0.0.1'],
  }
  // A nameserver that never answers.
  if (host === 'slow.test') return new Promise(() => {})
  const addresses = table[host]
  if (!addresses) return Promise.reject(new Error('ENOTFOUND'))
  return Promise.resolve(
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
  )
}

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
const sessions = new Map<string, { cookie: string }>()

/**
 * w1: hubs `build` (folder `bugs`) and `docs`. Principals and grants:
 *   own  owner,  no grant           ha  member, hub_admin on build
 *   ha2  member, hub_admin on build ed  member, editor on build
 *   vw   viewer, hub_admin on build (acts as viewer)
 * w2: `own2`, hub_admin on its own `build`.
 */
async function seed(): Promise<void> {
  await db
    .insertInto('workspace')
    .values([
      { id: 'w1', name: 'One' },
      { id: 'w2', name: 'Two' },
    ])
    .execute()
  const p = (workspace_id: string, id: string, role: 'owner' | 'member' | 'viewer') => ({
    workspace_id,
    id,
    kind: 'user' as const,
    name: id,
    workspace_role: role,
  })
  await db
    .insertInto('principal')
    .values([
      p('w1', 'own', 'owner'),
      p('w1', 'ha', 'member'),
      p('w1', 'ha2', 'member'),
      p('w1', 'ed', 'member'),
      p('w1', 'vw', 'viewer'),
      p('w2', 'own2', 'owner'),
    ])
    .execute()
  const hub = (workspace_id: string, id: string, prefix: string) => ({
    workspace_id,
    id,
    hub_id: id,
    parent_id: null,
    name: id,
    color: 'blue',
    id_prefix: prefix,
  })
  await db
    .insertInto('folder')
    .values([hub('w1', 'build', 'B'), hub('w1', 'docs', 'D'), hub('w2', 'build', 'B')])
    .execute()
  await db
    .insertInto('folder')
    .values({ ...hub('w1', 'bugs', 'B'), hub_id: 'build', parent_id: 'build' })
    .execute()
  await db
    .insertInto('hub_grant')
    .values([
      { workspace_id: 'w1', hub_id: 'build', principal_id: 'ha', hub_role: 'hub_admin' },
      { workspace_id: 'w1', hub_id: 'build', principal_id: 'ha2', hub_role: 'hub_admin' },
      { workspace_id: 'w1', hub_id: 'build', principal_id: 'ed', hub_role: 'editor' },
      { workspace_id: 'w1', hub_id: 'build', principal_id: 'vw', hub_role: 'hub_admin' },
      { workspace_id: 'w2', hub_id: 'build', principal_id: 'own2', hub_role: 'hub_admin' },
    ])
    .execute()
  await sql`UPDATE workspace SET next_revision_seq = 42 WHERE id = 'w1'`.execute(db)
}

beforeEach(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await seed()
  app = buildApp({ db: appDb, webhooks: { secretKey: KEY, resolve } })
})

afterEach(async () => {
  await app.close()
  sessions.clear()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'

async function person(who: string, method: Method, url: string, payload?: object) {
  let session = sessions.get(who)
  if (!session) {
    session = await sessionCookie(db, who)
    sessions.set(who, session)
  }
  return app.inject({ method, url: `/v1/workspaces/w1${url}`, headers: session, payload })
}

/** An error answer, or a webhook's fields read loosely. */
interface ErrorBody {
  error: string
  message: string
  current?: unknown
  pausedAt?: unknown
}

const BASE = { url: 'https://example.com/hook', events: ['item.created', 'item.changed'] }

async function create(body: object = BASE, who = 'ha'): Promise<CreatedWebhook> {
  const res = await person(who, 'POST', '/hubs/build/webhooks', body)
  expect(res.statusCode, res.body).toBe(201)
  return createdWebhookSchema.parse(res.json())
}

const stored = (id: string) =>
  db
    .selectFrom('webhook')
    .selectAll()
    .where('workspace_id', '=', 'w1')
    .where('id', '=', id)
    .executeTakeFirstOrThrow()

describe('creating a webhook', () => {
  it('stores it active, at the workspace seq, with the secret encrypted and shown once', async () => {
    const res = await person('ha', 'POST', '/hubs/build/webhooks', {
      url: 'HTTPS://Example.com',
      events: ['comment.created'],
      folderIds: ['bugs'],
    })
    expect(res.statusCode, res.body).toBe(201)
    expect(res.headers['cache-control']).toBe('no-store')
    const { webhook, secret } = createdWebhookSchema.parse(res.json())
    expect(webhook).toMatchObject({
      workspaceId: 'w1',
      hubId: 'build',
      url: 'https://example.com/',
      events: ['comment.created'],
      folderIds: ['bugs'],
      status: 'active',
      pausedReason: null,
      deliversAs: 'ha',
      createdBy: 'ha',
      previousSecretUntil: null,
      version: 1,
    })
    const row = await stored(webhook.id)
    expect(row.cursor_seq).toBe(41)
    expect(row.secret.toString('utf8')).not.toContain(secret)
    expect(decryptWebhookSecret(KEY, 'w1', webhook.id, row.secret)).toBe(secret)
    // Bound to its webhook: the same ciphertext doesn't open as another one's.
    expect(() => decryptWebhookSecret(KEY, 'w1', 'other', row.secret)).toThrow()

    const read = await person('ha', 'GET', `/webhooks/${webhook.id}`)
    expect(read.statusCode).toBe(200)
    expect(webhookSchema.parse(read.json())).toEqual(webhook)
    expect(read.body).not.toContain('whsec_')
  })

  it('accepts a public IPv6 host and an IP literal', async () => {
    await create({ ...BASE, url: 'https://hooks.example.org/x' })
    await create({ ...BASE, url: 'https://93.184.215.14:8443/x' })
  })

  it('refuses a host that resolves to a private address, or does not resolve (422)', async () => {
    for (const url of [
      'https://internal.test/hook',
      'https://mixed.test/hook',
      'https://127.0.0.1/hook',
      'https://[::1]/hook',
      'https://[::ffff:10.0.0.1]/hook',
      'https://169.254.169.254/latest',
      'https://nowhere.test/hook',
    ]) {
      const res = await person('ha', 'POST', '/hubs/build/webhooks', { ...BASE, url })
      expect(res.statusCode, url).toBe(422)
      expect(res.json<ErrorBody>().error, url).toBe('invalid_webhook_url')
      // Not an oracle for internal names: no resolved address in the answer.
      for (const leak of ['10.0.0', '127.0.0.1', 'private', 'loopback'])
        if (!url.includes(leak)) expect(res.body, url).not.toContain(leak)
    }
    expect(await db.selectFrom('webhook').select('id').execute()).toEqual([])
  })

  it('answers 422 when the host does not resolve in time, without hanging', async () => {
    await app.close()
    app = buildApp({ db: appDb, webhooks: { secretKey: KEY, resolve, dnsTimeoutMs: 200 } })
    const started = Date.now()
    const res = await person('ha', 'POST', '/hubs/build/webhooks', {
      ...BASE,
      url: 'https://slow.test/hook',
    })
    expect(res.statusCode).toBe(422)
    expect(res.json<ErrorBody>().error).toBe('invalid_webhook_url')
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('accepts private addresses when the operator allows them', async () => {
    await app.close()
    app = buildApp({ db: appDb, webhooks: { secretKey: KEY, resolve, allowPrivate: true } })
    await create({ ...BASE, url: 'https://internal.test/hook' })
  })

  it('refuses an invalid body (400)', async () => {
    for (const body of [
      { ...BASE, url: 'http://example.com/hook' },
      { ...BASE, url: 'https://user:pw@example.com/hook' },
      { ...BASE, events: [] },
      { ...BASE, events: ['item.created', 'item.created'] },
      { ...BASE, events: ['item.moved'] },
      { ...BASE, folderIds: ['docs'] },
      { ...BASE, folderIds: ['nope'] },
      { ...BASE, secret: 'whsec_mine' },
    ]) {
      const res = await person('ha', 'POST', '/hubs/build/webhooks', body)
      expect(res.statusCode, JSON.stringify(body)).toBe(400)
      expect(res.json<ErrorBody>().error).toBe('invalid_request')
    }
  })

  it(`stops at ${String(MAX_WEBHOOKS_PER_HUB)} per hub (409 limit_reached)`, async () => {
    await Promise.all(Array.from({ length: MAX_WEBHOOKS_PER_HUB }, () => create()))
    const res = await person('ha', 'POST', '/hubs/build/webhooks', BASE)
    expect(res.statusCode).toBe(409)
    expect(res.json<ErrorBody>().error).toBe('limit_reached')
  })

  it('answers 500 without WEBHOOK_SECRET_KEY, and writes nothing', async () => {
    await app.close()
    app = buildApp({ db: appDb, webhooks: { secretKey: null, resolve } })
    const res = await person('ha', 'POST', '/hubs/build/webhooks', BASE)
    expect(res.statusCode).toBe(500)
    expect(res.json<ErrorBody>().message).toContain('WEBHOOK_SECRET_KEY')
    expect(await db.selectFrom('webhook').select('id').execute()).toEqual([])
  })
})

describe('who may manage webhooks', () => {
  it('lets hub admins only: 403 below hub admin, 404 without a grant, 403 for agents', async () => {
    const { webhook } = await create()
    for (const who of ['ed', 'vw']) {
      expect((await person(who, 'GET', '/hubs/build/webhooks')).statusCode, who).toBe(403)
      expect((await person(who, 'POST', '/hubs/build/webhooks', BASE)).statusCode, who).toBe(403)
    }
    // To an editor the webhook itself is hidden by row-level security; a workspace viewer can
    // manage none anywhere, so is refused first.
    expect((await person('ed', 'GET', `/webhooks/${webhook.id}`)).statusCode).toBe(404)
    expect((await person('vw', 'GET', `/webhooks/${webhook.id}`)).statusCode).toBe(403)
    // An owner without a grant on the hub doesn't see into it (D45).
    expect((await person('own', 'GET', '/hubs/build/webhooks')).statusCode).toBe(404)
    expect((await person('own', 'GET', `/webhooks/${webhook.id}`)).statusCode).toBe(404)
    expect((await person('ha', 'GET', '/hubs/nope/webhooks')).statusCode).toBe(404)

    const { secret } = await createAgentKey()
    const agentReq = (method: Method, url: string, payload?: object) =>
      app.inject({
        method,
        url: `/v1/workspaces/w1${url}`,
        headers: { authorization: `Bearer ${secret}` },
        payload,
      })
    expect((await agentReq('GET', '/hubs/build/webhooks')).statusCode).toBe(403)
    expect((await agentReq('POST', '/hubs/build/webhooks', BASE)).statusCode).toBe(403)
    expect((await agentReq('GET', `/webhooks/${webhook.id}`)).statusCode).toBe(403)
    expect((await agentReq('GET', `/webhooks/${webhook.id}/deliveries`)).statusCode).toBe(403)
    expect(
      (await agentReq('PATCH', `/webhooks/${webhook.id}`, { version: 1, status: 'paused' }))
        .statusCode,
    ).toBe(403)
  })

  it('keeps workspaces apart, on reads and writes', async () => {
    const { webhook } = await create()
    const session = await sessionCookie(db, 'own2')
    const inW2 = (method: Method, path: string, payload?: object) =>
      app.inject({
        method,
        url: `/v1/workspaces/w2/webhooks/${webhook.id}${path}`,
        headers: session,
        payload,
      })
    expect((await inW2('GET', '')).statusCode).toBe(404)
    expect((await inW2('GET', '/deliveries')).statusCode).toBe(404)
    expect((await inW2('PATCH', '', { version: 1, status: 'paused' })).statusCode).toBe(404)
    expect((await inW2('POST', '/rotate', { version: 1 })).statusCode).toBe(404)
    expect((await inW2('DELETE', '?version=1')).statusCode).toBe(404)
    // w2's own hub of the same ID lists none of w1's.
    const list = await app.inject({
      method: 'GET',
      url: '/v1/workspaces/w2/hubs/build/webhooks',
      headers: session,
    })
    expect(webhookPageSchema.parse(list.json()).items).toEqual([])
    expect(await stored(webhook.id)).toMatchObject({ version: 1, status: 'active' })
  })
})

/** An agent key on `build`, made by `ha`. */
async function createAgentKey(): Promise<{ secret: string }> {
  const res = await person('ha', 'POST', '/hubs/build/agent-keys', {
    name: 'bot',
    hubRole: 'editor',
  })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

describe('listing', () => {
  it('pages newest first', async () => {
    const ids: string[] = []
    for (let i = 0; i < 5; i++) ids.push((await create()).webhook.id)
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const q: string = cursor ? `&cursor=${cursor}` : ''
      const res = await person('ha', 'GET', `/hubs/build/webhooks?limit=2${q}`)
      expect(res.statusCode).toBe(200)
      const page = webhookPageSchema.parse(res.json())
      seen.push(...page.items.map((w) => w.id))
      cursor = page.nextCursor
    } while (cursor)
    expect(seen).toEqual(ids.reverse())
    expect((await person('ha', 'GET', '/hubs/build/webhooks?cursor=bad')).statusCode).toBe(400)
  })
})

describe('patching', () => {
  it('pauses and resumes, the resumer becoming who it delivers as', async () => {
    const { webhook } = await create()
    const paused = await person('ha', 'PATCH', `/webhooks/${webhook.id}`, {
      version: 1,
      status: 'paused',
    })
    expect(paused.statusCode, paused.body).toBe(200)
    expect(paused.json()).toMatchObject({ status: 'paused', pausedReason: 'manual', version: 2 })
    expect(paused.json<ErrorBody>().pausedAt).toEqual(expect.any(String))

    // Pausing a paused webhook changes nothing, and moves no version.
    const again = await person('ha', 'PATCH', `/webhooks/${webhook.id}`, {
      version: 2,
      status: 'paused',
    })
    expect(again.json()).toMatchObject({ status: 'paused', version: 2 })

    const resumed = await person('ha2', 'PATCH', `/webhooks/${webhook.id}`, {
      version: 2,
      status: 'active',
    })
    expect(resumed.statusCode, resumed.body).toBe(200)
    expect(resumed.json()).toMatchObject({
      status: 'active',
      pausedReason: null,
      pausedAt: null,
      deliversAs: 'ha2',
      createdBy: 'ha',
      version: 3,
    })
  })

  it('gives the held delivery a fresh start on a resume or a new URL, and on nothing else', async () => {
    const { webhook } = await create()
    const hold = async () => {
      await sql`DELETE FROM webhook_delivery`.execute(db)
      await sql`
          INSERT INTO webhook_delivery (workspace_id, hub_id, webhook_id, seq, event, body,
            attempts, last_attempt_at, next_attempt_at, error)
          VALUES ('w1', 'build', ${webhook.id}, 50, 'item.created', '{"seq":50}', 30, now(),
            now() + interval '1 hour', 'HTTP 500'),
                 ('w1', 'build', ${webhook.id}, 51, 'item.created', '{"seq":51}', 0, NULL,
            now(), NULL)`.execute(db)
    }
    const rows = () =>
      db
        .selectFrom('webhook_delivery')
        .select(['seq', 'attempts', 'body', sql<boolean>`next_attempt_at <= now()`.as('due')])
        .orderBy('seq')
        .execute()
    const patch = async (body: object) => {
      const version = (await stored(webhook.id)).version
      const res = await person('ha', 'PATCH', `/webhooks/${webhook.id}`, { version, ...body })
      expect(res.statusCode, res.body).toBe(200)
    }

    // An event edit and a rotation leave the held row's attempts, so its window, alone.
    await hold()
    await patch({ events: ['item.created'] })
    const rotated = await person('ha', 'POST', `/webhooks/${webhook.id}/rotate`, {
      version: (await stored(webhook.id)).version,
    })
    expect(rotated.statusCode).toBe(200)
    expect((await rows()).map((r) => [r.seq, r.attempts, r.due])).toEqual([
      [50, 30, false],
      [51, 0, true],
    ])

    // A resume: queued again as it was, due now, attempts from zero.
    await patch({ status: 'paused' })
    await patch({ status: 'active' })
    expect(await rows()).toEqual([
      { seq: 50, attempts: 0, body: { seq: 50 }, due: true },
      { seq: 51, attempts: 0, body: { seq: 51 }, due: true },
    ])

    // A new URL does the same.
    await hold()
    await patch({ url: 'https://hooks.example.org/fixed' })
    expect((await rows()).map((r) => [r.seq, r.attempts, r.due])).toEqual([
      [50, 0, true],
      [51, 0, true],
    ])
  })

  it('clears a previous secret that no longer signs with the next change', async () => {
    const { webhook } = await create()
    await person('ha', 'POST', `/webhooks/${webhook.id}/rotate`, { version: 1 })
    // Still signing: an edit keeps it.
    await person('ha', 'PATCH', `/webhooks/${webhook.id}`, { version: 2, events: ['item.deleted'] })
    expect((await stored(webhook.id)).previous_secret).not.toBeNull()
    await sql`UPDATE webhook SET previous_secret_until = now() - interval '1 second'`.execute(db)
    const res = await person('ha', 'PATCH', `/webhooks/${webhook.id}`, {
      version: 3,
      status: 'paused',
    })
    expect(res.json()).toMatchObject({ previousSecretUntil: null, version: 4 })
    expect(await stored(webhook.id)).toMatchObject({
      previous_secret: null,
      previous_secret_until: null,
    })
  })

  it('changes the URL, events and folders, checking each', async () => {
    const { webhook } = await create()
    const res = await person('ha', 'PATCH', `/webhooks/${webhook.id}`, {
      version: 1,
      url: 'https://hooks.example.org/new',
      events: ['item.deleted'],
      folderIds: ['bugs', 'build'],
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({
      url: 'https://hooks.example.org/new',
      events: ['item.deleted'],
      folderIds: ['bugs', 'build'],
      version: 2,
    })
    const bad = await person('ha', 'PATCH', `/webhooks/${webhook.id}`, {
      version: 2,
      url: 'https://internal.test/x',
    })
    expect(bad.statusCode).toBe(422)
    expect(bad.json<ErrorBody>().error).toBe('invalid_webhook_url')
    const folder = await person('ha', 'PATCH', `/webhooks/${webhook.id}`, {
      version: 2,
      folderIds: ['docs'],
    })
    expect(folder.statusCode).toBe(400)
    expect((await stored(webhook.id)).version).toBe(2)
  })

  it('answers 409 with the webhook as it is at a stale version, 404 when missing, 400 empty', async () => {
    const { webhook } = await create()
    await person('ha', 'PATCH', `/webhooks/${webhook.id}`, { version: 1, status: 'paused' })
    const stale = await person('ha', 'PATCH', `/webhooks/${webhook.id}`, {
      version: 1,
      events: ['item.deleted'],
    })
    expect(stale.statusCode).toBe(409)
    expect(stale.json<ErrorBody>().error).toBe('conflict')
    expect(webhookSchema.parse(stale.json<ErrorBody>().current)).toMatchObject({ version: 2 })
    expect(
      (await person('ha', 'PATCH', '/webhooks/nope', { version: 1, status: 'paused' })).statusCode,
    ).toBe(404)
    expect(
      (await person('ha', 'PATCH', `/webhooks/${webhook.id}`, { version: 2 })).statusCode,
    ).toBe(400)
  })
})

describe('rotating', () => {
  it('shows a new secret once, and keeps the old one signing for a day', async () => {
    const { webhook, secret } = await create()
    const res = await person('ha', 'POST', `/webhooks/${webhook.id}/rotate`, { version: 1 })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    const rotated = createdWebhookSchema.parse(res.json())
    expect(rotated.secret).not.toBe(secret)
    expect(rotated.webhook.version).toBe(2)
    const until = Date.parse(rotated.webhook.previousSecretUntil ?? '')
    expect(until - Date.now()).toBeGreaterThan(23.9 * 3600 * 1000)

    const row = await stored(webhook.id)
    expect(decryptWebhookSecret(KEY, 'w1', webhook.id, row.secret)).toBe(rotated.secret)
    expect(decryptWebhookSecret(KEY, 'w1', webhook.id, row.previous_secret as Buffer)).toBe(secret)

    // Rotating again drops the oldest.
    const third = createdWebhookSchema.parse(
      (await person('ha', 'POST', `/webhooks/${webhook.id}/rotate`, { version: 2 })).json(),
    )
    const after = await stored(webhook.id)
    expect(decryptWebhookSecret(KEY, 'w1', webhook.id, after.secret)).toBe(third.secret)
    expect(decryptWebhookSecret(KEY, 'w1', webhook.id, after.previous_secret as Buffer)).toBe(
      rotated.secret,
    )
  })

  it('answers 409 at a stale version and 404 when missing', async () => {
    const { webhook } = await create()
    const stale = await person('ha', 'POST', `/webhooks/${webhook.id}/rotate`, { version: 7 })
    expect(stale.statusCode).toBe(409)
    expect(stale.body).not.toContain('whsec_')
    expect((await person('ha', 'POST', '/webhooks/nope/rotate', { version: 1 })).statusCode).toBe(
      404,
    )
  })
})

describe('deleting', () => {
  it('deletes the webhook and its deliveries at its version', async () => {
    const { webhook } = await create()
    await sql`INSERT INTO webhook_delivery (workspace_id, hub_id, webhook_id, seq, event, body)
              VALUES ('w1', 'build', ${webhook.id}, 50, 'item.created', '{}')`.execute(db)
    const stale = await person('ha', 'DELETE', `/webhooks/${webhook.id}?version=2`)
    expect(stale.statusCode).toBe(409)
    expect((await person('ha', 'DELETE', `/webhooks/${webhook.id}`)).statusCode).toBe(400)
    expect((await person('ed', 'DELETE', `/webhooks/${webhook.id}?version=1`)).statusCode).toBe(404)
    expect((await person('ha', 'DELETE', `/webhooks/${webhook.id}?version=1`)).statusCode).toBe(204)
    expect(await db.selectFrom('webhook').select('id').execute()).toEqual([])
    expect(await db.selectFrom('webhook_delivery').select('seq').execute()).toEqual([])
    expect((await person('ha', 'DELETE', `/webhooks/${webhook.id}?version=1`)).statusCode).toBe(404)
  })
})

describe('the delivery log', () => {
  it('pages newest first, without bodies', async () => {
    const { webhook } = await create()
    for (const seq of [50, 51, 52]) {
      await sql`INSERT INTO webhook_delivery (workspace_id, hub_id, webhook_id, seq, event, body)
                VALUES ('w1', 'build', ${webhook.id}, ${seq}, 'item.created',
                        '{"secret":"body"}')`.execute(db)
    }
    const first = await person('ha', 'GET', `/webhooks/${webhook.id}/deliveries?limit=2`)
    expect(first.statusCode).toBe(200)
    const page = webhookDeliveryPageSchema.parse(first.json())
    expect(page.items.map((d) => d.seq)).toEqual([52, 51])
    expect(page.items[0]).toMatchObject({ status: 'pending', attempts: 0, responseStatus: null })
    expect(first.body).not.toContain('body')
    const second = webhookDeliveryPageSchema.parse(
      (
        await person(
          'ha',
          'GET',
          `/webhooks/${webhook.id}/deliveries?cursor=${page.nextCursor ?? ''}`,
        )
      ).json(),
    )
    expect(second).toEqual({ items: [expect.objectContaining({ seq: 50 })], nextCursor: null })
    expect((await person('ed', 'GET', `/webhooks/${webhook.id}/deliveries`)).statusCode).toBe(404)
    expect((await person('ha', 'GET', '/webhooks/nope/deliveries')).statusCode).toBe(404)
  })
})
