import { sql, type Kysely } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, migrateToLatest, type Database } from '../db/database.ts'
import { createTestDatabase } from '../db/test-database.ts'
import {
  DEFAULT_SIGN_IN_LIMIT_PER_EMAIL,
  DEFAULT_SIGN_IN_LIMIT_PER_IP,
  RateLimiter,
  rateLimitKeyHash,
  signInLimitsFromEnv,
  signInLimitsWarning,
} from './rate-limit.ts'

describe('signInLimitsWarning (#229)', () => {
  const warning = (env: NodeJS.ProcessEnv) => signInLimitsWarning(env, signInLimitsFromEnv(env))

  it('warns a production process that takes its limits from the environment', () => {
    expect(warning({ NODE_ENV: 'production', SIGN_IN_LIMIT_PER_IP: '10000' })).toBe(
      'sign-in limits set from the environment: 10000 per IP, 10 per email, per 15 minutes. Meant for tests only.',
    )
    expect(warning({ NODE_ENV: 'production', SIGN_IN_LIMIT_PER_EMAIL: '50' })).toMatch(
      /100 per IP, 50 per email/,
    )
  })

  it('stays quiet with the defaults, or outside production', () => {
    expect(warning({ NODE_ENV: 'production' })).toBeNull()
    expect(warning({ NODE_ENV: 'production', SIGN_IN_LIMIT_PER_IP: '' })).toBeNull()
    expect(warning({ SIGN_IN_LIMIT_PER_IP: '10000' })).toBeNull()
    expect(warning({ NODE_ENV: 'test', SIGN_IN_LIMIT_PER_IP: '10000' })).toBeNull()
  })
})

describe('signInLimitsFromEnv (#229)', () => {
  it('keeps the production defaults when nothing is set, or set empty', () => {
    for (const env of [{}, { SIGN_IN_LIMIT_PER_IP: '', SIGN_IN_LIMIT_PER_EMAIL: '' }]) {
      expect(signInLimitsFromEnv(env)).toEqual({
        loginPerEmail: { max: DEFAULT_SIGN_IN_LIMIT_PER_EMAIL, windowSeconds: 900 },
        loginPerIp: { max: DEFAULT_SIGN_IN_LIMIT_PER_IP, windowSeconds: 900 },
      })
    }
    expect([DEFAULT_SIGN_IN_LIMIT_PER_EMAIL, DEFAULT_SIGN_IN_LIMIT_PER_IP]).toEqual([10, 100])
  })

  it('reads each limit on its own, per 15 minutes', () => {
    expect(signInLimitsFromEnv({ SIGN_IN_LIMIT_PER_IP: '10000' })).toEqual({
      loginPerEmail: { max: 10, windowSeconds: 900 },
      loginPerIp: { max: 10_000, windowSeconds: 900 },
    })
    expect(signInLimitsFromEnv({ SIGN_IN_LIMIT_PER_EMAIL: '1' }).loginPerEmail.max).toBe(1)
    expect(signInLimitsFromEnv({ SIGN_IN_LIMIT_PER_IP: '1000000' }).loginPerIp.max).toBe(1_000_000)
  })

  it('refuses anything but a whole number from 1 to 1,000,000, naming the variable', () => {
    for (const raw of ['0', '-1', '1.5', '1e3', ' 10', 'ten', '1000001', 'Infinity']) {
      expect(() => signInLimitsFromEnv({ SIGN_IN_LIMIT_PER_IP: raw }), raw).toThrow(
        /SIGN_IN_LIMIT_PER_IP must be a whole number/,
      )
      expect(() => signInLimitsFromEnv({ SIGN_IN_LIMIT_PER_EMAIL: raw }), raw).toThrow(
        /SIGN_IN_LIMIT_PER_EMAIL/,
      )
    }
  })
})

