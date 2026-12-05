import type { Subject } from '@16bit/core'
import { describe, expect, it } from 'vitest'
import { ApiRequestError } from '../../api/client.ts'
import { description } from './fixtures.test-utils.ts'
import { delivery, webhook } from './webhook-fixtures.test-utils.ts'
import {
  canManageWebhooks,
  createErrorText,
  deliveryResponse,
  deliveryStatus,
  eventsSummary,
  foldersSummary,
  urlProblem,
  webhookActions,
  webhookErrorText,
  webhookStatus,
} from './webhooks.ts'

const member: Subject = { id: 'p', kind: 'user', workspaceRole: 'member' }

describe('canManageWebhooks', () => {
  it('follows webhook.manage: hub admins only', () => {
    expect(canManageWebhooks(member, 'hub_admin')).toBe(true)
    expect(canManageWebhooks(member, 'editor')).toBe(false)
    expect(canManageWebhooks({ ...member, workspaceRole: 'owner' }, 'viewer')).toBe(false)
    expect(canManageWebhooks(null, 'hub_admin')).toBe(false)
  })
})

describe('summaries', () => {
  it('names all events, or the chosen ones in order', () => {
    expect(
      eventsSummary([
        'comment.deleted',
        'item.created',
        'item.changed',
        'item.deleted',
        'comment.created',
        'comment.changed',
      ]),
    ).toBe('All events')
    expect(eventsSummary(['comment.created', 'item.deleted'])).toBe('Item deleted, Comment created')
  })

  it('names folders, a gone one by ID', () => {
    const d = description()
    expect(foldersSummary([], d)).toBe('All folders')
    expect(foldersSummary(['backlog', 'gone'], d)).toBe('Backlog, gone')
  })
})

describe('webhookStatus', () => {
  it('says why a webhook is paused', () => {
    expect(webhookStatus(webhook())).toMatchObject({ label: 'Active', tone: 'success' })
    expect(webhookStatus(webhook({ status: 'paused', pausedReason: 'failing' })).reason).toContain(
      'kept failing',
    )
    expect(
      webhookStatus(webhook({ status: 'paused', pausedReason: 'access_lost' })).reason,
    ).toContain('no longer one')
    expect(webhookStatus(webhook({ status: 'paused', pausedReason: 'manual' }))).toMatchObject({
      tone: 'neutral',
      reason: 'Paused by a hub admin.',
    })
  })
})

describe('deliveries', () => {
  it('shows status and response from what the API says', () => {
    expect(deliveryStatus(delivery()).label).toBe('Delivered')
    expect(deliveryStatus(delivery({ status: 'pending', attempts: 0 })).label).toBe('Pending')
    expect(deliveryStatus(delivery({ status: 'pending', attempts: 3 })).label).toBe('Retrying')
    expect(deliveryResponse(delivery())).toBe('200')
    expect(deliveryResponse(delivery({ responseStatus: 500, error: 'boom' }))).toBe('500: boom')
    expect(deliveryResponse(delivery({ responseStatus: null, error: 'timeout' }))).toBe('timeout')
    expect(
      deliveryResponse(delivery({ status: 'pending', attempts: 0, responseStatus: null })),
    ).toBe('Not sent yet')
  })
})

describe('errors', () => {
  it('puts a refused address under the field', () => {
    const e = new ApiRequestError('invalid_webhook_url', 'resolves to 10.0.0.1', 422)
    expect(createErrorText(e)).toEqual({
      url: 'This address cannot receive webhooks. resolves to 10.0.0.1',
      form: '',
    })
    expect(createErrorText(new ApiRequestError('limit_reached', 'x', 409)).form).toContain(
      'Delete one first',
    )
    expect(createErrorText(new ApiRequestError('forbidden', 'x', 403)).form).toContain(
      'does not allow',
    )
  })

  it('words a refused write', () => {
    expect(webhookErrorText('Not paused.', new ApiRequestError('conflict', 'x', 409))).toContain(
      'Someone changed it',
    )
    expect(webhookErrorText('Not paused.', new ApiRequestError('not_found', 'x', 404))).toContain(
      'no longer available',
    )
  })
})

describe('urlProblem', () => {
  it('takes what the API takes', () => {
    expect(urlProblem('https://example.com/hook')).toBe('')
    expect(urlProblem('  ')).toContain('Enter the address')
    expect(urlProblem('example.com')).toContain('full address')
    expect(urlProblem('http://example.com')).toContain('HTTPS only')
    expect(urlProblem('https://u:p@example.com')).toContain('user name')
    expect(urlProblem('https://example.com/#x')).toContain('fragment')
  })
})

describe('webhookActions', () => {
  it('offers pause or resume, and waits while one saves', () => {
    expect(webhookActions(webhook(), false).map((a) => a.key)).toEqual([
      'pause',
      'rotate',
      'log',
      'delete',
    ])
    expect(webhookActions(webhook({ status: 'paused' }), true)[0]).toMatchObject({
      key: 'resume',
      disabled: true,
    })
  })
})
