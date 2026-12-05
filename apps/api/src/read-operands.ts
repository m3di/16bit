import {
  checkFilterOperands,
  filterConditions,
  isServerClockValue,
  resolveFilterOperands,
  serverClockOffsetMs,
  type Attribute,
  type Filter,
  type QueryError,
} from '@16bit/core'
import { sql, type Transaction } from 'kysely'
import type { Database } from './db/database.ts'
import { HttpError } from './http.ts'

// `$me` and `$now` in reads (D79, D81): `POST /query` and `POST /aggregate` resolve them before
// the filter is compiled, so the query compiler and the SQL never see them. `$me` is the
// caller's principal. `$now` is the read's database clock (`now()`: the snapshot's own instant,
// the same for every operand of the request) plus the offset: an instant for a date attribute
// with time, else the calendar date in the request's time zone (`tz`, UTC when absent). `$block`
// is for views only (M4-05); here it is refused with the other misplaced operands, a 400.

type Trx = Transaction<Database>

/** A `$block` named a block that resolved to nothing (D77): its dependents are `unresolved`. */
export class Unresolved extends Error {
  readonly blocks: string[]

  constructor(blocks: string[]) {
    super(`Unresolved blocks: ${blocks.join(', ')}`)
    this.blocks = blocks
  }
}

/**
 * Zone names Postgres (`pg_timezone_names`) and Intl both know, read once per process: those the
 * two read alike, and those they read differently (`CET`).
 */
interface Zones {
  accepted: ReadonlySet<string>
  ambiguous: ReadonlySet<string>
}
let zones: Promise<Zones> | null = null

/** True if Intl can format in `tz`: the digest and the web app format dates with it. */
function intlKnows(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/** Intl's offset from UTC in `tz` at `at`, in seconds. `tz` must be one `intlKnows`. */
function intlOffset(tz: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(at)
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value)
  const local = Date.UTC(
    part('year'),
    part('month') - 1,
    part('day'),
    part('hour'),
    part('minute'),
    part('second'),
  )
  return (local - at.getTime()) / 1000
}

/**
 * The zone names to accept: in `pg_timezone_names`, known to Intl, and read alike by both; the
 * rest of those known to both are `ambiguous`.
 * Postgres reads a name that is also an abbreviation (`pg_timezone_abbrevs`) in `AT TIME ZONE` as
 * the abbreviation's fixed offset, so `CET`, `EET`, `MET` and `WET` lose their summer time there
 * while Intl keeps it (BLD-60). Such a name is kept only if its offsets in mid-January and
 * mid-July of this year match Intl's: `EST`, `GMT` and `UTC` are fixed on both sides.
 */
async function loadZones(trx: Trx): Promise<Zones> {
  const year = new Date().getUTCFullYear()
  const jan = new Date(Date.UTC(year, 0, 15, 12))
  const jul = new Date(Date.UTC(year, 6, 15, 12))
  const offset = (at: Date) =>
    sql<number>`EXTRACT(EPOCH FROM (${at.toISOString()}::timestamptz AT TIME ZONE n.name)
      - (${at.toISOString()}::timestamptz AT TIME ZONE 'UTC'))::int`
  const { rows } = await sql<{ name: string; jan: number | null; jul: number | null }>`
    SELECT n.name,
           CASE WHEN a.abbrev IS NOT NULL THEN ${offset(jan)} END AS jan,
           CASE WHEN a.abbrev IS NOT NULL THEN ${offset(jul)} END AS jul
      FROM pg_timezone_names n
      LEFT JOIN (SELECT DISTINCT lower(abbrev) AS abbrev FROM pg_timezone_abbrevs) a
        ON a.abbrev = lower(n.name)
  `.execute(trx)
  const accepted = new Set<string>()
  const ambiguous = new Set<string>()
  for (const r of rows) {
    if (!intlKnows(r.name)) continue
    const alike =
      r.jan === null || (r.jan === intlOffset(r.name, jan) && r.jul === intlOffset(r.name, jul))
    ;(alike ? accepted : ambiguous).add(r.name)
  }
  return { accepted, ambiguous }
}

