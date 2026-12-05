import { sql, type Kysely, type Transaction } from 'kysely'
import { Migrator } from 'kysely/migration'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, migrateToLatest, type Database } from './database.ts'
import { migrations } from './migrations/index.ts'
import { createTestDatabase } from './test-database.ts'

// Migration 0023 (#134): workspace_guard lets a hub admin take up to 10,000 revision numbers in
// one UPDATE; everyone else still takes one at a time, commenters and up only (D95). Run as the
// API's role with the caller set the way the API sets it.

const DENIED = '42501'

/**
 * w1: hub h1, where ha is hub admin, ed editor, cm commenter, vw viewer; hub h2, where ha2 is
 * hub admin; adm a workspace admin with no grant. w2 has its own hub admin, own2.
 */
const FIXTURES = sql`
  INSERT INTO workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two');
  INSERT INTO principal (workspace_id, id, kind, name, workspace_role) VALUES
    ('w1', 'own', 'user', 'Owner', 'owner'),
    ('w1', 'adm', 'user', 'Admin', 'admin'),
    ('w1', 'ha', 'user', 'Hub admin', 'member'),
    ('w1', 'ha2', 'user', 'Hub admin 2', 'member'),
    ('w1', 'ed', 'user', 'Editor', 'member'),
    ('w1', 'cm', 'user', 'Commenter', 'member'),
    ('w1', 'vw', 'user', 'Viewer', 'member'),
    ('w2', 'own2', 'user', 'Owner 2', 'owner');
  INSERT INTO folder (workspace_id, id, hub_id, parent_id, name, color, id_prefix) VALUES
    ('w1', 'h1', 'h1', NULL, 'Hub 1', 'blue', 'A'),
    ('w1', 'h2', 'h2', NULL, 'Hub 2', 'red', 'B'),
    ('w2', 'h1', 'h1', NULL, 'Other', 'green', 'C');
  INSERT INTO hub_grant (workspace_id, hub_id, principal_id, hub_role) VALUES
    ('w1', 'h1', 'own', 'hub_admin'), ('w1', 'h1', 'ha', 'hub_admin'),
    ('w1', 'h1', 'ed', 'editor'), ('w1', 'h1', 'cm', 'commenter'),
    ('w1', 'h1', 'vw', 'viewer'), ('w1', 'h2', 'ha2', 'hub_admin'),
    ('w2', 'h1', 'own2', 'hub_admin');
`

type Trx = Transaction<Database>

/** Moves the caller's workspace counter by `steps` in one UPDATE: 'ok', or the SQLSTATE. */
async function step(appDb: Kysely<Database>, principalId: string, steps: number, ws = 'w1') {
  try {
    await appDb.transaction().execute(async (trx: Trx) => {
      await sql`SELECT set_config('app.workspace_id', ${ws}, true),
                       set_config('app.principal_id', ${principalId}, true)`.execute(trx)
      const res = await sql`UPDATE workspace SET next_revision_seq = next_revision_seq + ${steps}
                            WHERE id = rls_workspace()`.execute(trx)
      if (Number(res.numAffectedRows ?? 0) !== 1) throw Object.assign(new Error(), { code: 'none' })
    })
    return 'ok'
  } catch (error) {
    return String((error as { code?: unknown }).code)
  }
}

describe('0023_revision_steps up, down and up again', () => {
  it('relaxes the guard for hub admins, and down restores 0020 exactly', async () => {
    const test = await createTestDatabase()
    const owner = createDb(test.url)
    const appDb = createDb(test.appUrl)
    try {
      const migrator = new Migrator({
        db: owner,
        provider: { getMigrations: () => Promise.resolve(migrations) },
      })
      const guard = async () =>
        (
          await sql<{ def: string }>`
            SELECT pg_get_functiondef('workspace_guard'::regproc) AS def`.execute(owner)
        ).rows[0]?.def
      expect((await migrator.migrateTo('0022_rate_limits_webhooks')).error).toBeUndefined()
      await FIXTURES.execute(owner)
      const before = await guard()
      expect(await step(appDb, 'ha', 2)).toBe(DENIED)

      expect(await migrateToLatest(owner)).toEqual([
        '0023_revision_steps',
        '0024_webhook_rotate',
        '0025_rate_limit_sweep_after',
      ])
      expect(await guard()).not.toEqual(before)
      expect(await step(appDb, 'ha', 2)).toBe('ok')

      expect((await migrator.migrateTo('0022_rate_limits_webhooks')).error).toBeUndefined()
      expect(await guard()).toEqual(before)
      expect(await step(appDb, 'ha', 2)).toBe(DENIED)
      expect(await step(appDb, 'ha', 1)).toBe('ok')

      expect(await migrateToLatest(owner)).toEqual([
        '0023_revision_steps',
        '0024_webhook_rotate',
        '0025_rate_limit_sweep_after',
      ])
      expect(await step(appDb, 'ha', 2)).toBe('ok')
    } finally {
      await appDb.destroy()
      await owner.destroy()
      await test.drop()
    }
  })
})

describe('0023_revision_steps', () => {
  let db: Kysely<Database>
  let appDb: Kysely<Database>
  let drop: () => Promise<void>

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

  const counter = async () =>
    (
      await db
        .selectFrom('workspace')
        .select('next_revision_seq')
        .where('id', '=', 'w1')
        .executeTakeFirstOrThrow()
    ).next_revision_seq

  it('lets a hub admin of any hub take 2 to 10,000 numbers at once', async () => {
    const start = await counter()
    expect(await step(appDb, 'ha', 2)).toBe('ok')
    expect(await step(appDb, 'ha', 10_000)).toBe('ok')
    expect(await step(appDb, 'ha2', 3)).toBe('ok')
    expect(await counter()).toBe(start + 10_005)
  })

  it('refuses a hub admin more than 10,000, nothing, or a step back', async () => {
    const start = await counter()
    expect(await step(appDb, 'ha', 10_001)).toBe(DENIED)
    expect(await step(appDb, 'ha', -1)).toBe(DENIED)
    // No move at all is no take, so the guard lets it through, as before.
    expect(await step(appDb, 'ha', 0)).toBe('ok')
    expect(await counter()).toBe(start)
  })

  it('still moves one step at a time for editors and commenters, and not at all for viewers', async () => {
    const start = await counter()
    for (const p of ['ed', 'cm']) {
      expect(await step(appDb, p, 1), p).toBe('ok')
      expect(await step(appDb, p, 2), p).toBe(DENIED)
    }
    // A viewer and an admin with no grant never reach the row or are refused by the guard.
    for (const p of ['vw', 'adm']) expect(await step(appDb, p, 1), p).not.toBe('ok')
    expect(await step(appDb, 'adm', 2)).not.toBe('ok')
    expect(await counter()).toBe(start + 2)
  })

  it('leaves another workspace alone', async () => {
    const before = await db
      .selectFrom('workspace')
      .select('next_revision_seq')
      .where('id', '=', 'w2')
      .executeTakeFirstOrThrow()
    expect(await step(appDb, 'ha', 5)).toBe('ok')
    const after = await db
      .selectFrom('workspace')
      .select('next_revision_seq')
      .where('id', '=', 'w2')
      .executeTakeFirstOrThrow()
    expect(after).toEqual(before)
  })
})
