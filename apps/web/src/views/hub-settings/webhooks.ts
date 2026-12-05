import {
  can,
  WEBHOOK_EVENTS,
  type HubDescription,
  type HubRole,
  type Subject,
  type Webhook,
  type WebhookDelivery,
  type WebhookEventKind,
} from '@16bit/core'
import type { ApiRequestError } from '../../api/client.ts'

// Webhooks in hub settings (D109, M7-06). Who may manage them comes from `can()`
// (`webhook.manage`: hub admins only; agents never), so the page offers exactly what the API
// allows.

/** List, create, pause, resume, rotate and delete webhooks, and read their log. */
export const canManageWebhooks = (viewer: Subject | null, hubRole: HubRole) =>
  !!viewer && can(viewer, 'webhook.manage', { hubGrant: hubRole }) === 'allow'

export const WEBHOOKS_HIDDEN = 'Only hub admins see and manage this hub’s webhooks.'

export const EVENT_LABELS: Record<WebhookEventKind, string> = {
  'item.created': 'Item created',
  'item.changed': 'Item changed',
  'item.deleted': 'Item deleted',
  'comment.created': 'Comment created',
  'comment.changed': 'Comment edited or reacted to',
  'comment.deleted': 'Comment deleted',
}

/** "All events", or the chosen kinds in their fixed order. */
export function eventsSummary(events: readonly WebhookEventKind[]): string {
  if (WEBHOOK_EVENTS.every((e) => events.includes(e))) return 'All events'
  return WEBHOOK_EVENTS.filter((e) => events.includes(e))
    .map((e) => EVENT_LABELS[e])
    .join(', ')
}

/**
 * "All folders", or the folders' names. A folder the description no longer holds (deleted since)
 * shows by ID, never a made-up name.
 */
export function foldersSummary(folderIds: readonly string[], description: HubDescription): string {
  if (folderIds.length === 0) return 'All folders'
  return folderIds.map((id) => description.folders.find((f) => f.id === id)?.name ?? id).join(', ')
}

export type WebhookTone = 'success' | 'warning' | 'neutral'

/** The status cell: a label for the StatusDot, its tone, and why it is paused. */
export function webhookStatus(w: Webhook): { label: string; tone: WebhookTone; reason: string } {
  if (w.status === 'active') return { label: 'Active', tone: 'success', reason: '' }
  switch (w.pausedReason) {
    case 'failing':
      return {
        label: 'Paused',
        tone: 'warning',
        reason: 'Its oldest delivery kept failing for 24 hours. Resume to retry it.',
      }
    case 'access_lost':
      return {
        label: 'Paused',
        tone: 'warning',
        reason: 'The hub admin it delivered as is no longer one. Resume to deliver as you.',
      }
    default:
      return { label: 'Paused', tone: 'neutral', reason: 'Paused by a hub admin.' }
  }
}

const dateTimeFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' })

/** "Dec 5, 2026, 1:15 PM" in the reader's time zone. */
export function dateTime(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : dateTimeFormat.format(date)
}

/** The log's status cell, from what the API says about the delivery and nothing else. */
export function deliveryStatus(d: WebhookDelivery): { label: string; tone: WebhookTone } {
  if (d.status === 'delivered') return { label: 'Delivered', tone: 'success' }
  if (d.attempts === 0) return { label: 'Pending', tone: 'neutral' }
  return { label: 'Retrying', tone: 'warning' }
}

/** The log's response cell: the receiver's status, else why no answer came. */
export function deliveryResponse(d: WebhookDelivery): string {
  if (d.responseStatus !== null) {
    return d.error ? `${String(d.responseStatus)}: ${d.error}` : String(d.responseStatus)
  }
  if (d.error) return d.error
  return d.attempts === 0 ? 'Not sent yet' : 'No answer'
}

/** The log's when cell: delivered at, else the next attempt, else when it was enqueued. */
export function deliveryWhen(d: WebhookDelivery): string {
  if (d.deliveredAt) return dateTime(d.deliveredAt)
  if (d.nextAttemptAt) return `Next try ${dateTime(d.nextAttemptAt)}`
  return `Queued ${dateTime(d.createdAt)}`
}

/** Why a webhook write was refused, in words for the reader. */
export function webhookErrorText(what: string, error: ApiRequestError): string {
  if (error.isNoPermission) return `${what} Your role does not allow this.`
  if (error.isNotFound) return `${what} This webhook is no longer available.`
  if (error.code === 'network') return `${what} The server could not be reached.`
  if (error.code === 'conflict')
    return `${what} Someone changed it meanwhile; it shows as it is now.`
  return `${what} ${error.message}`
}

/** A create's error, placed by field where it is about one. */
export function createErrorText(error: ApiRequestError): { url: string; form: string } {
  if (error.code === 'invalid_webhook_url') {
    return { url: `This address cannot receive webhooks. ${error.message}`, form: '' }
  }
  if (error.code === 'limit_reached') {
    return { url: '', form: 'This hub has as many webhooks as it can hold. Delete one first.' }
  }
  if (error.isNoPermission) {
    return { url: '', form: 'Your role does not allow creating webhooks in this hub.' }
  }
  return { url: '', form: `The webhook was not created. ${error.message}` }
}

/** A URL the API will take, or why not: absolute `https`, no user, password or fragment. */
export function urlProblem(raw: string): string {
  const text = raw.trim()
  if (!text) return 'Enter the address that receives the webhook.'
  if (!URL.canParse(text)) return 'Enter a full address, such as https://example.com/hooks/16bit.'
  const url = new URL(text)
  if (url.protocol !== 'https:') return 'Webhooks are sent over HTTPS only.'
  if (url.username || url.password || url.hash) {
    return 'Leave out a user name, password or # fragment.'
  }
  return ''
}

/** One entry of a row's menu, as RowActionsMenu takes it. */
export interface WebhookAction {
  key: 'pause' | 'resume' | 'rotate' | 'log' | 'delete'
  label: string
  danger?: boolean
  disabled?: boolean
  reason?: string
}

/** A row's menu. Pause or resume waits while the last one is still saving. */
export function webhookActions(w: Webhook, saving: boolean): WebhookAction[] {
  const toggle: WebhookAction =
    w.status === 'active' ? { key: 'pause', label: 'Pause' } : { key: 'resume', label: 'Resume' }
  return [
    saving ? { ...toggle, disabled: true, reason: 'Saving the last change.' } : toggle,
    { key: 'rotate', label: 'Rotate secret' },
    { key: 'log', label: 'Delivery log' },
    { key: 'delete', label: 'Delete', danger: true },
  ]
}