/**
 * 422 `invalid_time_zone` unless `tz` is a name in `pg_timezone_names` (D81) that Intl can also
 * format and that both read alike: Postgres alone knows `posixrules` and `Factory`, and reads
 * `CET` as a fixed offset where Intl applies summer time. A zone the two sides read differently
 * would group a row under one day (`/aggregate`) and list it under another (the digest). The
 * list is read once per process: it changes only with the server's time zone data. The message
 * says which: unknown, or ambiguous (known to both, read differently).
 */
export async function checkTimeZone(trx: Trx, tz: string): Promise<void> {
  zones ??= loadZones(trx)
  let known: Zones
  try {
    known = await zones
  } catch (error) {
    zones = null
    throw error
  }
  if (known.ambiguous.has(tz)) {
    throw new HttpError(
      'invalid_time_zone',
      `Time zone ${JSON.stringify(tz)} is ambiguous; use a region name such as "Europe/Paris"`,
    )
  }
  if (!known.accepted.has(tz)) {
    throw new HttpError('invalid_time_zone', `Unknown time zone ${JSON.stringify(tz)}`)
  }
}

const isObject = (v: unknown) => typeof v === 'object' && v !== null

/** True if any condition's operand is an object (`$me`, `$now`, `$block`, or a malformed one). */
export function hasObjectOperands(filter: Filter | null | undefined): boolean {
  if (!filter) return false
  return filterConditions(filter, '').some(
    ({ condition: { value } }) =>
      (isObject(value) && !Array.isArray(value)) ||
      (Array.isArray(value) && (value as unknown[]).some(isObject)),
  )
}

/**
 * Each filter with `$me` and `$now` resolved, in order. `filters` are checked first: a misplaced
 * or malformed operand, or any `$block`, is a 400 `invalid_request` listing every problem, as a
 * query's other problems are. `tz` must have passed `checkTimeZone`.
 *
 * In a view (view-data.ts), `blocks` holds the item each item-bound block resolved to, and
 * `$block` is allowed and resolved from it; one that resolved to nothing throws `Unresolved`.
 */
export async function resolveReadFilters(
  trx: Trx,
  attributes: readonly Attribute[],
  me: string,
  tz: string,
  filters: readonly { where: Filter | null | undefined; path: string }[],
  blocks?: ReadonlyMap<string, string | null>,
): Promise<(Filter | null)[]> {
  const errors: QueryError[] = filters.flatMap(({ where, path }) =>
    where ? checkFilterOperands(attributes, where, path, { blocks: blocks !== undefined }) : [],
  )
  if (errors.length > 0) {
    throw new HttpError(
      'invalid_request',
      errors.map((e) => `${e.path}: ${e.message}`).join('; '),
      { errors },
    )
  }
  const offsets = new Set<number>()
  for (const { where } of filters) {
    if (!where) continue
    for (const { condition } of filterConditions(where, '')) {
      if (isServerClockValue(condition.value)) {
        const ms = serverClockOffsetMs(String(condition.value.$now))
        if (ms !== null) offsets.add(ms)
      }
    }
  }
  const clock = new Map<number, { day: string; at: string }>()
  if (offsets.size > 0) {
    const { rows } = await sql<{ ms: number; day: string; at: Date }>`
      SELECT o.ms,
             to_char((now() + o.ms * interval '1 millisecond') AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day,
             now() + o.ms * interval '1 millisecond' AS at
      FROM unnest(${[...offsets]}::double precision[]) AS o(ms)
    `.execute(trx)
    for (const row of rows) clock.set(row.ms, { day: row.day, at: row.at.toISOString() })
  }
  return filters.map(({ where }) => {
    if (!where) return null
    const resolved = resolveFilterOperands(attributes, where, {
      me,
      now: (value, includeTime) => {
        const at = clock.get(serverClockOffsetMs(value.$now) ?? Number.NaN)
        if (!at) throw new Error(`No clock read for ${value.$now}`)
        return includeTime ? at.at : at.day
      },
      ...(blocks && { blocks }),
    })
    // Outside a view `$block` is refused above, so only a view gets here.
    if (!resolved.ok) throw new Unresolved(resolved.unresolved)
    return resolved.filter
  })
}
