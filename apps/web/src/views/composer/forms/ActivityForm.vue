<script setup lang="ts">
import { MAX_ENTRY_BLOCK_LIMIT, MIN_ENTRY_BLOCK_LIMIT } from '@16bit/core'
import { computed } from 'vue'
import { BaseSelect } from '../../../ui/index.ts'
import ItemBindingField from '../fields/ItemBindingField.vue'
import TextField from '../fields/TextField.vue'
import { useField } from '../form-context.ts'

// One item's newest activity entries: revisions, comments or both (D101).
const limitHint = `The newest ${String(MIN_ENTRY_BLOCK_LIMIT)} to ${String(MAX_ENTRY_BLOCK_LIMIT)}.`
const INCLUDE = [
  { value: 'revisions,comments', label: 'Changes and comments' },
  { value: 'revisions', label: 'Changes only' },
  { value: 'comments', label: 'Comments only' },
]
const { value, error } = useField<string[] | undefined>(() => 'include', { exact: true })
const current = computed(() => (Array.isArray(value.value) ? value.value.join(',') : ''))
function choose(v: string) {
  value.value = v.split(',')
}
</script>

<template>
  <ItemBindingField />
  <BaseSelect
    :model-value="current"
    label="Shows"
    :options="INCLUDE"
    :error="error"
    @update:model-value="choose"
  />
  <TextField path="limit" label="Entries shown" :hint="limitHint" number />
</template>