// The limiter over `rate_limit_hit()` (D107), against a real Postgres. One database for the
// file: each test uses its own scope, so buckets never meet.
describe('RateLimiter in Postgres (D107)', () => {
  let ownerUrl: string
  let owner: Kysely<Database>
  /** Two pools as the API's role: two instances of the API. */
  let one: Kysely<Database>
  let two: Kysely<Database>
  let drop: () => Promise<void>

  beforeAll(async () => {
    const test = await createTestDatabase()
    drop = test.drop
    ownerUrl = test.url
    owner = createDb(test.url)
    await migrateToLatest(owner)
    one = createDb(test.appUrl)
    two = createDb(test.appUrl)
  })

  afterAll(async () => {
    await Promise.all([one.destroy(), two.destroy(), owner.destroy()])
    await drop()
  })

  const buckets = async (scope: string) =>
    (
      await sql<{ key_hash: string; hits: number }>`
        SELECT key_hash, hits FROM rate_limit_bucket WHERE scope = ${scope}
        ORDER BY key_hash`.execute(owner)
    ).rows

  const expire = (scope: string, key: string) =>
    sql`UPDATE rate_limit_bucket SET resets_at = now() - interval '1 second'
        WHERE scope = ${scope} AND key_hash = ${rateLimitKeyHash(key)}`.execute(owner)

  it('allows exactly the limit per window, then the seconds left', async () => {
    const limiter = new RateLimiter(
      one,
      'test_exact',
      signInLimitsFromEnv({ SIGN_IN_LIMIT_PER_IP: '3' }).loginPerIp,
    )
    const waits = []
    for (let i = 0; i < 5; i += 1) waits.push(await limiter.hit('203.0.113.9'))
    expect(waits.slice(0, 3)).toEqual([0, 0, 0])
    for (const wait of waits.slice(3)) {
      expect(wait).toBeGreaterThan(890)
      expect(wait).toBeLessThanOrEqual(900)
    }
    // Another key, and the same key under another scope, have their own budgets.
    expect(await limiter.hit('203.0.113.10')).toBe(0)
    expect(await new RateLimiter(one, 'test_other', limiter.policy).hit('203.0.113.9')).toBe(0)
  })

  it('shares one budget across instances', async () => {
    const policy = { max: 2, windowSeconds: 60 }
    const a = new RateLimiter(one, 'test_shared', policy)
    const b = new RateLimiter(two, 'test_shared', policy)
    expect(await a.hit('alice@example.com')).toBe(0)
    expect(await b.hit('alice@example.com')).toBe(0)
    expect(await a.hit('alice@example.com')).toBeGreaterThan(0)
    expect(await b.hit('alice@example.com')).toBeGreaterThan(0)
  })

  it('stores the key as its SHA-256, never as written', async () => {
    const limiter = new RateLimiter(one, 'test_hashed', { max: 5, windowSeconds: 60 })
    await limiter.hit('Alice@Example.com')
    await limiter.hit('Alice@Example.com')
    expect(rateLimitKeyHash('Alice@Example.com')).toMatch(/^[0-9a-f]{64}$/)
    expect(await buckets('test_hashed')).toEqual([
      { key_hash: rateLimitKeyHash('Alice@Example.com'), hits: 2 },
    ])
  })

  it('refuses a malformed scope, and rejects a limit out of range', async () => {
    for (const scope of ['', 'Sign_in', '1st', 'sign-in', 'a'.repeat(33)]) {
      expect(() => new RateLimiter(one, scope, { max: 1, windowSeconds: 60 }), scope).toThrow(
        /not a rate-limit scope/,
      )
    }
    await expect(
      new RateLimiter(one, 'test_bad', { max: 0, windowSeconds: 60 }).hit('k'),
    ).rejects.toMatchObject({ code: '22023' })
    await expect(
      new RateLimiter(one, 'test_bad', { max: 1, windowSeconds: 86_401 }).hit('k'),
    ).rejects.toMatchObject({ code: '22023' })
    expect(await buckets('test_bad')).toEqual([])
  })

  it('never deadlocks with a session that holds its bucket and waits on an expired one', async () => {
    // The regression test for BLD-73: it fails with 40P01 if rate_limit_hit() sweeps first again.
    // Under 0022 the limiter swept first: it deleted the expired bucket, then its upsert waited
    // on the held one, the other session then waited on the deleted one, and Postgres aborted
    // the limiter (BLD-73). Since 0025 it counts first and holds nothing while it waits.
    const scope = 'test_deadlock'
    const limiter = new RateLimiter(one, scope, { max: 5, windowSeconds: 60 })
    await limiter.hit('held')
    await limiter.hit('expired')
    await expire(scope, 'expired')

    const other = new pg.Client({ connectionString: ownerUrl })
    await other.connect()
    try {
      await other.query('BEGIN')
      await other.query(
        'SELECT 1 FROM rate_limit_bucket WHERE scope = $1 AND key_hash = $2 FOR UPDATE',
        [scope, rateLimitKeyHash('held')],
      )
      const hit = limiter.hit('held').then(
        (wait) => wait,
        (error: unknown) => String((error as { code?: unknown }).code),
      )
      await waitForLockWait(owner)
      // The limiter has locked nothing yet, so this goes through without waiting.
      await other.query(
        'UPDATE rate_limit_bucket SET hits = hits WHERE scope = $1 AND key_hash = $2',
        [scope, rateLimitKeyHash('expired')],
      )
      await other.query('COMMIT')
      // No retry left in the limiter: a deadlock would surface here as 40P01.
      expect(await hit).toBe(0)
    } finally {
      await other.end()
    }
    // Counted once, and the sweep after the count took the expired bucket.
    expect(await buckets(scope)).toEqual([{ key_hash: rateLimitKeyHash('held'), hits: 2 }])
  })

  it('sweeps around an expired bucket another session holds, without waiting for it', async () => {
    const scope = 'test_skip'
    const limiter = new RateLimiter(one, scope, { max: 5, windowSeconds: 60 })
    await limiter.hit('locked')
    await limiter.hit('free')
    await expire(scope, 'locked')
    await expire(scope, 'free')

    const other = new pg.Client({ connectionString: ownerUrl })
    await other.connect()
    try {
      await other.query('BEGIN')
      await other.query(
        'SELECT 1 FROM rate_limit_bucket WHERE scope = $1 AND key_hash = $2 FOR UPDATE',
        [scope, rateLimitKeyHash('locked')],
      )
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<string>((resolve) => {
        timer = setTimeout(() => {
          resolve('waited')
        }, 5_000)
      })
      try {
        expect(await Promise.race([limiter.hit('caller'), timeout])).toBe(0)
      } finally {
        clearTimeout(timer)
      }
      await other.query('COMMIT')
    } finally {
      await other.end()
    }
    expect(await buckets(scope)).toEqual(
      [
        { key_hash: rateLimitKeyHash('caller'), hits: 1 },
        { key_hash: rateLimitKeyHash('locked'), hits: 1 },
      ].sort((a, b) => a.key_hash.localeCompare(b.key_hash)),
    )
    // Once it is free, the next call sweeps it.
    await limiter.hit('caller')
    expect(await buckets(scope)).toEqual([{ key_hash: rateLimitKeyHash('caller'), hits: 2 }])
  })
})

/** Waits until some session of the database waits on a row lock. */
async function waitForLockWait(db: Kysely<Database>): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const { rows } = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM pg_locks l
      JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = current_database()`.execute(db)
    if ((rows[0]?.n ?? 0) > 0) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('no session waited on a lock')
}
