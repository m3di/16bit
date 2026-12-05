import { externalLoginSchema } from '@16bit/core'
import { sql, type Kysely } from 'kysely'
import { Migrator } from 'kysely/migration'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDb, migrateToLatest, type Database } from './database.ts'
import { migrations } from './migrations/index.ts'
import { createTestDatabase } from './test-database.ts'

// Migration 0018_external_login (#213, D72) against a real Postgres: the columns and their
// checks, the nullable password, and `redeem_invite` refusing an invite bound to another login.

const HASH = `$argon2id$v=19$m=19456,t=2,p=1$${'A'.repeat(22)}$${'A'.repeat(43)}`

let db: Kysely<Database>
/** The API's role, under row-level security. */
let appDb: Kysely<Database>
let drop: () => Promise<void>

beforeEach(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
})

afterEach(async () => {
  await appDb.destroy()
  await db.destroy()
  await drop()
})

const migrator = () =>
  new Migrator({ db, provider: { getMigrations: () => Promise.resolve(migrations) } })

const account = (id: string, login: string | null, passwordHash: string | null = HASH) =>
  sql`INSERT INTO account (id, email, password_hash, name, external_login)
      VALUES (${id}, ${`${id}@example.com`}, ${passwordHash}, ${id}, ${login})`.execute(db)

/** A pending invite to w1 made by p1, bound to `login` when given. */
const invite = (id: string, login: string | null) =>
  sql`INSERT INTO invite (workspace_id, id, token_hash, workspace_role, created_by, expires_at,
                          external_login)
      VALUES ('w1', ${id}, ${`hash-${id}`}, 'member', 'p1', now() + interval '1 day',
              ${login})`.execute(db)

/** Redeems as the API's role, as the route does. */
const redeem = (inviteId: string, accountId: string) =>
  sql<{ workspace_id: string; principal_id: string }>`
    SELECT * FROM redeem_invite(${`hash-${inviteId}`}, ${accountId})
  `.execute(appDb)

async function seedWorkspace(): Promise<void> {
  await sql`INSERT INTO workspace (id, name) VALUES ('w1', 'W')`.execute(db)
  await sql`INSERT INTO principal (workspace_id, id, kind, name, workspace_role)
            VALUES ('w1', 'p1', 'user', 'Owner', 'owner')`.execute(db)
}

describe('0018_external_login up and down', () => {
  it('applies to a database at 0017 with accounts and invites, and migrates down and up', async () => {
    expect((await migrator().migrateTo('0017_item_index_hub')).error).toBeUndefined()
    await seedWorkspace()
    await sql`INSERT INTO account (id, email, password_hash, name)
              VALUES ('a1', 'a1@example.com', ${HASH}, 'A1')`.execute(db)
    await sql`INSERT INTO invite (workspace_id, id, token_hash, workspace_role, created_by,
                                  expires_at)
              VALUES ('w1', 'i1', 'hash-i1', 'member', 'p1', now() + interval '1 day')`.execute(db)

    expect(await migrateToLatest(db)).toEqual([
      '0018_external_login',
      '0019_hidden_neighbours',
      '0020_comments',
      '0021_active_principals',
      '0022_rate_limits_webhooks',
      '0023_revision_steps',
      '0024_webhook_rotate',
      '0025_rate_limit_sweep_after',
    ])
    const row = await db
      .selectFrom('account')
      .select(['password_hash', 'external_login'])
      .executeTakeFirstOrThrow()
    expect(row).toEqual({ password_hash: HASH, external_login: null })
    await account('a2', 'ada')

    // A login on an account that has a password is dropped with the column; the account stays.
    expect((await migrator().migrateTo('0017_item_index_hub')).error).toBeUndefined()
    const { rows } = await sql<{ table: string }>`
      SELECT table_name AS table FROM information_schema.columns
      WHERE column_name = 'external_login' ORDER BY table_name
    `.execute(db)
    expect(rows).toEqual([])
    const { rows: nullable } = await sql<{ nullable: string }>`
      SELECT is_nullable AS nullable FROM information_schema.columns
      WHERE table_name = 'account' AND column_name = 'password_hash'
    `.execute(db)
    expect(nullable).toEqual([{ nullable: 'NO' }])
    // 0004's redeem_invite is back: it ignores logins, so it still spends the old invite.
    expect((await redeem('i1', 'a2')).rows).toHaveLength(1)

    expect(await migrateToLatest(db)).toEqual([
      '0018_external_login',
      '0019_hidden_neighbours',
      '0020_comments',
      '0021_active_principals',
      '0022_rate_limits_webhooks',
      '0023_revision_steps',
      '0024_webhook_rotate',
      '0025_rate_limit_sweep_after',
    ])
  })

  it('stops going down while an account has no password or a pending invite is bound', async () => {
    await migrateToLatest(db)
    await seedWorkspace()
    await account('a1', 'ada', null)
    await invite('i1', 'bob')
    const failed = await migrator().migrateTo('0017_item_index_hub')
    expect(String(failed.error)).toContain('1 accounts have no password and 1 pending invites')

    // With the password set and the invite ended, it goes down.
    await sql`UPDATE account SET password_hash = ${HASH}`.execute(db)
    const stillBound = await migrator().migrateTo('0017_item_index_hub')
    expect(String(stillBound.error)).toContain('0 accounts have no password and 1 pending')
    await sql`UPDATE invite SET expires_at = created_at`.execute(db)
    expect((await migrator().migrateTo('0017_item_index_hub')).error).toBeUndefined()
  })
})

