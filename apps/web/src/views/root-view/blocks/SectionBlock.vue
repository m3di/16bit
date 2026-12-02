<script setup lang="ts">
import type { Block } from '@16bit/core'
import { computed } from 'vue'
import { BlockSection } from '../../../ui/index.ts'
import { useRootViewContext } from '../context.ts'

const { block } = defineProps<{ block: Block; level: number }>()
const title = computed(() => (block.type === 'section' ? (block.config.title ?? '') : ''))
// An h2 however deep it sits; an h3 in the composer's preview, whose page title is an h2.
const headingLevel = useRootViewContext().headingOffset === 1 ? 3 : 2
</script>

<template>
  <BlockSection :title="title" :level="headingLevel" :data-view-block="block.id">
    <slot />
  </BlockSection>
</template>
