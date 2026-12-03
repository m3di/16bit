<script setup lang="ts">
import type { Block } from '@16bit/core'
import { computed } from 'vue'
import { CommentList } from '../../../ui/index.ts'
import type { BlockLoad } from '../useRootView.ts'
import CommentsLive from './CommentsLive.vue'
import EntryBlockState from './EntryBlockState.vue'
import { entryHeadingLevel, useEntryBlock } from './entry-blocks.ts'

// The `comments` block (D101): one item's newest comments with reactions and the composer, the
// item page's Comments (ItemComments). Where the page offers no comment writes (the composer's
// preview), the block's data shows read-only.
const {
  block,
  load = null,
  level,
} = defineProps<{
  block: Block
  load?: BlockLoad | null
  level: number
}>()

const config = computed(() => (block.type === 'comments' ? block.config : null))
const b = useEntryBlock(
  () => block,
  () => load,
  'comments',
)
const headingLevel = computed(() => entryHeadingLevel(level))
const host = b.host.comments
</script>

<template>
  <div :data-view-block="block.id" data-block="comments" :data-block-state="b.state.value">
    <template v-if="b.state.value === 'ready' && b.item.value && b.data.value">
      <CommentsLive
        v-if="host"
        :key="b.item.value.id"
        :host="host"
        :item-id="b.item.value.id"
        :data="b.data.value"
        :composer="config?.composer ?? true"
        :heading-level="headingLevel"
      />
      <CommentList
        v-else
        :comments="b.data.value.comments"
        :principals="b.data.value.principals"
        :heading-level="headingLevel"
      />
    </template>
    <EntryBlockState v-else heading="Comments" :level="headingLevel" :state="b.state.value" />
  </div>
</template>
