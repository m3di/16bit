import {
  parseViewTree,
  type ActivityEntry,
  type Attribute,
  type Block,
  type BlockInput,
  type BlockStatus,
  type Comment,
  type HubDescription,
} from '@16bit/core'
import { describe, expect, it } from 'vitest'
import { createWorkspaceStore } from '../../sync/store.ts'
import { fakeApi, json } from '../hub/fixtures.test-utils.ts'
import type { CommentAccess } from '../item/useComments.ts'
import ActivityBlock from './blocks/ActivityBlock.vue'
import CommentsBlock from './blocks/CommentsBlock.vue'
import DocumentBlock from './blocks/DocumentBlock.vue'
import {
  dataAttributes,
  dataDescription,
  plain,
  renderWith,
  task,
  testHost,
} from './data-fixtures.test-utils.ts'
import { page } from './fixtures.test-utils.ts'
import type { CommentHost } from './host.ts'
import type { BlockLoad } from './useRootView.ts'

// The M6 blocks in root views (M6-10, D101): `document`, `comments` and `activity`, drawn with
// the item page's components, with the states every data block has (D18) plus not found and
// unresolved.

const notes: Attribute = {
  ...(dataAttributes[0] as Attribute),
  id: 'notes',
  name: 'Notes',
  type: 'rich_text',
  config: {},
}
const withNotes: HubDescription = {
  ...dataDescription,
  attributes: [...dataDescription.attributes, notes],
  folderAttributes: [
    ...dataDescription.folderAttributes,
    {
      workspaceId: 'w',
      hubId: 'bld',
      folderId: 'b',
      attributeId: 'notes',
      position: 9,
      required: false,
    },
  ],
}
const host = (more: Parameters<typeof testHost>[0] = {}) =>
  testHost({ description: () => withNotes, ...more })

const fixed = { by: 'item' as const, folderId: 'b', itemId: 'i1' }
const rule = {
  by: 'rule' as const,
  folderId: 'b',
  where: { attribute: 'stage', op: 'eq' as const, value: 'todo' },
}

function parsed(input: BlockInput): Block {
  const tree = parseViewTree(page([input]))
  if (!tree.ok) throw new Error(JSON.stringify(tree.errors))
  const block = tree.tree.root.children?.[0]
  if (!block) throw new Error('no block')
  return block
}

const doc = (text: string) => ({
  type: 'doc' as const,
  content: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text }] }],
})
const item = task('i1', 214, { title: 'Label printer', notes: doc('Print the labels at night.') })
const comment = (id: string, seq: number, over: Partial<Comment> = {}): Comment => ({
  id,
  itemId: 'i1',
  hubId: 'bld',
  seq,
  author: 'agent-qa',
  body: doc(`Comment ${id}`),
  markdown: `Comment ${id}`,
  createdAt: '2026-11-20T10:00:00.000Z',
  reactions: [],
  ...over,
})
const QA = { id: 'agent-qa', name: 'qa-agent', kind: 'agent' as const }
const ok = (status: BlockStatus): BlockLoad => ({ state: 'ready', status })
const itemData = (i = item): BlockLoad => ok({ status: 'ok', data: { kind: 'item', item: i } })
const commentsData = (comments: Comment[], more = false, i: typeof item | null = item) =>
  ok({
    status: 'ok',
    data: { kind: 'comments', item: i, comments, more, principals: i ? [QA] : [] },
  })
const activityData = (entries: ActivityEntry[], more = false, i: typeof item | null = item) =>
  ok({
    status: 'ok',
    data: { kind: 'activity', item: i, entries, more, principals: i ? [QA] : [] },
  })

const access: CommentAccess = {
  me: 'p-sara',
  comment: true,
  react: true,
  edit: (c) => c.author === 'p-sara',
  remove: (c) => c.author === 'p-sara',
}
function commentHost(store = createWorkspaceStore('w')): CommentHost {
  return {
    workspaceId: 'w',
    store,
    fetchFn: fakeApi(() => json({ items: [], nextCursor: null, seq: 1, principals: [] })).fetchFn,
    hubId: () => 'bld',
    access: () => access,
    principals: () => [],
    remember: () => undefined,
    isNamed: () => true,
    name: (id) => id.slice(0, 8),
    candidates: () => [],
  }
}

