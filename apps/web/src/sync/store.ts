import type { Change, Comment, CommentChange, Item, ItemValues } from '@16bit/core'
import { computed, shallowReactive, type ComputedRef } from 'vue'
import { notifyUnauthorized } from '../api/client.ts'
import { createFeed, feedUrl, type FeedClient, type FeedHandlers, type FeedStatus } from './feed.ts'

// One normalised store per workspace and tab (D60): server items by ID, frozen and replaced,
// never mutated, under a pending layer of the reader's own writes that have not been confirmed.
// Every item that reaches it, from a read, a write response or the feed, goes through `apply`,
// which keeps an item only if its version is newer than the one held and never brings back an
// item that was deleted (D58).
//
// Comments (M6, D93, D96) sit beside items, by item, each with the workspace `seq` it is known
// as of: a read's `seq`, a write's, or the feed change's. A copy replaces the held one only when
// it is newer, a tombstone is final (D94), and an item's comments go with it: the feed never
// sends `comment: null` for them, only `item: null` for the item.

/** A write of the reader's own, shown before the server confirms it (D59). */
export type PendingWrite =
  | { kind: 'create'; mutationId: string; item: Readonly<Item> }
  | { kind: 'patch'; mutationId: string; values: ItemValues }
  | { kind: 'delete'; mutationId: string }

export interface StoreEvents {
  /** One change from the feed, after the store took it in. */
  change: (change: Change) => void
  hub: (hubId: string, version: number) => void
  accessLost: (hubId: string) => void
  resync: (hubId: string) => void
  /** One comment change from the feed, after the store took it in. */
  comment: (change: CommentChange) => void
}

/** A comment as held, with the workspace `seq` it is known as of. */
interface HeldComment {
  comment: Readonly<Comment>
  asOf: number
}

type Listeners = { [K in keyof StoreEvents]: Set<StoreEvents[K]> }

const freeze = (item: Item): Readonly<Item> =>
  Object.isFrozen(item)
    ? item
    : Object.freeze({ ...item, values: Object.freeze({ ...item.values }) })

export interface WorkspaceStore {
  workspaceId: string
  /**
   * The feed's connection state, `idle` when there is no feed. `offline` too while the socket is
   * open but a hub on screen is not live (a refused subscription, a resync whose reads failed).
   */
  status: ComputedRef<FeedStatus>
  /**
   * A held hub is not live although the socket may be: its subscription was refused, or its
   * reads after a resync failed. Cleared once a `changes` message names it again.
   */
  markBehind(hubId: string): void
  /** The server's copy, or `undefined` when unknown or deleted. */
  get(id: string): Readonly<Item> | undefined
  /** The item as shown: the server copy with pending writes applied. Hidden while being deleted. */
  view(id: string): Readonly<Item> | undefined
  /** Keeps `item` if it is newer than the copy held and not deleted. Returns whether it was kept. */
  apply(item: Item): boolean
  /** Records that an item is gone; nothing brings it back (D58). */
  tombstone(id: string): void
  isDeleted(id: string): boolean
  /**
   * Keeps `comment`, known as of `asOf`, if it is newer than the copy held. A tombstone is never
   * replaced by a live copy, and a deleted item takes no comments. Returns whether it was kept.
   */
  applyComment(comment: Comment, asOf: number): boolean
  /**
   * Shows the reader's own delete before the feed brings the tombstone (the delete answers 204
   * with no body). It stays at the `seq` held, so the feed's copy replaces it.
   */
  markCommentDeleted(itemId: string, commentId: string, by: string | undefined, at: string): void
  /** An item's comments, oldest first (by `seq`). */
  commentsOf(itemId: string): readonly Readonly<Comment>[]
  pending(id: string): readonly PendingWrite[]
  addPending(id: string, write: PendingWrite): void
  /** Drops one pending write, by its mutation ID. */
  dropPending(id: string, mutationId: string): void
  /** Drops pending writes of one kind (a 409 makes every queued patch stale). */
  dropPendingKind(id: string, kind: PendingWrite['kind']): void
  isCreating(id: string): boolean
  isSaving(id: string): boolean
  /**
   * Keeps a hub live while a view shows it. The first hold clears an earlier `access_lost`, so a
   * page opened again reads afresh. Returns the release.
   */
  hold(hubId: string): () => void
  /** A read of the hub at `seq` (D58): subscribes after it, if the hub is held and has a feed. */
  noteRead(hubId: string, seq: number | undefined): void
  /** The hub is subscribed, so held copies are kept up to date. */
  isLive(hubId: string): boolean
  /** The feed said the reader lost access to the hub (or the subscription was refused as missing). */
  isLost(hubId: string): boolean
  on<K extends keyof StoreEvents>(event: K, fn: StoreEvents[K]): () => void
  /** Feeds a `changes` message in, as the feed client does; exposed for tests. */
  receive(changes: readonly Change[]): void
  /** Feeds a `changes` message's comment changes in, after its item changes; for tests too. */
  receiveComments(changes: readonly CommentChange[]): void
  dispose(): void
}

