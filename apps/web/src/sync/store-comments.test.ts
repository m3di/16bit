import type { Comment } from '@16bit/core'
import { describe, expect, it, vi } from 'vitest'
import { watchEffect } from 'vue'
import { item } from '../views/hub/fixtures.test-utils.ts'
import { liveStore } from './fake-feed.test-utils.ts'
import { createWorkspaceStore } from './store.ts'

// The store's handling of comment changes (M6-08): reads, write answers and the feed, by `seq`.

const MINE = '6f1c1f9e-8f53-4a4e-9a57-1d2b8c3e4f50'

const comment = (id: string, seq: number, text = id, over: Partial<Comment> = {}): Comment => ({
  id,
  itemId: 'i1',
  hubId: 'bld',
  seq,
  author: 'p1',
  body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
  markdown: text,
  createdAt: '2026-12-01T10:00:00.000Z',
  reactions: [],
  ...over,
})
const tombstoneOf = (c: Comment, by = 'p1'): Comment => ({
  ...c,
  body: null,
  markdown: null,
  deletedAt: '2026-12-01T11:00:00.000Z',
  deletedBy: by,
  reactions: [],
})
const texts = (list: readonly Comment[]) => list.map((c) => c.markdown)

describe('workspace store: comments', () => {
  it('lists an item’s comments oldest first, by seq', () => {
    const store = createWorkspaceStore('w')
    store.applyComment(comment('c2', 7), 9)
    store.applyComment(comment('c1', 4), 9)
    store.applyComment({ ...comment('c3', 5), itemId: 'i2' }, 9)
    expect(store.commentsOf('i1').map((c) => c.id)).toEqual(['c1', 'c2'])
    expect(store.commentsOf('i2').map((c) => c.id)).toEqual(['c3'])
    expect(store.commentsOf('i3')).toEqual([])
  })

  it('keeps a copy only when it is known as of a newer seq', () => {
    const store = createWorkspaceStore('w')
    expect(store.applyComment(comment('c1', 4, 'read'), 10)).toBe(true)
    // A feed change older than the read, arriving late, changes nothing.
    expect(store.applyComment(comment('c1', 4, 'older'), 8)).toBe(false)
    expect(store.applyComment(comment('c1', 4, 'same'), 10)).toBe(false)
    expect(texts(store.commentsOf('i1'))).toEqual(['read'])
    expect(store.applyComment(comment('c1', 4, 'edited'), 12)).toBe(true)
    expect(texts(store.commentsOf('i1'))).toEqual(['edited'])
  })

  it('never brings a deleted comment back', () => {
    const store = createWorkspaceStore('w')
    const c = comment('c1', 4)
    store.applyComment(tombstoneOf(c), 10)
    expect(store.applyComment(comment('c1', 4, 'alive'), 11)).toBe(false)
    expect(store.commentsOf('i1')[0]?.deletedAt).toBeDefined()
  })

  it('shows the reader’s own delete until the feed brings the tombstone', () => {
    const store = createWorkspaceStore('w')
    store.applyComment(
      comment('c1', 4, 'x', { editedAt: '2026-12-01T10:30:00.000Z', reactions: [] }),
      6,
    )
    store.markCommentDeleted('i1', 'c1', 'p1', '2026-12-01T12:00:00.000Z')
    const shown = store.commentsOf('i1')[0]
    expect(shown).toMatchObject({ body: null, markdown: null, deletedBy: 'p1', reactions: [] })
    expect(shown?.editedAt).toBeUndefined()
    // A change from before the delete does not undo it; the real tombstone replaces it.
    expect(store.applyComment(comment('c1', 4, 'late'), 6)).toBe(false)
    expect(store.applyComment(tombstoneOf(comment('c1', 4)), 7)).toBe(true)
    expect(store.commentsOf('i1')[0]?.deletedAt).toBe('2026-12-01T11:00:00.000Z')
  })

  it('leaves the deleter out of its own delete when the reader is not known', () => {
    const store = createWorkspaceStore('w')
    store.applyComment(comment('c1', 4), 6)
    store.markCommentDeleted('i1', 'c1', undefined, '2026-12-01T12:00:00.000Z')
    const shown = store.commentsOf('i1')[0]
    expect(shown?.deletedAt).toBe('2026-12-01T12:00:00.000Z')
    expect(shown && 'deletedBy' in shown).toBe(false)
  })

  it('drops an item’s comments when the item is deleted, and takes none after', () => {
    const store = createWorkspaceStore('w')
    store.apply(item('i1', 1, { title: 'A' }, 1))
    store.applyComment(comment('c1', 4), 5)
    store.tombstone('i1')
    expect(store.commentsOf('i1')).toEqual([])
    expect(store.applyComment(comment('c2', 6), 7)).toBe(false)
    expect(store.commentsOf('i1')).toEqual([])
  })

  it('tells views when an item’s comments change', () => {
    const store = createWorkspaceStore('w')
    const seen: string[][] = []
    watchEffect(() => seen.push(store.commentsOf('i1').map((c) => c.id)), { flush: 'sync' })
    store.applyComment(comment('c1', 4), 5)
    store.applyComment(comment('c1', 4), 5)
    store.applyComment(comment('c2', 6), 6)
    expect(seen).toEqual([[], ['c1'], ['c1', 'c2']])
  })
})

