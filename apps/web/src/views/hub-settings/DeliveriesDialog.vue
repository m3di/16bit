<script setup lang="ts">
import {
  WEBHOOK_DELIVERY_RETENTION_DAYS,
  type Webhook,
  type WebhookDelivery,
  type WebhookDeliveryPage,
} from '@16bit/core'
import { computed, ref, watch } from 'vue'
import { asRequestError, type ApiRequestError } from '../../api/client.ts'
import {
  BaseButton,
  BaseDialog,
  DataTable,
  FormNotice,
  StatusDot,
  type SettingsState,
  type TableColumn,
} from '../../ui/index.ts'
import type { Load } from '../home/useDashboard.ts'
import {
  deliveryResponse,
  deliveryStatus,
  deliveryWhen,
  EVENT_LABELS,
  webhookStatus,
} from './webhooks.ts'

// A webhook's delivery log (D109): newest first, kept for 7 days once delivered; pending ones
// stay until sent. Read-only, so it has no writes to roll back.

const open = defineModel<boolean>('open', { default: false })

const { webhook, read } = defineProps<{
  webhook: Webhook | null
  read: (webhookId: string, cursor: string | null) => Promise<WebhookDeliveryPage>
}>()

type Row = WebhookDelivery & { id: string }

const page = ref<Load<{ rows: Row[]; next: string | null }>>({ state: 'loading' })
const older = ref<'idle' | 'loading'>('idle')
const olderError = ref('')

// Each read takes a ticket; an answer whose ticket is no longer the latest (the dialog was
// closed, reopened for another webhook, or read again) is dropped, so one webhook's log never
// shows under another's.
let ticket = 0

const rowsOf = (p: WebhookDeliveryPage): Row[] =>
  p.items.map((d) => ({ ...d, id: `${d.webhookId}:${String(d.seq)}` }))

async function load() {
  const mine = ++ticket
  older.value = 'idle'
  olderError.value = ''
  if (!webhook) return
  page.value = { state: 'loading' }
  try {
    const first = await read(webhook.id, null)
    if (mine !== ticket) return
    page.value = { state: 'ready', data: { rows: rowsOf(first), next: first.nextCursor } }
  } catch (thrown) {
    if (mine !== ticket) return
    page.value = { state: 'error', error: asRequestError(thrown) }
  }
}

async function loadOlder() {
  const p = page.value
  if (!webhook || p.state !== 'ready' || !p.data.next || older.value === 'loading') return
  const mine = ticket
  older.value = 'loading'
  olderError.value = ''
  try {
    const more = await read(webhook.id, p.data.next)
    if (mine !== ticket) return
    p.data.rows.push(...rowsOf(more))
    p.data.next = more.nextCursor
  } catch (thrown) {
    if (mine !== ticket) return
    olderError.value = `Older deliveries could not be loaded. ${asRequestError(thrown).message}`
  } finally {
    if (mine === ticket) older.value = 'idle'
  }
}

watch(open, (isOpen) => {
  if (isOpen) {
    void load()
    return
  }
  ticket++
  page.value = { state: 'loading' }
})

const COLUMNS: TableColumn[] = [
  { key: 'seq', label: 'Seq', rowHeader: true, align: 'end', shrink: true },
  { key: 'event', label: 'Change' },
  { key: 'status', label: 'Status' },
  { key: 'attempts', label: 'Attempts', align: 'end', shrink: true },
  { key: 'response', label: 'Response', wrap: true },
  { key: 'when', label: 'When' },
]

const errorOf = (e: ApiRequestError) =>
  e.isNotFound ? 'not-found' : e.isNoPermission ? 'no-permission' : 'error'

const state = computed((): SettingsState => {
  const p = page.value
  if (p.state === 'loading') return 'loading'
  if (p.state === 'error') return errorOf(p.error)
  return p.data.rows.length === 0 ? 'empty' : 'ready'
})

const stateTitle = computed(
  () =>
    ({
      loading: 'Loading deliveries',
      empty: 'No deliveries yet',
      error: 'The deliveries could not be loaded',
      'no-permission': 'You cannot see this webhook’s deliveries',
      'not-found': 'This webhook is not available',
      ready: '',
    })[state.value],
)
const stateMessage = computed(() => {
  const p = page.value
  switch (state.value) {
    case 'empty':
      return `Nothing was sent in the last ${String(WEBHOOK_DELIVERY_RETENTION_DAYS)} days. Changes made after the webhook was created show here as they are sent.`
    case 'no-permission':
      return 'Only hub admins read the delivery log.'
    case 'not-found':
      return 'It may have been deleted.'
    case 'error':
      return p.state === 'error' ? p.error.message : ''
    default:
      return ''
  }
})

const paused = computed(() => (webhook ? webhookStatus(webhook) : null))
</script>

<template>
  <BaseDialog
    v-model:open="open"
    title="Delivery log"
    :description="webhook?.url ?? ''"
    :state="state"
    :state-title="stateTitle"
    :state-message="stateMessage"
    width="lg"
    data-deliveries-dialog
  >
    <template v-if="state === 'error'" #state-action>
      <BaseButton size="sm" @click="load">Try again</BaseButton>
    </template>

    <div v-if="page.state === 'ready'" class="flex flex-col gap-3">
      <p v-if="webhook?.status === 'paused'" class="m-0 text-secondary text-ink2" data-paused-note>
        This webhook is paused. {{ paused?.reason }}
      </p>
      <DataTable
        mode="static"
        caption="Deliveries of this webhook, newest first"
        :columns="COLUMNS"
        :rows="page.data.rows"
        :min-width="560"
        :row-attrs="() => ({ 'data-delivery-row': true })"
      >
        <template #cell="{ row: d, column }">
          <span v-if="column.key === 'seq'" class="font-mono">{{ d.seq }}</span>
          <template v-else-if="column.key === 'event'">{{ EVENT_LABELS[d.event] }}</template>
          <StatusDot
            v-else-if="column.key === 'status'"
            :label="deliveryStatus(d).label"
            :tone="deliveryStatus(d).tone"
          />
          <template v-else-if="column.key === 'attempts'">{{ d.attempts }}</template>
          <span v-else-if="column.key === 'response'" class="text-secondary text-ink2">{{
            deliveryResponse(d)
          }}</span>
          <span v-else-if="column.key === 'when'" class="text-secondary text-ink2">{{
            deliveryWhen(d)
          }}</span>
        </template>
      </DataTable>
      <FormNotice v-if="olderError">{{ olderError }}</FormNotice>
      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
        <BaseButton
          v-if="page.data.next"
          size="sm"
          :disabled="older === 'loading'"
          data-older-deliveries
          @click="loadOlder"
          >{{ older === 'loading' ? 'Loading older' : 'Show older deliveries' }}</BaseButton
        >
        <span v-else class="text-secondary text-ink3"
          >Delivered ones are kept {{ WEBHOOK_DELIVERY_RETENTION_DAYS }} days.</span
        >
        <BaseButton size="sm" data-refresh-deliveries @click="load">Refresh</BaseButton>
      </div>
    </div>
  </BaseDialog>
</template>
