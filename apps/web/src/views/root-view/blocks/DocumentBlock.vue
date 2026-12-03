<script setup lang="ts">
import type { Block } from '@16bit/core'
import { computed, useId } from 'vue'
import { RichTextView } from '../../../ui/index.ts'
import { attributeOf } from '../format.ts'
import type { BlockLoad } from '../useRootView.ts'
import EntryBlockState from './EntryBlockState.vue'
import { entryHeadingLevel, useEntryBlock } from './entry-blocks.ts'

// The `document` block (D101): one item's rich text attribute, long form, under a heading
// naming it, as the item page shows its Description. Read here; it is edited on the item.
const {
  block,
  load = null,
  level,
} = defineProps<{
  block: Block
  load?: BlockLoad | null
  level: number
}>()

const config = computed(() => (block.type === 'document' ? block.config : null))
const b = useEntryBlock(
  () => block,
  () => load,
  'item',
)
const attribute = computed(() => {
  const a = config.value ? attributeOf(b.description(), config.value.attribute) : undefined
  return a?.type === 'rich_text' ? a : null
})
// The server says `invalid` for a removed or changed attribute; the page's description may
// know first.
const state = computed(() =>
  b.state.value === 'ready' && !attribute.value ? 'invalid' : b.state.value,
)
const heading = computed(() => attribute.value?.name ?? 'Document')
const headingLevel = computed(() => entryHeadingLevel(level))
const headingId = useId()
</script>

<template>
  <div :data-view-block="block.id" data-block="document" :data-block-state="state">
    <section
      v-if="state === 'ready' && b.item.value && attribute"
      :aria-labelledby="headingId"
      class="flex min-w-0 flex-col gap-3"
    >
      <component :is="`h${String(headingLevel)}`" :id="headingId" class="m-0 text-body font-medium">
        {{ heading }}
      </component>
      <RichTextView :doc="b.item.value.values[attribute.id] ?? null" :label="attribute.name" />
    </section>
    <EntryBlockState v-else :heading="heading" :level="headingLevel" :state="state" />
  </div>
</template>
