import {
  revisionPatchSchema,
  type Change,
  type CommentChange,
  type WebhookEvent,
  type WebhookEventKind,
} from '@16bit/core'
import type { Transaction } from 'kysely'
import { MAX_CHANGES_SCAN } from '../changes.ts'
import { toComments } from '../comments.ts'
import type { Database } from '../db/database.ts'
import { workspaceSeq } from '../db/scope.ts'
import { toItem } from '../mappers.ts'

// The changes of one hub after a webhook's `cursor_seq`, as the events it is sent (D109). Read
// as `/changes` reads them (changes.ts, D58): from `revision` and from `comment` by its
// `changed_seq` (D96), under the row-level security of the webhook's `deliversAs`, each item
// and comment as it is now, in one `REPEATABLE READ` snapshot with the workspace counter.
//
// One difference: item revisions don't collapse (webhook.ts). Each revision is its own event,
// at its own `seq`, with its own cause and its operation as the event kind, carrying the item
// as it is now. Comments do collapse, as on the feed, since a comment row keeps only its latest
// `changed_seq`.

type Trx = Transaction<Database>

export interface WebhookChangesRead {
  webhookId: string
  hubId: string
  /** The webhook's `deliversAs`: a change carries its `clientMutationId` only when theirs. */
  principalId: string
  /** The webhook's `cursor_seq`. */
  after: number
  /** Most revisions and comment changes read, before filtering. */
  limit: number
  events: readonly WebhookEventKind[]
  /** Empty: every folder of the hub. */
  folderIds: readonly string[]
  /** Lowered in tests. */
  maxScan?: number
}

export interface WebhookChanges {
  /** The events the webhook wants, in `seq` order. */
  events: WebhookEvent[]
  /**
   * The high-water mark (ARCHITECTURE, webhooks): every change up to it has been considered.
   * The workspace counter when the read is complete, even when no change was wanted or
   * visible; the last `seq` read when `limit` or the scan cap cut it short.
   */
  seq: number
}

/** Run in a `withScope(..., { snapshot: true })` transaction as the webhook's `deliversAs`. */
export async function readWebhookChanges(
  trx: Trx,
  workspaceId: string,
  read: WebhookChangesRead,
): Promise<WebhookChanges> {
  const counter = await workspaceSeq(trx, workspaceId)
  const { after, limit } = read
  if (after >= counter) return { events: [], seq: counter }
  const end = Math.min(counter, after + (read.maxScan ?? MAX_CHANGES_SCAN))

  const revisions = await trx
    .selectFrom('revision')
    .select(['seq', 'item_id', 'version', 'patch', 'actor', 'client_mutation_id', 'cause'])
    .where('workspace_id', '=', workspaceId)
    .where('hub_id', '=', read.hubId)
    .where('seq', '>', after)
    .where('seq', '<=', end)
    .orderBy('seq')
    .limit(limit + 1)
    .execute()
  const commentRows = await trx
    .selectFrom('comment')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('hub_id', '=', read.hubId)
    .where('changed_seq', '>', after)
    .where('changed_seq', '<=', end)
    .orderBy('changed_seq')
    .limit(limit + 1)
    .execute()

  type Row =
    | { kind: 'item'; seq: number; row: (typeof revisions)[number] }
    | { kind: 'comment'; seq: number; row: (typeof commentRows)[number] }
  const rows: Row[] = [
    ...revisions.map((row): Row => ({ kind: 'item', seq: row.seq, row })),
    ...commentRows.map((row): Row => ({ kind: 'comment', seq: row.changed_seq, row })),
  ].sort((a, b) => a.seq - b.seq)
  const cut = rows.length > limit
  const taken = rows.slice(0, limit)
  const seq = cut ? (taken.at(-1)?.seq ?? end) : end

  const wanted = new Set(read.events)
  const kinds = taken.map((entry): WebhookEventKind => eventKind(entry))
  const page = taken.filter((_, i) => wanted.has(kinds[i] as WebhookEventKind))
  if (page.length === 0) return { events: [], seq }

  const itemIds = [...new Set(page.map((e) => e.row.item_id))]
  const items = await trx
    .selectFrom('item')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('id', 'in', itemIds)
    .execute()
  const itemById = new Map(items.map((row) => [row.id, row]))
  const folderOf =
    read.folderIds.length > 0 ? await itemFolders(trx, workspaceId, itemIds, items) : null
  const inFolders = new Set(read.folderIds)
  const kept = folderOf
    ? page.filter((e) => inFolders.has(folderOf.get(e.row.item_id) ?? ''))
    : page

  const comments = kept.flatMap((e) => (e.kind === 'comment' ? [e.row] : []))
  const shaped = new Map(
    (await toComments(trx, workspaceId, comments)).map((c, i) => [comments[i]?.id, c]),
  )

  const events = kept.map((entry): WebhookEvent => {
    const base = { webhookId: read.webhookId, workspaceId, hubId: read.hubId, seq: entry.seq }
    if (entry.kind === 'item') {
      const row = entry.row
      const item = itemById.get(row.item_id)
      const change: Change = {
        seq: row.seq,
        hubId: read.hubId,
        itemId: row.item_id,
        item: item ? toItem(item) : null,
      }
      if (row.client_mutation_id !== null && row.actor === read.principalId) {
        change.clientMutationId = row.client_mutation_id
      }
      if (row.cause !== null) change.cause = row.cause
      return { ...base, event: itemEvent(row), change }
    }
    const row = entry.row
    const change: CommentChange = {
      seq: row.changed_seq,
      hubId: read.hubId,
      itemId: row.item_id,
      commentId: row.id,
      comment: shaped.get(row.id) ?? null,
    }
    if (
      row.client_mutation_id !== null &&
      row.author === read.principalId &&
      row.changed_seq === row.seq
    ) {
      change.clientMutationId = row.client_mutation_id
    }
    return { ...base, event: commentEvent(row), change }
  })
  return { events, seq }
}

