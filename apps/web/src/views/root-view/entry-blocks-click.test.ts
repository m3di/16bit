// @vitest-environment client-node
import {
  parseViewTree,
  type ActivityEntry,
  type Block,
  type BlockInput,
  type BlockStatus,
  type Comment,
} from '@16bit/core'
import { describe, expect, it } from 'vitest'
import { createWorkspaceStore, type WorkspaceStore } from '../../sync/store.ts'
import { findAll, fire, mount, type FakeNode } from '../../test/fake-dom.ts'
import { fakeApi, json } from '../hub/fixtures.test-utils.ts'
import ActivityBlock from './blocks/ActivityBlock.vue'
import CommentsBlock from './blocks/CommentsBlock.vue'
import { task, testHost, withHost } from './data-fixtures.test-utils.ts'
import { page } from './fixtures.test-utils.ts'
import type { CommentHost } from './host.ts'
import type { BlockLoad } from './useRootView.ts'

// "Show older" in the comments and activity blocks (M6-10), clicked: what it asks for, what it
// shows, and a failure said in words with the list kept.

const textOf = (n: FakeNode): string =>
  n.tag === '#comment' ? '' : n.text + n.children.map(textOf).join('')
const squeeze = (n: FakeNode) => textOf(n).replace(/\s+/g, ' ').trim()
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const buttons = (root: FakeNode, text: string) =>
  findAll(root, (n) => n.tag === 'button' && squeeze(n) === text)

const fixed = { by: 'item' as const, folderId: 'b', itemId: 'i1' }
function parsed(input: BlockInput): Block {
  const tree = parseViewTree(page([input]))
  if (!tree.ok) throw new Error(JSON.stringify(tree.errors))
  const block = tree.tree.root.children?.[0]
  if (!block) throw new Error('no block')
  return block
}
const item = task('i1', 214, { title: 'Label printer' })
const doc = (text: string) => ({
  type: 'doc' as const,
  content: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text }] }],
})
const comment = (id: string, seq: number): Comment => ({
  id,
  itemId: 'i1',
  hubId: 'bld',
  seq,
  author: 'p-sara',
  body: doc(`Comment ${id}`),
  markdown: `Comment ${id}`,
  createdAt: '2026-11-20T10:00:00.000Z',
  reactions: [],
})
const ok = (status: BlockStatus): BlockLoad => ({ state: 'ready', status })

function commentHost(fetchFn: CommentHost['fetchFn'], store: WorkspaceStore): CommentHost {
  return {
    workspaceId: 'w',
    store,
    fetchFn,
    hubId: () => 'bld',
    access: () => null,
    principals: () => [],
    remember: () => undefined,
    isNamed: () => true,
    name: (id) => id.slice(0, 8),
    candidates: () => [],
  }
}

describe('comments block: Show older comments', () => {
  // No comment box: the editor's Tiptap stays out of this test.
  const block = parsed({
    id: 'talk',
    type: 'comments',
    config: { binding: fixed, limit: 5, composer: false },
  })
  const load = ok({
    status: 'ok',
    data: {
      kind: 'comments',
      item,
      comments: [comment('c2', 30), comment('c3', 31)],
      more: true,
      principals: [],
    },
  })

  function open(answer: () => Response) {
    // As the view data left it: the block's newest comments in the store.
    const store = createWorkspaceStore('w')
    for (const c of [comment('c2', 30), comment('c3', 31)]) store.applyComment(c, 40)
    const api = fakeApi(answer)
    const host = testHost({ comments: commentHost(api.fetchFn, store) })
    const { root } = mount(withHost(CommentsBlock, { block, load, level: 2 }, host), {})
    return { root, api }
  }

  it('reads the older comments and shows them, and the button goes', async () => {
    const { root, api } = open(() =>
      json({
        items: [comment('c1', 20), comment('c2', 30), comment('c3', 31)],
        nextCursor: null,
        seq: 41,
        principals: [],
      }),
    )
    expect(api.calls).toHaveLength(0)
    expect(squeeze(root)).not.toContain('Comment c1')
    const [more] = buttons(root, 'Show older comments')
    if (!more) throw new Error('no Show older comments')
    fire(more, 'click')
    await flush()
    expect(api.calls[0]?.path).toBe('/v1/workspaces/w/items/i1/comments?limit=100')
    const text = squeeze(root)
    expect(text.indexOf('Comment c1')).toBeGreaterThan(-1)
    expect(text.indexOf('Comment c1')).toBeLessThan(text.indexOf('Comment c2'))
    expect(buttons(root, 'Show older comments')).toHaveLength(0)
  })

  it('says a failed read in words, keeping the list and the button', async () => {
    const { root } = open(() => json({ error: 'internal', message: 'Down for a moment' }, 500))
    const [more] = buttons(root, 'Show older comments')
    if (!more) throw new Error('no Show older comments')
    fire(more, 'click')
    await flush()
    const text = squeeze(root)
    expect(text).toContain('Older comments could not be loaded.')
    expect(text).toContain('Comment c2')
    expect(text).toContain('Comment c3')
    expect(text).not.toContain('Comment c1')
    expect(buttons(root, 'Show older comments')).toHaveLength(1)
  })
})

