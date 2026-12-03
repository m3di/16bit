// @vitest-environment client-node
import { M6_BLOCK_TYPE_NAMES, type BlockStatus } from '@16bit/core'
import { nextTick } from 'vue'
import { describe, expect, it } from 'vitest'
import { findAll, mount } from '../../test/fake-dom.ts'
import { addableTypes, childTypes } from '../composer/tree.ts'
import { task } from './data-fixtures.test-utils.ts'
import { page } from './fixtures.test-utils.ts'
import { readTree } from './render-tree.ts'
import type { BlockLoad } from './useRootView.ts'
import ViewRenderer from './ViewRenderer.vue'

// The M6 blocks (D101) since M6-10: the composer offers them, and a stored view draws each with
// its own component. Their content and states are in entry-blocks.test.ts.

const fixed = { by: 'item' as const, folderId: 'b', itemId: 'i1' }
const ok = (status: BlockStatus): BlockLoad => ({ state: 'ready', status })
const commentsData = (): BlockLoad =>
  ok({
    status: 'ok',
    data: { kind: 'comments', item: task('i1', 214), comments: [], more: false, principals: [] },
  })

describe('the composer', () => {
  it('offers the three blocks wherever core allows them', () => {
    for (const parent of ['page', 'section', 'columns'] as const) {
      expect(childTypes(parent)).toEqual(expect.arrayContaining([...M6_BLOCK_TYPE_NAMES]))
      for (const t of M6_BLOCK_TYPE_NAMES) expect(addableTypes(parent)).toContain(t)
    }
  })
})

describe('a stored view with the three blocks', () => {
  it('draws each with its own component, and breaks nothing else', async () => {
    const tree = page([
      { id: 'intro', type: 'text', config: { text: 'Still here.' } },
      { id: 'doc', type: 'document', config: { binding: fixed, attribute: 'notes' } },
      { id: 'talk', type: 'comments', config: { binding: fixed } },
      { id: 'log', type: 'activity', config: { binding: fixed } },
    ])
    const blocks: Record<string, BlockLoad> = {
      doc: { state: 'ready', status: { status: 'not_found' } },
      talk: commentsData(),
      log: { state: 'loading' },
    }
    const { root } = mount(ViewRenderer, {
      page: readTree(tree).page,
      folderName: 'Task',
      blocks,
      nameOf: () => 'Block',
    })
    await nextTick()
    expect(findAll(root, (n) => n.props['data-block-broken'] !== undefined)).toEqual([])
    const kinds: Record<string, string> = {}
    for (const n of findAll(root, (x) => x.props['data-block-state'] !== undefined)) {
      kinds[String(n.props['data-view-block'])] =
        `${String(n.props['data-block'])}:${String(n.props['data-block-state'])}`
    }
    expect(kinds).toEqual({
      doc: 'document:not-found',
      talk: 'comments:ready',
      log: 'activity:loading',
    })
  })
})
