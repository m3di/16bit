<script setup lang="ts">
import { computed, useId } from 'vue'
import { BlockStatus } from '../../../ui/index.ts'
import type { DataBlockState } from '../../../ui/blocks.ts'

// A `document`, `comments` or `activity` block with nothing to show yet: its heading stays, as
// the item page's sections keep theirs, and the state replaces the content at the compact size.
const { heading, level, state } = defineProps<{
  heading: string
  level: 2 | 3 | 4
  state: DataBlockState
}>()
const headingId = useId()
// Ready with nothing to show (no item, no data of its kind) is a fault, never a blank block.
const shown = computed(() => (state === 'ready' ? 'error' : state))
</script>

<template>
  <section :aria-labelledby="headingId" class="flex min-w-0 flex-col gap-3">
    <component :is="`h${String(level)}`" :id="headingId" class="m-0 text-body font-medium">
      {{ heading }}
    </component>
    <BlockStatus
      :state="shown"
      v-bind="
        shown === 'unresolved'
          ? { title: 'Nothing to show yet', message: 'No item matches this block.' }
          : {}
      "
    />
  </section>
</template>