export function createWorkspaceStore(
  workspaceId: string,
  makeFeed: ((handlers: FeedHandlers) => FeedClient) | null = null,
  /** The feed closed because the session ended (4401): sign in again. */
  onCredentialsEnded: () => void = () => undefined,
): WorkspaceStore {
  const server = shallowReactive(new Map<string, Readonly<Item>>())
  const deleted = shallowReactive(new Set<string>())
  const pendingWrites = shallowReactive(new Map<string, readonly PendingWrite[]>())
  const lost = shallowReactive(new Set<string>())
  const holds = new Map<string, number>()
  const listeners: Listeners = {
    change: new Set(),
    hub: new Set(),
    accessLost: new Set(),
    resync: new Set(),
    comment: new Set(),
  }
  const comments = shallowReactive(new Map<string, ReadonlyMap<string, HeldComment>>())

  function apply(item: Item): boolean {
    if (deleted.has(item.id)) return false
    const held = server.get(item.id)
    if (held && held.version >= item.version) return false
    server.set(item.id, freeze(item))
    return true
  }

  function tombstone(id: string) {
    deleted.add(id)
    server.delete(id)
    // Deleting an item deletes its comments (D94).
    comments.delete(id)
  }

  function putComment(itemId: string, held: HeldComment) {
    const next = new Map(comments.get(itemId))
    next.set(held.comment.id, held)
    comments.set(itemId, next)
  }

  function applyComment(comment: Comment, asOf: number): boolean {
    if (deleted.has(comment.itemId)) return false
    const held = comments.get(comment.itemId)?.get(comment.id)
    if (held) {
      if (held.asOf >= asOf) return false
      if (held.comment.deletedAt !== undefined && comment.deletedAt === undefined) return false
    }
    putComment(comment.itemId, { comment: Object.freeze({ ...comment }), asOf })
    return true
  }

  function markCommentDeleted(
    itemId: string,
    commentId: string,
    by: string | undefined,
    at: string,
  ) {
    const held = comments.get(itemId)?.get(commentId)
    if (!held || held.comment.deletedAt !== undefined) return
    const c = held.comment
    putComment(itemId, {
      comment: Object.freeze({
        id: c.id,
        itemId: c.itemId,
        hubId: c.hubId,
        seq: c.seq,
        author: c.author,
        createdAt: c.createdAt,
        body: null,
        markdown: null,
        deletedAt: at,
        ...(by ? { deletedBy: by } : {}),
        reactions: [],
      }),
      asOf: held.asOf,
    })
  }

  function removeComment(itemId: string, commentId: string) {
    const held = comments.get(itemId)
    if (!held?.has(commentId)) return
    const next = new Map(held)
    next.delete(commentId)
    comments.set(itemId, next)
  }

  function commentsOf(itemId: string): readonly Readonly<Comment>[] {
    const held = comments.get(itemId)
    if (!held) return []
    return [...held.values()].map((h) => h.comment).sort((a, b) => a.seq - b.seq)
  }

  function receiveComments(changes: readonly CommentChange[]) {
    for (const change of changes) {
      if (change.comment) applyComment(change.comment, change.seq)
      // Not sent today (an item's comments go with it), but the contract allows it.
      else removeComment(change.itemId, change.commentId)
      for (const fn of listeners.comment) fn(change)
    }
  }

  const pending = (id: string) => pendingWrites.get(id) ?? []

  function view(id: string): Readonly<Item> | undefined {
    const writes = pending(id)
    if (writes.length === 0) return server.get(id)
    if (writes.some((w) => w.kind === 'delete')) return undefined
    let item = server.get(id) ?? writes.find((w) => w.kind === 'create')?.item
    if (!item) return undefined
    const patches = writes.filter((w) => w.kind === 'patch')
    if (patches.length > 0) {
      const values = patches.reduce<ItemValues>((acc, w) => ({ ...acc, ...w.values }), item.values)
      item = Object.freeze({ ...item, values })
    }
    return item
  }

  function setPending(id: string, writes: readonly PendingWrite[]) {
    if (writes.length === 0) pendingWrites.delete(id)
    else pendingWrites.set(id, Object.freeze([...writes]))
  }

  function receive(changes: readonly Change[]) {
    for (const change of changes) {
      // The item as it is now, or gone (D58). Applied like any read: versions and tombstones
      // decide, so the echo of the reader's own write changes nothing it has not already shown.
      if (change.item) apply(change.item)
      else tombstone(change.itemId)
      for (const fn of listeners.change) fn(change)
    }
  }

  const behind = shallowReactive(new Set<string>())

  const feed = makeFeed
    ? makeFeed({
        changes: (message) => {
          for (const hubId of message.hubIds) behind.delete(hubId)
          receive(message.changes)
          receiveComments(message.comments ?? [])
        },
        hub: (hubId, version) => {
          for (const fn of listeners.hub) fn(hubId, version)
        },
        accessLost: (hubId) => {
          lost.add(hubId)
          for (const fn of listeners.accessLost) fn(hubId)
        },
        resync: (hubId) => {
          for (const fn of listeners.resync) fn(hubId)
        },
        // `too_many_subscriptions`: the hub is not live; the next read subscribes it again.
        refused: (hubId) => {
          if (holds.has(hubId)) behind.add(hubId)
        },
        credentialsEnded: onCredentialsEnded,
      })
    : null

  return {
    workspaceId,
    status: computed(() => {
      const status = feed?.status.value ?? 'idle'
      return status === 'online' && behind.size > 0 ? 'offline' : status
    }),
    markBehind: (hubId) => {
      if (holds.has(hubId)) behind.add(hubId)
    },
    get: (id) => server.get(id),
    view,
    apply,
    tombstone,
    isDeleted: (id) => deleted.has(id),
    applyComment,
    markCommentDeleted,
    commentsOf,
    pending,
    addPending: (id, write) => {
      setPending(id, [...pending(id), write])
    },
    dropPending: (id, mutationId) => {
      setPending(
        id,
        pending(id).filter((w) => w.mutationId !== mutationId),
      )
    },
    dropPendingKind: (id, kind) => {
      setPending(
        id,
        pending(id).filter((w) => w.kind !== kind),
      )
    },
    isCreating: (id) => pending(id).some((w) => w.kind === 'create'),
    isSaving: (id) => pending(id).length > 0,
    hold(hubId) {
      const count = holds.get(hubId) ?? 0
      if (count === 0) lost.delete(hubId)
      holds.set(hubId, count + 1)
      let released = false
      return () => {
        if (released) return
        released = true
        const left = (holds.get(hubId) ?? 1) - 1
        if (left > 0) {
          holds.set(hubId, left)
          return
        }
        holds.delete(hubId)
        behind.delete(hubId)
        feed?.untrack(hubId)
      }
    },
    noteRead(hubId, seq) {
      // No `seq` (an API from before M3-03) means nothing to subscribe from: no live updates.
      if (seq === undefined || !feed || !holds.has(hubId) || lost.has(hubId)) return
      feed.track(hubId, seq)
    },
    isLive: (hubId) => feed?.isTracked(hubId) ?? false,
    isLost: (hubId) => lost.has(hubId),
    on(event, fn) {
      const set = listeners[event] as Set<typeof fn>
      set.add(fn)
      return () => set.delete(fn)
    },
    receive,
    receiveComments,
    dispose: () => feed?.close(),
  }
}

