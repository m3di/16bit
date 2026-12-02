import type { Change, ChangesPage, CommentChange } from '@16bit/core'
import type { Transaction } from 'kysely'
import { toComments } from './comments.ts'
import type { Database } from './db/database.ts'
import { workspaceSeq } from './db/scope.ts'
import { toItem } from './mappers.ts'

// Changes after a sequence number (D58), for `GET /changes` and the feed. Read from `revision`
// and, for comments, from `comment` by its `changed_seq` (D96), under the caller's own identity,
// so row-level security decides which hubs show, exactly as for a GET, and items and comments
// are shaped by the same mappers as their GETs. Both tables take their numbers from the one
// workspace counter, so a `seq` belongs to one revision or one comment change, never both.

/**
 * Most numbers one read examines, revisions and comment changes alike, visible or not. Bounds
 * the scan when the caller can see little of a busy workspace: the high-water mark still moves
 * past what was examined.
 */
export const MAX_CHANGES_SCAN = 10_000

/**
 * Most bytes (UTF-8 JSON) of one `GET /changes` page, short of a single change larger than that.
 * Up to 1,000 changes, each with an item and a cause of up to about 21 KB (D63), could otherwise
 * make a page of about 21 MB (#224). The feed splits its messages at 256 KiB the same way.
 */
export const MAX_CHANGES_PAGE_BYTES = 1024 * 1024

export interface ChangesRead {
  /**
   * The caller. A change carries its `clientMutationId` only for the principal who wrote it:
   * the echo only stops a writer applying its own change twice (D59), and is no one else's.
   */
  principalId: string
  /** Changes after this `seq`. */
  after: number
  /** Most revisions and comment changes returned, together, before collapsing. */
  limit: number
  /** Only these hubs (the feed's subscriptions). Absent: every hub the caller can read. */
  hubIds?: readonly string[]
  /** Lowered in tests. */
  maxScan?: number
  /** `readChanges` only: `MAX_CHANGES_PAGE_BYTES`; lowered in tests. */
  maxBytes?: number | undefined
}

/**
 * The changes after `after` that the caller may see, one per item, each as the item is now
 * (`null` when it is gone) with the `seq` of its latest revision in the page, in `seq` order,
 * that revision's cause if it has one, and its `clientMutationId` when the caller wrote it.
 * Beside them, in `comments` (absent when there are none), one change per comment changed in
 * the same range, as it is now, at its `changed_seq` (D96), with its `clientMutationId` only
 * for its author and only when that `seq` is the create's own (Q4).
 *
 * `seq` is the high-water mark: the workspace counter when the page is complete, the last
 * returned change's `seq` when `limit` cut it short, and the end of the examined range when
 * the scan cap did. Every change up to it that the caller may see is in this page or an earlier
 * one, so asking again with `after = seq` misses nothing and the caller's `after` never stalls
 * on hidden changes. `more` is true when changes are already waiting past `seq`.
 *
 * Run it in a `withScope(..., { snapshot: true })` transaction: the counter, the revisions,
 * the comments and the items then come from one snapshot, and a write holds the workspace row
 * from taking its `seq` until it commits, so no change below the counter can still appear later.
 */
export async function readChanges(
  trx: Transaction<Database>,
  workspaceId: string,
  read: ChangesRead,
): Promise<ChangesPage> {
  const { page } = await readChangesBatch(trx, workspaceId, read)
  return boundPageBytes(page, read.maxBytes ?? MAX_CHANGES_PAGE_BYTES)
}

/**
 * The page cut to at most `maxBytes` as JSON (one change larger than that goes alone). A cut page
 * reports its last change's `seq` as its high-water mark and `more: true`, as a page cut by
 * `limit` does (D58): changes of both kinds are taken in `seq` order, each item at its latest
 * revision in the page, so every change up to that `seq` the caller may see has been returned,
 * and one left out comes back on the next page with `after = seq`.
 */
export function boundPageBytes(page: ChangesPage, maxBytes: number): ChangesPage {
  let size = Buffer.byteLength(JSON.stringify({ ...page, changes: [], comments: [] }))
  const entries = inSeqOrder(page)
  for (const [i, entry] of entries.entries()) {
    // The comma between changes counts too.
    size += Buffer.byteLength(JSON.stringify(entry.change)) + (i > 0 ? 1 : 0)
    if (i > 0 && size > maxBytes) {
      const kept = entries.slice(0, i)
      return { ...fromSeqOrder(kept), seq: kept.at(-1)?.seq ?? page.seq, more: true }
    }
  }
  return page
}

/** One change of either kind, as `inSeqOrder` lists them. */
export type AnyChange =
  | { kind: 'item'; seq: number; change: Change }
  | { kind: 'comment'; seq: number; change: CommentChange }

/** A page's item and comment changes as one list in `seq` order (each list is in it already). */
export function inSeqOrder(page: Pick<ChangesPage, 'changes' | 'comments'>): AnyChange[] {
  const items = page.changes
  const comments = page.comments ?? []
  const out: AnyChange[] = []
  let i = 0
  let c = 0
  for (;;) {
    const item = items[i]
    const comment = comments[c]
    if (item && (!comment || item.seq < comment.seq)) {
      out.push({ kind: 'item', seq: item.seq, change: item })
      i++
    } else if (comment) {
      out.push({ kind: 'comment', seq: comment.seq, change: comment })
      c++
    } else {
      return out
    }
  }
}

