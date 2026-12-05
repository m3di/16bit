import {
  createdWebhookSchema,
  webhookDeliveryPageSchema,
  webhookPageSchema,
  webhookSchema,
  type CreateWebhook,
  type CreatedWebhook,
  type Webhook,
  type WebhookDeliveryPage,
  type WebhookStatus,
} from '@16bit/core'
import { ref } from 'vue'
import {
  asRequestError,
  getAllPages,
  getJson,
  noContent,
  sendJson,
  type ApiRequestError,
  type Fetch,
} from '../../api/client.ts'
import type { Load } from '../home/useDashboard.ts'
import { webhookErrorText } from './webhooks.ts'

/**
 * A hub's webhooks (D109, M7-06): `GET /hubs/:hubId/webhooks` and the `/webhooks/:id` routes.
 * Pause and resume are optimistic and roll back with a notice when the API refuses them.
 * Create and rotate wait for the answer in their dialog, since the answer holds the secret;
 * delete waits in its confirm, since it cannot be undone.
 */
export function useHubWebhooks(
  workspaceId: string,
  hubId: string,
  fetchFn: Fetch = (...args) => fetch(...args),
) {
  const ws = `/v1/workspaces/${encodeURIComponent(workspaceId)}`
  const hubPath = `${ws}/hubs/${encodeURIComponent(hubId)}`
  const hookPath = (id: string) => `${ws}/webhooks/${encodeURIComponent(id)}`

  const webhooks = ref<Load<Webhook[]>>({ state: 'loading' })
  /** Why the last pause or resume was refused, above the table until dismissed. */
  const notice = ref<string | null>(null)

  const list = () => (webhooks.value.state === 'ready' ? webhooks.value.data : null)

  async function load() {
    webhooks.value = { state: 'loading' }
    try {
      webhooks.value = {
        state: 'ready',
        data: await getAllPages(`${hubPath}/webhooks`, webhookPageSchema, fetchFn),
      }
    } catch (error) {
      webhooks.value = { state: 'error', error: asRequestError(error) }
    }
  }

  /** Puts `saved` in place of the row with its ID, if the row is still listed. */
  function replace(saved: Webhook) {
    const rows = list()
    const at = rows?.findIndex((w) => w.id === saved.id) ?? -1
    if (rows && at !== -1) rows[at] = saved
  }

  function drop(id: string) {
    const rows = list()
    const at = rows?.findIndex((w) => w.id === id) ?? -1
    if (rows && at !== -1) rows.splice(at, 1)
  }

  /** A 409's `current`: the webhook as it is now, so the row can show it. */
  function currentOf(error: ApiRequestError): Webhook | null {
    if (error.code !== 'conflict') return null
    const parsed = webhookSchema.safeParse(error.body?.['current'])
    return parsed.success ? parsed.data : null
  }

  /** After a refusal: show what the server has now, or drop a webhook that is gone. */
  function settle(id: string, error: ApiRequestError) {
    const current = currentOf(error)
    if (current) replace(current)
    else if (error.isNotFound) drop(id)
  }

  /** Creates a webhook. Throws the request error for the dialog. The secret is shown once. */
  async function create(input: CreateWebhook): Promise<CreatedWebhook> {
    const created = await sendJson(
      'POST',
      `${hubPath}/webhooks`,
      input,
      createdWebhookSchema,
      fetchFn,
    )
    list()?.unshift(created.webhook)
    return created
  }

  /** Webhooks with a pause or resume in flight: their row offers neither until it settles. */
  const pending = ref(new Set<string>())

  /** Shows the new status at once, then asks the API. A refusal puts the row back. */
  async function setStatus(id: string, status: WebhookStatus): Promise<boolean> {
    const row = list()?.find((w) => w.id === id)
    if (!row || row.status === status || pending.value.has(id)) return true
    const before: Webhook = { ...row }
    pending.value.add(id)
    notice.value = null
    replace({
      ...row,
      status,
      pausedReason: status === 'paused' ? 'manual' : null,
      pausedAt: status === 'paused' ? new Date().toISOString() : null,
    })
    try {
      replace(
        await sendJson(
          'PATCH',
          hookPath(id),
          { version: before.version, status },
          webhookSchema,
          fetchFn,
        ),
      )
      return true
    } catch (raw) {
      const error = asRequestError(raw)
      replace(before)
      settle(id, error)
      notice.value = webhookErrorText(
        status === 'paused' ? 'The webhook was not paused.' : 'The webhook was not resumed.',
        error,
      )
      return false
    } finally {
      pending.value.delete(id)
    }
  }

  /** Issues a new secret. Throws the request error for the dialog. */
  async function rotate(webhook: Webhook): Promise<CreatedWebhook> {
    try {
      const rotated = await sendJson(
        'POST',
        `${hookPath(webhook.id)}/rotate`,
        { version: webhook.version },
        createdWebhookSchema,
        fetchFn,
      )
      replace(rotated.webhook)
      return rotated
    } catch (raw) {
      const error = asRequestError(raw)
      settle(webhook.id, error)
      throw error
    }
  }

  /** Deletes a webhook and its deliveries. Throws the request error for the dialog. */
  async function remove(webhook: Webhook): Promise<void> {
    try {
      await sendJson(
        'DELETE',
        `${hookPath(webhook.id)}?version=${String(webhook.version)}`,
        undefined,
        noContent,
        fetchFn,
      )
      drop(webhook.id)
    } catch (raw) {
      const error = asRequestError(raw)
      settle(webhook.id, error)
      throw error
    }
  }

  /** One page of a webhook's delivery log, newest first. */
  function deliveries(id: string, cursor: string | null = null): Promise<WebhookDeliveryPage> {
    const query = new URLSearchParams({ limit: '50' })
    if (cursor) query.set('cursor', cursor)
    return getJson(
      `${hookPath(id)}/deliveries?${query.toString()}`,
      webhookDeliveryPageSchema,
      fetchFn,
    )
  }

  return {
    webhooks,
    notice,
    pending,
    load,
    create,
    setStatus,
    rotate,
    remove,
    deliveries,
    dismissNotice: () => {
      notice.value = null
    },
  }
}

export type HubWebhooks = ReturnType<typeof useHubWebhooks>
