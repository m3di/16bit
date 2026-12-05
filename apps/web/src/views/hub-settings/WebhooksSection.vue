<script setup lang="ts">
import {
  MAX_WEBHOOKS_PER_HUB,
  WEBHOOK_RETRY_HOURS,
  type CreatedWebhook,
  type HubDescription,
  type Subject,
  type Webhook,
} from '@16bit/core'
import { computed, onMounted, ref } from 'vue'
import { asRequestError } from '../../api/client.ts'
import {
  ActorChip,
  BaseButton,
  ConfirmDialog,
  DataTable,
  displayUrl,
  FormNotice,
  RowActionsMenu,
  SettingsSection,
  StatusDot,
  type SettingsState,
  type TableColumn,
} from '../../ui/index.ts'
import DeliveriesDialog from './DeliveriesDialog.vue'
import RotateWebhookDialog from './RotateWebhookDialog.vue'
import type { HubAccess } from './useHubAccess.ts'
import type { HubWebhooks } from './useHubWebhooks.ts'
import WebhookDialog from './WebhookDialog.vue'
import {
  canManageWebhooks,
  eventsSummary,
  foldersSummary,
  webhookErrorText,
  WEBHOOKS_HIDDEN,
  webhookActions,
  webhookStatus,
} from './webhooks.ts'

const { viewer, description, webhooks, access } = defineProps<{
  viewer: Subject | null
  description: HubDescription
  webhooks: HubWebhooks
  /** For the names of who each webhook delivers as. */
  access: HubAccess
}>()

const emit = defineEmits<{ status: [text: string, focus: boolean] }>()

/** The address without its scheme or trailing slash: every webhook is HTTPS. */
const short = (url: string) => displayUrl(url).text

const manages = computed(() => canManageWebhooks(viewer, description.hubRole))

onMounted(() => {
  if (!manages.value) return
  void webhooks.load()
  // Only for the names of who each webhook delivers as; without it they show as short IDs.
  if (access.members.value.state !== 'ready') void access.loadMembers()
})

const list = computed(() => webhooks.webhooks.value)
const rows = computed(() => (list.value.state === 'ready' ? list.value.data : []))
const full = computed(() => rows.value.length >= MAX_WEBHOOKS_PER_HUB)

const COLUMNS: TableColumn[] = [
  { key: 'url', label: 'Address', rowHeader: true },
  { key: 'events', label: 'Changes', wrap: true },
  { key: 'folders', label: 'Folders', wrap: true },
  { key: 'status', label: 'Status', wrap: true },
  { key: 'deliversAs', label: 'Delivers as', wrap: true },
  { key: 'actions', label: 'Actions', labelHidden: true, align: 'end', shrink: true },
]

const state = computed((): SettingsState => {
  if (!manages.value) return 'no-permission'
  const l = list.value
  if (l.state === 'loading') return 'loading'
  if (l.state === 'error') {
    if (l.error.isNotFound) return 'not-found'
    return l.error.isNoPermission ? 'no-permission' : 'error'
  }
  return l.data.length === 0 ? 'empty' : 'ready'
})
const stateTitle = computed(
  () =>
    ({
      loading: 'Loading webhooks',
      'no-permission': 'You cannot see this hub’s webhooks',
      'not-found': 'This hub is not available',
      error: 'The webhooks could not be loaded',
      empty: 'No webhooks yet',
      ready: '',
    })[state.value],
)
const stateMessage = computed(() => {
  switch (state.value) {
    case 'no-permission':
      return WEBHOOKS_HIDDEN
    case 'not-found':
      return 'It may not exist, or it may not be shared with you.'
    case 'error':
      return list.value.state === 'error' ? list.value.error.message : ''
    case 'empty':
      return 'A webhook sends this hub’s changes to an HTTPS address you choose, signed, as they happen.'
    default:
      return ''
  }
})

const deliversAs = (w: Webhook) => {
  const m = access.members.value
  const p = m.state === 'ready' ? m.data.find((x) => x.id === w.deliversAs) : undefined
  return p
    ? { id: p.id, name: p.name, kind: 'person' as const }
    : { id: w.deliversAs, kind: 'unknown' as const }
}

const createOpen = ref(false)
function onCreated(created: CreatedWebhook) {
  emit('status', `Created a webhook for ${short(created.webhook.url)}.`, false)
}

// The row an action was chosen on, followed by ID so a dialog always acts on its latest
// version (a pause in between bumps it); the snapshot stands in once the row is gone.
const picked = ref<Webhook | null>(null)
const target = computed(() => rows.value.find((w) => w.id === picked.value?.id) ?? picked.value)
const rotateOpen = ref(false)
const logOpen = ref(false)
const deleteOpen = ref(false)
const deleteBusy = ref(false)
const deleteError = ref('')