describe('0018_external_login on the latest schema', () => {
  beforeEach(async () => {
    await migrateToLatest(db)
    await seedWorkspace()
  })

  // Each login is checked by core and by both constraints, which must agree.
  const logins: [string, string, boolean][] = [
    ['a name', 'ada', true],
    ['an email', 'ada@corp.example', true],
    ['a directory name', 'CORP\\ada', true],
    ['inner spaces', 'Ada Lovelace', true],
    ['256 characters', 'l'.repeat(256), true],
    ['256 code points of 2 UTF-16 units each', '😀'.repeat(256), true],
    ['a zero-width space, which is not whitespace', '\u200bada', true],
    ['empty', '', false],
    ['257 characters', 'l'.repeat(257), false],
    ['a leading space', ' ada', false],
    ['a trailing space', 'ada ', false],
    ['a leading no-break space', '\u00a0ada', false],
    ['a trailing byte order mark', 'ada\ufeff', false],
    ['a trailing line separator', 'ada\u2028', false],
    ['a leading ideographic space', '\u3000ada', false],
    ['a tab inside', 'a\tda', false],
    ['a newline inside', 'a\nda', false],
    ['DEL inside', 'a\u007fda', false],
    ['a C1 control inside', 'a\u0085da', false],
  ]

  it.each(logins)('agrees with core on %s', async (_, login, valid) => {
    expect(externalLoginSchema.safeParse(login).success).toBe(valid)
    for (const [insert, constraint] of [
      [() => account('a1', login), 'account_external_login_check'],
      [() => invite('i1', login), 'invite_external_login_check'],
    ] as const) {
      if (valid) await insert()
      else await expect(insert()).rejects.toMatchObject({ code: '23514', constraint })
    }
  })

  it('makes a login unique per installation, compared exactly', async () => {
    await account('a1', 'ada')
    await expect(account('a2', 'ada')).rejects.toMatchObject({
      code: '23505',
      constraint: 'account_external_login_key',
    })
    await account('a3', 'Ada')
    await account('a4', null)
    await account('a5', null)
    // Two invites may name one login.
    await invite('i1', 'ada')
    await invite('i2', 'ada')
  })

  it('allows no password only with a login, and still checks a password that is set', async () => {
    await account('a1', 'ada', null)
    await expect(account('a2', null, null)).rejects.toMatchObject({
      code: '23514',
      constraint: 'account_password_or_login_check',
    })
    await expect(account('a3', 'bob', 'plain')).rejects.toMatchObject({ code: '23514' })
    await expect(
      sql`UPDATE account SET external_login = NULL WHERE id = 'a1'`.execute(db),
    ).rejects.toMatchObject({ constraint: 'account_password_or_login_check' })
  })

  it('gives the API role no UPDATE on either column', async () => {
    const { rows } = await sql<{ table: string; column: string }>`
      SELECT table_name AS table, column_name AS column FROM information_schema.column_privileges
      WHERE table_name IN ('account', 'invite') AND grantee = 'sixteenbit_app'
        AND privilege_type = 'UPDATE'
      ORDER BY table_name, column_name
    `.execute(db)
    expect(rows).toEqual([{ table: 'invite', column: 'expires_at' }])
    await account('a1', 'ada')
    await expect(
      sql`UPDATE account SET external_login = 'eve' WHERE id = 'a1'`.execute(appDb),
    ).rejects.toMatchObject({ code: '42501' })
  })

  describe('redeem_invite', () => {
    it('spends a bound invite for the account with that login, and logs the login', async () => {
      await account('a1', 'ada', null)
      await invite('i1', 'ada')
      const { rows } = await redeem('i1', 'a1')
      expect(rows).toMatchObject([{ workspace_id: 'w1' }])
      const log = await db
        .selectFrom('access_log')
        .select('detail')
        .where('action', '=', 'member.join')
        .executeTakeFirstOrThrow()
      expect(log.detail).toMatchObject({ inviteId: 'i1', externalLogin: 'ada' })
    })

    it('refuses a bound invite to another login, no login, or a login in another case', async () => {
      await account('pw', null)
      await account('other', 'bob')
      await account('cased', 'Ada')
      await account('both', 'eve')
      await invite('i1', 'ada')
      for (const who of ['pw', 'other', 'cased', 'both']) {
        await expect(redeem('i1', who), who).rejects.toMatchObject({ code: '16B03' })
      }
      // Nothing was spent or added.
      const spent = await db.selectFrom('invite').select('used_at').executeTakeFirstOrThrow()
      expect(spent.used_at).toBeNull()
      const people = await db.selectFrom('principal').select('id').execute()
      expect(people).toEqual([{ id: 'p1' }])
    })

    it('refuses an unbound invite for an account without a password', async () => {
      await account('a1', 'ada', null)
      await invite('i1', null)
      await expect(redeem('i1', 'a1')).rejects.toMatchObject({ code: '16B03' })
    })

    it('still spends an unbound invite for password accounts, with or without a login', async () => {
      await account('pw', null)
      await account('both', 'eve')
      await invite('i1', null)
      await invite('i2', null)
      expect((await redeem('i1', 'pw')).rows).toHaveLength(1)
      expect((await redeem('i2', 'both')).rows).toHaveLength(1)
    })

    it('checks the invite before the login: a used or unknown one is still 16B01', async () => {
      await account('a1', 'ada', null)
      await expect(redeem('nope', 'a1')).rejects.toMatchObject({ code: '16B01' })
      await invite('i1', 'bob')
      await sql`UPDATE invite SET used_at = now()`.execute(db)
      await expect(redeem('i1', 'a1')).rejects.toMatchObject({ code: '16B01' })
    })

    it('keeps its owner, pinned search_path and EXECUTE grants', async () => {
      const { rows } = await sql<{
        owner: string
        tableOwner: string
        definer: boolean
        config: string[]
        public: boolean
        app: boolean
      }>`
        SELECT pg_get_userbyid(p.proowner) AS owner,
               (SELECT tableowner FROM pg_tables WHERE tablename = 'invite') AS "tableOwner",
               p.prosecdef AS definer, p.proconfig AS config,
               has_function_privilege('public', p.oid, 'EXECUTE') AS public,
               has_function_privilege('sixteenbit_app', p.oid, 'EXECUTE') AS app
        FROM pg_proc p WHERE p.proname = 'redeem_invite'
      `.execute(db)
      expect(rows).toHaveLength(1)
      const [row] = rows
      // Owned by the migration role that owns the tables, which is what SECURITY DEFINER runs as.
      expect(row?.owner).toBe(row?.tableOwner)
      expect(row).toMatchObject({
        definer: true,
        config: ['search_path=public, pg_temp'],
        public: false,
        app: true,
      })
    })
  })
})
