import type { Block, Item } from '@16bit/core'
import { computed } from 'vue'
import type { DataBlockState } from '../../../ui/blocks.ts'
import type { BlockLoad } from '../useRootView.ts'
import { useBlock } from './use-block.ts'

// What the `document`, `comments` and `activity` blocks share (D101): one item, bound like
// `fields`, and a visible heading at the block's level, as the item page's sections have.

/** The heading level of a block's own heading: a block sits at 2 to 4. */
export const entryHeadingLevel = (level: number): 2 | 3 | 4 => (level <= 2 ? 2 : level >= 4 ? 4 : 3)

/**
 * The block's bound item as the store shows it now, and its state: a rule that matched nothing
 * is unresolved (nothing to show yet), a fixed item gone since the read is not found.
 */
export function useEntryBlock<K extends 'item' | 'comments' | 'activity'>(
  block: () => Block,
  load: () => BlockLoad | null | undefined,
  kind: K,
) {
  const b = useBlock(load, kind)
  const item = computed(() => {
    const d = b.data.value as { item: Item | null } | null
    const found = d?.item
    return found ? (b.current([found])[0] ?? null) : null
  })
  const state = computed((): DataBlockState => {
    if (b.state.value !== 'ready') return b.state.value
    if (item.value) return 'ready'
    const binding = (block().config as { binding?: { by?: string } }).binding
    return binding?.by === 'rule' ? 'unresolved' : 'not-found'
  })
  return { ...b, item, state }
}
