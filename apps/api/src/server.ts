import type { BlockList } from 'node:net'
import { buildApp } from './app.ts'
import { signInLimitsFromEnv, signInLimitsWarning, type SignInLimits } from './auth/rate-limit.ts'
import { createDb, databasePoolMaxFromEnv } from './db/database.ts'
import { unsafeRoleReason } from './db/scope.ts'
import { devPasswordRefused } from './dev-accounts.ts'
import { mcpAllowedHostsFromEnv } from './mcp.ts'
import {
  logLevelFromEnv,
  metricsTokenFromEnv,
  shutdownDrainMsFromEnv,
  type LogLevel,
} from './observability.ts'
import {
  trustedHeaderFromEnv,
  trustedProxiesFromEnv,
  type TrustedHeaderOptions,
} from './auth/trusted-header.ts'
import { webhookSecretKeyFromEnv } from './webhooks/secret.ts'

const port = Number(process.env['PORT'] ?? 3000)
const host = process.env['HOST'] ?? '127.0.0.1'
const databaseUrl = process.env['DATABASE_URL']
// Set in the container image, which serves the built web app from the same port.
const webRoot = process.env['WEB_ROOT'] || undefined

if (!databaseUrl) {
  console.error('api: DATABASE_URL must be set. See .env.example.')
  process.exit(1)
}

// DATABASE_URL is the API's role, under row-level security (#44). The API has no other
// connection: the owner's MIGRATION_DATABASE_URL is for migrations and seeds only. Its pool
// holds DATABASE_POOL_MAX connections per instance (D107, default 10).
let poolMax: number
try {
  poolMax = databasePoolMaxFromEnv(process.env)
} catch (error) {
  console.error(`api: ${(error as Error).message}`)
  process.exit(1)
}
const db = createDb(databaseUrl, { poolMax })
// Secure cookies unless explicitly turned off for plain-HTTP local development.
const secureCookies = process.env['COOKIE_SECURE'] !== 'false'
const refuseDevPassword = devPasswordRefused(process.env)
if (process.env['NODE_ENV'] === 'production' && !refuseDevPassword) {
  console.warn("api: ALLOW_DEV_PASSWORD=1, the seeds' published password signs in. Local only.")
}
// Sign-in limits (#229): the defaults unless SIGN_IN_LIMIT_PER_* is set, which only the
// end-to-end servers do.
let signInLimits: SignInLimits
try {
  signInLimits = signInLimitsFromEnv(process.env)
} catch (error) {
  console.error(`api: ${(error as Error).message}`)
  process.exit(1)
}
const limitsWarning = signInLimitsWarning(process.env, signInLimits)
if (limitsWarning) console.warn(`api: ${limitsWarning}`)
// Trusted-header sign-in behind a login gateway (D72): off unless TRUSTED_HEADER and
// TRUSTED_PROXIES are both set. A malformed setting stops the server.
// TRUSTED_PROXIES alone is also the load balancers whose X-Forwarded-For is believed (D107).
let trustedHeader: TrustedHeaderOptions | null
let trustedProxies: BlockList | null
try {
  const trusted = trustedHeaderFromEnv(process.env)
  trustedHeader = trusted.options
  if (trusted.message) console.warn(`api: ${trusted.message}`)
  trustedProxies = trustedProxiesFromEnv(process.env)
  if (trustedProxies) console.log('api: X-Forwarded-For is believed from TRUSTED_PROXIES.')
} catch (error) {
  console.error(`api: ${(error as Error).message}`)
  process.exit(1)
}
// One JSON line per request on stdout (M7-03), at LOG_LEVEL (default info).
let logLevel: LogLevel
// After SIGTERM, how long readiness fails while requests are still served (M7-03).
let drainMs: number
try {
  logLevel = logLevelFromEnv(process.env)
  drainMs = shutdownDrainMsFromEnv(process.env)
} catch (error) {
  console.error(`api: ${(error as Error).message}`)
  process.exit(1)
}
// Webhooks (D109): the key their signing secrets are encrypted with. A malformed one stops the
// server; without one, webhooks can't be created or rotated and none are delivered.
let webhookSecretKey: Buffer | null
try {
  webhookSecretKey = webhookSecretKeyFromEnv(process.env)
} catch (error) {
  console.error(`api: ${(error as Error).message}`)
  process.exit(1)
}
if (!webhookSecretKey) {
  console.warn('api: WEBHOOK_SECRET_KEY is not set: webhooks are neither created nor delivered.')
}
const app = buildApp({
  db,
  ...signInLimits,
  webRoot,
  secureCookies,
  refuseDevPassword,
  feed: { listenUrl: databaseUrl },
  // `Host` values `/mcp` answers (D87); the API's loopback addresses on its port by default.
  mcp: { allowedHosts: mcpAllowedHostsFromEnv(process.env, port) },
  ...(trustedHeader && { trustedHeader }),
  ...(trustedProxies && { trustedProxies }),
  log: { level: logLevel },
  // Unset: /metrics is open, and the operator keeps it off the public proxy.
  metricsToken: metricsTokenFromEnv(process.env),
  webhooks: {
    secretKey: webhookSecretKey,
    allowPrivate: process.env['WEBHOOK_ALLOW_PRIVATE'] === '1',
    deliver: true,
  },
})

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  console.log(`api received ${signal}, closing`)
  try {
    // Readiness fails at once; a load balancer stops sending new requests within its probe
    // interval, while the ones it still sends are served. Then the listener closes as before.
    app.startDraining()
    if (drainMs > 0) {
      console.log(`api draining for ${String(drainMs)} ms`)
      await new Promise((resolve) => setTimeout(resolve, drainMs))
    }
    await app.close()
    await db.destroy()
    process.exit(0)
  } catch (error) {
    console.error(error)
    process.exit(1)
  }
}

// `once`: a second signal falls through to the default handler and exits at once.
process.once('SIGINT', (signal) => void shutdown(signal))
process.once('SIGTERM', (signal) => void shutdown(signal))

/**
 * Exits if DATABASE_URL connects as a role row-level security does not apply to (the owner, a
 * superuser, BYPASSRLS). Waits for Postgres, retrying, and runs before the server binds, so
 * not even one request is served with the wrong role.
 */
async function guardRole(): Promise<void> {
  for (;;) {
    let reason: string | null
    try {
      reason = await unsafeRoleReason(db)
    } catch (error) {
      // Not reachable yet (a socket error, or SQLSTATE 08xxx / 57P0x): try again. Any other
      // database error, such as a missing role or table, will not go away by waiting.
      const raw = (error as { code?: unknown }).code
      const code = typeof raw === 'string' ? raw : ''
      if (/^[0-9A-Z]{5}$/.test(code) && !/^(08|57P)/.test(code)) {
        console.error(`api: refusing to serve: ${(error as Error).message}`)
        process.exit(1)
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
      continue
    }
    if (reason === null) return
    console.error(
      `api: refusing to serve: ${reason}. DATABASE_URL must be the API's own role ` +
        `(see .env.example); migrations use MIGRATION_DATABASE_URL.`,
    )
    process.exit(1)
  }
}

try {
  await guardRole()
  const address = await app.listen({ port, host })
  console.log(`api listening on ${address}`)
} catch (error) {
  console.error(error)
  process.exit(1)
}
