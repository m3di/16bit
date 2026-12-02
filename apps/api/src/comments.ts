import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  can,
  commentMentions,
  REACTION_KINDS,
  richTextPlainText,
  richTextToMarkdown,
  type Comment,
  type CommentBody,
  type CommentPage,
  type CommentWriteResult,
  type ItemCause,
  type MentionsPage,
  type ReactionKind,
  type Subject,
} from '@16bit/core'
import { sql, type Selectable, type Transaction } from 'kysely'
import { z } from 'zod'
import { checkHub, ownGrant } from './access.ts'
import type { CommentTable, Database } from './db/database.ts'
import { workspaceSeq } from './db/scope.ts'
import { decodeCursor, encodeCursor, enforce, HttpError, notFound, sqlState } from './http.ts'
import type { WriteContext } from './item-writes.ts'
import { checkCause, getItem, REVISION_CHANNEL } from './items.ts'
import { principalRefs } from './principal-refs.ts'

// Comments (M6-02, D93 to D97, D106): the list, create, edit and delete, under row-level
// security (0020). Each write runs in one transaction in the caller's scope and takes its locks
// in the order 0020 sets for every comment write, so it never deadlocks with an item write or an
// item delete (D98):
//
//   1. the caller's own grant on the hub FOR SHARE, so a revoke waits for the write;
//   2. the item FOR KEY SHARE, so the item's delete waits too (it locks the item, then its
//      comments through the cascade, then the workspace row);
//   3. the workspace row, taking `next_revision_seq` (D93);
//   4. the comment row, then its mentions and reactions.
//
// Mentions are checked before step 3, so the workspace row is held only for the write itself.
// Each write sends the `revision` NOTIFY with its number, as item writes do, and the change
// reader (changes.ts) reads the comment by its `changed_seq` (D96).

type Trx = Transaction<Database>
type CommentRow = Selectable<CommentTable>

/** The last entry's `seq`. */
const seqCursorSchema = z.tuple([z.int().min(1)])

const deleted = () => new HttpError('deleted', 'This comment was deleted')

const mutationIdReused = () =>
  new HttpError('mutation_id_reused', 'This clientMutationId was already used for another comment')

/** Thrown when a create's mutation ID was taken while it waited: its first attempt committed. */
class CommentReplayed extends Error {}

/** One comment's reactions as the comment shape lists them: by kind, then oldest first. */
async function reactionsOf(
  trx: Trx,
  workspaceId: string,
  commentIds: string[],
): Promise<Map<string, Comment['reactions']>> {
  const out = new Map<string, Comment['reactions']>()
  if (commentIds.length === 0) return out
  const rows = await trx
    .selectFrom('comment_reaction')
    .select(['comment_id', 'kind', 'principal_id'])
    .where('workspace_id', '=', workspaceId)
    .where('comment_id', 'in', commentIds)
    .orderBy('at')
    .orderBy('principal_id')
    .execute()
  const by = new Map<string, Map<ReactionKind, string[]>>()
  for (const r of rows) {
    const kinds = by.get(r.comment_id) ?? new Map<ReactionKind, string[]>()
    by.set(r.comment_id, kinds)
    kinds.set(r.kind, [...(kinds.get(r.kind) ?? []), r.principal_id])
  }
  for (const [id, kinds] of by) {
    out.set(
      id,
      REACTION_KINDS.flatMap((kind) => {
        const who = kinds.get(kind)
        return who ? [{ kind, by: who }] : []
      }),
    )
  }
  return out
}

function toComment(row: CommentRow, reactions: Comment['reactions']): Comment {
  // Written by this module only, as `commentBodyDocSchema` output.
  const body = row.body as CommentBody | null
  return {
    id: row.id,
    itemId: row.item_id,
    hubId: row.hub_id,
    seq: row.seq,
    author: row.author,
    body,
    markdown: body ? richTextToMarkdown(body) : null,
    createdAt: row.created_at.toISOString(),
    ...(row.edited_at && { editedAt: row.edited_at.toISOString() }),
    ...(row.deleted_at && { deletedAt: row.deleted_at.toISOString() }),
    ...(row.deleted_by !== null && { deletedBy: row.deleted_by }),
    // A tombstone's reactions were cleared with it (D94).
    reactions: row.deleted_at ? [] : reactions,
  }
}

/** The comments of `rows`, in their order, with their reactions (also the change reader's). */
export async function toComments(
  trx: Trx,
  workspaceId: string,
  rows: CommentRow[],
): Promise<Comment[]> {
  const reactions = await reactionsOf(
    trx,
    workspaceId,
    rows.map((r) => r.id),
  )
  return rows.map((r) => toComment(r, reactions.get(r.id) ?? []))
}

