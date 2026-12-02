<script setup lang="ts">
import { MAX_ENTRY_BLOCK_LIMIT, MIN_ENTRY_BLOCK_LIMIT } from '@16bit/core'
import CheckField from '../fields/CheckField.vue'
import ItemBindingField from '../fields/ItemBindingField.vue'
import TextField from '../fields/TextField.vue'

// One item's newest comments, with the composer unless turned off (D101).
const limitHint = `The newest ${String(MIN_ENTRY_BLOCK_LIMIT)} to ${String(MAX_ENTRY_BLOCK_LIMIT)}.`
</script>

<template>
  <ItemBindingField />
  <TextField path="limit" label="Comments shown" :hint="limitHint" number />
  <CheckField path="composer" label="Show the comment box" />
</template>
