<script setup lang="ts">
import { computed } from 'vue'
import AttributeField from '../fields/AttributeField.vue'
import ItemBindingField from '../fields/ItemBindingField.vue'
import { useBlockForm } from '../form-context.ts'
import { folderAt } from '../options.ts'

// One item's rich text attribute, long form (D101).
const form = useBlockForm()
const folderId = computed(() => folderAt(form, 'binding'))
</script>

<template>
  <ItemBindingField />
  <AttributeField
    path="attribute"
    label="Text"
    :folder-id="folderId"
    :types="['rich_text']"
    hint="A rich text attribute of the folder."
  />
</template>
