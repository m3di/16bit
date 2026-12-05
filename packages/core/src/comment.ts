import { z } from 'zod'
import {
  clientMutationIdSchema,
  cursorSchema,
  itemCauseSchema,
  revisionEntrySchema,
  seqSchema,
} from './api.ts'
import {
  richTextPlainText,
  richTextSchemaWith,
  type CommentInline,
  type RichTextBlock,
  type RichTextDoc,
} from './attribute-types/rich-text-doc.ts'
import { idSchema, principalRefsSchema, timestampSchema } from './entities.ts'
import { noNul } from './nul.ts'

// Comments, mentions, reactions and the activity stream (M6: D93 to D99, D103, D106). Shapes
// shared by `apps/api` and `apps/web`; served from M6-02 (comments), M6-03 (the feed), M6-04
// (reactions and mentions) and M6-06 (activity and the MCP tools). Routes, under
// `/v1/workspaces/:workspaceId`:
//
//   GET    /items/:itemId/comments?limit=&cursor=        oldest first           (hub.read)
//   POST   /items/:itemId/comments                       createCommentSchema    (comment.create)
//   PATCH  /comments/:commentId                          editCommentSchema      (comment.editOwn)
//   DELETE /comments/:commentId                          deleteCommentBodySchema (comment.delete)
//   PUT    /comments/:commentId/reactions/:kind          idempotent             (comment.react)
//   DELETE /comments/:commentId/reactions/:kind          idempotent             (comment.react)
//   GET    /mentions?after=&limit=                       the caller's own       (any member)
//   GET    /items/:itemId/activity?limit=&cursor=&include=  newest first        (hub.read)
//
// A comment on an item the caller can't read is 404, as the item is (D27, D45).

/** UTF-8 bytes of a comment body's JSON (D93). Longer text belongs in a rich text attribute. */
export const COMMENT_MAX_BYTES = 16 * 1024
/** Node nesting in a comment body, counted as for rich text (`RICH_TEXT_MAX_DEPTH`). */
export const COMMENT_MAX_DEPTH = 10
/** Distinct principals one comment may mention (D97). */
export const MAX_COMMENT_MENTIONS = 20
/** The reaction kinds (D98): "Agree" (a tick) and "Seen" (eyes). A third is a core change. */
export const REACTION_KINDS = ['agree', 'seen'] as const
export const reactionKindSchema = z.enum(REACTION_KINDS)
export type ReactionKind = z.infer<typeof reactionKindSchema>

/** Largest `limit` of the comment list and the activity stream; 50 by default. */
export const MAX_COMMENT_PAGE_LIMIT = 100
export const DEFAULT_COMMENT_PAGE_LIMIT = 50
/** Largest `limit` of `GET /mentions`; 50 by default. */
export const MAX_MENTIONS_LIMIT = 200
export const DEFAULT_MENTIONS_LIMIT = 50

/** A comment body: the rich text node set plus `mention` (D93, D97). */
export type CommentBody = RichTextDoc<CommentInline>
export type CommentBlock = RichTextBlock<CommentInline>

function* inlines(blocks: readonly CommentBlock[]): Generator<CommentInline> {
  for (const block of blocks) {
    switch (block.type) {
      case 'paragraph':
      case 'heading':
        yield* block.content ?? []
        break
      case 'bulletList':
      case 'orderedList':
        for (const item of block.content) yield* inlines(item.content)
        break
      case 'codeBlock':
        break
    }
  }
}

/** The principals a body mentions, each once, in document order. */
export function commentMentions(body: CommentBody): string[] {
  const ids = new Set<string>()
  for (const node of inlines(body.content)) if (node.type === 'mention') ids.add(node.attrs.id)
  return [...ids]
}

/**
 * A stored comment body: the rich text node set (D44) plus inline `mention` nodes, at most
 * `COMMENT_MAX_BYTES` of JSON and `COMMENT_MAX_DEPTH` levels, not empty (no text and no
 * mention), mentioning at most `MAX_COMMENT_MENTIONS` principals. A rich text attribute's
 * value (`richTextDocSchema`) still refuses `mention`. That each mentioned ID is an active
 * principal of the workspace is the server's check (422 `invalid_mention`).
 */
export const commentBodyDocSchema = richTextSchemaWith<CommentInline>(
  { maxBytes: COMMENT_MAX_BYTES, maxDepth: COMMENT_MAX_DEPTH, mentions: true },
  (body) => {
    if (richTextPlainText(body).trim() === '') return 'A comment cannot be empty'
    if (commentMentions(body).length > MAX_COMMENT_MENTIONS) {
      return `A comment mentions at most ${String(MAX_COMMENT_MENTIONS)} principals`
    }
    return null
  },
)

const MENTION_IN_TEXT = /<@([A-Za-z0-9_-]{1,64})>/g

/**
 * A plain string as a comment body (D103), for agents: blank lines separate paragraphs, other
 * line breaks become hard breaks, and `<@principal-id>` becomes a mention. Nothing else is
 * parsed, Markdown included, so `**x**` stays as typed. Surrounding whitespace of the whole
 * text and of each paragraph is dropped; `\r\n` counts as `\n`.
 */