async function onAction(w: Webhook, key: string) {
  picked.value = w
  switch (key) {
    case 'pause':
    case 'resume': {
      const ok = await webhooks.setStatus(w.id, key === 'pause' ? 'paused' : 'active')
      if (ok) {
        emit(
          'status',
          key === 'pause'
            ? `Paused the webhook for ${short(w.url)}. Changes made meanwhile are sent when it resumes.`
            : `Resumed the webhook for ${short(w.url)}. It delivers as you, from where it stopped.`,
          false,
        )
      }
      return
    }
    case 'rotate':
      rotateOpen.value = true
      return
    case 'log':
      logOpen.value = true
      return
    case 'delete':
      deleteError.value = ''
      deleteOpen.value = true
  }
}

function onRotated(rotated: CreatedWebhook) {
  emit('status', `Rotated the secret for ${short(rotated.webhook.url)}.`, false)
}

// Deleting cannot be undone, so it asks first and waits for the answer in its dialog.
async function confirmDelete() {
  const w = target.value
  if (!w) return
  deleteBusy.value = true
  deleteError.value = ''
  try {
    await webhooks.remove(w)
    deleteBusy.value = false
    deleteOpen.value = false
    // The row and its menu are gone; focus moves to the page's status line.
    emit('status', `Deleted the webhook for ${short(w.url)}.`, true)
  } catch (thrown) {
    deleteError.value = webhookErrorText('The webhook was not deleted.', asRequestError(thrown))
    deleteBusy.value = false
  }
}
</script>

<template>
  <SettingsSection
    title="Webhooks"
    :state="state"
    :state-title="stateTitle"
    :state-message="stateMessage"
    :description="`Each request is a POST signed with the webhook's secret, sent in order and at least once. A failing delivery holds its webhook back and is retried for ${String(WEBHOOK_RETRY_HOURS)} hours, then the webhook pauses itself. A hub holds at most ${String(MAX_WEBHOOKS_PER_HUB)}.`"
    data-webhooks-section
  >
    <template v-if="manages" #actions>
      <BaseButton :disabled="full" data-new-webhook @click="createOpen = true">
        New webhook
      </BaseButton>
    </template>
    <template v-if="state === 'error'" #state-action>
      <BaseButton size="sm" @click="webhooks.load()">Try again</BaseButton>
    </template>
    <!-- The empty state hides the section's actions, so it offers the first webhook itself. -->
    <template v-else-if="state === 'empty'" #state-action>
      <BaseButton size="sm" data-new-webhook @click="createOpen = true">New webhook</BaseButton>
    </template>

    <FormNotice v-if="webhooks.notice.value" data-webhook-notice>
      {{ webhooks.notice.value }}
      <template #action>
        <BaseButton size="sm" variant="quiet" @click="webhooks.dismissNotice()">Dismiss</BaseButton>
      </template>
    </FormNotice>
    <p v-if="full" class="m-0 text-secondary text-ink3" data-webhooks-full>
      This hub has {{ MAX_WEBHOOKS_PER_HUB }} webhooks, as many as it can hold. Delete one to add
      another.
    </p>

    <DataTable
      mode="static"
      caption="Webhooks of this hub, newest first"
      :columns="COLUMNS"
      :rows="rows"
      :min-width="720"
      :row-attrs="(w) => ({ 'data-webhook-row': true, 'data-webhook-id': w.id })"
    >
      <template #cell="{ row: w, column }">
        <span v-if="column.key === 'url'" class="font-mono text-secondary" :title="w.url">{{
          short(w.url)
        }}</span>
        <span v-else-if="column.key === 'events'" class="text-secondary text-ink2">{{
          eventsSummary(w.events)
        }}</span>
        <span v-else-if="column.key === 'folders'" class="text-secondary text-ink2">{{
          foldersSummary(w.folderIds, description)
        }}</span>
        <span v-else-if="column.key === 'status'" class="flex flex-col gap-0.5">
          <StatusDot :label="webhookStatus(w).label" :tone="webhookStatus(w).tone" />
          <span v-if="w.status === 'paused'" class="text-secondary text-ink3" data-paused-reason>{{
            webhookStatus(w).reason
          }}</span>
        </span>
        <ActorChip v-else-if="column.key === 'deliversAs'" :actor="deliversAs(w)" />
        <RowActionsMenu
          v-else-if="column.key === 'actions'"
          :label="`Actions for ${short(w.url)}`"
          :items="webhookActions(w, webhooks.pending.value.has(w.id))"
          @select="onAction(w, $event)"
        />
      </template>
    </DataTable>
  </SettingsSection>

  <WebhookDialog
    v-model:open="createOpen"
    :description="description"
    :create="webhooks.create"
    @created="onCreated"
  />
  <RotateWebhookDialog
    v-model:open="rotateOpen"
    :webhook="target"
    :rotate="webhooks.rotate"
    @rotated="onRotated"
  />
  <DeliveriesDialog v-model:open="logOpen" :webhook="target" :read="webhooks.deliveries" />
  <ConfirmDialog
    v-model:open="deleteOpen"
    :title="`Delete the webhook for ${target ? short(target.url) : ''}?`"
    message="It stops at once, and its queued deliveries and log are deleted with it. This cannot be undone."
    confirm-label="Delete webhook"
    :busy="deleteBusy"
    :error="deleteError"
    @confirm="confirmDelete"
  />
</template>
