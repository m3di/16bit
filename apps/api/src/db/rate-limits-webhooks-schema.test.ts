import { WEBHOOK_EVENTS, WEBHOOK_PAUSE_REASONS } from '@16bit/core'
import { sql, type Kysely, type Transaction } from 'kysely'
import { Migrator } from 'kysely/migration'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, migrateToLatest, type Database } from './database.ts'
import { migrations } from './migrations/index.ts'
import { createTestDatabase } from './test-database.ts'

// Migration 0022 (M7-01, D107, D109): rate_limit_bucket and rate_limit_hit, webhook and
// webhook_delivery with their row-level security and guards, and webhook_lease. Statements
// run as the table owner or as the API's role with the caller set the way the API sets it.

const DENIED = '42501'
const CHECK = '23514'
const BAD_ARG = '22023'
/** Stands in for an AES-GCM ciphertext: 77 bytes, as the API packs one. */
const SECRET = Buffer.alloc(77, 1)
const OLD_SECRET = Buffer.alloc(77, 2)
const HASH = 'a'.repeat(64)
const HASH2 = 'b'.repeat(64)

/**
 * w1: hub h1 (folder f1) and hub h2. On h1: own (owner) and ha are hub admins, ed editor, vw
 * viewer, capped (a workspace viewer) holds hub admin, ag is an agent editor. adm is an admin
 * with no grant; out is hub admin of h2 only. w2 reuses h1 and ha, so a call in one workspace
 * that reached the other would show.
 */
const FIXTURES = sql`
  INSERT INTO workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two');
  INSERT INTO principal (workspace_id, id, kind, name, workspace_role) VALUES
    ('w1', 'own', 'user', 'Owner', 'owner'),
    ('w1', 'adm', 'user', 'Admin', 'admin'),
    ('w1', 'ha', 'user', 'Hub admin', 'member'),
    ('w1', 'ed', 'user', 'Editor', 'member'),
    ('w1', 'vw', 'user', 'Viewer', 'member'),
    ('w1', 'capped', 'user', 'Capped', 'viewer'),
    ('w1', 'ag', 'agent', 'agent', 'member'),
    ('w1', 'out', 'user', 'Outsider', 'member'),
    ('w2', 'ha', 'user', 'Hub admin 2', 'owner');
  INSERT INTO folder (workspace_id, id, hub_id, parent_id, name, color, id_prefix) VALUES
    ('w1', 'h1', 'h1', NULL, 'Hub 1', 'blue', 'A'),
    ('w1', 'h2', 'h2', NULL, 'Hub 2', 'red', 'B'),
    ('w2', 'h1', 'h1', NULL, 'Other', 'green', 'C');
  INSERT INTO folder (workspace_id, id, hub_id, parent_id, name, color, id_prefix)
    VALUES ('w1', 'f1', 'h1', 'h1', 'Tasks', 'blue', 'A');
  UPDATE workspace SET next_revision_seq = 100 WHERE id = 'w1';
  UPDATE workspace SET next_revision_seq = 500 WHERE id = 'w2';
  INSERT INTO hub_grant (workspace_id, hub_id, principal_id, hub_role) VALUES
    ('w1', 'h1', 'own', 'hub_admin'), ('w1', 'h1', 'ha', 'hub_admin'),
    ('w1', 'h1', 'ed', 'editor'), ('w1', 'h1', 'vw', 'viewer'),
    ('w1', 'h1', 'capped', 'hub_admin'), ('w1', 'h2', 'out', 'hub_admin'),
    ('w2', 'h1', 'ha', 'hub_admin');
  INSERT INTO hub_grant (workspace_id, hub_id, principal_id, principal_kind, hub_role) VALUES
    ('w1', 'h1', 'ag', 'agent', 'editor');
`

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>

type Trx = Transaction<Database>

