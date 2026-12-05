import type { ApiErrorCode, Decision, Item } from '@16bit/core'
import { z } from 'zod'

const STATUS: Record<ApiErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  invalid_request: 400,
  invalid_values: 422,
  conflict: 409,
  id_taken: 409,
  key_taken: 409,
  precondition_failed: 412,
  mutation_id_reused: 422,
  invalid_cause: 422,
  prefix_taken: 409,
  email_taken: 409,
  already_member: 409,
  login_taken: 409,
  not_empty: 409,
  in_use: 409,
  confirm_required: 409,
  removal_too_large: 409,
  rate_limited: 429,
  invalid_view: 422,
  has_view: 409,
  views_only: 422,
  stale: 409,
  invalid_time_zone: 422,
  timeout: 503,
  invalid_template: 422,
  invalid_mention: 422,
  deleted: 409,
  invalid_webhook_url: 422,
  limit_reached: 409,
  internal: 500,
}

/** Thrown by handlers; the app's error handler turns it into the shared `ApiError` body. */
export class HttpError extends Error {
  readonly status: number
  readonly code: ApiErrorCode
  readonly extra: Record<string, unknown>

  constructor(code: ApiErrorCode, message: string, extra: Record<string, unknown> = {}) {
    super(message)
    this.code = code
    this.status = STATUS[code]
    this.extra = extra
  }

  body(): Record<string, unknown> {
    return { error: this.code, message: this.message, ...this.extra }
  }
}

export const notFound = (what: string) => new HttpError('not_found', `${what} not found`)

/** Turns a `can()` decision into 403 or 404. `what` names the thing a 404 hides. */
export function enforce(decision: Decision, what: string): void {
  if (decision === 'not_found') throw notFound(what)
  if (decision === 'forbidden') {
    throw new HttpError('forbidden', 'Your role does not allow this action')
  }
}
export const conflict = (current: Item) =>
  new HttpError('conflict', 'The item has changed since this version', { current })

/** 409 `conflict` for schema writes: `current` is the hub, folder or attribute as it is now. */
export const schemaConflict = (what: string, current: unknown) =>
  new HttpError('conflict', `The ${what} has changed since this version`, { current })

/** The SQLSTATE of a database error, if it is one. */
export const sqlState = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

/**
 * Postgres can't store U+0000 in `text` (22021) or `jsonb` (22P05). The core schemas refuse it
 * in item values, causes, keys and filters (#221); for anything else they miss (names in hub
 * settings, an account name), this turns the database's refusal into the client's 400 it is,
 * not a 500. Nothing was written: the statement failed and its transaction rolls back. Logs
 * the SQLSTATE and `where` (method and route, or the batch operation), never the error, which
 * can quote the value.
 */
export function nulRefusal(error: unknown, where: string): HttpError | null {
  const state = sqlState(error)
  if (state !== '22021' && state !== '22P05') return null
  console.warn(`U+0000 refused by the database (SQLSTATE ${state}) at ${where}`)
  return new HttpError('invalid_request', 'Text cannot contain the character U+0000')
}

/** Parses request input with a shared schema from packages/core, or throws a 400. */
export function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input ?? {})
  if (!result.success) {
    const issue = result.error.issues[0]
    const path = issue?.path.length ? `${issue.path.join('.')}: ` : ''
    throw new HttpError('invalid_request', `${path}${issue?.message ?? 'Invalid request'}`)
  }
  return result.data
}

// Cursors are opaque to clients: base64url of a JSON tuple of the last row's sort key.

export function encodeCursor(key: readonly (string | number | null)[]): string {
  return Buffer.from(JSON.stringify(key)).toString('base64url')
}

export function decodeCursor<T extends z.ZodType>(schema: T, cursor: string): z.output<T> {
  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw new HttpError('invalid_request', 'Invalid cursor')
  }
  const result = schema.safeParse(raw)
  if (!result.success) throw new HttpError('invalid_request', 'Invalid cursor')
  return result.data
}