export function commentBodyFromText(text: string): CommentBody {
  const paragraphs = text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== '')
  return {
    type: 'doc',
    content: paragraphs.map((paragraph) => {
      const content: CommentInline[] = []
      for (const [i, line] of paragraph.split('\n').entries()) {
        if (i > 0) content.push({ type: 'hardBreak' })
        let at = 0
        for (const match of line.matchAll(MENTION_IN_TEXT)) {
          const id = match[1] ?? ''
          // `__proto__` passes the pattern but is no principal ID (idSchema): left as text.
          if (!idSchema.safeParse(id).success) continue
          if (match.index > at) content.push({ type: 'text', text: line.slice(at, match.index) })
          content.push({ type: 'mention', attrs: { id } })
          at = match.index + match[0].length
        }
        if (at < line.length) content.push({ type: 'text', text: line.slice(at) })
      }
      return { type: 'paragraph', content }
    }),
  }
}

/**
 * A body as a request sends it (D103): a comment body document, or a plain string read by
 * `commentBodyFromText`. Both answer the same checks; a string is at most `COMMENT_MAX_BYTES`
 * characters before it is read.
 */
export const commentBodyInputSchema = z.union([
  z
    .string()
    .max(COMMENT_MAX_BYTES)
    .refine(...noNul)
    .transform(commentBodyFromText)
    .pipe(commentBodyDocSchema),
  commentBodyDocSchema,
])
export type CommentBodyInput = z.input<typeof commentBodyInputSchema>

/**
 * `POST /items/:itemId/comments` (`comment.create`: commenter and up). `clientMutationId`
 * (D59) makes a retry safe: the same ID answers as the first attempt did, with the comment as it
 * is now, and writes nothing. The same ID on another item is 422 `mutation_id_reused`, and so is
 * a different body while the comment is live and unedited; once it was edited or deleted it no
 * longer holds the body it was created with, so any body replays it. An ID whose comment the
 * caller can no longer read is 422 `mutation_id_reused` too. No `cause`: a comment is itself the
 * why (D93). 201 with `commentWriteResultSchema`.
 */
export const createCommentSchema = z.strictObject({
  body: commentBodyInputSchema,
  clientMutationId: clientMutationIdSchema.optional(),
})
export type CreateComment = z.input<typeof createCommentSchema>

/**
 * `PATCH /comments/:commentId`: the author only (`comment.editOwn`; 403 for anyone else who can
 * read it), last write wins, so no version and no mutation ID. A deleted comment is 409
 * `deleted`. Mentions follow the edit (D97): unchanged ones stay at their `seq`, new ones are
 * stored at the edit's, removed ones go.
 */
export const editCommentSchema = z.strictObject({ body: commentBodyInputSchema })
export type EditComment = z.input<typeof editCommentSchema>

/**
 * The optional body of `DELETE /comments/:commentId` (`comment.delete`: the author, or a hub
 * admin as moderation). The comment stays as a tombstone with `deletedAt` and `deletedBy`;
 * `cause` is kept on it as the reason, never shown in place of the body. Deleting a deleted
 * comment is 409 `deleted`. 204 on success.
 */
export const deleteCommentBodySchema = z.strictObject({ cause: itemCauseSchema.optional() })
export type DeleteCommentBody = z.infer<typeof deleteCommentBodySchema>

const principals = { principals: principalRefsSchema }

/** One kind of reaction on a comment, and who reacted, oldest first. Kinds with nobody are left out. */
export const commentReactionSchema = z.strictObject({
  kind: reactionKindSchema,
  by: z.array(idSchema).min(1),
})
export type CommentReaction = z.infer<typeof commentReactionSchema>

/**
 * A comment as it is now (D93, D94).
 *
 * - `seq` is its place among the item's changes: taken from the workspace's revision counter
 *   when it was created, never changed.
 * - `body` is the stored document; `markdown` is `richTextToMarkdown` of it, with mentions as
 *   `<@id>`, so an agent reads what it would write (D103). Both are `null` on a tombstone.
 * - `editedAt`: present once the author has edited it. No edit history is kept (D94).
 * - `deletedAt` and `deletedBy`: present on a tombstone, which keeps its place in the list.
 * - `reactions`: one entry per kind someone reacted with, in `REACTION_KINDS` order; empty on
 *   a tombstone.
 */
export const commentSchema = z.strictObject({
  id: idSchema,
  itemId: idSchema,
  hubId: idSchema,
  seq: seqSchema,
  author: idSchema,
  body: commentBodyDocSchema.nullable(),
  markdown: z.string().nullable(),
  createdAt: timestampSchema,
  editedAt: timestampSchema.optional(),
  deletedAt: timestampSchema.optional(),
  deletedBy: idSchema.optional(),
  reactions: z.array(commentReactionSchema).max(REACTION_KINDS.length),
})
export type Comment = z.infer<typeof commentSchema>

