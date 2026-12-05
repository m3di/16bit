import type { Webhook, WebhookDelivery } from '@16bit/core'
import { HUB, WS } from './fixtures.test-utils.ts'

// Shared webhook test data. Only imported by tests.

export const SECRET = `whsec_${'a'.repeat(43)}`
export const NEW_SECRET = `whsec_${'b'.repeat(43)}`

export const webhook = (over: Partial<Webhook> = {}): Webhook => ({
  workspaceId: WS,
  id: 'wh1',
  hubId: HUB,
  url: 'https://hooks.example.com/16bit',
  events: ['item.created', 'item.changed', 'item.deleted'],
  folderIds: [],
  status: 'active',
  pausedReason: null,
  pausedAt: null,
  deliversAs: 'p-sara',
  createdBy: 'p-sara',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
  previousSecretUntil: null,
  version: 1,
  ...over,
})

export const delivery = (over: Partial<WebhookDelivery> = {}): WebhookDelivery => ({
  webhookId: 'wh1',
  seq: 42,
  event: 'item.changed',
  status: 'delivered',
  attempts: 1,
  createdAt: '2026-12-01T10:00:00.000Z',
  lastAttemptAt: '2026-12-01T10:00:01.000Z',
  nextAttemptAt: null,
  deliveredAt: '2026-12-01T10:00:01.000Z',
  responseStatus: 200,
  error: null,
  ...over,
})