/** Every principal the comments name (D106): authors, deleters, mentions, reactors. */
export function namedIn(comments: Comment[]): string[] {
  return comments.flatMap((c) => [
    c.author,
    ...(c.deletedBy === undefined ? [] : [c.deletedBy]),
    ...(c.body ? commentMentions(c.body) : []),
    ...c.reactions.flatMap((r) => r.by),
  ])
}

/** The comment as the caller can read it, or 404. */
async function readComment(trx: Trx, workspaceId: string, commentId: string): Promise<CommentRow> {
  const row = await trx
    .selectFrom('comment')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', commentId)
    .executeTakeFirst()
  if (!row) throw notFound('Comment')
  return row
}

/** A write's answer: the comment as it is now, the workspace `seq`, and their principals. */
async function writeResult(
  trx: Trx,
  workspaceId: string,
  row: CommentRow,
): Promise<CommentWriteResult> {
  const [comment] = await toComments(trx, workspaceId, [row])
  if (!comment) throw new Error('unreachable')
  return {
    comment,
    seq: await workspaceSeq(trx, workspaceId),
    principals: await principalRefs(trx, namedIn([comment])),
  }
}

/**
 * Steps 1 and 2 of the lock order: the caller's grant on `hubId` FOR SHARE, decided by `can()`
 * for `action`, then the item FOR KEY SHARE. A hidden hub is 404 `what`, a role too low 403; an
 * item deleted meanwhile is 404 `what`.
 */
async function lockForWrite(
  trx: Trx,
  ctx: WriteContext,
  hubId: string,
  itemId: string,
  decide: (hubGrant: Awaited<ReturnType<typeof ownGrant>>) => ReturnType<typeof can>,
  what: string,
): Promise<void> {
  const hubGrant = await ownGrant(trx, ctx.workspaceId, hubId, ctx.principal.id, 'share')
  enforce(decide(hubGrant), what)
  const item = await trx
    .selectFrom('item')
    .select('id')
    .where('workspace_id', '=', ctx.workspaceId)
    .where('id', '=', itemId)
    .forKeyShare()
    .executeTakeFirst()
  if (!item) throw notFound(what)
}

/**
 * Refuses a mention of anything but an active principal of the workspace (D97): 422
 * `invalid_mention`, alike for an unknown ID and a removed member. `active_principals()` (0021)
 * answers agents too, which can't read `principal` beyond themselves.
 */
async function checkMentions(trx: Trx, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  const { rows } = await sql<{ id: string }>`
    SELECT active_principals AS id FROM active_principals(${ids}::text[])
  `.execute(trx)
  const active = new Set(rows.map((r) => r.id))
  const invalid = ids.filter((id) => !active.has(id))
  if (invalid.length > 0) {
    throw new HttpError(
      'invalid_mention',
      'A comment can mention only active principals of the workspace',
      { ids: [...new Set(invalid)].sort() },
    )
  }
}

/** Step 3: the next number of the workspace's revision counter (D93). */
async function takeSeq(trx: Trx, workspaceId: string): Promise<number> {
  const { seq } = await trx
    .updateTable('workspace')
    .set({ next_revision_seq: sql`next_revision_seq + 1` })
    .where('id', '=', workspaceId)
    .returning(sql<number>`next_revision_seq - 1`.as('seq'))
    .executeTakeFirstOrThrow()
  return seq
}

/** Sent in the write's transaction, so it is delivered on commit (notify.ts). */
const notifyChange = (trx: Trx, workspaceId: string, seq: number) =>
  sql`SELECT pg_notify(${REVISION_CHANNEL}, ${`${workspaceId}:${String(seq)}`})`.execute(trx)

async function insertMentions(
  trx: Trx,
  row: CommentRow,
  principalIds: string[],
  seq: number,
): Promise<void> {
  if (principalIds.length === 0) return
  await trx
    .insertInto('comment_mention')
    .values(
      principalIds.map((principalId) => ({
        workspace_id: row.workspace_id,
        principal_id: principalId,
        seq,
        comment_id: row.id,
        hub_id: row.hub_id,
      })),
    )
    .execute()
}

/**
 * `GET /items/:itemId/comments`: the item's comments oldest first, by `seq`, tombstones in
 * place, with the workspace `seq` and their principals. 404 exactly where `GET /items/:itemId`
 * is. Run in one snapshot.
 */
