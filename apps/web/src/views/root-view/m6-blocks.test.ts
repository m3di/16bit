// @vitest-environment client-node
import { M6_BLOCK_TYPE_NAMES, type BlockStatus } from '@16bit/core'
import { nextTick } from 'vue'
import { describe, expect, it } from 'vitest'
import { findAll, mount } from '../../test/fake-dom.ts'
import { addableTypes, childTypes } from '../composer/tree.ts'
import { page } from './fixtures.test-utils.ts'
import { readTree } from './render-tree.ts'
import type { BlockLoad } from './useRootView.ts'
import ViewRenderer from './ViewRenderer.vue'

// The M6 blocks (D101) are in core before their renderers (M6-10): the composer doesn't offer
// them, and a stored view holding one shows its data states without breaking.

describe('the M6 blocks before M6-10', () => {
  it('are not offered in the add list, though core allows them', () => {
    for (const parent of ['page', 'section', 'columns'] as const) {
      expect(childTypes(parent)).toEqual(expect.arrayContaining([...M6_BLOCK_TYPE_NAMES]))
      for (const t of M6_BLOCK_TYPE_NAMES) expect(addableTypes(parent)).not.toContain(t)
      expect(addableTypes(parent)).toContain('fields')
    }
  })

  it('render their data states in a stored view, and break nothing else', async () => {
    const binding = { by: 'item' as const, folderId: 'backlog', itemId: 'i1' }
    const tree = page([
      { id: 'intro', type: 'text', config: { text: 'Still here.' } },
      { id: 'doc', type: 'document', config: { binding, attribute: 'desc' } },
      { id: 'talk', type: 'comments', config: { binding } },
      { id: 'log', type: 'activity', config: { binding } },
    ])
    const comments: BlockStatus = {
      status: 'ok',
      data: { kind: 'comments', item: null, comments: [], more: false, principals: [] },
    }
    const blocks: Record<string, BlockLoad> = {
      doc: { state: 'ready', status: { status: 'not_found' } },
      talk: { state: 'ready', status: comments },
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
    const states: Record<string, string> = {}
    for (const n of findAll(root, (x) => x.props['data-block-state'] !== undefined)) {
      states[String(n.props['data-view-block'])] = String(n.props['data-block-state'])
    }
    expect(states).toEqual({ doc: 'not-found', talk: 'ready', log: 'loading' })
  })
})
