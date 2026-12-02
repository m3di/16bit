<script setup lang="ts">
import type { ReactionKind } from '@16bit/core'
import { nextTick, ref, useId, useTemplateRef } from 'vue'
import { REACTION_LABELS } from './comments.ts'
import PlusGlyph from './PlusGlyph.vue'
import ReactionGlyph from './ReactionGlyph.vue'

// The quiet "React" control (Q6): adds the first reaction of a kind no pill shows yet. A
// disclosure button: it reveals one button per kind beside it, and a choice, Escape, or focus
// leaving the control folds them away, with focus back on "React". Nothing to offer, nothing
// rendered: every kind already has a pill, and a pill is pressed to add to it.
const { kinds, disabled } = defineProps<{
  /** The kinds to offer, in `REACTION_KINDS` order (`kindsToOffer`). */
  kinds: readonly ReactionKind[]
  disabled?: boolean
}>()

const emit = defineEmits<{ add: [kind: ReactionKind] }>()

const id = useId()
const open = ref(false)
const root = useTemplateRef<HTMLElement>('root')
const toggle = useTemplateRef<HTMLButtonElement>('toggle')
const choices = useTemplateRef<HTMLButtonElement[]>('choices')

defineExpose({ focus: () => toggle.value?.focus() })

function close(refocus: boolean) {
  open.value = false
  if (refocus) void nextTick(() => toggle.value?.focus())
}

function onToggle() {
  open.value = !open.value
  if (open.value) void nextTick(() => choices.value?.[0]?.focus())
}

function choose(kind: ReactionKind) {
  emit('add', kind)
  close(true)
}

// Escape folds the choices away. While they are folded it is left alone, so it still reaches a
// dialog or panel around the comment.
function onEscape(event: KeyboardEvent) {
  if (!open.value) return
  event.stopPropagation()
  close(true)
}

function onFocusOut(event: FocusEvent) {
  const next = event.relatedTarget
  if (open.value && !(next instanceof Node && root.value?.contains(next))) close(false)
}
</script>

<template>
  <span
    v-if="kinds.length"
    ref="root"
    class="inline-flex flex-wrap items-center gap-1.5"
    data-react-control
    @focusout="onFocusOut"
    @keydown.esc="onEscape"
  >
    <button
      ref="toggle"
      type="button"
      :aria-expanded="open ? 'true' : 'false'"
      :aria-controls="id"
      :disabled="disabled"
      class="inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-full border border-transparent bg-transparent px-2 text-secondary text-ink3 hover:bg-selected hover:text-ink disabled:cursor-not-allowed"
      @click="onToggle"
    >
      <PlusGlyph />
      React
    </button>
    <span v-if="open" :id="id" role="group" aria-label="Add a reaction" class="contents">
      <button
        v-for="kind in kinds"
        ref="choices"
        :key="kind"
        type="button"
        :aria-label="`React with ${REACTION_LABELS[kind]}`"
        class="inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-full border border-line2 bg-bg px-2 text-secondary text-ink2 hover:bg-selected hover:text-ink"
        :data-kind="kind"
        @click="choose(kind)"
      >
        <ReactionGlyph :kind="kind" />
        {{ REACTION_LABELS[kind] }}
      </button>
    </span>
  </span>
</template>
