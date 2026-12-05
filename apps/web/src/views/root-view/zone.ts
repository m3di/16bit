import { asRequestError } from '../../api/client.ts'

// The reader's time zone for view data (D81), and the fallback when the API refuses it.

// Set once the API refused the reader's zone (422 `invalid_time_zone`, as for CET, EET, MET and
// WET since BLD-60): the rest of the session reads in UTC instead of failing every request.
let zoneRefused = false

/**
 * The reader's time zone (D81), or `undefined` (UTC) where the runtime does not say or the API
 * refused it this session.
 */
export function browserTimeZone(): string | undefined {
  if (zoneRefused) return undefined
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined
  } catch {
    return undefined
  }
}

/** For tests: forgets a refused zone, as a new session would. */
export function forgetRefusedZone(): void {
  zoneRefused = false
}

/**
 * Runs `read` with `tz`. If the API refuses the zone (422 `invalid_time_zone`), reads once more
 * without one (UTC) and keeps UTC for the session (`browserTimeZone` answers `undefined`).
 * Answers the zone the data is in, so dates are bucketed and midnight found in the same one.
 */
export async function readInZone<T>(
  tz: string | undefined,
  read: (tz: string | undefined) => Promise<T>,
): Promise<{ answer: T; tz: string | undefined }> {
  try {
    return { answer: await read(tz), tz }
  } catch (thrown) {
    if (tz === undefined || asRequestError(thrown).code !== 'invalid_time_zone') throw thrown
    zoneRefused = true
    return { answer: await read(undefined), tz: undefined }
  }
}
