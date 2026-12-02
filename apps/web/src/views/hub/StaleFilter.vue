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
  <!-- In the folder's title row, before "New item", with the label inline (BLD-33). BaseSelect
    stacks its label, so its own label is for screen readers and the visible "Show" beside it is
    hidden from them: the same word, so the name matches what is seen. The hint shows only while
    a stale filter is on.
    A fixed width, so the hint wraps inside it rather than widening the select: turning the
    filter on moves nothing, and at 390px "New item" still fits beside it. -->
  <div class="flex w-56 max-w-full items-start gap-2" data-stale-filter>
    <span aria-hidden="true" class="shrink-0 text-secondary leading-7 text-ink3">Show</span>
    <div class="min-w-0 flex-1">
      <BaseSelect
        :model-value="selected"
        label="Show"
        label-hidden
        :options="options"
        :hint="hint"
        :disabled="disabled"
        size="sm"
        @update:model-value="choose"
      />
    </div>
  </div>
</template>
