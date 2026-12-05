<script setup lang="ts">
import { WEBHOOK_SIGNATURE_HEADER } from '@16bit/core'
import { onMounted, ref, useTemplateRef } from 'vue'
import { BaseButton, BaseInput, FormNotice } from '../../ui/index.ts'

// A webhook's signing secret, shown once after a create or a rotate. The API never returns it
// again, so the dialog around this stays open until Done.

const { secret, hint } = defineProps<{ secret: string; hint: string }>()
const emit = defineEmits<{ done: [] }>()

const copied = ref<'idle' | 'done' | 'failed'>('idle')
const field = useTemplateRef<HTMLElement>('field')

onMounted(() => {
  // The secret is what the reader came for: select it, ready to copy.
  const input = field.value?.querySelector('input')
  input?.focus()
  input?.select()
})

async function copy() {
  try {
    await navigator.clipboard.writeText(secret)
    copied.value = 'done'
  } catch {
    copied.value = 'failed'
  }
}
</script>

<template>
  <div class="flex flex-col gap-4" data-webhook-secret>
    <div ref="field">
      <BaseInput
        :model-value="secret"
        label="Signing secret"
        readonly
        mono
        spellcheck="false"
        autocomplete="off"
        autofocus
        :hint="`${hint} Check each request's ${WEBHOOK_SIGNATURE_HEADER} header with it.`"
      />
    </div>
    <FormNotice v-if="copied === 'done'" tone="info">The secret is copied.</FormNotice>
    <FormNotice v-else-if="copied === 'failed'"
      >The secret could not be copied. Select it and copy it yourself.</FormNotice
    >
    <div class="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
      <BaseButton @click="emit('done')">Done</BaseButton>
      <BaseButton variant="primary" @click="copy">Copy secret</BaseButton>
    </div>
  </div>
</template>