describe('activity block: Show older', () => {
  const block = parsed({ id: 'log', type: 'activity', config: { binding: fixed, limit: 5 } })
  const rev = (seq: number, op: 'create' | 'update'): ActivityEntry => ({
    kind: 'revision',
    seq,
    version: seq,
    op,
    patch:
      op === 'create'
        ? { op, folderId: 'b', values: { title: 'Label printer' } }
        : { op, values: { title: `Title ${String(seq)}` } },
    actor: 'p-sara',
    at: '2026-11-20T09:00:00.000Z',
    cause: null,
  })
  const shown: ActivityEntry[] = [
    { kind: 'comment', comment: comment('c9', 12) },
    rev(11, 'update'),
  ]
  const load = ok({
    status: 'ok',
    data: { kind: 'activity', item, entries: shown, more: true, principals: [] },
  })
  const pageOf = (items: ActivityEntry[], nextCursor: string | null) =>
    json({ items, nextCursor, seq: 41, principals: [] })

  function open(answer: (path: string) => Response) {
    const api = fakeApi((call) => answer(call.path))
    const host = testHost({
      comments: commentHost(api.fetchFn, createWorkspaceStore('w')),
    })
    const { root } = mount(withHost(ActivityBlock, { block, load, level: 2 }, host), {})
    return { root, api }
  }

  it('asks the activity route with the block’s kinds, and shows older entries in one click', async () => {
    // The first page holds just what the block shows; the older entry is on the next one.
    const { root, api } = open((path) =>
      path.includes('cursor=n1') ? pageOf([rev(3, 'create')], null) : pageOf(shown, 'n1'),
    )
    expect(squeeze(root)).not.toContain('created the item')
    const [more] = buttons(root, 'Show older')
    if (!more) throw new Error('no Show older')
    fire(more, 'click')
    await flush()
    await flush()
    expect(api.calls[0]?.path).toBe(
      '/v1/workspaces/w/items/i1/activity?limit=50&include=revisions%2Ccomments',
    )
    expect(api.calls[1]?.path).toContain('cursor=n1')
    const text = squeeze(root)
    expect(text).toContain('created the item')
    expect(text).toContain('Comment c9')
    expect(buttons(root, 'Show older')).toHaveLength(0)
  })

  it('says a failed read in words, keeping the entries', async () => {
    const { root } = open(() => json({ error: 'internal', message: 'Down for a moment' }, 500))
    const [more] = buttons(root, 'Show older')
    if (!more) throw new Error('no Show older')
    fire(more, 'click')
    await flush()
    const text = squeeze(root)
    expect(text).toContain('Older changes could not be loaded.')
    expect(text).toContain('Comment c9')
    expect(text).toContain('change 11')
    expect(buttons(root, 'Show older')).toHaveLength(1)
  })
})