async function as<T>(principalId: string, fn: (trx: Trx) => Promise<T>, ws = 'w1'): Promise<T> {
  return appDb.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.workspace_id', ${ws}, true),
                     set_config('app.principal_id', ${principalId}, true)`.execute(trx)
    return fn(trx)
  })
}

/** SQLSTATE of what `fn` raised as `principalId`, or 'ok'. */
async function code(principalId: string, fn: (trx: Trx) => Promise<unknown>, ws = 'w1') {
  try {
    await as(principalId, fn, ws)
    return 'ok'
  } catch (error) {
    return String((error as { code?: unknown }).code)
  }
}

/** SQLSTATE of a statement run as the owner, or 'ok'. */
async function ownerCode(statement: ReturnType<typeof sql>) {
  try {
    await statement.execute(db)
    return 'ok'
  } catch (error) {
    return String((error as { code?: unknown }).code)
  }
}

/** Fails with code 'none' unless exactly one row was changed. */
const one = async (q: Promise<{ numAffectedRows?: bigint }>) => {
  const res = await q
  if (Number(res.numAffectedRows ?? 0) !== 1) throw Object.assign(new Error(), { code: 'none' })
}

interface NewWebhook {
  hub?: string
  url?: string
  events?: string[]
  createdBy?: string
  deliversAs?: string
  cursor?: number
}

/** A webhook created as the caller (`rls_principal()` by default). */
const insertWebhook = (trx: Trx | Kysely<Database>, id: string, o: NewWebhook = {}, ws?: string) =>
  sql`INSERT INTO webhook (workspace_id, id, hub_id, url, events, secret, delivers_as, cursor_seq,
                           created_by)
      VALUES (coalesce(${ws ?? null}::text, rls_workspace()), ${id}, ${o.hub ?? 'h1'},
              ${o.url ?? 'https://example.com/hook'}, ${o.events ?? ['item.created']}::text[],
              ${SECRET}, coalesce(${o.deliversAs ?? null}::text, rls_principal()), ${o.cursor ?? 99},
              coalesce(${o.createdBy ?? null}::text, rls_principal()))`.execute(trx)

/** A pending delivery of `seq` for `webhook`, as the delivery loop enqueues one. */
const insertDelivery = (trx: Trx | Kysely<Database>, webhook: string, seq: number, ws?: string) =>
  sql`INSERT INTO webhook_delivery (workspace_id, hub_id, webhook_id, seq, event, body)
      VALUES (coalesce(${ws ?? null}::text, rls_workspace()), 'h1', ${webhook}, ${seq},
              'item.created', ${JSON.stringify({ seq })}::jsonb)`.execute(trx)

const webhookRow = async (id: string, ws = 'w1') =>
  (
    await sql<{
      version: number
      status: string
      paused_reason: string | null
      delivering_until: Date | null
      delivers_as: string
    }>`SELECT version, status, paused_reason, delivering_until, delivers_as FROM webhook
       WHERE workspace_id = ${ws} AND id = ${id}`.execute(db)
  ).rows[0]

const hit = (
  trx: Trx | Kysely<Database>,
  scope: string,
  key: string,
  max = 3,
  windowSeconds = 900,
) =>
  sql<{ wait: number }>`SELECT rate_limit_hit(${scope}, ${key}, ${max}, ${windowSeconds}) AS wait`
    .execute(trx)
    .then((r) => r.rows[0]?.wait)

interface Leased {
  workspace_id: string
  id: string
  hub_id: string
  delivers_as: string
  cursor_seq: number
  secret: Buffer
  previous_secret: Buffer | null
}

const lease = (trx: Trx | Kysely<Database>, limit = 100, seconds = 30) =>
  sql<Leased>`SELECT * FROM webhook_lease(${seconds}, ${limit})`
    .execute(trx)
    .then((r) => r.rows.map((row) => `${row.workspace_id}/${row.id}`).sort())

/** Ends every lease and clears every webhook and delivery, as the owner. */
const resetWebhooks = () =>
  sql`DELETE FROM webhook_delivery; DELETE FROM webhook;`.execute(db).then(() => undefined)

describe('0022_rate_limits_webhooks up, down and up again', () => {
  it('applies to a database migrated to 0021 with data, and drops everything on down', async () => {
    const test = await createTestDatabase()
    const owner = createDb(test.url)
    try {
      const migrator = new Migrator({
        db: owner,
        provider: { getMigrations: () => Promise.resolve(migrations) },
      })
      const tables = async () =>
        (
          await sql<{ name: string }>`
            SELECT table_name AS name FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_name IN ('rate_limit_bucket', 'webhook', 'webhook_delivery')
            ORDER BY 1`.execute(owner)
        ).rows.map((r) => r.name)
      const functions = async () =>
        (
          await sql<{ name: string }>`
            SELECT proname AS name FROM pg_proc
            WHERE proname IN ('rate_limit_hit', 'webhook_lease', 'webhook_guard',
                              'webhook_delivery_guard')
            ORDER BY 1`.execute(owner)
        ).rows.map((r) => r.name)

      expect((await migrator.migrateTo('0021_active_principals')).error).toBeUndefined()
      await FIXTURES.execute(owner)
      expect(await tables()).toEqual([])
      expect(await migrateToLatest(owner)).toEqual([
        '0022_rate_limits_webhooks',
        '0023_revision_steps',
        '0024_webhook_rotate',
        '0025_rate_limit_sweep_after',
      ])
      expect(await tables()).toEqual(['rate_limit_bucket', 'webhook', 'webhook_delivery'])
      expect(await functions()).toEqual([
        'rate_limit_hit',
        'webhook_delivery_guard',
        'webhook_guard',
        'webhook_lease',
      ])
      await hit(owner, 'sign_in_ip', HASH)
      await insertWebhook(owner, 'wh1', { createdBy: 'own', deliversAs: 'own' }, 'w1')
      await insertDelivery(owner, 'wh1', 100, 'w1')

      expect((await migrator.migrateTo('0021_active_principals')).error).toBeUndefined()
      expect(await tables()).toEqual([])
      expect(await functions()).toEqual([])
      expect(await migrateToLatest(owner)).toEqual([
        '0022_rate_limits_webhooks',
        '0023_revision_steps',
        '0024_webhook_rotate',
        '0025_rate_limit_sweep_after',
      ])
      expect(await tables()).toEqual(['rate_limit_bucket', 'webhook', 'webhook_delivery'])
    } finally {
      await owner.destroy()
      await test.drop()
    }
  })
})

describe('0022_rate_limits_webhooks', () => {
  beforeAll(async () => {
    const test = await createTestDatabase()
    drop = test.drop
    db = createDb(test.url)
    appDb = createDb(test.appUrl)
    await migrateToLatest(db)
    await FIXTURES.execute(db)
  }, 60_000)

  afterAll(async () => {
    await appDb.destroy()
    await db.destroy()
    await drop()
  })

  it('checks the same event kinds and pause reasons as core', async () => {
    const constraint = async (name: string) =>
      (
        await sql<{ def: string }>`
          SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conname = ${name}`.execute(db)
      ).rows[0]?.def ?? ''
    const quoted = (def: string) => [...def.matchAll(/'([a-z_.]+)'/g)].map((m) => m[1])
    expect(quoted(await constraint('webhook_events_check'))).toEqual([...WEBHOOK_EVENTS])
    expect(quoted(await constraint('webhook_delivery_event_check'))).toEqual([...WEBHOOK_EVENTS])
    expect(quoted(await constraint('webhook_paused_check'))).toEqual([
      'paused',
      ...WEBHOOK_PAUSE_REASONS,
    ])
  })

  it('pins search_path on the definer functions and gives EXECUTE to the API role only', async () => {
    const { rows } = await sql<{
      fn: string
      definer: boolean
      config: string[] | null
      app: boolean
      public_acl: boolean
    }>`
      SELECT p.proname AS fn, p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('sixteenbit_app', p.oid, 'EXECUTE') AS app,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public_acl
      FROM pg_proc p
      WHERE p.proname IN ('rate_limit_hit', 'webhook_lease', 'webhook_guard',
                          'webhook_delivery_guard')
      ORDER BY p.proname
    `.execute(db)
    const searchPath = ['search_path=public, pg_temp']
    expect(rows).toEqual([
      { fn: 'rate_limit_hit', definer: true, config: searchPath, app: true, public_acl: false },
      {
        fn: 'webhook_delivery_guard',
        definer: false,
        config: searchPath,
        app: false,
        public_acl: false,
      },
      { fn: 'webhook_guard', definer: false, config: searchPath, app: false, public_acl: false },
      { fn: 'webhook_lease', definer: true, config: searchPath, app: true, public_acl: false },
    ])
  })

  describe('rate_limit_hit (D107)', () => {
    it('answers 0 up to the limit, then the seconds left in the window', async () => {
      const waits = []
      for (let i = 0; i < 5; i += 1) waits.push(await as('own', (trx) => hit(trx, 'test_a', HASH)))
      expect(waits.slice(0, 3)).toEqual([0, 0, 0])
      for (const wait of waits.slice(3)) {
        expect(wait).toBeGreaterThan(890)
        expect(wait).toBeLessThanOrEqual(900)
      }
    })

    it('counts each scope and key on its own', async () => {
      for (let i = 0; i < 3; i += 1) await hit(appDb, 'test_b', HASH, 3)
      expect(await hit(appDb, 'test_b', HASH, 3)).toBeGreaterThan(0)
      expect(await hit(appDb, 'test_b', HASH2, 3)).toBe(0)
      expect(await hit(appDb, 'test_c', HASH, 3)).toBe(0)
    })

    it('starts a new window once the old one ended, and sweeps expired buckets', async () => {
      for (let i = 0; i < 4; i += 1) await hit(appDb, 'test_d', HASH, 3)
      await hit(appDb, 'test_e', HASH, 3)
      await sql`UPDATE rate_limit_bucket SET resets_at = now() - interval '1 second'
                WHERE scope IN ('test_d', 'test_e')`.execute(db)
      // The hit on test_d resets its own bucket, and sweeps test_e's.
      expect(await hit(appDb, 'test_d', HASH, 3)).toBe(0)
      const { rows } = await sql<{ scope: string; hits: number }>`
        SELECT scope, hits FROM rate_limit_bucket WHERE scope IN ('test_d', 'test_e')`.execute(db)
      expect(rows).toEqual([{ scope: 'test_d', hits: 1 }])
    })

    it('is the only way in: the API role cannot read or write the table', async () => {
      expect(
        await code('own', (trx) => sql`SELECT count(*) FROM rate_limit_bucket`.execute(trx)),
      ).toBe(DENIED)
      expect(
        await code('own', (trx) =>
          sql`DELETE FROM rate_limit_bucket WHERE scope = 'test_a'`.execute(trx),
        ),
      ).toBe(DENIED)
    })

    it('refuses a malformed scope or key, and a limit out of range', async () => {
      const failure = async (q: Promise<unknown>) =>
        q.then(
          () => 'ok',
          (error: unknown) => String((error as { code?: unknown }).code),
        )
      expect(await failure(hit(appDb, 'Sign-In', HASH))).toBe(CHECK)
      expect(await failure(hit(appDb, 'sign_in_email', 'someone@example.com'))).toBe(CHECK)
      expect(await failure(hit(appDb, 'test_f', HASH, 0))).toBe(BAD_ARG)
      expect(await failure(hit(appDb, 'test_f', HASH, 3, 0))).toBe(BAD_ARG)
      expect(await failure(hit(appDb, 'test_f', HASH, 3, 86_401))).toBe(BAD_ARG)
    })
  })

  describe('webhook row-level security (D109, docs/ROLES.md)', () => {
    beforeAll(resetWebhooks)

    it('lets hub admins create webhooks as themselves, and nobody else', async () => {
      expect(await code('ha', (trx) => insertWebhook(trx, 'wh-ha'))).toBe('ok')
      expect(await code('own', (trx) => insertWebhook(trx, 'wh-own'))).toBe('ok')
      for (const p of ['ed', 'vw', 'capped', 'ag', 'adm', 'out']) {
        expect(await code(p, (trx) => insertWebhook(trx, `wh-${p}`)), p).toBe(DENIED)
      }
      // Not as someone else, and not on a hub where the caller is not hub admin.
      expect(await code('ha', (trx) => insertWebhook(trx, 'wh-x', { createdBy: 'own' }))).toBe(
        DENIED,
      )
      expect(await code('ha', (trx) => insertWebhook(trx, 'wh-y', { deliversAs: 'own' }))).toBe(
        DENIED,
      )
      expect(await code('ha', (trx) => insertWebhook(trx, 'wh-z', { hub: 'h2' }))).toBe(DENIED)
    })

    it('shows a hub’s webhooks to its hub admins only, never across workspaces', async () => {
      const ids = (p: string, ws = 'w1') =>
        as(
          p,
          (trx) =>
            sql<{ id: string }>`SELECT id FROM webhook ORDER BY id`
              .execute(trx)
              .then((r) => r.rows.map((row) => row.id)),
          ws,
        )
      expect(await ids('ha')).toEqual(['wh-ha', 'wh-own'])
      for (const p of ['ed', 'vw', 'capped', 'ag', 'adm', 'out'])
        expect(await ids(p), p).toEqual([])
      expect(await ids('ha', 'w2')).toEqual([])
    })

    it('never lets the API role read a secret', async () => {
      expect(await code('ha', (trx) => sql`SELECT secret FROM webhook`.execute(trx))).toBe(DENIED)
      expect(await code('ha', (trx) => sql`SELECT previous_secret FROM webhook`.execute(trx))).toBe(
        DENIED,
      )
      expect(await code('ha', (trx) => sql`SELECT * FROM webhook`.execute(trx))).toBe(DENIED)
    })

    it('lets a hub admin rotate a secret without reading it, at the next version', async () => {
      expect(
        await code('ha', (trx) =>
          one(
            sql`UPDATE webhook SET previous_secret = ${OLD_SECRET},
                  previous_secret_until = now() + interval '24 hours', secret = ${SECRET},
                  version = version + 1, updated_at = now()
                WHERE id = 'wh-own' AND version = 1`.execute(trx),
          ),
        ),
      ).toBe('ok')
      expect((await webhookRow('wh-own'))?.version).toBe(2)
    })

    it('makes every visible change take the next version, and only those', async () => {
      const update = (set: ReturnType<typeof sql>) =>
        code('ha', (trx) => one(sql`UPDATE webhook SET ${set} WHERE id = 'wh-ha'`.execute(trx)))
      expect(await update(sql`url = 'https://example.com/other'`)).toBe(DENIED)
      expect(await update(sql`url = 'https://example.com/other', version = version + 2`)).toBe(
        DENIED,
      )
      expect(await update(sql`url = 'https://example.com/other', version = version + 1`)).toBe('ok')
      // The loop's bookkeeping moves no version, and can't move it either.
      expect(await update(sql`cursor_seq = cursor_seq + 5`)).toBe('ok')
      expect(await update(sql`delivering_until = now()`)).toBe('ok')
      expect(await update(sql`version = version + 1`)).toBe(DENIED)
      expect((await webhookRow('wh-ha'))?.version).toBe(2)
    })

    it('keeps the hub, creator and cursor order, and delivers only as the resuming admin', async () => {
      const update = (p: string, set: ReturnType<typeof sql>) =>
        code(p, (trx) => one(sql`UPDATE webhook SET ${set} WHERE id = 'wh-ha'`.execute(trx)))
      expect(await update('ha', sql`cursor_seq = 0`)).toBe(DENIED)
      expect(await update('ha', sql`created_by = 'own', version = version + 1`)).toBe(DENIED)
      expect(await update('ha', sql`delivers_as = 'own', version = version + 1`)).toBe(DENIED)
      expect(
        await update(
          'own',
          sql`status = 'active', delivers_as = 'own', version = version + 1, updated_at = now()`,
        ),
      ).toBe('ok')
      expect((await webhookRow('wh-ha'))?.delivers_as).toBe('own')
      // Below hub admin, a webhook is not even there to update.
      for (const p of ['ed', 'vw', 'capped', 'ag']) {
        expect(await update(p, sql`url = 'https://x.example', version = version + 1`), p).toBe(
          'none',
        )
      }
    })

    it('holds the table to https, known events and a consistent pause', async () => {
      expect(
        await code('ha', (trx) => insertWebhook(trx, 'wh-http', { url: 'http://example.com' })),
      ).toBe(CHECK)
      // Case-sensitive on purpose: the API stores webhookUrlSchema's normalised URL, so an
      // upper-case scheme never reaches the table (m7-contracts.test.ts).
      expect(
        await code('ha', (trx) => insertWebhook(trx, 'wh-upper', { url: 'HTTPS://example.com/' })),
      ).toBe(CHECK)
      expect(
        await code('ha', (trx) => insertWebhook(trx, 'wh-ev', { events: ['item.moved'] })),
      ).toBe(CHECK)
      expect(await code('ha', (trx) => insertWebhook(trx, 'wh-ev0', { events: [] }))).toBe(CHECK)
      const pause = (set: ReturnType<typeof sql>) =>
        code('ha', (trx) =>
          one(
            sql`UPDATE webhook SET ${set}, version = version + 1 WHERE id = 'wh-own'`.execute(trx),
          ),
        )
      expect(await pause(sql`status = 'paused'`)).toBe(CHECK)
      expect(await pause(sql`status = 'paused', paused_reason = 'bored', paused_at = now()`)).toBe(
        CHECK,
      )
      expect(await pause(sql`status = 'paused', paused_reason = 'manual', paused_at = now()`)).toBe(
        'ok',
      )
      expect(await pause(sql`status = 'active', paused_reason = NULL, paused_at = NULL`)).toBe('ok')
    })

    it('lets only hub admins delete a webhook, and takes its deliveries with it', async () => {
      await insertDelivery(db, 'wh-own', 100, 'w1')
      expect(
        await code('ed', (trx) => one(sql`DELETE FROM webhook WHERE id = 'wh-own'`.execute(trx))),
      ).toBe('none')
      expect(
        await code('ha', (trx) => one(sql`DELETE FROM webhook WHERE id = 'wh-own'`.execute(trx))),
      ).toBe('ok')
      const { rows } = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM webhook_delivery WHERE webhook_id = 'wh-own'`.execute(db)
      expect(rows[0]?.n).toBe(0)
    })
  })

  describe('webhook_delivery (D109)', () => {
    beforeAll(async () => {
      await resetWebhooks()
      await insertWebhook(db, 'wh1', { createdBy: 'ha', deliversAs: 'ha' }, 'w1')
    })

    it('lets hub admins enqueue, read and record attempts; nobody else sees them', async () => {
      expect(await code('ha', (trx) => insertDelivery(trx, 'wh1', 101))).toBe('ok')
      for (const p of ['ed', 'vw', 'capped', 'ag', 'out']) {
        expect(await code(p, (trx) => insertDelivery(trx, 'wh1', 102)), p).toBe(DENIED)
        expect(
          await as(p, (trx) =>
            sql<{ n: number }>`SELECT count(*)::int AS n FROM webhook_delivery`
              .execute(trx)
              .then((r) => r.rows[0]?.n),
          ),
          p,
        ).toBe(0)
      }
      expect(
        await code('ha', (trx) =>
          one(
            sql`UPDATE webhook_delivery SET attempts = 1, last_attempt_at = now(),
                  next_attempt_at = now() + interval '1 minute', response_status = 500,
                  error = 'Internal Server Error'
                WHERE webhook_id = 'wh1' AND seq = 101`.execute(trx),
          ),
        ),
      ).toBe('ok')
    })

    it('enqueues fresh rows only, keeps the body, and keeps a delivered row delivered', async () => {
      expect(
        await code('ha', (trx) =>
          sql`INSERT INTO webhook_delivery (workspace_id, hub_id, webhook_id, seq, event, body,
                                            attempts, last_attempt_at)
              VALUES ('w1', 'h1', 'wh1', 103, 'item.created', '{}', 1, now())`.execute(trx),
        ),
      ).toBe(DENIED)
      const update = (set: ReturnType<typeof sql>) =>
        code('ha', (trx) =>
          one(
            sql`UPDATE webhook_delivery SET ${set} WHERE webhook_id = 'wh1' AND seq = 101`.execute(
              trx,
            ),
          ),
        )
      expect(await update(sql`body = '{"seq": 1}'`)).toBe(DENIED)
      expect(await update(sql`attempts = 0, last_attempt_at = NULL`)).toBe(DENIED)
      // A delivered row has no next attempt.
      expect(await update(sql`attempts = 2, last_attempt_at = now(), delivered_at = now()`)).toBe(
        CHECK,
      )
      expect(
        await update(
          sql`attempts = 2, last_attempt_at = now(), delivered_at = now(), next_attempt_at = NULL`,
        ),
      ).toBe('ok')
      expect(await update(sql`error = 'again'`)).toBe(DENIED)
      // Expiring delivered rows as the loop goes.
      expect(
        await code('ha', (trx) =>
          one(
            sql`DELETE FROM webhook_delivery WHERE webhook_id = 'wh1' AND seq = 101`.execute(trx),
          ),
        ),
      ).toBe('ok')
    })

    it('holds a delivery to its webhook’s hub', async () => {
      expect(
        await ownerCode(
          sql`INSERT INTO webhook_delivery (workspace_id, hub_id, webhook_id, seq, event, body)
              VALUES ('w1', 'h2', 'wh1', 104, 'item.created', '{}')`,
        ),
      ).toBe('23503')
    })
  })

  describe('webhook_lease (D109)', () => {
    beforeAll(resetWebhooks)

    it('leases active webhooks with work, once, with their secrets', async () => {
      // w1 is at seq 99. wa is behind it; wb is caught up; wc is paused; wd is caught up with a
      // pending delivery due now; we is caught up and its pending delivery waits for a retry.
      // w2's wa is behind w2's seq 499.
      await insertWebhook(db, 'wa', { createdBy: 'ha', deliversAs: 'ha', cursor: 50 }, 'w1')
      await insertWebhook(db, 'wb', { createdBy: 'ha', deliversAs: 'ha', cursor: 99 }, 'w1')
      await insertWebhook(db, 'wc', { createdBy: 'ha', deliversAs: 'ha', cursor: 50 }, 'w1')
      await sql`UPDATE webhook SET status = 'paused', paused_reason = 'manual', paused_at = now()
                WHERE workspace_id = 'w1' AND id = 'wc'`.execute(db)
      await insertWebhook(db, 'wd', { createdBy: 'ha', deliversAs: 'ha', cursor: 99 }, 'w1')
      await insertDelivery(db, 'wd', 90, 'w1')
      await insertWebhook(db, 'we', { createdBy: 'ha', deliversAs: 'ha', cursor: 99 }, 'w1')
      await insertDelivery(db, 'we', 91, 'w1')
      await sql`UPDATE webhook_delivery SET attempts = 1, last_attempt_at = now(),
                  next_attempt_at = now() + interval '1 hour'
                WHERE workspace_id = 'w1' AND webhook_id = 'we'`.execute(db)
      await insertWebhook(db, 'wa', { createdBy: 'ha', deliversAs: 'ha', cursor: 10 }, 'w2')

      const { rows } = await sql<Leased>`SELECT * FROM webhook_lease(30, 100)`.execute(appDb)
      expect(rows.map((r) => `${r.workspace_id}/${r.id}`).sort()).toEqual([
        'w1/wa',
        'w1/wd',
        'w2/wa',
      ])
      const wa = rows.find((r) => r.workspace_id === 'w1' && r.id === 'wa')
      expect(wa?.secret).toEqual(SECRET)
      expect(wa?.previous_secret).toBeNull()
      expect(wa?.delivers_as).toBe('ha')
      expect(wa?.cursor_seq).toBe(50)
      // Leased: nobody gets them again until the lease ends.
      expect(await lease(appDb)).toEqual([])
      expect((await webhookRow('wa'))?.version).toBe(1)
      await sql`UPDATE webhook SET delivering_until = now() - interval '1 second'
                WHERE workspace_id = 'w1' AND id = 'wa'`.execute(db)
      expect(await lease(appDb)).toEqual(['w1/wa'])
    })

    it('hands out the previous secret only while it still signs', async () => {
      await resetWebhooks()
      await insertWebhook(db, 'wa', { createdBy: 'ha', deliversAs: 'ha', cursor: 50 }, 'w1')
      await sql`UPDATE webhook SET previous_secret = ${OLD_SECRET},
                  previous_secret_until = now() + interval '1 hour'
                WHERE id = 'wa'`.execute(db)
      const first = await sql<Leased>`SELECT * FROM webhook_lease(30, 100)`.execute(appDb)
      expect(first.rows[0]?.previous_secret).toEqual(OLD_SECRET)
      await sql`UPDATE webhook SET delivering_until = NULL,
                  previous_secret_until = now() - interval '1 second' WHERE id = 'wa'`.execute(db)
      const second = await sql<Leased>`SELECT * FROM webhook_lease(30, 100)`.execute(appDb)
      expect(second.rows[0]?.previous_secret).toBeNull()
    })

    it('pauses a webhook whose deliversAs is no longer a hub admin, instead of leasing it', async () => {
      await resetWebhooks()
      await insertWebhook(db, 'wa', { createdBy: 'ha', deliversAs: 'ha', cursor: 50 }, 'w1')
      await insertWebhook(db, 'wb', { createdBy: 'own', deliversAs: 'own', cursor: 50 }, 'w1')
      await sql`UPDATE hub_grant SET hub_role = 'editor'
                WHERE workspace_id = 'w1' AND hub_id = 'h1' AND principal_id = 'ha'`.execute(db)
      try {
        expect(await lease(appDb)).toEqual(['w1/wb'])
        expect(await webhookRow('wa')).toMatchObject({
          status: 'paused',
          paused_reason: 'access_lost',
          version: 2,
          delivering_until: null,
        })
      } finally {
        await sql`UPDATE hub_grant SET hub_role = 'hub_admin'
                  WHERE workspace_id = 'w1' AND hub_id = 'h1' AND principal_id = 'ha'`.execute(db)
      }
    })

    // has_access repeats rls_hubs(4) for delivers_as: each way rls_hubs() ranks a hub admin grant
    // below hub admin pauses the webhook too. (An agent never holds a hub admin grant:
    // hub_grant_agent_role_check, 0003.)
    const lostAccess: [string, string, ReturnType<typeof sql>, ReturnType<typeof sql>][] = [
      [
        'a removed member',
        'ha',
        sql`UPDATE principal SET removed_at = now() WHERE workspace_id = 'w1' AND id = 'ha'`,
        sql`UPDATE principal SET removed_at = NULL WHERE workspace_id = 'w1' AND id = 'ha'`,
      ],
      [
        'a workspace viewer',
        'ha',
        sql`UPDATE principal SET workspace_role = 'viewer' WHERE workspace_id = 'w1' AND id = 'ha'`,
        sql`UPDATE principal SET workspace_role = 'member' WHERE workspace_id = 'w1' AND id = 'ha'`,
      ],
      [
        'finance',
        'ha',
        sql`UPDATE principal SET workspace_role = 'finance' WHERE workspace_id = 'w1' AND id = 'ha'`,
        sql`UPDATE principal SET workspace_role = 'member' WHERE workspace_id = 'w1' AND id = 'ha'`,
      ],
    ]
    for (const [name, principal, demote, restore] of lostAccess) {
      it(`pauses a webhook delivered as ${name}, as rls_hubs(4) would leave it out`, async () => {
        await resetWebhooks()
        await insertWebhook(
          db,
          'wa',
          { createdBy: principal, deliversAs: principal, cursor: 50 },
          'w1',
        )
        await insertWebhook(db, 'wb', { createdBy: 'own', deliversAs: 'own', cursor: 50 }, 'w1')
        await demote.execute(db)
        try {
          expect(await lease(appDb)).toEqual(['w1/wb'])
          expect(await webhookRow('wa')).toMatchObject({
            status: 'paused',
            paused_reason: 'access_lost',
            delivering_until: null,
          })
        } finally {
          await restore.execute(db)
        }
      })
    }

    it('never gives two instances the same webhook', async () => {
      await resetWebhooks()
      await insertWebhook(db, 'wa', { createdBy: 'ha', deliversAs: 'ha', cursor: 50 }, 'w1')
      await insertWebhook(db, 'wb', { createdBy: 'ha', deliversAs: 'ha', cursor: 50 }, 'w1')
      let release: () => void = () => undefined
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      let first: string[] = []
      let firstDone: Promise<void> = Promise.resolve()
      await new Promise<void>((resolve) => {
        firstDone = appDb.transaction().execute(async (trx) => {
          first = await lease(trx, 1)
          resolve()
          await held
        })
      })
      // The first lease is not committed yet: its row is locked, so it is skipped, not waited on.
      const second = await lease(appDb, 100)
      release()
      await firstDone
      expect(first).toHaveLength(1)
      expect(second).toHaveLength(1)
      expect(new Set([...first, ...second])).toEqual(new Set(['w1/wa', 'w1/wb']))
    })

    it('refuses a lease out of range', async () => {
      const failure = (seconds: number, limit: number) =>
        lease(appDb, limit, seconds).then(
          () => 'ok',
          (error: unknown) => String((error as { code?: unknown }).code),
        )
      expect(await failure(0, 10)).toBe(BAD_ARG)
      expect(await failure(301, 10)).toBe(BAD_ARG)
      expect(await failure(30, 0)).toBe(BAD_ARG)
      expect(await failure(30, 101)).toBe(BAD_ARG)
    })
  })
})
