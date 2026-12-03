import {
  can,
  COMMENT_MAX_BYTES,
  commentMentions,
  commentPageSchema,
  commentWriteResultSchema,
  MAX_COMMENT_MENTIONS,
  MAX_COMMENT_PAGE_LIMIT,
  type Comment,
  type CommentBody,
  type CommentChange,
  type CommentWriteResult,
  type HubRole,
  type Me,
  type PrincipalRef,
  type ReactionKind,
} from '@16bit/core'
import { computed, getCurrentScope, onScopeDispose, ref, watch } from 'vue'
import {
  asRequestError,
  getJson,
  MAX_PAGES,
  noContent,
  putJson,
  sendJson,
  type ApiRequestError,
  type Fetch,
} from '../../api/client.ts'
import type { WorkspaceStore } from '../../sync/store.ts'
import { shortId } from '../../ui/actor.ts'
/** CommentList's states (kept here: ESLint's type checker does not read .vue files). */
export type CommentListState = 'ready' | 'loading' | 'error' | 'no-permission' | 'not-found'
import { viewerOf } from '../hub-settings/access.ts'
import { newItemId } from '../hub/useItems.ts'

// An item's comments on its page (M6-08): read from `GET /items/:itemId/comments`, kept in the
// workspace store with the feed's comment changes (D96), and written through the comment and
// reaction routes (D93 to D98). Principals are named from each response's `principals` (D106);
// the feed names none, so a change naming someone the page cannot name reads the list again.

export type CommentWrite = 'post' | 'edit' | 'delete' | 'react'
export type WriteOutcome = { ok: true } | { ok: false; message: string; error: ApiRequestError }

/** What the reader may do with comments here (D95), or `null` while the reader is unknown. */
export interface CommentAccess {
  /** The reader's principal ID in this workspace. */
  me: string | null
  comment: boolean
  react: boolean
  edit: (comment: Comment) => boolean
  remove: (comment: Comment) => boolean
}

/**
 * The reader's comment rights from core's `can()` (D95): commenters and up comment, react and
 * edit or delete their own; hub admins delete anyone's. `null` until both the reader and their
 * hub role are known, so neither the composer nor the viewer's note shows before then.
 */
export function commentAccess(
  me: Me | null | undefined,
  workspaceId: string,
  hubRole: HubRole | undefined,
): CommentAccess | null {
  if (me === undefined || hubRole === undefined) return null
  const viewer = viewerOf(me, workspaceId)
  const hubGrant = hubRole
  const allows = (decision: string) => decision === 'allow'
  return {
    me: viewer?.id ?? null,
    comment: !!viewer && allows(can(viewer, 'comment.create', { hubGrant })),
    react: !!viewer && allows(can(viewer, 'comment.react', { hubGrant })),
    edit: (c) =>
      !!viewer && allows(can(viewer, 'comment.editOwn', { hubGrant, authorId: c.author })),
    remove: (c) =>
      !!viewer && allows(can(viewer, 'comment.delete', { hubGrant, authorId: c.author })),
  }
}

const FAILED: Record<CommentWrite, string> = {
  post: 'Your comment was not posted.',
  edit: 'Your change was not saved.',
  delete: 'The comment was not deleted.',
  react: 'Your reaction was not saved.',
}

const FORBIDDEN: Record<CommentWrite, string> = {
  post: 'Your role in this hub does not allow commenting.',
  edit: 'Only its author can edit a comment.',
  delete: 'Only its author or a hub admin can delete a comment.',
  react: 'Your role in this hub does not allow reacting.',
}

/** UTF-8 bytes of a body's compact JSON, as the server counts them (D93). */
export const commentBytes = (body: CommentBody) =>
  new TextEncoder().encode(JSON.stringify(body)).length

/**
 * Why a comment write was refused, in words. The API's refusals of a body (more than
 * `MAX_COMMENT_MENTIONS` mentions, more than `COMMENT_MAX_BYTES`, an unknown or removed
 * principal) say what to change; a write to a deleted comment (409 `deleted`) says so. `name`
 * names a refused mention: by name where the page knows it, else by its short ID.
 */
