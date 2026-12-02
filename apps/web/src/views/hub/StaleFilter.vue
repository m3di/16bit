<script setup lang="ts">
import type { Attribute, Filter } from '@16bit/core'
import { computed } from 'vue'
import { BaseSelect } from '../../ui/index.ts'
import { durationText, freshForOf } from './freshness.ts'

// The folder table's "is stale" filter (D69, issue 209): all items, or those whose date is
// empty or older than its `freshFor` by the server's clock. The server applies it, so the
// rows and the count are the server's. One native select: one tab stop, keyboard as usual.

const { choices, where, disabled } = defineProps<{
  /** Indexed date attributes with `freshFor` among the folder's columns (`staleFilterChoices`). */
  choices: readonly Attribute[]
  /** The filter the rows pass now. */
  where: Filter | null
  disabled?: boolean
}>()

const emit = defineEmits<{ change: [where: Filter | null] }>()

const ALL = ''
const options = computed(() => [
  { value: ALL, label: 'All items' },
  ...choices.map((a) => ({ value: a.id, label: `Stale ${a.name}` })),
])

// Only a single `is_stale` condition is this control's; any other filter shows as "All items".
const selected = computed(() =>
  where && 'attribute' in where && where.op === 'is_stale' ? where.attribute : ALL,
)

const hint = computed(() => {
  const a = choices.find((c) => c.id === selected.value)
  const fresh = freshForOf(a)
  return a && fresh !== null
    ? `Items with no ${a.name}, or one older than ${durationText(fresh)}, by the server's clock.`
    : ''
})

function choose(id: string) {
  emit('change', id === ALL ? null : { attribute: id, op: 'is_stale' })
}
</script>

<template>
  <div class="flex max-w-[420px] min-w-0 flex-col" data-stale-filter>
    <BaseSelect
      :model-value="selected"
      label="Show"
      :options="options"
      :hint="hint"
      :disabled="disabled"
      size="sm"
      @update:model-value="choose"
    />
  </div>
</template>