describe('document block', () => {
  const block = parsed({
    id: 'doc',
    type: 'document',
    config: { binding: fixed, attribute: 'notes' },
  })

  it('shows the item’s rich text under a heading naming the attribute', async () => {
    const html = await renderWith(DocumentBlock, { block, load: itemData(), level: 2 }, host())
    expect(html).toMatch(/<h2[^>]*>\s*Notes\s*<\/h2>/)
    expect(plain(html)).toContain('Print the labels at night.')
    expect(html).toContain('data-block-state="ready"')
  })

  it('heads its block level, and says Empty for no text', async () => {
    const html = await renderWith(
      DocumentBlock,
      { block, load: itemData(task('i1', 214, { title: 'X' })), level: 3 },
      host(),
    )
    expect(html).toMatch(/<h3[^>]*>\s*Notes\s*<\/h3>/)
    expect(plain(html)).toContain('Empty')
  })

  it('needs fixing when the attribute is not a rich text attribute of the hub any more', async () => {
    const html = await renderWith(DocumentBlock, { block, load: itemData(), level: 2 }, testHost())
    expect(html).toContain('data-block-state="invalid"')
    expect(plain(html)).toContain('This block needs fixing')
  })

  it('has the block states, keeping its heading', async () => {
    const states: [BlockLoad | null, string, string][] = [
      [null, 'loading', 'Loading'],
      [{ state: 'failed' }, 'error', 'This block could not load'],
      [ok({ status: 'not_found' }), 'not-found', 'This item is not available'],
      [ok({ status: 'invalid', errors: [] }), 'invalid', 'This block needs fixing'],
    ]
    for (const [load, state, text] of states) {
      const html = await renderWith(DocumentBlock, { block, load, level: 2 }, host())
      expect(html).toContain(`data-block-state="${state}"`)
      expect(plain(html)).toContain(text)
      expect(html).toMatch(/<h2[^>]*>\s*Notes\s*<\/h2>/)
    }
  })

  it('is unresolved when its rule finds no item, and not found when its item is gone', async () => {
    const byRule = parsed({
      id: 'doc',
      type: 'document',
      config: { binding: rule, attribute: 'notes' },
    })
    const none = ok({ status: 'ok', data: { kind: 'item', item: null } })
    const html = await renderWith(DocumentBlock, { block: byRule, load: none, level: 2 }, host())
    expect(html).toContain('data-block-state="unresolved"')
    expect(plain(html)).toContain('No item matches this block.')
    const gone = await renderWith(
      DocumentBlock,
      { block, load: itemData(), level: 2 },
      host({ current: () => undefined }),
    )
    expect(gone).toContain('data-block-state="not-found"')
  })
})

describe('comments block', () => {
  const block = parsed({ id: 'talk', type: 'comments', config: { binding: fixed, limit: 5 } })

  it('shows the comments read-only where the page offers no writes (the preview)', async () => {
    const html = await renderWith(
      CommentsBlock,
      { block, load: commentsData([comment('c1', 30)]), level: 2 },
      host(),
    )
    const text = plain(html)
    expect(html).toMatch(/<h2[^>]*>\s*Comments\s*<\/h2>/)
    expect(text).toContain('Comment c1')
    // Named from the block's `principals` (D106), with the Agent tag.
    expect(text).toContain('qa-agent')
    expect(text).toContain('Agent')
    expect(text).not.toContain('Add a comment')
    expect(text).not.toContain('React')
  })

  it('uses the item page’s comments, with older ones on ask, on the hub page', async () => {
    const store = createWorkspaceStore('w')
    // The view data put the newest in the store; an older one is there from before.
    for (const c of [comment('c1', 20), comment('c2', 30), comment('c3', 31)]) {
      store.applyComment(c, 40)
    }
    const html = await renderWith(
      CommentsBlock,
      { block, load: commentsData([comment('c2', 30), comment('c3', 31)], true), level: 3 },
      host({ comments: commentHost(store) }),
    )
    const text = plain(html)
    expect(html).toMatch(/<h3[^>]*>\s*Comments\s*<\/h3>/)
    expect(html).toContain('data-item-comments')
    expect(text).toContain('Comment c2')
    expect(text).toContain('Comment c3')
    expect(text).not.toContain('Comment c1')
    expect(text).toContain('Show older comments')
    expect(text).toContain('React')
  })

  it('leaves the comment box out when the block turns it off', async () => {
    const quiet = parsed({
      id: 'talk',
      type: 'comments',
      config: { binding: fixed, composer: false },
    })
    const html = await renderWith(
      CommentsBlock,
      { block: quiet, load: commentsData([]), level: 2 },
      host({ comments: commentHost() }),
    )
    expect(plain(html)).toContain('No comments yet')
    expect(html).not.toContain('Loading the editor')
    expect(plain(html)).not.toContain('Add a comment')
  })

  it('has the block states, keeping its heading', async () => {
    const byRule = parsed({ id: 'talk', type: 'comments', config: { binding: rule } })
    const cases: [Block, BlockLoad | null, string][] = [
      [block, null, 'loading'],
      [block, { state: 'failed' }, 'error'],
      [block, ok({ status: 'not_found' }), 'not-found'],
      [byRule, commentsData([], false, null), 'unresolved'],
    ]
    for (const [b, load, state] of cases) {
      const html = await renderWith(CommentsBlock, { block: b, load, level: 2 }, host())
      expect(html).toContain(`data-block-state="${state}"`)
      expect(html).toMatch(/<h2[^>]*>\s*Comments\s*<\/h2>/)
    }
  })
})

