import { sql, type Kysely } from 'kysely'
import { Migrator } from 'kysely/migration'
import { describe, expect, it } from 'vitest'
import { createDb, migrateToLatest, type Database } from './database.ts'
import { migrations } from './migrations/index.ts'
import { createTestDatabase } from './test-database.ts'

// Migration 0025 (BLD-73, D107): rate_limit_hit() counts before it sweeps. The behaviour under
// concurrency is tested with the limiter in auth/rate-limit.test.ts; here, up and down.

const HASH = 'a'.repeat(64)
const HASH2 = 'b'.repeat(64)

const hit = (db: Kysely<Database>, scope: string, key: string) =>
  sql<{ wait: number }>`SELECT rate_limit_hit(${scope}, ${key}, 3, 900) AS wait`
    .execute(db)
    .then((r) => r.rows[0]?.wait)

describe('0025_rate_limit_sweep_after up, down and up again', () => {
  it('replaces the function keeping its grants, and down restores 0022 exactly', async () => {
    const test = await createTestDatabase()
    const owner = createDb(test.url)
    const appDb = createDb(test.appUrl)
    try {
      const migrator = new Migrator({
        db: owner,
        provider: { getMigrations: () => Promise.resolve(migrations) },
      })
      const fn = async () =>
        (
          await sql<{
            def: string
            acl: string | null
            app: boolean
            public_acl: boolean
            definer: boolean
          }>`
            SELECT pg_get_functiondef(p.oid) AS def, p.proacl::text AS acl, p.prosecdef AS definer,
                   has_function_privilege('sixteenbit_app', p.oid, 'EXECUTE') AS app,
                   EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public_acl
            FROM pg_proc p WHERE p.proname = 'rate_limit_hit'`.execute(owner)
        ).rows
      const body = (def: string | undefined) => def?.slice(def.indexOf('AS $function$')) ?? ''

      expect((await migrator.migrateTo('0023_revision_steps')).error).toBeUndefined()
      const [before] = await fn()
      // An ACL reset to NULL would mean PUBLIC's default EXECUTE, which aclexplode() can't show.
      expect(before?.acl).toEqual(expect.any(String))
      expect(await hit(appDb, 'test_up', HASH)).toBe(0)
      expect(body(before?.def).indexOf('DELETE')).toBeLessThan(body(before?.def).indexOf('INSERT'))

      expect(await migrateToLatest(owner)).toEqual([
        '0024_webhook_rotate',
        '0025_rate_limit_sweep_after',
      ])
      const after = await fn()
      expect(after).toHaveLength(1)
      expect(after[0]).toMatchObject({ definer: true, app: true, public_acl: false })
      expect(after[0]?.acl).toBe(before?.acl)
      expect(body(after[0]?.def).indexOf('INSERT')).toBeLessThan(
        body(after[0]?.def).indexOf('DELETE'),
      )
      // Buckets counted before carry on.
      expect(await hit(appDb, 'test_up', HASH)).toBe(0)
      expect(await hit(appDb, 'test_up', HASH)).toBe(0)
      expect(await hit(appDb, 'test_up', HASH)).toBeGreaterThan(0)
      expect(await hit(appDb, 'test_up', HASH2)).toBe(0)

      expect((await migrator.migrateTo('0023_revision_steps')).error).toBeUndefined()
      expect(body((await fn())[0]?.def)).toEqual(body(before?.def))
      expect((await fn())[0]).toMatchObject({
        definer: true,
        app: true,
        public_acl: false,
        acl: before?.acl,
      })
      expect(await hit(appDb, 'test_up', HASH)).toBeGreaterThan(0)

      expect(await migrateToLatest(owner)).toEqual([
        '0024_webhook_rotate',
        '0025_rate_limit_sweep_after',
      ])
      expect((await fn())[0]).toMatchObject({ def: after[0]?.def, acl: before?.acl })
    } finally {
      await appDb.destroy()
      await owner.destroy()
      await test.drop()
    }
  })
})