const stores = new Map<string, WorkspaceStore>()

type MakeFeed = (workspaceId: string, handlers: FeedHandlers) => FeedClient

const browserFeed: MakeFeed | null =
  typeof WebSocket !== 'undefined' && typeof location !== 'undefined'
    ? (workspaceId, handlers) => createFeed(feedUrl(workspaceId, location), handlers)
    : null

/**
 * The tab's store for a workspace, with a feed on the page's origin when there is a browser.
 * `makeFeed` is for tests.
 */
export function workspaceStore(
  workspaceId: string,
  makeFeed: MakeFeed | null = browserFeed,
): WorkspaceStore {
  let store = stores.get(workspaceId)
  if (!store) {
    store = createWorkspaceStore(
      workspaceId,
      makeFeed ? (handlers) => makeFeed(workspaceId, handlers) : null,
      // The socket closed with 4401: the session ended. Nothing held may outlive it (the next
      // person to sign in on this tab may be someone else), so every store goes before sign-in.
      () => {
        resetWorkspaceStores()
        notifyUnauthorized()
      },
    )
    stores.set(workspaceId, store)
  }
  return store
}

/**
 * Drops every store and closes their feeds. Called when the session ends (sign-out, a 401, a
 * feed closed with 4401), so the next sign-in starts with fresh stores and a live feed.
 */
export function resetWorkspaceStores() {
  for (const store of stores.values()) store.dispose()
  stores.clear()
}