export async function listComments(
  trx: Trx,
  workspaceId: string,
  principal: Subject,
  itemId: string,
  page: { limit: number; cursor?: string | undefined },
): Promise<CommentPage> {
  const item = await getItem(trx, workspaceId, itemId)
  await checkHub(trx, workspaceId, principal, item.hubId, 'hub.read', 'Item')
  const after = page.cursor ? decodeCursor(seqCursorSchema, page.cursor)[0] : null
  let q = trx
    .selectFrom('comment')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('item_id', '=', itemId)
  if (after !== null) q = q.where('seq', '>', after)
  const rows = await q
    .orderBy('seq')
    .limit(page.limit + 1)
    .execute()
  const comments = await toComments(trx, workspaceId, rows.slice(0, page.limit))
  const last = comments.at(-1)
  return {
    items: comments,
    nextCursor: rows.length > page.limit && last ? encodeCursor([last.seq]) : null,
    seq: await workspaceSeq(trx, workspaceId),
    principals: await principalRefs(trx, namedIn(comments)),
  }
}

/**
 * The caller's comment made with `clientMutationId`, as a retry answers it (D59), or null when
 * there is none it can read. 422 `mutation_id_reused` if it is on another item, or, while it is
 * live and unedited, has another body. An edited or deleted one no longer holds the body it was
 * created with, so only its item is compared.
 */
async function replayCreate(
  trx: Trx,
  ctx: WriteContext,
  itemId: string,
  clientMutationId: string,
  body: CommentBody,
): Promise<CommentWriteResult | null> {
  const row = await trx
    .selectFrom('comment')
    .selectAll()
    .where('workspace_id', '=', ctx.workspaceId)
    .where('author', '=', ctx.principal.id)
    .where('client_mutation_id', '=', clientMutationId)
    .executeTakeFirst()
  if (!row) return null
  const sameBody =
    row.body === null ||
    row.edited_at !== null ||
    isDeepStrictEqual(row.body, JSON.parse(JSON.stringify(body)))
  if (row.item_id !== itemId || !sameBody) throw mutationIdReused()
  return writeResult(trx, ctx.workspaceId, row)
}

/**
 * `POST /items/:itemId/comments` (201): commenter and up (`comment.create`). With a
 * `clientMutationId`, a retry answers as the first attempt did, with the comment as it is now,
 * and writes nothing (D59, D93). Once that comment was edited or deleted, any body replays it
 * (`replayCreate`). An ID whose comment the caller can no longer read is 422 `mutation_id_reused`.
 */
export async function createComment(
  ctx: WriteContext,
  itemId: string,
  input: { body: CommentBody; clientMutationId?: string | undefined },
): Promise<CommentWriteResult> {
  const { workspaceId, principal } = ctx
  const { body, clientMutationId } = input
  const write = async (trx: Trx): Promise<CommentWriteResult> => {
    if (clientMutationId !== undefined) {
      const first = await replayCreate(trx, ctx, itemId, clientMutationId, body)
      if (first) return first
    }
    const item = await trx
      .selectFrom('item')
      .select('hub_id')
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', itemId)
      .executeTakeFirst()
    if (!item) throw notFound('Item')
    const hubId = item.hub_id
    await lockForWrite(
      trx,
      ctx,
      hubId,
      itemId,
      (hubGrant) => can(principal, 'comment.create', { hubGrant }),
      'Item',
    )
    const mentions = commentMentions(body)
    await checkMentions(trx, mentions)

    const seq = await takeSeq(trx, workspaceId)
    const row = await trx
      .insertInto('comment')
      .values({
        workspace_id: workspaceId,
        id: randomUUID(),
        hub_id: hubId,
        item_id: itemId,
        seq,
        changed_seq: seq,
        author: principal.id,
        body: JSON.stringify(body),
        body_text: richTextPlainText(body),
        edited_at: null,
        deleted_at: null,
        deleted_by: null,
        deleted_cause: null,
        client_mutation_id: clientMutationId ?? null,
      })
      // The partial unique index is the arbiter only with its WHERE repeated. A racing retry
      // waits for its first attempt here, then inserts nothing.
      .onConflict((oc) =>
        oc
          .columns(['workspace_id', 'author', 'client_mutation_id'])
          .where('client_mutation_id', 'is not', null)
          .doNothing(),
      )
      .returningAll()
      .executeTakeFirst()
    if (!row) throw new CommentReplayed()
    await insertMentions(trx, row, mentions, seq)
    await notifyChange(trx, workspaceId, seq)
    return writeResult(trx, workspaceId, row)
  }

  try {
    return await ctx.run(write)
  } catch (error) {
    if (!(error instanceof CommentReplayed) || clientMutationId === undefined) throw error
    // The first attempt committed while this one waited: answer as it did, in a new transaction.
    const first = await ctx.run((trx) => replayCreate(trx, ctx, itemId, clientMutationId, body))
    // The ID is taken by a comment the caller can no longer read: one in a hub it lost, which
    // can't be this item's, as the item was readable when the insert ran. Not this item's 404.
    if (!first) throw mutationIdReused()
    return first
  }
}

