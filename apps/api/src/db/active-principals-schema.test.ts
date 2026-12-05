import { sql, type Kysely, type Transaction } from 'kysely'
import { Migrator } from 'kysely/migration'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, migrateToLatest, type Database } from './database.ts'
import { migrations } from './migrations/index.ts'
import { createTestDatabase } from './test-database.ts'

// Migration 0021 (BLD-55, D97): `active_principals(ids)`, which of the IDs are active principals
// of the caller's workspace, for a caller who may comment somewhere. Run as the API's role with
// the caller set the way the API sets it.

/**
 * w1: hub h1. own is its hub admin, cm a commenter, vw a viewer, ag an agent commenter, agv an
 * agent viewer; adm a workspace admin with no grant; gone a removed member. w2 has own2 and
 * reuses the ID cm, so an answer that reached the other workspace would show.
 */
const FIXTURES = sql`
  INSERT INTO workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two');
  INSERT INTO principal (workspace_id, id, kind, name, workspace_role) VALUES
    ('w1', 'own', 'user', 'Owner', 'owner'),
    ('w1', 'adm', 'user', 'Admin', 'admin'),
    ('w1', 'cm', 'user', 'Commenter', 'member'),
    ('w1', 'vw', 'user', 'Viewer', 'member'),
    ('w1', 'ag', 'agent', 'qa-agent', 'member'),
    ('w1', 'agv', 'agent', 'reader-agent', 'member'),
    ('w2', 'own2', 'user', 'Owner 2', 'owner'),
    ('w2', 'cm', 'user', 'Commenter 2', 'member');
  INSERT INTO principal (workspace_id, id, kind, name, workspace_role, removed_at)
    VALUES ('w1', 'gone', 'user', 'Gone', 'member', now());
  INSERT INTO folder (workspace_id, id, hub_id, parent_id, name, color, id_prefix) VALUES
    ('w1', 'h1', 'h1', NULL, 'Hub 1', 'blue', 'A'),
    ('w2', 'h1', 'h1', NULL, 'Other', 'green', 'C');
  INSERT INTO hub_grant (workspace_id, hub_id, principal_id, hub_role) VALUES
    ('w1', 'h1', 'own', 'hub_admin'), ('w1', 'h1', 'cm', 'commenter'),
    ('w1', 'h1', 'vw', 'viewer'), ('w2', 'h1', 'own2', 'hub_admin');
  INSERT INTO hub_grant (workspace_id, hub_id, principal_id, principal_kind, hub_role) VALUES
    ('w1', 'h1', 'ag', 'agent', 'commenter'), ('w1', 'h1', 'agv', 'agent', 'viewer');
`

const ALL = ['own', 'adm', 'cm', 'vw', 'ag', 'agv', 'gone', 'own2', 'nobody']

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>

async function as<T>(
  principalId: string,
  fn: (trx: Transaction<Database>) => Promise<T>,
  ws = 'w1',
): Promise<T> {
  return appDb.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.workspace_id', ${ws}, true),
                     set_config('app.principal_id', ${principalId}, true)`.execute(trx)
    return fn(trx)
  })
}

const active = (p: string, ids: string[], ws = 'w1') =>
  as(
    p,
    (trx) =>
      sql<{ id: string }>`SELECT active_principals AS id FROM active_principals(${ids}::text[])`
        .execute(trx)
        .then((r) => r.rows.map((row) => row.id)),
    ws,
  )

describe('0021_active_principals up, down and up again', () => {
  it('adds and drops the function alone', async () => {
    const test = await createTestDatabase()
    const owner = createDb(test.url)
    try {
      const migrator = new Migrator({
        db: owner,
        provider: { getMigrations: () => Promise.resolve(migrations) },
      })
      const exists = async () =>
        (
          await sql<{ n: number }>`
            SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'active_principals'`.execute(
            owner,
          )
        ).rows[0]?.n
      expect((await migrator.migrateTo('0020_comments')).error).toBeUndefined()
      await FIXTURES.execute(owner)
      expect(await exists()).toBe(0)
      expect(await migrateToLatest(owner)).toEqual([
        '0021_active_principals',
        '0022_rate_limits_webhooks',
        '0023_revision_steps',
        '0024_webhook_rotate',
        '0025_rate_limit_sweep_after',
      ])
      expect(await exists()).toBe(1)
      expect((await migrator.migrateTo('0020_comments')).error).toBeUndefined()
      expect(await exists()).toBe(0)
      expect(await migrateToLatest(owner)).toEqual([
        '0021_active_principals',
        '0022_rate_limits_webhooks',
        '0023_revision_steps',
        '0024_webhook_rotate',
        '0025_rate_limit_sweep_after',
      ])
    } finally {
      await owner.destroy()
      await test.drop()
    }
  })
})

describe('0021_active_principals', () => {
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

  it("tells an agent which IDs are active, leaving out removed, unknown and other workspaces'", async () => {
    // The agent can't read removed_at itself.
    expect(await as('ag', (trx) => trx.selectFrom('principal').select('id').execute())).toEqual([
      { id: 'ag' },
    ])
    const expected = ['adm', 'ag', 'agv', 'cm', 'own', 'vw']
    expect(await active('ag', ALL)).toEqual(expected)
    expect(await active('cm', ALL)).toEqual(expected)
    expect(await active('own', ALL)).toEqual(expected)
    expect(await active('own2', ALL, 'w2')).toEqual(['cm', 'own2'])
  })

  it('answers nothing to a caller who may not comment, or is not a member', async () => {
    for (const p of ['vw', 'agv', 'adm', 'gone', 'nobody']) {
      expect(await active(p, ALL), p).toEqual([])
    }
    // A principal of w1 asking in w2 is no member there.
    expect(await active('ag', ALL, 'w2')).toEqual([])
  })

  it('takes at most 1,000 IDs, and nothing for none', async () => {
    expect(await active('cm', [])).toEqual([])
    const many = Array.from({ length: 1001 }, (_, i) => `p${String(i)}`)
    const code = await as('cm', (trx) =>
      sql`SELECT * FROM active_principals(${many}::text[])`.execute(trx),
    ).then(
      () => 'ok',
      (e: unknown) => (e as { code?: string }).code,
    )
    expect(code).toBe('22023')
  })

  it('is not callable by PUBLIC', async () => {
    const { rows } = await sql<{ granted: boolean }>`
      SELECT has_function_privilege('public', 'active_principals(text[])', 'EXECUTE') AS granted
    `.execute(db)
    expect(rows[0]?.granted).toBe(false)
  })
})
