<script setup lang="ts">
import type { ReactionKind } from '@16bit/core'
import { computed, useTemplateRef } from 'vue'
import { reactionLabel } from './comments.ts'
import ReactionGlyph from './ReactionGlyph.vue'

// One kind of reaction on a comment, with its count (D98, the task mockup). A toggle button
// (`aria-pressed`) for those who may react; for anyone else (viewers) the same pill as text.
const { kind, count, pressed, readonly, disabled } = defineProps<{
  kind: ReactionKind
  count: number
  /** The reader reacted with this kind, so a press takes it back. */
  pressed?: boolean
  /** The reader may not react: no button, the count as text. */
  readonly?: boolean
  /** A write for this pill is on its way. */
  disabled?: boolean
}>()

const emit = defineEmits<{ toggle: [on: boolean] }>()

const button = useTemplateRef<HTMLButtonElement>('button')
defineExpose({ focus: () => button.value?.focus() })

const label = computed(() => reactionLabel(kind, count))
const base =
  'inline-flex min-h-7 items-center gap-1.5 rounded-full border px-2 text-secondary tabular-nums'
</script>

<template>
  <span
    v-if="readonly"
    :class="[base, 'border-line bg-bg text-ink2']"
    :data-kind="kind"
    data-reaction-pill
  >
    <ReactionGlyph :kind="kind" />
    <span aria-hidden="true">{{ count }}</span>
    <span class="sr-only">{{ label }}</span>
  </span>
  <button
    v-else
    ref="button"
    type="button"
    :aria-label="label"
    :aria-pressed="pressed ? 'true' : 'false'"
    :disabled="disabled"
    :class="[
      base,
      'cursor-pointer disabled:cursor-not-allowed disabled:text-ink3',
      pressed
        ? 'border-line3 bg-selected text-ink'
        : 'border-line bg-bg text-ink2 hover:bg-selected',
    ]"
    :data-kind="kind"
    data-reaction-pill
    @click="emit('toggle', !pressed)"
  >
    <ReactionGlyph :kind="kind" />
    {{ count }}
  </button>
</template>
