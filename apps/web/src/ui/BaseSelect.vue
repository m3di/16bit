<script setup lang="ts">
import { computed, useId } from 'vue'

export interface SelectOption {
  value: string
  label: string
  disabled?: boolean
}

defineOptions({ inheritAttrs: false })

const model = defineModel<string>({ default: '' })

const {
  label,
  options,
  size = 'md',
  hint = '',
  error = '',
  labelHidden,
  labelPosition = 'top',
  disabled,
} = defineProps<{
  label: string
  options: readonly SelectOption[]
  /** md is 32px, sm is 28px for table rows, toolbars and title rows. */
  size?: 'sm' | 'md'
  hint?: string
  error?: string
  labelHidden?: boolean
  /**
   * `top` stacks the label over the select. `inline` puts it beside the select, level with it,
   * with the hint and error under the select, for toolbars and title rows. Ignored with
   * `labelHidden`.
   */
  labelPosition?: 'top' | 'inline'
  disabled?: boolean
}>()

const id = useId()
const hintId = `${id}-hint`
const errorId = `${id}-error`
const describedBy = computed(
  () => [hint && hintId, error && errorId].filter(Boolean).join(' ') || undefined,
)
const inline = computed(() => labelPosition === 'inline' && !labelHidden)
// Inline, the label is as tall as the select and centres its text, so it sits level with the
// select's text at either size.
const labelClass = computed(() => {
  if (labelHidden) return 'sr-only'
  if (!inline.value) return 'text-secondary text-ink3'
  return [
    'inline-flex items-center text-secondary whitespace-nowrap text-ink3',
    size === 'sm' ? 'min-h-7' : 'min-h-8',
  ]
})
// Inline, the hint and error take the select's column, so they wrap at its width.
const underClass = computed(() => (inline.value ? 'col-start-2' : undefined))
</script>

<template>
  <div
    :class="
      inline
        ? 'grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 gap-y-1'
        : 'flex flex-col gap-1'
    "
    :data-label-position="inline ? 'inline' : undefined"
  >
    <label :for="id" :class="labelClass">{{ label }}</label>
    <span class="relative inline-flex min-w-0">
      <select
        v-bind="$attrs"
        :id="id"
        v-model="model"
        :disabled="disabled"
        :aria-invalid="error ? 'true' : undefined"
        :aria-describedby="describedBy"
        :class="[
          'box-border w-full cursor-pointer appearance-none rounded-control border bg-bg pr-7 pl-2 text-body text-ink',
          'disabled:cursor-not-allowed disabled:bg-surface disabled:text-ink3',
          size === 'sm' ? 'min-h-7' : 'min-h-8',
          error ? 'border-danger' : 'border-line3',
        ]"
      >
        <option v-for="o in options" :key="o.value" :value="o.value" :disabled="o.disabled">
          {{ o.label }}
        </option>
      </select>
      <svg
        aria-hidden="true"
        focusable="false"
        viewBox="0 0 10 6"
        class="pointer-events-none absolute top-1/2 right-2.5 h-1.5 w-2.5 -translate-y-1/2 text-ink3"
      >
        <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.2" />
      </svg>
    </span>
    <span v-if="hint" :id="hintId" :class="['text-secondary text-ink3', underClass]">{{
      hint
    }}</span>
    <span v-if="error" :id="errorId" :class="['text-secondary text-danger', underClass]">{{
      error
    }}</span>
  </div>
</template>