/** The two lists back from `inSeqOrder`'s, `comments` left out when there are none. */
export function fromSeqOrder(
  entries: readonly AnyChange[],
): Pick<ChangesPage, 'changes' | 'comments'> {
  const changes: Change[] = []
  const comments: CommentChange[] = []
  for (const e of entries) {
    if (e.kind === 'item') changes.push(e.change)
    else comments.push(e.change)
  }
  return comments.length > 0 ? { changes, comments } : { changes }
}

/**
 * `readChanges`, plus `cut`: true when more than `limit` revisions and comment changes the caller
 * may see follow `after`, as opposed to the scan cap ending the page. The feed answers `resync`
 * on it (D58).
 */
export async function readChangesBatch(
  trx: Transaction<Database>,
  workspaceId: string,
  read: ChangesRead,
): Promise<{ page: ChangesPage; cut: boolean }> {
  const counter = await workspaceSeq(trx, workspaceId)
  const { after, limit } = read
  if (after >= counter || read.hubIds?.length === 0) {
    return { page: { changes: [], seq: counter, more: false }, cut: false }
  }
  // A key range of at most `maxScan` numbers, whatever row-level security hides in it, read from
  // each table: `revision` by its primary key, `comment` by its unique `(workspace_id,
  // changed_seq)`. The numbers are one counter's, so the two ranges hold `maxScan` rows at most.
  const end = Math.min(counter, after + (read.maxScan ?? MAX_CHANGES_SCAN))
  const hubIds = read.hubIds && [...new Set(read.hubIds)]
  let revisionQuery = trx
    .selectFrom('revision')
    .select(['seq', 'item_id', 'hub_id', 'actor', 'client_mutation_id', 'cause'])
    .where('workspace_id', '=', workspaceId)
    .where('seq', '>', after)
    .where('seq', '<=', end)
  if (hubIds) revisionQuery = revisionQuery.where('hub_id', 'in', hubIds)
  const revisions = await revisionQuery
    .orderBy('seq')
    .limit(limit + 1)
    .execute()
  let commentQuery = trx
    .selectFrom('comment')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('changed_seq', '>', after)
    .where('changed_seq', '<=', end)
  if (hubIds) commentQuery = commentQuery.where('hub_id', 'in', hubIds)
  const commentRows = await commentQuery
    .orderBy('changed_seq')
    .limit(limit + 1)
    .execute()

  // Both kinds count toward `limit` together: the first `limit` numbers of either, in order.
  type Row =
    | { kind: 'item'; seq: number; row: (typeof revisions)[number] }
    | { kind: 'comment'; seq: number; row: (typeof commentRows)[number] }
  const rows: Row[] = [
    ...revisions.map((row): Row => ({ kind: 'item', seq: row.seq, row })),
    ...commentRows.map((row): Row => ({ kind: 'comment', seq: row.changed_seq, row })),
  ].sort((a, b) => a.seq - b.seq)
  const cut = rows.length > limit
  const page = rows.slice(0, limit)
  const seq = cut ? (page.at(-1)?.seq ?? end) : end

  // Several revisions of one item collapse to the latest; a Map keeps first-insertion order,
  // so delete and re-add to order by each item's latest `seq`. A comment is one row, at its
  // latest `changed_seq`, so it is in the page once at most: its changes collapse by themselves.
  const latest = new Map<string, (typeof revisions)[number]>()
  const changedComments: (typeof commentRows)[number][] = []
  for (const entry of page) {
    if (entry.kind === 'comment') {
      changedComments.push(entry.row)
    } else {
      latest.delete(entry.row.item_id)
      latest.set(entry.row.item_id, entry.row)
    }
  }
  const ids = [...latest.keys()]
  const items =
    ids.length === 0
      ? []
      : await trx
          .selectFrom('item')
          .selectAll()
          .where('workspace_id', '=', workspaceId)
          .where('id', 'in', ids)
          .execute()
  const byId = new Map(items.map((row) => [row.id, row]))

  const changes = [...latest.values()].map((row): Change => {
    const item = byId.get(row.item_id)
    const change: Change = {
      seq: row.seq,
      hubId: row.hub_id,
      itemId: row.item_id,
      item: item ? toItem(item) : null,
    }
    if (row.client_mutation_id !== null && row.actor === read.principalId) {
      change.clientMutationId = row.client_mutation_id
    }
    // The cause is part of the revision, so everyone who sees the change sees it (D63).
    if (row.cause !== null) change.cause = row.cause
    return change
  })

  // Shaped as the comment list shapes them, reactions read under the same row-level security.
  const shaped = await toComments(trx, workspaceId, changedComments)
  const comments = changedComments.map((row, i): CommentChange => {
    const change: CommentChange = {
      seq: row.changed_seq,
      hubId: row.hub_id,
      itemId: row.item_id,
      commentId: row.id,
      comment: shaped[i] ?? null,
    }
    // Only on the create itself: after an edit, a delete or a reaction it would echo an ID that
    // belongs to an earlier write (Q4).
    if (
      row.client_mutation_id !== null &&
      row.author === read.principalId &&
      row.changed_seq === row.seq
    ) {
      change.clientMutationId = row.client_mutation_id
    }
    return change
  })

  return {
    page: {
      changes,
      ...(comments.length > 0 && { comments }),
      seq,
      more: cut || end < counter,
    },
    cut,
  }
}
