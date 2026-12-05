import { sql, type Kysely } from 'kysely'
import { Migrator } from 'kysely/migration'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, migrateToLatest, type Database } from './database.ts'
import { migrations } from './migrations/index.ts'
import { createTestDatabase } from './test-database.ts'

// Migration 0024 (M7-04, D109): the `webhook_rotate` trigger moves the replaced secret to
// `previous_secret`, so the API rotates without being able to read either column.

const SECRET = Buffer.alloc(77, 1)
const NEW = Buffer.alloc(77, 3)
const NEWER = Buffer.alloc(77, 4)

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>

beforeAll(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await sql`
    INSERT INTO workspace (id, name) VALUES ('w1', 'One');
    INSERT INTO principal (workspace_id, id, kind, name, workspace_role)
      VALUES ('w1', 'ha', 'user', 'Hub admin', 'member');
    INSERT INTO folder (workspace_id, id, hub_id, parent_id, name, color, id_prefix)
      VALUES ('w1', 'h1', 'h1', NULL, 'Hub', 'blue', 'A');
    INSERT INTO hub_grant (workspace_id, hub_id, principal_id, hub_role)
      VALUES ('w1', 'h1', 'ha', 'hub_admin');
  `.execute(db)
  await sql`INSERT INTO webhook (workspace_id, id, hub_id, url, events, secret, delivers_as,
                                 cursor_seq, created_by)
            VALUES ('w1', 'wh', 'h1', 'https://example.com/', '{item.created}', ${SECRET},
                    'ha', 0, 'ha')`.execute(db)
})

afterAll(async () => {
  await appDb.destroy()
  await db.destroy()
  await drop()
})

const asHubAdmin = (statement: ReturnType<typeof sql>) =>
  appDb.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.workspace_id', 'w1', true),
                     set_config('app.principal_id', 'ha', true)`.execute(trx)
    return statement.execute(trx)
  })

const secrets = async () =>
  (
    await sql<{ secret: Buffer; previous_secret: Buffer | null; version: number }>`
      SELECT secret, previous_secret, version FROM webhook WHERE id = 'wh'`.execute(db)
  ).rows[0]

describe('0024_webhook_rotate', () => {
  it('moves the replaced secret to previous_secret, whatever the statement set there', async () => {
    await asHubAdmin(sql`UPDATE webhook SET secret = ${NEW},
                           previous_secret_until = now() + interval '24 hours',
                           version = version + 1 WHERE id = 'wh'`)
    expect(await secrets()).toEqual({ secret: NEW, previous_secret: SECRET, version: 2 })

    await asHubAdmin(sql`UPDATE webhook SET secret = ${NEWER}, previous_secret = ${NEWER},
                           previous_secret_until = now() + interval '24 hours',
                           version = version + 1 WHERE id = 'wh'`)
    expect(await secrets()).toEqual({ secret: NEWER, previous_secret: NEW, version: 3 })
  })

  it('leaves previous_secret alone when the secret does not change', async () => {
    await asHubAdmin(sql`UPDATE webhook SET status = 'paused', paused_reason = 'manual',
                           paused_at = now(), version = version + 1 WHERE id = 'wh'`)
    expect(await secrets()).toMatchObject({ secret: NEWER, previous_secret: NEW })
  })

  it('still needs previous_secret_until and the next version', async () => {
    const code = (statement: ReturnType<typeof sql>) =>
      asHubAdmin(statement).then(
        () => 'ok',
        (error: unknown) => String((error as { code?: unknown }).code),
      )
    await sql`UPDATE webhook SET previous_secret = NULL, previous_secret_until = NULL`.execute(db)
    expect(
      await code(sql`UPDATE webhook SET secret = ${NEW}, version = version + 1 WHERE id = 'wh'`),
    ).toBe('23514')
    expect(
      await code(sql`UPDATE webhook SET secret = ${NEW},
                       previous_secret_until = now() + interval '1 hour' WHERE id = 'wh'`),
    ).toBe('42501')
  })

  it('goes down and up again', async () => {
    const migrator = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(migrations) },
    })
    const triggers = async () =>
      (
        await sql<{ name: string }>`SELECT tgname AS name FROM pg_trigger
                                    WHERE tgname = 'webhook_rotate'`.execute(db)
      ).rows.length
    // The migration just before this one, whatever lands in between (#400 holds 0023).
    const names = Object.keys(migrations).sort()
    const before = names[names.indexOf('0024_webhook_rotate') - 1] ?? ''
    expect((await migrator.migrateTo(before)).error).toBeUndefined()
    expect(await triggers()).toBe(0)
    expect(await migrateToLatest(db)).toEqual([
      '0024_webhook_rotate',
      '0025_rate_limit_sweep_after',
    ])
    expect(await triggers()).toBe(1)
  })
})