export function commentRefusal(
  error: ApiRequestError,
  write: CommentWrite,
  body: CommentBody | null = null,
  name: (id: string) => string = shortId,
): string {
  const failed = FAILED[write]
  if (error.code === 'network') return `${failed} The server could not be reached. Try again.`
  if (error.code === 'deleted') {
    return write === 'delete'
      ? 'This comment was already deleted.'
      : `${failed} The comment was deleted in the meantime.`
  }
  if (error.code === 'invalid_mention') {
    const raw = error.body?.['ids']
    const ids = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []
    const who = ids.length ? `: ${ids.map(name).join(', ')}` : ''
    return `${failed} It mentions someone who is not an active member or agent of this workspace${who}. Remove the mention and try again.`
  }
  if (error.status === 400 && body) {
    const mentions = commentMentions(body).length
    if (mentions > MAX_COMMENT_MENTIONS) {
      return `${failed} A comment can mention at most ${String(MAX_COMMENT_MENTIONS)} people or agents, and this one mentions ${String(mentions)}.`
    }
    const bytes = commentBytes(body)
    if (bytes > COMMENT_MAX_BYTES) {
      const kib = (n: number) => (n / 1024).toFixed(1).replace(/\.0$/, '')
      return `${failed} A comment can be at most ${kib(COMMENT_MAX_BYTES)} KiB, and this one is ${kib(bytes)} KiB. Shorten it, or put long text in the item's description.`
    }
    return `${failed} ${error.message}`
  }
  if (error.isNoPermission && !error.isUnauthorized) return `${failed} ${FORBIDDEN[write]}`
  if (error.isNotFound) {
    return write === 'post'
      ? `${failed} This item is no longer available.`
      : `${failed} This comment is no longer available.`
  }
  return `${failed} ${error.message}`
}

/** What an open editor says when its comment was deleted before the edit was saved. */
export const DELETED_WHILE_EDITING = `${FAILED.edit} The comment was deleted in the meantime.`

/** The list's state for a failed first read: hidden and missing alike are not found (D45). */
const failedState = (error: ApiRequestError): CommentListState =>
  error.isNotFound ? 'not-found' : error.isNoPermission ? 'no-permission' : 'error'

/** How long a burst of changes naming unknown principals waits before the list is read again. */
export const NAMES_DELAY = 300

export interface CommentsOptions {
  store: WorkspaceStore
  fetchFn?: Fetch
  /** The item's hub, once known: a `resync` for it reads the list again. */
  hubId?: () => string | null
  /** Takes the names a response gives (D106). */
  remember?: (refs: readonly PrincipalRef[]) => void
  /** Whether the page can name a principal; a feed change naming one it cannot reads again. */
  isNamed?: (id: string) => boolean
  /** The reader's principal ID, for the tombstone of their own delete. */
  me?: () => string | null
  /**
   * Names a principal in a refusal (a 422 `invalid_mention`): its name where the page knows
   * it, else its short ID. Short IDs by default.
   */
  name?: (id: string) => string
  /** The list is already in the store (a root view's block data, D101): no first read. */
  loaded?: boolean
  /**
   * Comments older than this `seq` are left out of `comments`: a block shows its newest ones
   * until "Show more". All of them by default.
   */
  since?: () => number
  /**
   * Whether a `resync`, or a change naming someone the page cannot name, reads the whole list
   * again. A block's list comes from view data, whose own refetch covers both, so it rereads only
   * once expanded. Always by default.
   */
  reread?: () => boolean
}

/** The principals a comment shows by name: its author, its deleter and its mentions. */
export function shownPrincipals(comment: Comment): string[] {
  const ids = [comment.author, ...(comment.body ? commentMentions(comment.body) : [])]
  if (comment.deletedBy) ids.push(comment.deletedBy)
  return ids
}

