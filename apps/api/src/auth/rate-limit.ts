import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../db/database.ts'

// Fixed-window attempt counters in Postgres (D107, migration 0022), so every API instance
// shares one budget: N instances don't multiply it by N. `rate_limit_hit()` counts the hit,
// answers the seconds to wait, and sweeps expired buckets as it goes. Keys are stored as
// their hex SHA-256, never as emails, addresses or logins.

export interface RateLimitPolicy {
  /** Attempts allowed per key in one window. */
  max: number
  windowSeconds: number
}

/** Limit names: the bucket table's `scope` check. */
const SCOPE = /^[a-z][a-z_]{0,31}$/

/** Postgres's deadlock SQLSTATE: the victim's transaction is rolled back, so nothing counted. */
const DEADLOCK = '40P01'

export class RateLimiter {
  private readonly db: Kysely<Database>
  readonly scope: string
  readonly policy: RateLimitPolicy

  /** `scope` names the limit, for example `sign_in_ip`; buckets of two scopes never meet. */
  constructor(db: Kysely<Database>, scope: string, policy: RateLimitPolicy) {
    if (!SCOPE.test(scope)) throw new Error(`not a rate-limit scope: ${scope}`)
    this.db = db
    this.scope = scope
    this.policy = policy
  }

  /** Counts one attempt. Resolves to the seconds to wait if the key is over its limit, else 0. */
  async hit(key: string): Promise<number> {
    const keyHash = rateLimitKeyHash(key)
    const run = async () => {
      const { rows } = await sql<{ wait: number }>`
        SELECT rate_limit_hit(${this.scope}, ${keyHash}, ${this.policy.max},
                              ${this.policy.windowSeconds}) AS wait`.execute(this.db)
      return rows[0]?.wait ?? 0
    }
    try {
      return await run()
    } catch (error) {
      // Two calls can deadlock when each one's sweep deletes the other's expired bucket before
      // its own upsert reaches it. Postgres aborts one, which counted nothing: count it again.
      if ((error as { code?: unknown }).code !== DEADLOCK) throw error
      return run()
    }
  }
}

/** The bucket key as stored: the hex SHA-256 of the key's UTF-8. */
export const rateLimitKeyHash = (key: string) => createHash('sha256').update(key).digest('hex')

/** The sign-in limits' scopes. */
export const SIGN_IN_SCOPES = {
  /** Sign-in and invite acceptance per client IP. */
  ip: 'sign_in_ip',
  /** The same, per login, when the login gateway signs the request (#338). */
  login: 'sign_in_login',
  /** Sign-in per email address. */
  email: 'sign_in_email',
} as const

/** The sign-in window: attempts are counted per 15 minutes. */
export const SIGN_IN_WINDOW_SECONDS = 900
/** Sign-in attempts per email per window, unless `SIGN_IN_LIMIT_PER_EMAIL` says otherwise. */
export const DEFAULT_SIGN_IN_LIMIT_PER_EMAIL = 10
/** Sign-in and invite acceptances per client IP per window, unless `SIGN_IN_LIMIT_PER_IP` says otherwise. */
export const DEFAULT_SIGN_IN_LIMIT_PER_IP = 100
const MAX_SIGN_IN_LIMIT = 1_000_000

export interface SignInLimits {
  loginPerEmail: RateLimitPolicy
  loginPerIp: RateLimitPolicy
}

/**
 * The sign-in limits from the environment (#229): `SIGN_IN_LIMIT_PER_EMAIL` and
 * `SIGN_IN_LIMIT_PER_IP`, attempts per 15-minute window, a whole number from 1 to 1,000,000.
 * Unset or empty keeps the default. Only the end-to-end servers raise them, since one test
 * run signs in and accepts invites from one IP; a deployment keeps the defaults. Throws on
 * anything else, so a typo can't silently remove the limit.
 */
export function signInLimitsFromEnv(env: NodeJS.ProcessEnv): SignInLimits {
  const read = (name: string, fallback: number): RateLimitPolicy => {
    const raw = env[name]
    if (raw === undefined || raw === '')
      return { max: fallback, windowSeconds: SIGN_IN_WINDOW_SECONDS }
    const max = /^\d+$/.test(raw) ? Number(raw) : NaN
    if (!Number.isSafeInteger(max) || max < 1 || max > MAX_SIGN_IN_LIMIT) {
      throw new Error(
        `${name} must be a whole number from 1 to ${String(MAX_SIGN_IN_LIMIT)}, not "${raw}"`,
      )
    }
    return { max, windowSeconds: SIGN_IN_WINDOW_SECONDS }
  }
  return {
    loginPerEmail: read('SIGN_IN_LIMIT_PER_EMAIL', DEFAULT_SIGN_IN_LIMIT_PER_EMAIL),
    loginPerIp: read('SIGN_IN_LIMIT_PER_IP', DEFAULT_SIGN_IN_LIMIT_PER_IP),
  }
}

/**
 * The warning the server logs at start when a production process takes its sign-in limits
 * from the environment, or null. Those variables are for the end-to-end servers; on a
 * deployment they are a mistake worth seeing in the log.
 */
export function signInLimitsWarning(env: NodeJS.ProcessEnv, limits: SignInLimits): string | null {
  if (env['NODE_ENV'] !== 'production') return null
  if (!env['SIGN_IN_LIMIT_PER_IP'] && !env['SIGN_IN_LIMIT_PER_EMAIL']) return null
  return (
    `sign-in limits set from the environment: ${String(limits.loginPerIp.max)} per IP, ` +
    `${String(limits.loginPerEmail.max)} per email, per 15 minutes. Meant for tests only.`
  )
}