function eventKind(
  entry:
    | { kind: 'item'; row: { version: number; patch: unknown } }
    | { kind: 'comment'; row: { seq: number; changed_seq: number; deleted_at: Date | null } },
): WebhookEventKind {
  return entry.kind === 'item' ? itemEvent(entry.row) : commentEvent(entry.row)
}

/** The revision's operation as an event; one whose patch doesn't parse falls back on version. */
function itemEvent(row: {
  version: number
  patch: unknown
}): 'item.created' | 'item.changed' | 'item.deleted' {
  const parsed = revisionPatchSchema.safeParse(row.patch)
  const op = parsed.success ? parsed.data.op : row.version === 1 ? 'create' : 'update'
  return op === 'create' ? 'item.created' : op === 'delete' ? 'item.deleted' : 'item.changed'
}

function commentEvent(row: {
  seq: number
  changed_seq: number
  deleted_at: Date | null
}): 'comment.created' | 'comment.changed' | 'comment.deleted' {
  if (row.deleted_at !== null) return 'comment.deleted'
  return row.changed_seq === row.seq ? 'comment.created' : 'comment.changed'
}

/**
 * The folder of each item. Items never move between folders, so a deleted item's folder is
 * the one its create revision names.
 */
async function itemFolders(
  trx: Trx,
  workspaceId: string,
  itemIds: readonly string[],
  items: readonly { id: string; folder_id: string }[],
): Promise<Map<string, string>> {
  const folders = new Map(items.map((row) => [row.id, row.folder_id]))
  const gone = itemIds.filter((id) => !folders.has(id))
  if (gone.length > 0) {
    const creates = await trx
      .selectFrom('revision')
      .select(['item_id', 'patch'])
      .where('workspace_id', '=', workspaceId)
      .where('item_id', 'in', gone)
      .where('version', '=', 1)
      .execute()
    for (const row of creates) {
      const parsed = revisionPatchSchema.safeParse(row.patch)
      if (parsed.success && parsed.data.op === 'create')
        folders.set(row.item_id, parsed.data.folderId)
    }
  }
  return folders
}