export function useComments(workspaceId: string, itemId: string, options: CommentsOptions) {
  const {
    store,
    fetchFn = (...args) => fetch(...args),
    hubId = () => null,
    remember = () => undefined,
    isNamed = () => true,
    me = () => null,
    name = shortId,
    since = () => 0,
    reread = () => true,
  } = options
  const base = `/v1/workspaces/${encodeURIComponent(workspaceId)}`
  const listPath = `${base}/items/${encodeURIComponent(itemId)}/comments`
  const commentPath = (id: string) => `${base}/comments/${encodeURIComponent(id)}`

  const state = ref<CommentListState>(options.loaded ? 'ready' : 'loading')
  const comments = computed(() => {
    const from = since()
    const all = store.commentsOf(itemId)
    return from > 0 ? all.filter((c) => c.seq >= from) : all
  })
  /** The comment being edited in place, by ID. */
  const editing = ref<string | null>(null)
  /** Reaction writes on their way, by comment ID (CommentList's `pending`). */
  const pending = ref<Record<string, ReactionKind[]>>({})
  /** A refused reaction or delete, shown until dismissed or replaced. */
  const notice = ref<string | null>(null)

  let generation = 0
  /**
   * Reads the list, every page (oldest first), into the store. Keeps the list on a reread.
   * Known limit: it stops after `MAX_PAGES` pages (5,000 comments), which would leave out the
   * newest; far past D75's sizes. Resolves with the error of a failed read, else `null`.
   */
  async function load(): Promise<ApiRequestError | null> {
    const gen = ++generation
    const first = state.value !== 'ready'
    if (first) state.value = 'loading'
    try {
      let cursor: string | null = null
      for (let n = 0; n < MAX_PAGES; n++) {
        const query = new URLSearchParams({ limit: String(MAX_COMMENT_PAGE_LIMIT) })
        if (cursor) query.set('cursor', cursor)
        const page = await getJson(`${listPath}?${query.toString()}`, commentPageSchema, fetchFn)
        if (gen !== generation) return null
        remember(page.principals)
        for (const c of page.items) store.applyComment(c, page.seq)
        cursor = page.nextCursor
        if (!cursor) break
      }
      state.value = 'ready'
      return null
    } catch (thrown) {
      const error = asRequestError(thrown)
      if (gen !== generation) return error
      // A reread that fails keeps what is shown; the feed still brings changes.
      if (first) state.value = failedState(error)
      return error
    }
  }

  function take(result: CommentWriteResult) {
    remember(result.principals)
    store.applyComment(result.comment, result.seq)
  }

  // A post that failed keeps its mutation ID while the body stays the same, so a retry after a
  // lost answer is not posted twice (D59). Another body gets a new ID.
  let attempt: { key: string; id: string } | null = null

  async function post(body: CommentBody): Promise<WriteOutcome> {
    const key = JSON.stringify(body)
    const clientMutationId = attempt?.key === key ? attempt.id : newItemId()
    attempt = { key, id: clientMutationId }
    try {
      take(
        await sendJson(
          'POST',
          listPath,
          { body, clientMutationId },
          commentWriteResultSchema,
          fetchFn,
        ),
      )
      attempt = null
      return { ok: true }
    } catch (thrown) {
      const error = asRequestError(thrown)
      return { ok: false, message: commentRefusal(error, 'post', body, name), error }
    }
  }

  /** After a 409 `deleted`, the list is read again so the tombstone shows. */
  function refused(error: ApiRequestError) {
    if (error.code === 'deleted' || error.isNotFound) void load()
  }

  async function edit(commentId: string, body: CommentBody): Promise<WriteOutcome> {
    try {
      take(
        await sendJson(
          'PATCH',
          commentPath(commentId),
          { body },
          commentWriteResultSchema,
          fetchFn,
        ),
      )
      return { ok: true }
    } catch (thrown) {
      const error = asRequestError(thrown)
      refused(error)
      const message = commentRefusal(error, 'edit', body, name)
      // The comment turns into a tombstone, which takes the editor with it: the message goes
      // where it stays in view.
      if (error.code === 'deleted') {
        if (editing.value === commentId) editing.value = null
        notice.value = message
      }
      return { ok: false, message, error }
    }
  }

  async function remove(commentId: string): Promise<WriteOutcome> {
    try {
      await sendJson('DELETE', commentPath(commentId), undefined, noContent, fetchFn)
      // The reader's own delete closes their editor without a word: they asked for it.
      if (editing.value === commentId) editing.value = null
      store.markCommentDeleted(itemId, commentId, me() ?? undefined, new Date().toISOString())
      return { ok: true }
    } catch (thrown) {
      const error = asRequestError(thrown)
      refused(error)
      return { ok: false, message: commentRefusal(error, 'delete'), error }
    }
  }

  const setPending = (commentId: string, kinds: ReactionKind[]) => {
    const others = Object.entries(pending.value).filter(([id]) => id !== commentId)
    pending.value = Object.fromEntries(kinds.length ? [...others, [commentId, kinds]] : others)
  }

  /**
   * Adds or takes back the reader's reaction. The pill waits (`pending`) until the server
   * answers; the answer's comment is applied before `pending` clears, in the same tick, so a
   * pill added through React takes focus (CommentItem). A refusal shows as the notice.
   */
  async function react(commentId: string, kind: ReactionKind, on: boolean) {
    const waiting = pending.value[commentId] ?? []
    if (waiting.includes(kind)) return
    setPending(commentId, [...waiting, kind])
    notice.value = null
    const path = `${commentPath(commentId)}/reactions/${kind}`
    try {
      const result = on
        ? await putJson(path, undefined, commentWriteResultSchema, fetchFn)
        : await sendJson('DELETE', path, undefined, commentWriteResultSchema, fetchFn)
      take(result)
    } catch (thrown) {
      const error = asRequestError(thrown)
      refused(error)
      notice.value = commentRefusal(error, 'react')
    } finally {
      setPending(
        commentId,
        (pending.value[commentId] ?? []).filter((k) => k !== kind),
      )
    }
  }

  // The feed: comments arrive through the store. One that names someone the page cannot name
  // (a new agent, a mention) reads the list again for its `principals`, a burst costing one read.
  let timer: ReturnType<typeof setTimeout> | null = null
  function readSoon() {
    timer ??= setTimeout(() => {
      timer = null
      void load()
    }, NAMES_DELAY)
  }
  function onChange(change: CommentChange) {
    if (change.itemId !== itemId || !change.comment || state.value !== 'ready') return
    if (!reread()) return
    if (shownPrincipals(change.comment).some((id) => !isNamed(id))) readSoon()
  }
  // Deleted elsewhere while the reader edits it (the feed brings the tombstone first, the usual
  // case): the editor goes with the body, so the reader is told, as a 409 `deleted` does.
  const stopEditWatch = watch(
    () => {
      const id = editing.value
      return id ? store.commentsOf(itemId).find((c) => c.id === id)?.deletedAt : undefined
    },
    (deletedAt) => {
      if (deletedAt === undefined || editing.value === null) return
      editing.value = null
      notice.value = DELETED_WHILE_EDITING
    },
    { flush: 'sync' },
  )
  const stops = [
    stopEditWatch,
    store.on('comment', onChange),
    // Too much was missed: what the feed would have brought is read instead (D58).
    store.on('resync', (id) => {
      if (id === hubId() && state.value === 'ready' && reread()) void load()
    }),
  ]
  function stop() {
    if (timer !== null) clearTimeout(timer)
    timer = null
    generation++
    for (const s of stops) s()
  }
  if (getCurrentScope()) onScopeDispose(stop)

  return {
    state,
    comments,
    pending,
    notice,
    editing,
    dismiss: () => {
      notice.value = null
    },
    load,
    post,
    edit,
    remove,
    react,
    stop,
  }
}

export type Comments = ReturnType<typeof useComments>
