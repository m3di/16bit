<script setup lang="ts">
import {
  MAX_WEBHOOK_FOLDERS,
  WEBHOOK_EVENTS,
  type CreateWebhook,
  type CreatedWebhook,
  type HubDescription,
  type Webhook,
  type WebhookEventKind,
} from '@16bit/core'
import { computed, ref, useId, watch } from 'vue'
import { asRequestError } from '../../api/client.ts'
import { BaseButton, BaseDialog, BaseInput, CheckboxField, FormNotice } from '../../ui/index.ts'
import { settingsTree } from './schema.ts'
import { createErrorText, EVENT_LABELS, urlProblem } from './webhooks.ts'
import WebhookSecret from './WebhookSecret.vue'

// Create a webhook, then show its signing secret once: no read returns it afterwards (D109).

const open = defineModel<boolean>('open', { default: false })

const { description, create } = defineProps<{
  description: HubDescription
  create: (input: CreateWebhook) => Promise<CreatedWebhook>
}>()

// Only the webhook leaves the dialog: the secret stays here until Done.
const emit = defineEmits<{ created: [webhook: Webhook] }>()

const formId = useId()
const url = ref('')
const events = ref<Record<WebhookEventKind, boolean>>(allEvents())
const folders = ref<Record<string, boolean>>({})
const busy = ref(false)
const urlError = ref('')
const eventsError = ref('')
const foldersError = ref('')
const error = ref('')
const created = ref<CreatedWebhook | null>(null)

function allEvents(): Record<WebhookEventKind, boolean> {
  return Object.fromEntries(WEBHOOK_EVENTS.map((e) => [e, true])) as Record<
    WebhookEventKind,
    boolean
  >
}

watch(open, (isOpen) => {
  // Drop the secret as soon as the dialog closes, so it is not kept in memory.
  created.value = null
  if (!isOpen) return
  url.value = ''
  events.value = allEvents()
  folders.value = {}
  busy.value = false
  urlError.value = ''
  eventsError.value = ''
  foldersError.value = ''
  error.value = ''
})

/** The hub and its folders in tree order, indented by depth in the label. */
const folderChoices = computed(() =>
  settingsTree(description).map((entry) => ({
    id: entry.folder.id,
    label:
      entry.folder.id === description.hub.id
        ? `${entry.folder.name} (top level)`
        : `${'— '.repeat(entry.depth)}${entry.folder.name}`,
  })),
)

async function submit() {
  if (busy.value) return
  const chosenEvents = WEBHOOK_EVENTS.filter((e) => events.value[e])
  const chosenFolders = folderChoices.value.map((f) => f.id).filter((id) => folders.value[id])
  urlError.value = urlProblem(url.value)
  eventsError.value = chosenEvents.length === 0 ? 'Choose at least one kind of change.' : ''
  foldersError.value =
    chosenFolders.length > MAX_WEBHOOK_FOLDERS
      ? `Choose at most ${String(MAX_WEBHOOK_FOLDERS)} folders, or none for all of them.`
      : ''
  if (urlError.value || eventsError.value || foldersError.value) return
  busy.value = true
  error.value = ''
  try {
    created.value = await create({
      url: url.value.trim(),
      events: chosenEvents,
      folderIds: chosenFolders,
    })
    emit('created', created.value.webhook)
  } catch (thrown) {
    const text = createErrorText(asRequestError(thrown))
    urlError.value = text.url
    error.value = text.form
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <BaseDialog
    v-model:open="open"
    :title="created ? 'Webhook signing secret' : 'New webhook'"
    :description="
      created
        ? 'Copy the secret now. It is shown only once and cannot be read again. Choose Done when you have it.'
        : `Each change in ${description.hub.name} that you choose is sent to this address as a signed POST, in order.`
    "
    :persistent="busy || created !== null"
    width="lg"
  >
    <!-- While the secret shows, Escape, Close and the backdrop do nothing: only Done closes. -->
    <WebhookSecret
      v-if="created"
      :secret="created.secret"
      :hint="`For ${created.webhook.url}.`"
      @done="open = false"
    />

    <form
      v-else
      class="flex flex-col gap-4"
      :aria-busy="busy ? 'true' : undefined"
      novalidate
      data-webhook-form
      @submit.prevent="submit"
    >
      <BaseInput
        v-model="url"
        label="Address"
        type="url"
        mono
        maxlength="2048"
        spellcheck="false"
        autocomplete="off"
        placeholder="https://example.com/hooks/16bit"
        hint="HTTPS only. Private and local addresses are refused unless the operator allows them."
        :error="urlError"
        :disabled="busy"
        autofocus
        data-webhook-url
      />

      <fieldset
        class="m-0 flex min-w-0 flex-col gap-1 border-0 p-0"
        :aria-describedby="eventsError ? `${formId}-events-error` : undefined"
        data-webhook-events
      >
        <legend class="mb-1 p-0 text-secondary text-ink3">Changes to send</legend>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-x-4">
          <CheckboxField
            v-for="e in WEBHOOK_EVENTS"
            :key="e"
            v-model="events[e]"
            :label="EVENT_LABELS[e]"
            :disabled="busy"
          />
        </div>
        <span
          v-if="eventsError"
          :id="`${formId}-events-error`"
          class="text-secondary text-danger"
          >{{ eventsError }}</span
        >
      </fieldset>

      <fieldset
        class="m-0 flex min-w-0 flex-col gap-1 border-0 p-0"
        :aria-describedby="`${formId}-folders-hint`"
        data-webhook-folders
      >
        <legend class="mb-1 p-0 text-secondary text-ink3">Folders</legend>
        <div
          v-if="folderChoices.length > 0"
          class="grid max-h-48 grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-x-4 overflow-y-auto"
        >
          <CheckboxField
            v-for="f in folderChoices"
            :key="f.id"
            v-model="folders[f.id]"
            :label="f.label"
            :disabled="busy"
          />
        </div>
        <span :id="`${formId}-folders-hint`" class="text-secondary text-ink3">{{
          folderChoices.length > 0
            ? 'A ticked folder sends changes to the items directly in it, not in its subfolders. Leave all unticked to send every folder’s, including folders added later.'
            : 'This hub has no folders yet: changes from every folder are sent.'
        }}</span>
        <span v-if="foldersError" class="text-secondary text-danger">{{ foldersError }}</span>
      </fieldset>

      <FormNotice v-if="error">{{ error }}</FormNotice>
      <div class="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
        <BaseButton :disabled="busy" @click="open = false">Cancel</BaseButton>
        <BaseButton type="submit" variant="primary" :disabled="busy">{{
          busy ? 'Creating' : 'Create webhook'
        }}</BaseButton>
      </div>
    </form>
  </BaseDialog>
</template>
