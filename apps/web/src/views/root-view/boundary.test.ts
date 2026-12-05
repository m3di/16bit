// @vitest-environment happy-dom
import { defineComponent, nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountIn } from '../../test/mount.ts'
import { homeData, homeTree } from './fixtures.test-utils.ts'
import { registerBlock } from './registry.ts'
import { readTree } from './render-tree.ts'
import type { BlockLoad } from './useRootView.ts'
import ViewRenderer from './ViewRenderer.vue'

const Throws = defineComponent({
  props: { block: { type: Object, required: true } },
  setup() {
    throw new Error('A block went wrong')
  },
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('one broken block never breaks the page', () => {
  it('replaces only the block that threw, in the browser', async () => {
    const errors: unknown[] = []
    vi.spyOn(console, 'error').mockImplementation((e: unknown) => errors.push(e))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    registerBlock('number', Throws)
    // Rows are router links, and this mount has no router: the list and board stay loading.
    const blocks: Record<string, BlockLoad> = Object.fromEntries(
      Object.entries(homeData().blocks).map(([id, status]): [string, BlockLoad] => [
        id,
        id === 'backlog' || id === 'in-sprint' ? { state: 'loading' } : { state: 'ready', status },
      ]),
    )
    const view = mountIn(ViewRenderer, {
      page: readTree(homeTree).page,
      folderName: 'Home',
      blocks,
      nameOf: () => 'Items',
    })
    await nextTick()
    // Only the block made to throw failed; nothing else did.
    expect(errors.map(String).filter((e) => !e.includes('A block went wrong'))).toEqual([])
    const broken = view.findAll('[data-block-broken]')
    expect(broken.map((n) => n.attributes('data-view-block'))).toEqual(['open', 'day'])
    const text = view.text()
    expect(text).toContain('This block could not be shown')
    expect(text).toContain('What the team is on.')
    expect(text).toContain('Backlog')
  })
})