/**
 * Query string of `GET /items/:itemId/comments`: the item's comments oldest first, by `seq`,
 * tombstones in place. 404 exactly where `GET /items/:itemId` is.
 */
export const commentPageQuerySchema = z.strictObject({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_COMMENT_PAGE_LIMIT)
    .default(DEFAULT_COMMENT_PAGE_LIMIT),
  cursor: cursorSchema.optional(),
})
export type CommentPageQuery = z.input<typeof commentPageQuerySchema>

/** One page of an item's comments, as of `seq` (D58), naming their principals (D106). */
export const commentPageSchema = z.strictObject({
  items: z.array(commentSchema).max(MAX_COMMENT_PAGE_LIMIT),
  nextCursor: cursorSchema.nullable(),
  seq: seqSchema,
  ...principals,
})
export type CommentPage = z.infer<typeof commentPageSchema>

/**
 * The answer to a comment write (create 201, edit, and a reaction's `PUT` and `DELETE`): the
 * comment as it is now, the workspace `seq` read in the write's transaction (D58), and its
 * principals. A reaction that changed nothing (D98) answers the same, with no new `seq` taken.
 */
export const commentWriteResultSchema = z.strictObject({
  comment: commentSchema,
  seq: seqSchema,
  ...principals,
})
export type CommentWriteResult = z.infer<typeof commentWriteResultSchema>

/**
 * Query string of `GET /mentions`: the caller's own mentions after `after`, oldest first
 * (D97). Digits only for `after`, as for `/changes`.
 */
export const mentionsQuerySchema = z.strictObject({
  after: z
    .string()
    .regex(/^\d{1,15}$/, 'after must be a sequence number')
    .transform(Number)
    .pipe(seqSchema),
  limit: z.coerce.number().int().min(1).max(MAX_MENTIONS_LIMIT).default(DEFAULT_MENTIONS_LIMIT),
})
export type MentionsQuery = z.input<typeof mentionsQuerySchema>

/**
 * One mention of the caller: `seq` is the change that made it (the comment's create, or the
 * edit that added it, D97), and `comment` the comment as it is now, with its `itemId`.
 */
export const mentionEntrySchema = z.strictObject({ seq: seqSchema, comment: commentSchema })
export type MentionEntry = z.infer<typeof mentionEntrySchema>

/**
 * The caller's mentions in hubs it can read, as `/changes` pages (D58): `seq` is the high-water
 * mark, so ask again with `after=seq`, and `more` says a page is already waiting. A mention
 * removed by an edit, or cleared with its deleted comment, is not listed.
 */
export const mentionsPageSchema = z.strictObject({
  mentions: z.array(mentionEntrySchema).max(MAX_MENTIONS_LIMIT),
  seq: seqSchema,
  more: z.boolean(),
  ...principals,
})
export type MentionsPage = z.infer<typeof mentionsPageSchema>

export const ACTIVITY_KINDS = ['revisions', 'comments'] as const
export type ActivityKind = (typeof ACTIVITY_KINDS)[number]

/**
 * Query string of `GET /items/:itemId/activity` (D99): newest first, `limit` 1 to 100, a cursor
 * on `seq`, one snapshot. `include` is `revisions`, `comments` or both, comma-separated (the
 * default). 404 exactly where `GET /items/:itemId` is.
 */
export const activityQuerySchema = z.strictObject({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_COMMENT_PAGE_LIMIT)
    .default(DEFAULT_COMMENT_PAGE_LIMIT),
  cursor: cursorSchema.optional(),
  include: z
    .string()
    .transform((s) => s.split(','))
    .pipe(
      z
        .array(z.enum(ACTIVITY_KINDS))
        .min(1)
        .max(ACTIVITY_KINDS.length)
        .refine((k) => new Set(k).size === k.length, { message: 'Each kind once' }),
    )
    .default([...ACTIVITY_KINDS]),
})
export type ActivityQuery = z.input<typeof activityQuerySchema>

const [readableRevision, unreadableRevision] = revisionEntrySchema.options

/**
 * One entry of the activity stream: a revision as `GET /items/:itemId/revisions` gives it, with
 * its cause (D63), or a comment as it is now. Both are placed by `seq`, from the one workspace
 * counter, so they interleave in the order they happened.
 */
export const activityEntrySchema = z.union([
  readableRevision.extend({ kind: z.literal('revision') }),
  unreadableRevision.extend({ kind: z.literal('revision') }),
  z.strictObject({ kind: z.literal('comment'), comment: commentSchema }),
])
export type ActivityEntry = z.infer<typeof activityEntrySchema>

/** One page of an item's activity, as of `seq`, naming every principal in it (D106). */
export const activityPageSchema = z.strictObject({
  items: z.array(activityEntrySchema).max(MAX_COMMENT_PAGE_LIMIT),
  nextCursor: cursorSchema.nullable(),
  seq: seqSchema,
  ...principals,
})
export type ActivityPage = z.infer<typeof activityPageSchema>
