import type { ActivityEntry, ActivityKind, ActivityPage, Item, Subject } from '@16bit/core'
import type { Transaction } from 'kysely'
import { z } from 'zod'
import { checkHub } from './access.ts'
import { namedIn, toComments } from './comments.ts'
import type { Database } from './db/database.ts'
import { workspaceSeq } from './db/scope.ts'
import { decodeCursor, encodeCursor } from './http.ts'
import { getItem } from './items.ts'
import { principalRefs } from './principal-refs.ts'
import { REVISION_ENTRY_COLUMNS, toRevisionEntry } from './revisions.ts'

// An item's activity (D99, Q7): `GET /items/:itemId/activity`, its revisions and comments merged
// newest first by `seq`. Both come from the workspace's one counter (D93), so the merge is the
// order they happened in. Each page reads at most `limit + 1` rows from each of two index
// ranges and merges them:
//
//   - revisions on the unique (workspace_id, item_id, version) index: within one item, version
//     orders revisions as `seq` does (a write holds the item row while it takes both);
//   - comments on comment_item_idx (workspace_id, item_id, seq), tombstones in place.
//
// The cursor is `[seq, version]`: the last entry's `seq`, and the version every later revision
// is below, so the revision range stays a range on its index however deep the page.

/** The last entry's `seq`, and the bound on the versions of the revisions still to come. */
const activityCursorSchema = z.tuple([z.int().min(1), z.int().min(1)])

/** For callers that already hold the item: view data (view-data.ts). */
export interface ActivityOptions {
  /** The item as already read in this snapshot, its hub checked: skips the read and the check. */
  item?: Item
  /** Runs before each statement, so a caller's deadline re-arms the statement timeout. */
  before?: () => Promise<void>
}

/**
 * One page of the item's activity, newest first. 404 exactly where `GET /items/:itemId` is.
 * Run in one snapshot (REPEATABLE READ), so the item, both ranges and `seq` agree.
 */
export async function itemActivity(
  trx: Transaction<Database>,
  workspaceId: string,
  principal: Subject,
  itemId: string,
  page: { limit: number; cursor?: string | undefined; include: readonly ActivityKind[] },
  options: ActivityOptions = {},
): Promise<ActivityPage> {
  const before = options.before ?? (() => Promise.resolve())
  let item = options.item
  if (!item) {
    item = await getItem(trx, workspaceId, itemId)
    await checkHub(trx, workspaceId, principal, item.hubId, 'hub.read', 'Item')
  }
  // The first page starts above the item's newest revision.
  const [beforeSeq, beforeVersion] = page.cursor
    ? decodeCursor(activityCursorSchema, page.cursor)
    : [null, item.version + 1]
  const take = page.limit + 1

  if (page.include.includes('revisions')) await before()
  const revisions = page.include.includes('revisions')
    ? await (() => {
        let q = trx
          .selectFrom('revision')
          .select(REVISION_ENTRY_COLUMNS)
          .where('workspace_id', '=', workspaceId)
          .where('item_id', '=', itemId)
          .where('version', '<', beforeVersion)
        if (beforeSeq !== null) q = q.where('seq', '<', beforeSeq)
        return q.orderBy('version', 'desc').limit(take).execute()
      })()
    : []
  if (page.include.includes('comments')) await before()
  const commentRows = page.include.includes('comments')
    ? await (() => {
        let q = trx
          .selectFrom('comment')
          .selectAll()
          .where('workspace_id', '=', workspaceId)
          .where('item_id', '=', itemId)
        if (beforeSeq !== null) q = q.where('seq', '<', beforeSeq)
        return q.orderBy('seq', 'desc').limit(take).execute()
      })()
    : []

  // Merge newest first; `seq` is unique across both tables (one counter).
  type Head =
    | { seq: number; revision: (typeof revisions)[number] }
    | { seq: number; comment: (typeof commentRows)[number] }
  const merged: Head[] = [
    ...revisions.map((revision) => ({ seq: revision.seq, revision })),
    ...commentRows.map((comment) => ({ seq: comment.seq, comment })),
  ].sort((x, y) => y.seq - x.seq)
  const taken = merged.slice(0, page.limit)

  await before()
  const comments = new Map(
    (
      await toComments(
        trx,
        workspaceId,
        taken.flatMap((h) => ('comment' in h ? [h.comment] : [])),
      )
    ).map((c) => [c.id, c] as const),
  )
  const entries = taken.map((h): ActivityEntry => {
    if ('revision' in h)
      return { kind: 'revision', ...toRevisionEntry(workspaceId, itemId, h.revision) }
    const comment = comments.get(h.comment.id)
    if (!comment) throw new Error('unreachable')
    return { kind: 'comment', comment }
  })

  let nextCursor: string | null = null
  const last = taken.at(-1)
  if (merged.length > page.limit && last) {
    const lastRevision = taken.findLast((h) => 'revision' in h)
    const versionBound =
      lastRevision && 'revision' in lastRevision ? lastRevision.revision.version : beforeVersion
    nextCursor = encodeCursor([last.seq, versionBound])
  }

  const names = [
    ...entries.flatMap((e) => (e.kind === 'revision' ? [e.actor] : [])),
    ...namedIn(entries.flatMap((e) => (e.kind === 'comment' ? [e.comment] : []))),
  ]
  await before()
  const seq = await workspaceSeq(trx, workspaceId)
  await before()
  return { items: entries, nextCursor, seq, principals: await principalRefs(trx, names) }
}
