<script setup lang="ts">
import { WEBHOOK_PREVIOUS_SECRET_HOURS, type CreatedWebhook, type Webhook } from '@16bit/core'
import { ref, watch } from 'vue'
import { asRequestError } from '../../api/client.ts'
import { BaseButton, BaseDialog, FormNotice } from '../../ui/index.ts'
import { webhookErrorText } from './webhooks.ts'
import WebhookSecret from './WebhookSecret.vue'

// Rotate a webhook's signing secret: ask, then show the new secret once (D109). The previous
// secret keeps signing as a second `v1=` for a while, so the receiver can be updated.

const open = defineModel<boolean>('open', { default: false })

const { webhook, rotate } = defineProps<{
  webhook: Webhook | null
  rotate: (webhook: Webhook) => Promise<CreatedWebhook>
}>()

// Only the webhook leaves the dialog: the secret stays here until Done.
const emit = defineEmits<{ rotated: [webhook: Webhook] }>()

const busy = ref(false)
const error = ref('')
const rotated = ref<CreatedWebhook | null>(null)

watch(open, () => {
  // Drop the secret as soon as the dialog closes, so it is not kept in memory.
  rotated.value = null
  busy.value = false
  error.value = ''
})

async function confirm() {
  if (busy.value || !webhook) return
  busy.value = true
  error.value = ''
  try {
    rotated.value = await rotate(webhook)
    emit('rotated', rotated.value.webhook)
  } catch (thrown) {
    error.value = webhookErrorText('The secret was not rotated.', asRequestError(thrown))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <BaseDialog
    v-model:open="open"
    :title="rotated ? 'New signing secret' : 'Rotate signing secret?'"
    :description="
      rotated
        ? 'Copy the secret now. It is shown only once and cannot be read again. Choose Done when you have it.'
        : `A new secret signs every request from now on. The current one keeps signing beside it for ${String(WEBHOOK_PREVIOUS_SECRET_HOURS)} hours, so you can update the receiver.`
    "
    :persistent="busy || rotated !== null"
    data-rotate-dialog
  >
    <WebhookSecret
      v-if="rotated"
      :secret="rotated.secret"
      :hint="`For ${rotated.webhook.url}.`"
      @done="open = false"
    />
    <div v-else class="flex flex-col gap-4">
      <p v-if="webhook" class="m-0 font-mono text-secondary break-all text-ink2">
        {{ webhook.url }}
      </p>
      <FormNotice v-if="error">{{ error }}</FormNotice>
      <div class="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
        <BaseButton :disabled="busy" autofocus @click="open = false">Cancel</BaseButton>
        <BaseButton variant="primary" :disabled="busy" data-confirm-rotate @click="confirm">{{
          busy ? 'Rotating' : 'Rotate secret'
        }}</BaseButton>
      </div>
    </div>
  </BaseDialog>
</template>
