import {
  FRESH_FOR_MAX_DAYS,
  filterOperatorsOf,
  freshForMs,
  type Attribute,
  type FolderAttributeDefinition,
  type ItemValues,
} from '@16bit/core'

// Freshness (D69, issue 209): a date attribute's `freshFor`, the stale flag on its values, the
// "Fresh for" setting and the "is stale" filter of the folder table.

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEEK = 7 * DAY

export type FreshForUnit = 'minutes' | 'hours' | 'days' | 'weeks'

export const FRESH_FOR_UNITS: readonly { value: FreshForUnit; label: string; ms: number }[] = [
  { value: 'minutes', label: 'Minutes', ms: MINUTE },
  { value: 'hours', label: 'Hours', ms: HOUR },
  { value: 'days', label: 'Days', ms: DAY },
  { value: 'weeks', label: 'Weeks', ms: WEEK },
]

/** A date attribute's `freshFor` in milliseconds, or `null` when it has none. */
export function freshForOf(attribute: Attribute | undefined): number | null {
  if (attribute?.type !== 'date' || attribute.config.freshFor === undefined) return null
  return freshForMs(attribute.config.freshFor)
}

/**
 * Whether a value is past its attribute's `freshFor` by the server's clock `nowMs`, as the
 * server's `is_stale` reads it: a calendar date counts from its UTC midnight, and a value
 * exactly `freshFor` old is still fresh. An empty value is not flagged: there is nothing to
 * mark, though `is_stale` counts it (the filter says so). Without the server's clock (`null`),
 * nothing is flagged.
 */
export function isStaleValue(
  attribute: Attribute | undefined,
  value: ItemValues[string] | undefined,
  nowMs: number | null,
): boolean {
  const fresh = freshForOf(attribute)
  if (fresh === null || nowMs === null || typeof value !== 'string') return false
  const at = Date.parse(value)
  return !Number.isNaN(at) && at < nowMs - fresh
}

const plural = (n: number, word: string) => `${String(n)} ${word}${n === 1 ? '' : 's'}`

/** A duration in the largest whole unit: "2 hours", "7 days", "90 minutes". */
export function durationText(ms: number): string {
  if (ms % WEEK === 0) return plural(ms / WEEK, 'week')
  if (ms % DAY === 0) return plural(ms / DAY, 'day')
  if (ms % HOUR === 0) return plural(ms / HOUR, 'hour')
  if (ms % MINUTE === 0) return plural(ms / MINUTE, 'minute')
  return plural(Math.round(ms / 1000), 'second')
}

/** "Stale: older than 2 hours" for a value past `freshFor`. */
export function staleLabel(attribute: Attribute): string {
  return `Stale${staleDetail(attribute)}`
}

/** What follows "Stale" in the label: ": older than 2 hours", or nothing without `freshFor`. */
export function staleDetail(attribute: Attribute): string {
  const fresh = freshForOf(attribute)
  return fresh === null ? '' : `: older than ${durationText(fresh)}`
}

/** The "Fresh for" fields: a whole number and a unit. Blank amount means no freshness. */
export interface FreshForDraft {
  amount: string
  unit: FreshForUnit
}

/** A stored `freshFor` as the form shows it, in the largest unit it divides into. */
export function freshForDraft(freshFor: string | undefined): FreshForDraft {
  const ms = freshFor === undefined ? null : freshForMs(freshFor)
  if (ms === null) return { amount: '', unit: 'hours' }
  const unit = [...FRESH_FOR_UNITS].reverse().find((u) => ms % u.ms === 0) ?? FRESH_FOR_UNITS[0]
  if (!unit) return { amount: '', unit: 'hours' }
  // Seconds below a minute cannot be shown: round to whole minutes.
  return { amount: String(Math.max(1, Math.round(ms / unit.ms))), unit: unit.value }
}

const ISO: Record<FreshForUnit, (n: number) => string> = {
  minutes: (n) => `PT${String(n)}M`,
  hours: (n) => `PT${String(n)}H`,
  days: (n) => `P${String(n)}D`,
  weeks: (n) => `P${String(n)}W`,
}

export type FreshForResult = { ok: true; value: string | null } | { ok: false; message: string }

/** The form's fields as a `freshFor` (`null`: none), or what to fix. */
export function buildFreshFor(draft: FreshForDraft): FreshForResult {
  const text = draft.amount.trim()
  if (text === '') return { ok: true, value: null }
  if (!/^\d+$/.test(text) || Number(text) < 1) {
    return { ok: false, message: 'Enter a whole number, or leave it blank.' }
  }
  const value = ISO[draft.unit](Number(text))
  if (freshForMs(value) === null) {
    return { ok: false, message: `From 1 minute to ${String(FRESH_FOR_MAX_DAYS)} days.` }
  }
  return { ok: true, value }
}

/**
 * What an attribute edit sends as `freshFor`: `undefined` when the reader left the fields as the
 * stored value loaded them, so a rename never rewrites a duration the form cannot show exactly
 * (`PT90S` loads as "2 minutes"); otherwise the new duration, or `null` to clear it. Call after
 * `buildFreshFor` accepted the draft.
 */
export function freshForChange(
  draft: FreshForDraft,
  stored: string | undefined,
): string | null | undefined {
  const loaded = freshForDraft(stored)
  if (draft.amount.trim() === loaded.amount && (loaded.amount === '' || draft.unit === loaded.unit))
    return undefined
  const built = buildFreshFor(draft)
  if (!built.ok) return undefined
  const ms = (d: string | null | undefined) => (d ? freshForMs(d) : null)
  // The same duration spelt another way ("24 hours" for a stored `P1D`) changes nothing.
  return ms(built.value) === ms(stored) ? undefined : built.value
}

/** The folder's columns the table can filter on "is stale": dates with `freshFor`, indexed. */
export function staleFilterChoices(
  columns: readonly FolderAttributeDefinition[],
): readonly Attribute[] {
  return columns
    .map((c) => c.attribute)
    .filter((a) => a.indexed && filterOperatorsOf(a).includes('is_stale'))
}
