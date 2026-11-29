import { z } from 'zod'
import { idSchema, timestampSchema, WORKSPACE_ROLES } from './entities.ts'
import { noNul } from './nul.ts'
import { agentHubRoleSchema } from './roles.ts'

// Sign-in, sessions and invites (D42, D43, D46). These routes are installation-level:
// `/v1/auth/*` and `/v1/me` are not under a workspace. Creating an invite is.
//
// People sign in with email and password and get an httpOnly session cookie. Cookie-
// authenticated writes must come from the same origin (the API checks the browser's
// `Sec-Fetch-Site` or `Origin`); a browser `fetch` from the dashboard does this by itself.
//
// Behind a login gateway (D72, #213) a person may instead be signed in by the gateway: an
// installation that sets `TRUSTED_HEADER` and `TRUSTED_PROXIES` takes the header from those
// proxies as the account's external login, on every request, with no session cookie. Such
// requests follow the same CSRF rule. An account may then have no password.

/** Stored trimmed and lowercased, so the sign-in form may send any case. */
export const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254))

export const PASSWORD_MIN_LENGTH = 12
export const PASSWORD_MAX_LENGTH = 256
/** For a new password. Sign-in only checks the upper bound, so old passwords keep working. */
export const newPasswordSchema = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH)

export const accountNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(...noNul)

export const EXTERNAL_LOGIN_MAX_LENGTH = 256

/** As in `externalKeySchema` (external-key.ts): JavaScript's `\s`, at either end. */
const SURROUNDING_WHITESPACE = /^\s|\s$/
/** Control characters (Unicode `Cc`) and lone surrogates, which would not survive as UTF-8. */
const FORBIDDEN_LOGIN_CHARACTERS = /[\p{Cc}\p{Cs}]/u

/**
 * A person's external login name (D72): the identity a login gateway sends in the trusted
 * header, for example `ada` or `ada@corp.example`. 1 to 256 characters (code points), no
 * control characters, no whitespace at either end. Compared exactly as the gateway sends it:
 * case, accents and Unicode normalisation all count. One account per login in an installation;
 * an invite may be bound to one. Migration `0018_external_login` checks the same rule.
 */
export const externalLoginSchema = z
  .string()
  .min(1)
  .refine((login) => Array.from(login).length <= EXTERNAL_LOGIN_MAX_LENGTH, {
    message: `At most ${String(EXTERNAL_LOGIN_MAX_LENGTH)} characters`,
  })
  .refine((login) => !FORBIDDEN_LOGIN_CHARACTERS.test(login), {
    message: 'No control characters',
  })
  .refine((login) => !SURROUNDING_WHITESPACE.test(login), {
    message: 'No whitespace at the start or end',
  })
export type ExternalLogin = z.infer<typeof externalLoginSchema>

/**
 * `POST /v1/auth/login`. A wrong email and a wrong password get the same 401, and so does an
 * account that has no password (it signs in through the login gateway only, D72).
 */
export const loginRequestSchema = z.strictObject({
  email: emailSchema,
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
})
export type LoginRequest = z.input<typeof loginRequestSchema>

/** An installation-level account (D46). One per person, across workspaces. */
export const accountSchema = z.strictObject({
  id: idSchema,
  email: z.string(),
  name: z.string(),
})
export type Account = z.infer<typeof accountSchema>

/** One workspace an account belongs to, as the principal it acts as there. */
export const membershipSchema = z.strictObject({
  workspace: z.strictObject({ id: idSchema, name: z.string() }),
  principalId: idSchema,
  workspaceRole: z.enum(WORKSPACE_ROLES),
})
export type Membership = z.infer<typeof membershipSchema>

/** At most this many memberships come back from `/v1/me`; `GET /v1/workspaces` pages. */
export const MAX_ME_MEMBERSHIPS = 200

/**
 * `GET /v1/me`, and the body of a successful `POST /v1/auth/login`.
 * A person gets their account and workspaces. An agent key gets its one workspace and hub
 * (D47). 401 without a session or key.
 */
export const meSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('person'),
    account: accountSchema,
    memberships: z.array(membershipSchema),
    /** `true` if the account has more than `MAX_ME_MEMBERSHIPS` workspaces. */
    truncated: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('agent'),
    principalId: idSchema,
    workspace: z.strictObject({ id: idSchema, name: z.string() }),
    hub: z.strictObject({ id: idSchema, name: z.string() }),
    hubRole: agentHubRoleSchema,
  }),
])
export type Me = z.infer<typeof meSchema>

export const INVITE_DEFAULT_DAYS = 7
export const INVITE_MAX_DAYS = 30

/**
 * `POST /v1/workspaces/:workspaceId/invites`. Owners and admins; admins can't invite owners.
 * With `externalLogin` the invite is bound to that login (D72): only an account with that
 * external login can accept it, through the login gateway or signed in. Without it, anyone
 * holding the token can, as before, except an account with no password.
 */
export const createInviteSchema = z.strictObject({
  workspaceRole: z.enum(WORKSPACE_ROLES),
  expiresInDays: z.int().min(1).max(INVITE_MAX_DAYS).default(INVITE_DEFAULT_DAYS),
  externalLogin: externalLoginSchema.optional(),
})
export type CreateInvite = z.input<typeof createInviteSchema>

export const inviteSchema = z.strictObject({
  workspaceId: idSchema,
  id: idSchema,
  workspaceRole: z.enum(WORKSPACE_ROLES),
  createdBy: idSchema,
  createdAt: timestampSchema,
  expiresAt: timestampSchema,
  /** The login the invite is bound to (D72), or null for an invite anyone with the token may use. */
  externalLogin: externalLoginSchema.nullable(),
})
export type Invite = z.infer<typeof inviteSchema>

/** 201 from creating an invite. `token` is shown once and only its hash is stored. */
export const createdInviteSchema = z.strictObject({
  invite: inviteSchema,
  token: z.string(),
})
export type CreatedInvite = z.infer<typeof createdInviteSchema>

/** The invite token in `/v1/auth/invites/:token`. */
export const inviteTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{20,128}$/)

/**
 * `POST /v1/auth/invites/:token`, one of:
 * - the fields of a new account with a password, which is then signed in;
 * - `{ name, email? }` through the login gateway (D72), for a login that has no account yet:
 *   creates a password-less account with the gateway's login, and needs an invite bound to that
 *   login. The email comes from `TRUSTED_EMAIL_HEADER` when the installation sets it, and then
 *   must not be sent; otherwise it must be. No cookie is set: the gateway signs every request.
 * - `{}` to add the signed-in account (by session or by the gateway).
 *
 * An unknown, used or expired invite is a 404, and so is an invite bound to another login.
 * A login another account already has is 409 `login_taken`.
 */
export const acceptInviteSchema = z.union([
  z.strictObject({
    name: accountNameSchema,
    email: emailSchema,
    password: newPasswordSchema,
  }),
  z.strictObject({
    name: accountNameSchema,
    email: emailSchema.optional(),
  }),
  z.strictObject({}),
])
export type AcceptInvite = z.input<typeof acceptInviteSchema>

/** 201 from accepting an invite: where the account now belongs. */
export const acceptedInviteSchema = z.strictObject({
  workspaceId: idSchema,
  principalId: idSchema,
})
export type AcceptedInvite = z.infer<typeof acceptedInviteSchema>
