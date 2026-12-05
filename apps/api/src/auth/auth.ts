import { externalLoginSchema, type Subject, type WorkspaceRole } from '@16bit/core'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../db/database.ts'
import { HttpError, notFound } from '../http.ts'
import { resolveAgentKey, type AgentIdentity } from './agent-key.ts'
import {
  readCookie,
  resolveSession,
  SESSION_COOKIE,
  sessionCookie,
  type SessionPolicy,
} from './session.ts'
import {
  gatewayIdentity,
  hasReplacement,
  type GatewayIdentity,
  type TrustedHeaderOptions,
} from './trusted-header.ts'

// Who is calling. Resolved once per request by `registerAuthHook`, before any handler:
//   0. with trusted-header sign-in on (D72, trusted-header.ts), the login a trusted proxy sends:
//      the account with that external login, or 401. A session cookie is then ignored, and an
//      Authorization header with it is 400, like D49;
//   1. a session cookie (people, D42),
//   2. a bearer token: an agent key (D47),
//   3. nothing else: 401, except on routes marked `auth: 'optional'`.
// A session cookie together with any Authorization header is refused with 400 (D49).
// Inside `/v1/workspaces/:workspaceId`, `resolvePrincipal` then turns the identity into the
// principal for that workspace: the `Subject` that `can()` from packages/core takes.

export type Identity =
  /** `sessionIdHash` is null when the login gateway signed the request in (D72). */
  { kind: 'person'; accountId: string; sessionIdHash: string | null } | AgentIdentity

declare module 'fastify' {
  interface FastifyRequest {
    /** Null only on routes marked `auth: 'optional'`. */
    identity: Identity | null
    /** The caller's principal in the workspace of the path. Set inside workspace routes. */
    principal: Subject
    /**
     * What a trusted proxy sent (D72), with a valid login, whether or not an account has it.
     * Null without trusted-header sign-in, from other peers, and without the header.
     */
    gateway: GatewayIdentity | null
  }
  interface FastifyContextConfig {
    /** Routes that run without credentials (sign-in, invite acceptance, sign-out). */
    auth?: 'optional'
  }
}

