import {
  BLOCK_TYPES,
  blockDependencies,
  blockFilters,
  usesNow,
  type Block,
  type BlockStatus,
  type Change,
  type HubDescription,
} from '@16bit/core'
import { asRequestError } from '../../api/client.ts'

// When a block's data is out of date (D83): a change in its bound folder, in the folder of an
// item binding it names with `$block`, or in a relation's target hub it shows labels from; and
// at midnight in the reader's zone when it reads `$now` or today.

/** The data blocks among `blocks`, in order. */
export const dataBlocks = (blocks: readonly Block[]): Block[] =>
  blocks.filter((b) => BLOCK_TYPES[b.type].category === 'data')

const bindingFolder = (block: Block): string | null => {
  const binding = (block.config as { binding?: { folderId?: unknown } }).binding
  return typeof binding?.folderId === 'string' ? binding.folderId : null
}

/** Attribute IDs a block shows or groups by, whose relation targets it may label. */
function shownAttributes(block: Block): string[] {
  switch (block.type) {
    case 'list':
      return [
        ...block.config.fields.map((f) => f.attribute),
        ...(block.config.groupBy ? [block.config.groupBy.attribute] : []),
      ]
    case 'board':
      return block.config.fields.map((f) => f.attribute)
    case 'fields':
      return block.config.fields
    case 'chart':
      return block.config.kind === 'bars' ? [block.config.groupBy.attribute] : []
    default:
      return []
  }
}

export interface Watch {
  /** Folders whose item changes make the block stale. */
  folders: Set<string>
  /** Hubs whose item changes make the block stale: relation targets, whose labels it shows. */
  hubs: Set<string>
}

/** What each data block watches, by block ID. `blocks` is every block of the tree. */
export function watches(
  blocks: readonly Block[],
  description: HubDescription | null,
): Map<string, Watch> {
  const byId = new Map(blocks.map((b) => [b.id, b]))
  const attributes = new Map((description?.attributes ?? []).map((a) => [a.id, a]))
  const out = new Map<string, Watch>()
  for (const block of dataBlocks(blocks)) {
    const folders = new Set<string>()
    const hubs = new Set<string>()
    const own = bindingFolder(block)
    if (own) folders.add(own)
    for (const id of blockDependencies(block)) {
      const named = byId.get(id)
      const folder = named ? bindingFolder(named) : null
      if (folder) folders.add(folder)
    }
    for (const id of shownAttributes(block)) {
      const a = attributes.get(id)
      if (a?.type === 'relation') hubs.add(a.config.targetHubId)
    }
    out.set(block.id, { folders, hubs })
  }
  return out
}

/** Item IDs a block's data shows, so a move out of its folder or a delete still refetches. */
export function shownItemIds(status: BlockStatus | undefined): string[] {
  if (status?.status !== 'ok') return []
  const data = status.data
  switch (data.kind) {
    case 'items':
      return data.items.map((i) => i.id)
    case 'board':
      return data.columns.flatMap((c) => c.items.map((i) => i.id))
    case 'item':
    case 'comments':
    case 'activity':
      return data.item ? [data.item.id] : []
    default:
      return []
  }
}

/**
 * The blocks one feed change makes stale. A delete carries no item, so its folder is unknown:
 * every block that reads from its hub refetches (the view's own, or a relation target), since
 * a count may have dropped.
 */
export function staleBlocks(
  change: Change,
  viewHubId: string,
  watched: ReadonlyMap<string, Watch>,
  shown: (blockId: string) => readonly string[],
): string[] {
  const stale: string[] = []
  for (const [id, w] of watched) {
    if (
      (change.item === null ? change.hubId === viewHubId : w.folders.has(change.item.folderId)) ||
      w.hubs.has(change.hubId) ||
      shown(id).includes(change.itemId)
    ) {
      stale.push(id)
    }
  }
  return stale
}

/**
 * Blocks whose data holds an item's comments (D101): a `comments` block, and an `activity`
 * block that includes them. A comment change on their item makes them stale.
 */
export const readsComments = (block: Block): boolean =>
  block.type === 'comments' ||
  (block.type === 'activity' && block.config.include.includes('comments'))

/** Blocks that read the date, so they move on at midnight: `$now`, a day count, a burndown. */
export function readsToday(block: Block): boolean {
  if (block.type === 'number' && block.config.kind === 'days') return true
  if (block.type === 'chart' && block.config.kind === 'burndown') return true
  return blockFilters(block).some((f) => usesNow(f.where))
}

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

const DAY = 86_400_000

/** The calendar day of `now` in `timeZone`, `YYYY-MM-DD`. */
export function dayIn(now: Date, timeZone: string | undefined): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone ?? 'UTC' }).format(now)
  } catch {
    return now.toISOString().slice(0, 10)
  }
}

/**
 * Milliseconds from `now` to the next midnight in `timeZone`. A day with a clock change is an
 * hour off at most; the timer then fires late or early once, and the next is set afresh.
 */
export function msUntilMidnight(now: Date, timeZone: string | undefined): number {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone ?? 'UTC',
      hourCycle: 'h23',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    }).formatToParts(now)
  } catch {
    return DAY
  }
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const elapsed =
    ((get('hour') * 60 + get('minute')) * 60 + get('second')) * 1000 + now.getMilliseconds()
  const left = DAY - elapsed
  return left > 0 ? left : DAY
}
