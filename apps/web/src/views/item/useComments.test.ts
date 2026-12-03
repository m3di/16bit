import type { Comment, CommentBody, CommentInline, Me } from '@16bit/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { ApiRequestError } from '../../api/client.ts'
import { liveStore } from '../../sync/fake-feed.test-utils.ts'
import { createWorkspaceStore, type WorkspaceStore } from '../../sync/store.ts'
import { fakeApi, json } from '../hub/fixtures.test-utils.ts'
import { commentAccess, commentRefusal, NAMES_DELAY, useComments } from './useComments.ts'

const text = (t: string): CommentInline => ({ type: 'text', text: t })
const mention = (id: string): CommentInline => ({ type: 'mention', attrs: { id } })
const doc = (...content: CommentInline[]): CommentBody => ({
  type: 'doc',
  content: [{ type: 'paragraph', content }],
})

const comment = (id: string, seq: number, over: Partial<Comment> = {}): Comment => ({
  id,
  itemId: 'i1',
  hubId: 'bld',
  seq,
  author: 'p1',
  body: doc(text(id)),
  markdown: id,
  createdAt: '2026-12-01T10:00:00.000Z',
  reactions: [],
  ...over,
})
const SARA = { id: 'p1', name: 'Sara', kind: 'user' as const }
const page = (items: Comment[], seq: number, nextCursor: string | null = null) =>
  json({ items, nextCursor, seq, principals: [SARA] })
const written = (c: Comment, seq: number) => json({ comment: c, seq, principals: [SARA] })