describe('workspace store: comment changes on the feed', () => {
  function live() {
    const { store, socket } = liveStore()
    store.hold('bld')
    store.noteRead('bld', 1)
    socket()?.open()
    return { store, socket }
  }

  it('applies creates, edits, reactions and deletes, and tells listeners', () => {
    const { store, socket } = live()
    const events = vi.fn()
    store.on('comment', events)
    const c = comment('c1', 3, 'first')
    socket()?.push({
      type: 'changes',
      seq: 6,
      hubIds: ['bld'],
      changes: [],
      comments: [
        { seq: 3, hubId: 'bld', itemId: 'i1', commentId: 'c1', comment: c, clientMutationId: MINE },
        {
          seq: 5,
          hubId: 'bld',
          itemId: 'i1',
          commentId: 'c2',
          comment: comment('c2', 5, 'second', { reactions: [{ kind: 'agree', by: ['p2'] }] }),
        },
      ],
    })
    expect(texts(store.commentsOf('i1'))).toEqual(['first', 'second'])
    expect(store.commentsOf('i1')[1]?.reactions).toEqual([{ kind: 'agree', by: ['p2'] }])
    expect(events).toHaveBeenCalledTimes(2)

    socket()?.push({
      type: 'changes',
      seq: 8,
      hubIds: ['bld'],
      changes: [],
      comments: [{ seq: 8, hubId: 'bld', itemId: 'i1', commentId: 'c1', comment: tombstoneOf(c) }],
    })
    expect(store.commentsOf('i1')[0]?.deletedAt).toBeDefined()
  })

  it('takes a message without comments, as the server sends when there are none', () => {
    const { store, socket } = live()
    store.applyComment(comment('c1', 3), 3)
    socket()?.push({ type: 'changes', seq: 4, hubIds: ['bld'], changes: [] })
    expect(store.commentsOf('i1')).toHaveLength(1)
  })

  it('drops the comments of an item deleted in the same message, items being applied first', () => {
    const { store, socket } = live()
    store.apply(item('i1', 1, { title: 'A' }, 1))
    store.applyComment(comment('c1', 2), 2)
    socket()?.push({
      type: 'changes',
      seq: 9,
      hubIds: ['bld'],
      changes: [{ seq: 9, hubId: 'bld', itemId: 'i1', item: null }],
      // A reaction just before the delete, collapsed into the same batch.
      comments: [
        {
          seq: 8,
          hubId: 'bld',
          itemId: 'i1',
          commentId: 'c1',
          comment: comment('c1', 2, 'x', { reactions: [{ kind: 'seen', by: ['p2'] }] }),
        },
      ],
    })
    expect(store.isDeleted('i1')).toBe(true)
    expect(store.commentsOf('i1')).toEqual([])
  })

  it('refuses a comment change for a deleted item that comes in a later message', () => {
    const { store, socket } = live()
    store.applyComment(comment('c1', 2), 2)
    socket()?.push({
      type: 'changes',
      seq: 9,
      hubIds: ['bld'],
      changes: [{ seq: 9, hubId: 'bld', itemId: 'i1', item: null }],
    })
    socket()?.push({
      type: 'changes',
      seq: 10,
      hubIds: ['bld'],
      changes: [],
      comments: [
        { seq: 10, hubId: 'bld', itemId: 'i1', commentId: 'c2', comment: comment('c2', 10) },
      ],
    })
    expect(store.commentsOf('i1')).toEqual([])
  })

  it('removes a comment the change says is gone', () => {
    const { store, socket } = live()
    store.applyComment(comment('c1', 2), 2)
    socket()?.push({
      type: 'changes',
      seq: 4,
      hubIds: ['bld'],
      changes: [],
      comments: [{ seq: 4, hubId: 'bld', itemId: 'i1', commentId: 'c1', comment: null }],
    })
    expect(store.commentsOf('i1')).toEqual([])
  })
})