export interface AuthOptions {
  db: Kysely<Database>
  session: SessionPolicy
  secureCookies: boolean
  /** Trusted-header sign-in behind a login gateway (D72). Off when absent. */
  trustedHeader?: TrustedHeaderOptions | undefined
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * CSRF guard for requests a browser could send with the session cookie (D42). Browsers send
 * `Sec-Fetch-Site` on every request; older ones still send `Origin` on writes. A request with
 * neither did not come from a browser page, so the cookie was not attached by a third party.
 */
export function isSameOrigin(request: FastifyRequest): boolean {
  const site = request.headers['sec-fetch-site']
  if (site !== undefined) return site === 'same-origin' || site === 'none'
  const origin = request.headers.origin
  if (origin === undefined) return true
  try {
    // The `Host` header, not `request.host`: with `TRUSTED_PROXIES` set, that one believes a
    // proxy's `X-Forwarded-Host` (D107), and the check stays what D72 documents.
    return new URL(origin).host === request.headers.host
  } catch {
    return false
  }
}

export function registerAuthHook(v1: FastifyInstance, options: AuthOptions): void {
  v1.decorateRequest('identity', null)
  v1.decorateRequest('principal', null as unknown as Subject)
  v1.decorateRequest('gateway', null)
  /** Untrusted peers that sent the header, each logged once (trusted-header.ts). */
  const warned = new Set<string>()

  v1.addHook('onRequest', async (request) => {
    const optional = request.routeOptions.config.auth === 'optional'
    const unsafe = !SAFE_METHODS.has(request.method)
    const token = readCookie(request.headers.cookie, SESSION_COOKIE)
    const gateway = options.trustedHeader
      ? gatewayIdentity(request, options.trustedHeader, warned)
      : null

    // Sign-in and invite acceptance start sessions, so they are guarded too (login CSRF). The
    // gateway's header is as ambient as a cookie: the browser's gateway cookie brings it.
    if (unsafe && (token !== undefined || optional || gateway) && !isSameOrigin(request)) {
      throw new HttpError('forbidden', 'Cross-site request refused')
    }

    const header = request.headers.authorization

    if (gateway) {
      // As D49: a chosen bearer token beside an ambient identity is ambiguous.
      if (header !== undefined) {
        throw new HttpError(
          'invalid_request',
          "Send either the login gateway's identity or a bearer token, not both",
        )
      }
      if (
        !externalLoginSchema.safeParse(gateway.login).success ||
        hasReplacement(gateway.login) ||
        hasReplacement(gateway.email)
      ) {
        throw new HttpError('unauthorized', 'The login gateway sent a login 16bit cannot use')
      }
      request.gateway = gateway
      // The gateway is the sign-in: a session cookie the browser still holds is not read.
      const account = await options.db
        .selectFrom('account')
        .select('id')
        .where('external_login', '=', gateway.login)
        .executeTakeFirst()
      if (account) {
        request.identity = { kind: 'person', accountId: account.id, sessionIdHash: null }
        return
      }
      // Never created here (D43): only accepting an invite bound to this login makes one.
      if (!optional) {
        throw new HttpError('unauthorized', 'No account has this login. Ask for an invite.')
      }
      return
    }

    // A cookie is ambient, a bearer token is chosen: with both, the caller may think it acts
    // as a hub-scoped agent while the cookie carries a person's full rights. Refuse instead of
    // picking one, whatever the header holds and whether or not the session is live (D49).
    if (token !== undefined && header !== undefined) {
      throw new HttpError(
        'invalid_request',
        'Send either a session cookie or a bearer token, not both',
      )
    }

    if (token) {
      const session = await resolveSession(options.db, token, options.session)
      if (session) {
        request.identity = {
          kind: 'person',
          accountId: session.accountId,
          sessionIdHash: session.idHash,
        }
        return
      }
    }

    if (header !== undefined) {
      // The scheme is case-insensitive (RFC 7235), the token is not.
      const bearer = /^Bearer (.+)$/i.exec(header)?.[1]
      const agent = bearer ? await resolveAgentKey(options.db, bearer) : null
      if (agent) {
        request.identity = agent
        return
      }
    }

    if (!optional) {
      throw new HttpError('unauthorized', 'A valid session or bearer token is required')
    }
  })
}

/** Throws 401 unless the request has an identity. For `auth: 'optional'` routes. */
export function requireIdentity(request: FastifyRequest): Identity {
  if (!request.identity) {
    throw new HttpError('unauthorized', 'A valid session or bearer token is required')
  }
  return request.identity
}

export interface MembershipRow {
  workspace_id: string
  workspace_name: string
  workspace_created_at: Date
  principal_id: string
  workspace_role: WorkspaceRole
}

/**
 * An account's memberships, through the SECURITY DEFINER lookup (it keeps working under
 * row-level security, #44). Ordered by workspace name, then ID. Don't join `workspace` onto
 * it: before a workspace is set with `SET LOCAL`, RLS hides every row. Add the column to the
 * function instead.
 */
export function accountMemberships(db: Kysely<Database>, accountId: string) {
  return db.selectFrom(sql<MembershipRow>`account_memberships(${accountId})`.as('m')).selectAll()
}

/** The caller's principal in `workspaceId`, or a 404 so hidden workspaces aren't confirmed. */
export async function resolvePrincipal(
  db: Kysely<Database>,
  identity: Identity,
  workspaceId: string,
): Promise<Subject> {
  if (identity.kind === 'person') {
    const row = await accountMemberships(db, identity.accountId)
      .where('m.workspace_id', '=', workspaceId)
      .executeTakeFirst()
    if (!row) throw notFound('Workspace')
    return { id: row.principal_id, kind: 'user', workspaceRole: row.workspace_role }
  }
  // An agent exists only in its key's workspace, always as a member (D47).
  if (identity.workspaceId !== workspaceId) throw notFound('Workspace')
  return { id: identity.principalId, kind: 'agent', workspaceRole: 'member' }
}

export function setSessionCookie(reply: FastifyReply, token: string, options: AuthOptions): void {
  reply.header(
    'set-cookie',
    sessionCookie(token, options.session.absoluteSeconds, options.secureCookies),
  )
}

export function clearSessionCookie(reply: FastifyReply, options: AuthOptions): void {
  reply.header('set-cookie', sessionCookie('', 0, options.secureCookies))
}