function setup(
  handler: Parameters<typeof fakeApi>[0],
  isNamed: (id: string) => boolean = () => true,
  store: WorkspaceStore = createWorkspaceStore('w'),
) {
  const api = fakeApi(handler)
  const remember = vi.fn()
  const scope = effectScope()
  const c = scope.run(() =>
    useComments('w', 'i1', {
      store,
      fetchFn: api.fetchFn,
      hubId: () => 'bld',
      remember,
      isNamed,
      me: () => 'p1',
    }),
  )
  if (!c) throw new Error('scope')
  return {
    api,
    store,
    remember,
    c,
    stop: () => {
      scope.stop()
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('useComments: reading', () => {
  it('reads every page oldest first into the store and names their principals', async () => {
    const { api, c, remember } = setup((call) =>
      call.path.includes('cursor=n1')
        ? page([comment('c2', 6)], 9)
        : page([comment('c1', 4)], 8, 'n1'),
    )
    await c.load()
    expect(api.calls[0]?.path).toBe('/v1/workspaces/w/items/i1/comments?limit=100')
    expect(api.calls[1]?.path).toBe('/v1/workspaces/w/items/i1/comments?limit=100&cursor=n1')
    expect(c.state.value).toBe('ready')
    expect(c.comments.value.map((x) => x.id)).toEqual(['c1', 'c2'])
    expect(remember).toHaveBeenCalledWith([SARA])
  })

  it('shows a first read’s failure as the list’s state', async () => {
    for (const [status, error, state] of [
      [404, 'not_found', 'not-found'],
      [403, 'forbidden', 'no-permission'],
      [500, 'internal', 'error'],
    ] as const) {
      const { c } = setup(() => json({ error, message: 'No' }, status))
      await c.load()
      expect(c.state.value).toBe(state)
    }
  })

  it('keeps the list when a reread fails', async () => {
    let fail = false
    const { c } = setup(() =>
      fail ? json({ error: 'internal', message: 'Down' }, 500) : page([comment('c1', 4)], 8),
    )
    await c.load()
    fail = true
    await c.load()
    expect(c.state.value).toBe('ready')
    expect(c.comments.value).toHaveLength(1)
  })

  it('reads again when a feed change names someone the page cannot name', async () => {
    vi.useFakeTimers()
    let reads = 0
    const { c, store } = setup(
      () => {
        reads++
        return page([comment('c1', 4)], 8)
      },
      (id) => id === 'p1',
    )
    await c.load()
    const change = (over: Partial<Comment>, seq: number) => ({
      seq,
      hubId: 'bld',
      itemId: 'i1',
      commentId: 'c2',
      comment: comment('c2', 9, over),
    })
    // Named author, no mentions: nothing to read.
    store.receiveComments([change({}, 9)])
    await vi.advanceTimersByTimeAsync(NAMES_DELAY)
    expect(reads).toBe(1)
    // An agent nobody named, mentioned twice in one burst: one read.
    store.receiveComments([
      change({ body: doc(text('hi '), mention('agent-qa')) }, 10),
      change({ author: 'agent-qa' }, 11),
    ])
    await vi.advanceTimersByTimeAsync(NAMES_DELAY)
    expect(reads).toBe(2)
  })

  it('reads again after a resync of its hub', async () => {
    let reads = 0
    const live = liveStore()
    live.store.hold('bld')
    live.store.noteRead('bld', 1)
    live.socket()?.open()
    const { c } = setup(
      () => {
        reads++
        return page([], 8)
      },
      undefined,
      live.store,
    )
    await c.load()
    live.socket()?.push({ type: 'resync', hubId: 'other' })
    expect(reads).toBe(1)
    live.socket()?.push({ type: 'resync', hubId: 'bld' })
    await vi.waitFor(() => {
      expect(reads).toBe(2)
    })
  })

  it('stops listening when its scope ends', async () => {
    vi.useFakeTimers()
    let reads = 0
    const { c, store, stop } = setup(
      () => {
        reads++
        return page([], 8)
      },
      () => false,
    )
    await c.load()
    stop()
    store.receiveComments([
      { seq: 9, hubId: 'bld', itemId: 'i1', commentId: 'c2', comment: comment('c2', 9) },
    ])
    await vi.advanceTimersByTimeAsync(NAMES_DELAY)
    expect(reads).toBe(1)
  })
})

describe('useComments: writing', () => {
  it('posts with a clientMutationId, kept for a retry of the same body only', async () => {
    let fail = true
    const { api, c } = setup((call) => {
      if (call.method === 'GET') return page([], 8)
      if (fail) return Promise.reject(new TypeError('offline'))
      return written(comment('c9', 12), 12)
    })
    await c.load()
    const body = doc(text('Hello'))
    const first = await c.post(body)
    expect(first.ok).toBe(false)
    fail = false
    expect((await c.post(body)).ok).toBe(true)
    const posts = api.calls.filter((x) => x.method === 'POST')
    const ids = posts.map((x) => (x.body as { clientMutationId: string }).clientMutationId)
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/)
    expect(ids[1]).toBe(ids[0])
    expect(posts[0]?.body).toMatchObject({ body })
    expect(c.comments.value.map((x) => x.id)).toEqual(['c9'])
    // A new comment after that gets a new ID.
    await c.post(doc(text('Again')))
    const third = api.calls.filter((x) => x.method === 'POST')[2]
    expect((third?.body as { clientMutationId: string }).clientMutationId).not.toBe(ids[0])
  })

  it('edits, and shows the server’s comment', async () => {
    const { api, c, store } = setup((call) =>
      call.method === 'PATCH'
        ? written(comment('c1', 4, { markdown: 'new', editedAt: '2026-12-01T11:00:00.000Z' }), 13)
        : page([comment('c1', 4)], 8),
    )
    await c.load()
    expect((await c.edit('c1', doc(text('new')))).ok).toBe(true)
    expect(api.calls.at(-1)).toMatchObject({
      method: 'PATCH',
      path: '/v1/workspaces/w/comments/c1',
    })
    expect(store.commentsOf('i1')[0]?.markdown).toBe('new')
  })

  it('reads the list again when an edit meets a deleted comment (409 deleted)', async () => {
    let reads = 0
    const { c } = setup((call) => {
      if (call.method === 'PATCH') return json({ error: 'deleted', message: 'Deleted' }, 409)
      reads++
      return page(
        [
          comment(
            'c1',
            4,
            reads > 1
              ? {
                  body: null,
                  markdown: null,
                  deletedAt: '2026-12-01T12:00:00.000Z',
                  deletedBy: 'p2',
                }
              : {},
          ),
        ],
        8 + reads,
      )
    })
    await c.load()
    const result = await c.edit('c1', doc(text('new')))
    expect(result).toMatchObject({
      ok: false,
      message: 'Your change was not saved. The comment was deleted in the meantime.',
    })
    // The tombstone has no body for the editor, so the message goes to the notice, which stays.
    expect(c.notice.value).toBe(
      'Your change was not saved. The comment was deleted in the meantime.',
    )
    await vi.waitFor(() => {
      expect(c.comments.value[0]?.deletedAt).toBeDefined()
    })
  })

  it('keeps an edit’s other refusals out of the notice: the editor shows them', async () => {
    const { c } = setup((call) =>
      call.method === 'PATCH'
        ? json({ error: 'forbidden', message: 'No' }, 403)
        : page([comment('c1', 4)], 8),
    )
    await c.load()
    expect((await c.edit('c1', doc(text('new')))).ok).toBe(false)
    expect(c.notice.value).toBeNull()
  })

  it('shows its own delete as a tombstone at once', async () => {
    const { api, c } = setup((call) =>
      call.method === 'DELETE' ? new Response(null, { status: 204 }) : page([comment('c1', 4)], 8),
    )
    await c.load()
    expect((await c.remove('c1')).ok).toBe(true)
    expect(api.calls.at(-1)).toMatchObject({
      method: 'DELETE',
      path: '/v1/workspaces/w/comments/c1',
    })
    expect(c.comments.value[0]).toMatchObject({ body: null, deletedBy: 'p1' })
  })

  it('reacts: the pill waits, then shows the answer in the same tick as it stops waiting', async () => {
    let answer: (r: Response) => void = () => undefined
    const { api, c } = setup((call) =>
      call.method === 'PUT'
        ? new Promise<Response>((resolve) => (answer = resolve))
        : page([comment('c1', 4)], 8),
    )
    await c.load()
    const done = c.react('c1', 'agree', true)
    expect(c.pending.value).toEqual({ c1: ['agree'] })
    // A second press while it waits sends nothing.
    void c.react('c1', 'agree', true)
    expect(api.calls.filter((x) => x.method === 'PUT')).toHaveLength(1)
    answer(written(comment('c1', 4, { reactions: [{ kind: 'agree', by: ['p1'] }] }), 14))
    await done
    expect(c.pending.value).toEqual({})
    expect(c.comments.value[0]?.reactions).toEqual([{ kind: 'agree', by: ['p1'] }])
    expect(api.calls.at(-1)?.path).toBe('/v1/workspaces/w/comments/c1/reactions/agree')
  })

  it('takes a reaction back with DELETE, and shows a refusal as the notice', async () => {
    const { api, c } = setup((call) =>
      call.method === 'DELETE'
        ? json({ error: 'forbidden', message: 'No' }, 403)
        : page([comment('c1', 4, { reactions: [{ kind: 'seen', by: ['p1'] }] })], 8),
    )
    await c.load()
    await c.react('c1', 'seen', false)
    expect(api.calls.at(-1)).toMatchObject({ method: 'DELETE' })
    expect(c.pending.value).toEqual({})
    expect(c.notice.value).toBe(
      'Your reaction was not saved. Your role in this hub does not allow reacting.',
    )
    expect(c.comments.value[0]?.reactions).toEqual([{ kind: 'seen', by: ['p1'] }])
  })
})

describe('useComments: an edit open while the comment goes (QA on PR 378)', () => {
  const tombstone = (id: string, seq: number) =>
    comment(id, seq, {
      body: null,
      markdown: null,
      deletedAt: '2026-12-01T12:00:00.000Z',
      deletedBy: 'p2',
    })

  it('closes the editor and says so when the feed brings the delete first', async () => {
    const { c, store } = setup(() => page([comment('c1', 4), comment('c2', 5)], 8))
    await c.load()
    c.editing.value = 'c1'
    // A delete of another comment leaves the editor alone.
    store.receiveComments([
      { seq: 9, hubId: 'bld', itemId: 'i1', commentId: 'c2', comment: tombstone('c2', 5) },
    ])
    expect(c.editing.value).toBe('c1')
    expect(c.notice.value).toBeNull()
    store.receiveComments([
      { seq: 10, hubId: 'bld', itemId: 'i1', commentId: 'c1', comment: tombstone('c1', 4) },
    ])
    expect(c.editing.value).toBeNull()
    // The same words as a 409 `deleted` on Save.
    expect(c.notice.value).toBe(
      'Your change was not saved. The comment was deleted in the meantime.',
    )
  })

  it('closes the editor without a notice for the reader’s own delete', async () => {
    const { c } = setup((call) =>
      call.method === 'DELETE' ? new Response(null, { status: 204 }) : page([comment('c1', 4)], 8),
    )
    await c.load()
    c.editing.value = 'c1'
    expect((await c.remove('c1')).ok).toBe(true)
    expect(c.editing.value).toBeNull()
    expect(c.notice.value).toBeNull()
  })

  it('closes the editor on a 409 `deleted` too, with the notice', async () => {
    const { c } = setup((call) =>
      call.method === 'PATCH'
        ? json({ error: 'deleted', message: 'Deleted' }, 409)
        : page([comment('c1', 4)], 8),
    )
    await c.load()
    c.editing.value = 'c1'
    await c.edit('c1', doc(text('new')))
    expect(c.editing.value).toBeNull()
    expect(c.notice.value).toBe(
      'Your change was not saved. The comment was deleted in the meantime.',
    )
  })
})

describe('useComments: naming a refused mention (QA on PR 378)', () => {
  const refusal = () =>
    json({ error: 'invalid_mention', message: 'No', ids: ['p-leo', 'gone-12345'] }, 422)

  it('names the principals the page knows, and gives a short ID for the others', async () => {
    const api = fakeApi(refusal)
    const scope = effectScope()
    const c = scope.run(() =>
      useComments('w', 'i1', {
        store: createWorkspaceStore('w'),
        fetchFn: api.fetchFn,
        name: (id) => (id === 'p-leo' ? 'Leo' : id.slice(0, 8)),
      }),
    )
    const result = await c?.post(doc(mention('p-leo'), mention('gone-12345')))
    expect(result).toMatchObject({
      ok: false,
      message:
        'Your comment was not posted. It mentions someone who is not an active member or agent of this workspace: Leo, gone-123. Remove the mention and try again.',
    })
    scope.stop()
  })

  it('gives short IDs when the page names nobody', async () => {
    const api = fakeApi(refusal)
    const scope = effectScope()
    const c = scope.run(() =>
      useComments('w', 'i1', { store: createWorkspaceStore('w'), fetchFn: api.fetchFn }),
    )
    const result = await c?.edit('c1', doc(mention('gone-12345')))
    expect(result && !result.ok && result.message).toContain(': p-leo, gone-123. Remove')
    scope.stop()
  })
})

describe('useComments: a block’s comments (D101)', () => {
  it('starts ready on what is in the store, newest from `since`, and reads the rest on ask', async () => {
    const store = createWorkspaceStore('w')
    store.applyComment(comment('c2', 6), 9)
    store.applyComment(comment('c3', 7), 9)
    const api = fakeApi(() => page([comment('c1', 4), comment('c2', 6), comment('c3', 7)], 10))
    let since = 6
    const scope = effectScope()
    const c = scope.run(() =>
      useComments('w', 'i1', {
        store,
        fetchFn: api.fetchFn,
        loaded: true,
        since: () => since,
      }),
    )
    if (!c) throw new Error('scope')
    expect(c.state.value).toBe('ready')
    expect(api.calls).toHaveLength(0)
    expect(c.comments.value.map((x) => x.id)).toEqual(['c2', 'c3'])
    expect(await c.load()).toBeNull()
    since = 0
    // `since` is read when the list is: a new store copy recomputes it.
    store.applyComment(comment('c3', 7, { markdown: 'again' }), 11)
    expect(c.comments.value.map((x) => x.id)).toEqual(['c1', 'c2', 'c3'])
    scope.stop()
  })

  it('leaves rereads to the view data until the block is expanded', async () => {
    vi.useFakeTimers()
    const live = liveStore()
    live.store.hold('bld')
    live.store.noteRead('bld', 1)
    live.socket()?.open()
    live.store.applyComment(comment('c1', 4), 8)
    const api = fakeApi(() => page([comment('c1', 4)], 20))
    let expanded = false
    const scope = effectScope()
    scope.run(() =>
      useComments('w', 'i1', {
        store: live.store,
        fetchFn: api.fetchFn,
        hubId: () => 'bld',
        isNamed: (id) => id === 'p1',
        loaded: true,
        reread: () => expanded,
      }),
    )
    const unnamed = (seq: number) => {
      live.store.receiveComments([
        {
          seq,
          hubId: 'bld',
          itemId: 'i1',
          commentId: `c${String(seq)}`,
          comment: comment(`c${String(seq)}`, seq, { author: 'agent-qa' }),
        },
      ])
    }
    live.socket()?.push({ type: 'resync', hubId: 'bld' })
    unnamed(9)
    await vi.advanceTimersByTimeAsync(NAMES_DELAY)
    expect(api.calls).toHaveLength(0)
    // Expanded: both read the list again, as on the item page.
    expanded = true
    live.socket()?.push({ type: 'resync', hubId: 'bld' })
    await vi.advanceTimersByTimeAsync(0)
    expect(api.calls).toHaveLength(1)
    unnamed(10)
    await vi.advanceTimersByTimeAsync(NAMES_DELAY)
    expect(api.calls).toHaveLength(2)
    expect(api.calls.every((x) => x.path.startsWith('/v1/workspaces/w/items/i1/comments'))).toBe(
      true,
    )
    scope.stop()
  })

  it('answers a failed read with its error and keeps the list', async () => {
    const store = createWorkspaceStore('w')
    store.applyComment(comment('c2', 6), 9)
    const api = fakeApi(() => json({ error: 'internal', message: 'Down' }, 500))
    const scope = effectScope()
    const c = scope.run(() => useComments('w', 'i1', { store, fetchFn: api.fetchFn, loaded: true }))
    const error = await c?.load()
    expect(error?.status).toBe(500)
    expect(c?.state.value).toBe('ready')
    expect(c?.comments.value.map((x) => x.id)).toEqual(['c2'])
    scope.stop()
  })
})

describe('commentRefusal', () => {
  const err = (code: string, status: number, extra: object = {}) =>
    new ApiRequestError(code as never, 'Server says no', status, {
      error: code as never,
      message: 'Server says no',
      ...extra,
    })

  it('says how many mentions are too many (more than 20)', () => {
    const ids = Array.from({ length: 21 }, (_, i) => `p${String(i)}`)
    const body = doc(...ids.map(mention))
    expect(commentRefusal(err('invalid_request', 400), 'post', body)).toBe(
      'Your comment was not posted. A comment can mention at most 20 people or agents, and this one mentions 21.',
    )
  })

  it('says how long is too long (over 16 KiB)', () => {
    const body = doc(text('x'.repeat(20_000)))
    expect(commentRefusal(err('invalid_request', 400), 'edit', body)).toMatch(
      /^Your change was not saved\. A comment can be at most 16 KiB, and this one is 19\.\d KiB\. Shorten it, or put long text in the item's description\.$/,
    )
  })

  it('falls back to the server’s words for another 400', () => {
    expect(commentRefusal(err('invalid_request', 400), 'post', doc(text('x')))).toBe(
      'Your comment was not posted. Server says no',
    )
  })

  it('names the refused mentions (422 invalid_mention)', () => {
    const e = err('invalid_mention', 422, { ids: ['gone-1'] })
    expect(commentRefusal(e, 'post', doc(mention('gone-1')), (id) => `<${id}>`)).toBe(
      'Your comment was not posted. It mentions someone who is not an active member or agent of this workspace: <gone-1>. Remove the mention and try again.',
    )
  })

  it('says a comment was deleted (409 deleted)', () => {
    expect(commentRefusal(err('deleted', 409), 'react')).toBe(
      'Your reaction was not saved. The comment was deleted in the meantime.',
    )
    expect(commentRefusal(err('deleted', 409), 'delete')).toBe('This comment was already deleted.')
  })

  it('words the role, a missing comment and the network', () => {
    expect(commentRefusal(err('forbidden', 403), 'edit')).toBe(
      'Your change was not saved. Only its author can edit a comment.',
    )
    expect(commentRefusal(err('not_found', 404), 'delete')).toBe(
      'The comment was not deleted. This comment is no longer available.',
    )
    expect(commentRefusal(new ApiRequestError('network', 'x'), 'post')).toBe(
      'Your comment was not posted. The server could not be reached. Try again.',
    )
  })
})

describe('commentAccess', () => {
  const me = (workspaceRole: 'owner' | 'member'): Me =>
    ({
      kind: 'person',
      account: { id: 'a1', email: 's@x', name: 'Sara' },
      memberships: [{ workspace: { id: 'w', name: 'W' }, principalId: 'p1', workspaceRole }],
    }) as unknown as Me

  it('is unknown until the reader and their hub role are', () => {
    expect(commentAccess(undefined, 'w', 'editor')).toBeNull()
    expect(commentAccess(me('member'), 'w', undefined)).toBeNull()
  })

  it('lets commenters and up comment, react and edit their own; viewers none (D95)', () => {
    const viewer = commentAccess(me('member'), 'w', 'viewer')
    expect(viewer).toMatchObject({ me: 'p1', comment: false, react: false })
    expect(viewer?.edit(comment('c1', 4))).toBe(false)
    const commenter = commentAccess(me('member'), 'w', 'commenter')
    expect(commenter).toMatchObject({ comment: true, react: true })
    expect(commenter?.edit(comment('c1', 4))).toBe(true)
    expect(commenter?.edit(comment('c1', 4, { author: 'p2' }))).toBe(false)
    expect(commenter?.remove(comment('c1', 4, { author: 'p2' }))).toBe(false)
  })

  it('lets a hub admin delete anyone’s comment but edit only their own', () => {
    const admin = commentAccess(me('member'), 'w', 'hub_admin')
    expect(admin?.remove(comment('c1', 4, { author: 'p2' }))).toBe(true)
    expect(admin?.edit(comment('c1', 4, { author: 'p2' }))).toBe(false)
  })
})