/**
 * `PATCH /comments/:commentId`: its author only, commenter and up (`comment.editOwn`, 403 for
 * anyone else who can read it), last write wins. A tombstone is 409 `deleted`. Mentions follow
 * the edit (D97): unchanged ones keep their rows and `seq`, new ones are stored at the edit's
 * `seq`, removed ones are deleted.
 */
export function editComment(
  ctx: WriteContext,
  commentId: string,
  body: CommentBody,
): Promise<CommentWriteResult> {
  const { workspaceId, principal } = ctx
  return ctx.run(async (trx) => {
    const current = await readComment(trx, workspaceId, commentId)
    await lockForWrite(
      trx,
      ctx,
      current.hub_id,
      current.item_id,
      (hubGrant) => can(principal, 'comment.editOwn', { hubGrant, authorId: current.author }),
      'Comment',
    )
    if (current.deleted_at) throw deleted()
    const mentions = commentMentions(body)
    await checkMentions(trx, mentions)

    const seq = await takeSeq(trx, workspaceId)
    const row = await trx
      .updateTable('comment')
      .set({
        body: JSON.stringify(body),
        body_text: richTextPlainText(body),
        edited_at: sql`now()`,
        changed_seq: seq,
      })
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', commentId)
      .where('deleted_at', 'is', null)
      .returningAll()
      .executeTakeFirst()
    // Deleted between the first read and the lock.
    if (!row) throw deleted()

    const stored = await trx
      .selectFrom('comment_mention')
      .select('principal_id')
      .where('workspace_id', '=', workspaceId)
      .where('comment_id', '=', commentId)
      .execute()
    const before = new Set(stored.map((m) => m.principal_id))
    const removed = [...before].filter((id) => !mentions.includes(id))
    if (removed.length > 0) {
      await trx
        .deleteFrom('comment_mention')
        .where('workspace_id', '=', workspaceId)
        .where('comment_id', '=', commentId)
        .where('principal_id', 'in', removed)
        .execute()
    }
    await insertMentions(
      trx,
      row,
      mentions.filter((id) => !before.has(id)),
      seq,
    )
    await notifyChange(trx, workspaceId, seq)
    return writeResult(trx, workspaceId, row)
  })
}

/**
 * `DELETE /comments/:commentId` (204): its author, commenter and up, or a hub admin
 * (`comment.delete`). The comment stays as a tombstone in its place (D94): no body, `deletedAt`,
 * `deletedBy`, and `cause` kept as the reason. Its mentions and reactions are deleted in the same
 * transaction. A tombstone is 409 `deleted`.
 */
export function deleteComment(
  ctx: WriteContext,
  commentId: string,
  cause: ItemCause | undefined,
): Promise<void> {
  const { workspaceId, principal } = ctx
  return ctx.run(async (trx) => {
    const current = await readComment(trx, workspaceId, commentId)
    await lockForWrite(
      trx,
      ctx,
      current.hub_id,
      current.item_id,
      (hubGrant) => can(principal, 'comment.delete', { hubGrant, authorId: current.author }),
      'Comment',
    )
    if (current.deleted_at) throw deleted()
    await checkCause(trx, workspaceId, cause)

    const seq = await takeSeq(trx, workspaceId)
    const row = await trx
      .updateTable('comment')
      .set({
        body: null,
        body_text: null,
        deleted_at: sql`now()`,
        deleted_by: principal.id,
        deleted_cause: cause ? JSON.stringify(cause) : null,
        changed_seq: seq,
      })
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', commentId)
      .where('deleted_at', 'is', null)
      .returning('id')
      .executeTakeFirst()
    if (!row) throw deleted()
    await trx
      .deleteFrom('comment_mention')
      .where('workspace_id', '=', workspaceId)
      .where('comment_id', '=', commentId)
      .execute()
    await trx
      .deleteFrom('comment_reaction')
      .where('workspace_id', '=', workspaceId)
      .where('comment_id', '=', commentId)
      .execute()
    await notifyChange(trx, workspaceId, seq)
  })
}