describe('activity block', () => {
  const block = parsed({ id: 'log', type: 'activity', config: { binding: fixed } })
  const revision: ActivityEntry = {
    kind: 'revision',
    seq: 12,
    version: 2,
    op: 'update',
    patch: { op: 'update', values: { title: 'Label printer' } },
    actor: 'agent-qa',
    at: '2026-11-20T09:00:00.000Z',
    cause: { note: '[qa] Renamed for the test plan.' },
  }
  const said: ActivityEntry = { kind: 'comment', comment: comment('c1', 14) }

  it('lists changes and comments newest first, as the item page’s History', async () => {
    const html = await renderWith(
      ActivityBlock,
      { block, load: activityData([said, revision]), level: 2 },
      host({ comments: commentHost() }),
    )
    const text = plain(html)
    expect(html).toMatch(/<h2[^>]*>\s*Activity\s*<\/h2>/)
    expect(text.indexOf('Comment c1')).toBeLessThan(text.indexOf('[qa] Renamed'))
    expect(text).toContain('qa-agent')
    expect(text).toContain('change 12')
    expect(html).toContain('data-history-comment="c1"')
    // Comments here are read: reactions and writes are the comments block's.
    expect(text).not.toContain('React')
    expect(text).not.toContain('Show older')
  })

  it('offers older entries when there are more, only where it can read them', async () => {
    const load = activityData([revision], true)
    const live = await renderWith(
      ActivityBlock,
      { block, load, level: 2 },
      host({ comments: commentHost() }),
    )
    expect(plain(live)).toContain('Show older')
    const preview = await renderWith(ActivityBlock, { block, load, level: 2 }, host())
    expect(plain(preview)).not.toContain('Show older')
  })

  it('is History for changes only, and says when there is nothing yet', async () => {
    const changes = parsed({
      id: 'log',
      type: 'activity',
      config: { binding: fixed, include: ['revisions'] },
    })
    const html = await renderWith(
      ActivityBlock,
      { block: changes, load: activityData([]), level: 2 },
      host(),
    )
    expect(html).toMatch(/<h2[^>]*>\s*History\s*<\/h2>/)
    expect(plain(html)).toContain('No changes recorded yet.')
    const all = await renderWith(ActivityBlock, { block, load: activityData([]), level: 4 }, host())
    expect(all).toMatch(/<h4[^>]*>\s*Activity\s*<\/h4>/)
    expect(plain(all)).toContain('No activity yet.')
  })

  it('has the block states, keeping its heading', async () => {
    const byRule = parsed({ id: 'log', type: 'activity', config: { binding: rule } })
    const cases: [Block, BlockLoad | null, string][] = [
      [block, null, 'loading'],
      [block, { state: 'failed' }, 'error'],
      [block, ok({ status: 'not_found' }), 'not-found'],
      [byRule, activityData([], false, null), 'unresolved'],
    ]
    for (const [b, load, state] of cases) {
      const html = await renderWith(ActivityBlock, { block: b, load, level: 2 }, host())
      expect(html).toContain(`data-block-state="${state}"`)
      expect(html).toMatch(/<h2[^>]*>\s*Activity\s*<\/h2>/)
    }
  })
})