/**
 * `PUT` (`on`) and `DELETE /comments/:commentId/reactions/:kind`: the caller's own reaction of
 * one kind, commenter and up (`comment.react`, D98), idempotent. Written by `set_reaction`
 * (0020), which takes the comment writes' lock order itself and bumps the comment's
 * `changed_seq` only when the reaction changed, so a repeat writes nothing, takes no `seq` and
 * sends no NOTIFY. A tombstone is 409 `deleted`. Answers the comment as it is now.
 */
export function setReaction(
  ctx: WriteContext,
  commentId: string,
  kind: ReactionKind,
  on: boolean,
): Promise<CommentWriteResult> {
  const { workspaceId, principal } = ctx
  return ctx.run(async (trx) => {
    const current = await readComment(trx, workspaceId, commentId)
    // The 403 before the call; set_reaction checks again under its lock on the grant.
    const hubGrant = await ownGrant(trx, workspaceId, current.hub_id, principal.id)
    enforce(can(principal, 'comment.react', { hubGrant }), 'Comment')
    let seq: number | null
    try {
      const { rows } = await sql<{ seq: number | null }>`
        SELECT set_reaction(${commentId}, ${kind}, ${on}) AS seq`.execute(trx)
      seq = rows[0]?.seq ?? null
    } catch (error) {
      switch (sqlState(error)) {
        case '16B09':
          throw notFound('Comment')
        case '16B10':
          throw deleted()
        case '42501':
          throw new HttpError('forbidden', 'Your role does not allow this action')
        default:
          throw error
      }
    }
    if (seq !== null) await notifyChange(trx, workspaceId, seq)
    return writeResult(trx, workspaceId, await readComment(trx, workspaceId, commentId))
  })
}

/**
 * `GET /mentions?after=&limit=` (D97): the caller's own mentions after `after`, oldest first,
 * each with its comment as it is now, in hubs the caller can read (row-level security on
 * `comment_mention` and `comment`). One range of `comment_mention`'s primary key.
 *
 * `seq` is the high-water mark, as for `/changes` (D58): the workspace counter when the page is
 * complete, the last mention's `seq` when `limit` cut it short (`more`). Run in one snapshot: a
 * comment write holds the workspace row until it commits, so no mention at or below the counter
 * read here can still appear later.
 *
 * No scan cap, unlike `/changes` (D58), on purpose (#373): `/changes` examines every revision
 * in the range and filters by row-level security, so it caps the rows it examines. This reads
 * only the caller's own rows, one range of `(workspace_id, principal_id, seq)`, and a mention
 * row shares its comment's hub (0020). The only rows it can skip are the caller's own mentions
 * in hubs it no longer reads, so what it examines is bounded by the caller's own inbox, never by
 * other people's writes. The `list_mentions` tool runs this route as is.
 */
export async function listMentions(
  trx: Trx,
  workspaceId: string,
  principal: Subject,
  page: { after: number; limit: number },
): Promise<MentionsPage> {
  const counter = await workspaceSeq(trx, workspaceId)
  if (page.after >= counter) return { mentions: [], seq: counter, more: false, principals: [] }
  const rows = await trx
    .selectFrom('comment_mention')
    .select(['seq', 'comment_id'])
    .where('workspace_id', '=', workspaceId)
    .where('principal_id', '=', principal.id)
    .where('seq', '>', page.after)
    .where('seq', '<=', counter)
    .orderBy('seq')
    .orderBy('comment_id')
    .limit(page.limit + 1)
    .execute()
  const more = rows.length > page.limit
  const taken = rows.slice(0, page.limit)
  const commentRows =
    taken.length === 0
      ? []
      : await trx
          .selectFrom('comment')
          .selectAll()
          .where('workspace_id', '=', workspaceId)
          .where(
            'id',
            'in',
            taken.map((r) => r.comment_id),
          )
          .execute()
  const comments = new Map(
    (await toComments(trx, workspaceId, commentRows)).map((c) => [c.id, c] as const),
  )
  // A mention's hub is its comment's (0020), so whoever reads the mention reads the comment.
  const mentions = taken.flatMap((r) => {
    const comment = comments.get(r.comment_id)
    return comment ? [{ seq: r.seq, comment }] : []
  })
  return {
    mentions,
    seq: more ? (taken.at(-1)?.seq ?? counter) : counter,
    more,
    principals: await principalRefs(trx, namedIn(mentions.map((m) => m.comment))),
  }
}
