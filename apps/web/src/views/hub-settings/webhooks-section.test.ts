// @vitest-environment happy-dom
import type { Subject } from '@16bit/core'
import type { VueWrapper } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { flush, mountIn, squeeze, typeInto } from '../../test/mount.ts'
import { RowActionsMenu } from '../../ui/index.ts'
import { fakeApi, json, type Call } from '../hub/fixtures.test-utils.ts'
import ExportSection from './ExportSection.vue'
import { description } from './fixtures.test-utils.ts'
import type { ExportHubResult } from './hubExport.ts'
import { useHubAccess } from './useHubAccess.ts'
import { useHubWebhooks } from './useHubWebhooks.ts'
import { delivery, NEW_SECRET, SECRET, webhook } from './webhook-fixtures.test-utils.ts'
import WebhooksSection from './WebhooksSection.vue'

// M7-06: webhooks in hub settings (list, create with the secret once, pause, resume, rotate,
// delete, the log) and the export button. The store's calls are in useHubWebhooks.test.ts.

const viewer: Subject = { id: 'p-sara', kind: 'user', workspaceRole: 'member' }

const button = (view: VueWrapper, text: string) => {
  const b = view.findAll('button').find((n) => squeeze(n.text()) === text)
  if (!b) throw new Error(`no button "${text}"`)
  return b
}

function mountSection(
  answer: (call: Call) => Response | Promise<Response> = () => json({}, 500),
  options: { rows?: ReturnType<typeof webhook>[]; hubRole?: 'hub_admin' | 'editor' } = {},
) {
  const api = fakeApi((call) => {
    if (call.method === 'GET' && call.path.includes('/hubs/bld/webhooks?')) {
      return json({ items: options.rows ?? [webhook()], nextCursor: null })
    }
    if (call.path.includes('/members?')) {
      return json({
        items: [
          { workspaceId: 'w1', id: 'p-sara', kind: 'user', name: 'Sara', workspaceRole: 'member' },
        ],
        nextCursor: null,
      })
    }
    return answer(call)
  })
  const statuses: unknown[][] = []
  const store = useHubWebhooks('w1', 'bld', api.fetchFn)
  const view = mountIn(WebhooksSection, {
    viewer,
    description: description(options.hubRole ?? 'hub_admin'),
    webhooks: store,
    access: useHubAccess('w1', 'bld', api.fetchFn),
    onStatus: (...args: unknown[]) => statuses.push(args),
  })
  return { view, calls: api.calls, statuses, store }
}

/** True when `secret` is nowhere: not in the page, not in the store, not in a status line. */
const secretGone = (
  secret: string,
  store: ReturnType<typeof useHubWebhooks>,
  statuses: unknown[][],
) =>
  !document.body.innerHTML.includes(secret) &&
  !JSON.stringify(store.webhooks.value).includes(secret) &&
  !JSON.stringify(statuses).includes(secret)

describe('WebhooksSection', () => {
  it('lists webhooks with what they send and who they deliver as', async () => {
    const paused = webhook({
      id: 'wh2',
      url: 'https://b.example.com/x',
      events: ['comment.created'],
      folderIds: ['backlog'],
      status: 'paused',
      pausedReason: 'failing',
      pausedAt: '2026-12-02T10:00:00.000Z',
    })
    const { view } = mountSection(undefined, { rows: [webhook(), paused] })
    await flush()
    const rows = view.findAll('[data-webhook-row]').map((r) => squeeze(r.text()))
    expect(rows[0]).toContain('hooks.example.com/16bit')
    expect(rows[0]).toContain('Item created, Item changed, Item deleted')
    expect(rows[0]).toContain('All folders')
    expect(rows[0]).toContain('Active')
    expect(rows[0]).toContain('Sara')
    expect(rows[1]).toContain('Comment created')
    expect(rows[1]).toContain('Backlog')
    expect(rows[1]).toContain('kept failing for 24 hours')
  })

  it('hides webhooks from anyone below hub admin, and never asks for them', async () => {
    const { view, calls } = mountSection(undefined, { hubRole: 'editor' })
    await flush()
    expect(view.text()).toContain('You cannot see this hub’s webhooks')
    expect(view.find('[data-new-webhook]').exists()).toBe(false)
    expect(calls.filter((c) => c.path.includes('/webhooks'))).toEqual([])
  })

  it('offers the first webhook from the empty state', async () => {
    const { view } = mountSection(undefined, { rows: [] })
    await flush()
    expect(view.text()).toContain('No webhooks yet')
    expect(view.find('[data-new-webhook]').exists()).toBe(true)
  })

  it('creates a webhook and shows its secret once', async () => {
    const made = webhook({ id: 'wh9', url: 'https://new.example.com/' })
    const { view, calls, statuses, store } = mountSection((call) =>
      call.method === 'POST' ? json({ webhook: made, secret: SECRET }, 201) : json({}, 500),
    )
    await flush()
    await view.get('[data-new-webhook]').trigger('click')
    await flush()
    const form = view.get('[data-webhook-form]')
    // An address the API would refuse is caught first.
    await typeInto(view.get('input[data-webhook-url]'), 'http://new.example.com')
    await form.trigger('submit')
    expect(view.text()).toContain('Webhooks are sent over HTTPS only.')
    await typeInto(view.get('input[data-webhook-url]'), 'https://new.example.com')
    await form.trigger('submit')
    await flush()
    expect(calls.at(-1)).toMatchObject({
      method: 'POST',
      body: { url: 'https://new.example.com', folderIds: [] },
    })
    expect((calls.at(-1)?.body as { events: string[] }).events).toHaveLength(6)
    const secret = view.get('[data-webhook-secret] input').element as HTMLInputElement
    expect(secret.value).toBe(SECRET)
    expect(statuses).toEqual([['Created a webhook for new.example.com.', false]])
    await button(view, 'Done').trigger('click')
    await flush()
    expect(view.find('[data-webhook-secret]').exists()).toBe(false)
    expect(view.findAll('[data-webhook-row]')).toHaveLength(2)
    expect(secretGone(SECRET, store, statuses)).toBe(true)
    // Opened again, it is a fresh form: the secret is not shown a second time.
    await view.get('[data-new-webhook]').trigger('click')
    await flush()
    expect(view.find('[data-webhook-form]').exists()).toBe(true)
    expect(view.find('[data-webhook-secret]').exists()).toBe(false)
    expect(secretGone(SECRET, store, statuses)).toBe(true)
  })

  it('puts a refused address under its field', async () => {
    const { view } = mountSection(() =>
      json({ error: 'invalid_webhook_url', message: 'resolves to 10.0.0.1' }, 422),
    )
    await flush()
    await view.get('[data-new-webhook]').trigger('click')
    await flush()
    await typeInto(view.get('input[data-webhook-url]'), 'https://intranet.example.com')
    await view.get('[data-webhook-form]').trigger('submit')
    await flush()
    const field = view.get('input[data-webhook-url]').element.closest('div')
    expect(squeeze(field?.textContent ?? '')).toContain(
      'This address cannot receive webhooks. resolves to 10.0.0.1',
    )
  })

  it('pauses from the row menu, and says so when it is refused', async () => {
    const { view } = mountSection(() => json({ error: 'forbidden', message: 'no' }, 403))
    await flush()
    view.findComponent(RowActionsMenu).vm.$emit('select', 'pause')
    await flush()
    expect(view.get('[data-webhook-notice]').text()).toContain('The webhook was not paused.')
    expect(view.get('[data-webhook-row]').text()).toContain('Active')
  })

  it('rotates the secret after asking, and shows the new one', async () => {
    const { view, calls, statuses, store } = mountSection(() =>
      json({ webhook: webhook({ version: 2 }), secret: NEW_SECRET }),
    )
    await flush()
    view.findComponent(RowActionsMenu).vm.$emit('select', 'rotate')
    await flush()
    expect(view.text()).toContain('keeps signing beside it for 24 hours')
    await view.get('[data-confirm-rotate]').trigger('click')
    await flush()
    expect(calls.at(-1)).toMatchObject({ method: 'POST', body: { version: 1 } })
    const secret = view.get('[data-webhook-secret] input').element as HTMLInputElement
    expect(secret.value).toBe(NEW_SECRET)
    await button(view, 'Done').trigger('click')
    await flush()
    expect(statuses).toEqual([['Rotated the secret for hooks.example.com/16bit.', false]])
    expect(secretGone(NEW_SECRET, store, statuses)).toBe(true)
    // Opened again, it asks again; the last secret is not shown.
    view.findComponent(RowActionsMenu).vm.$emit('select', 'rotate')
    await flush()
    expect(view.find('[data-confirm-rotate]').exists()).toBe(true)
    expect(secretGone(NEW_SECRET, store, statuses)).toBe(true)
  })

  it('never shows one webhook’s log under another’s', async () => {
    const other = webhook({ id: 'wh2', url: 'https://b.example.com/x' })
    let releaseA: (r: Response) => void = () => undefined
    const { view } = mountSection(
      (call) =>
        call.path.includes('/webhooks/wh1/deliveries')
          ? new Promise<Response>((resolve) => {
              releaseA = resolve
            })
          : json({ items: [delivery({ webhookId: 'wh2', seq: 99 })], nextCursor: null }),
      { rows: [webhook(), other] },
    )
    await flush()
    const menus = view.findAllComponents(RowActionsMenu)
    menus[0]?.vm.$emit('select', 'log')
    await flush()
    // A's log is still loading when the reader closes it and opens B's.
    await view.get('[data-deliveries-dialog] button[aria-label="Close"]').trigger('click')
    await flush()
    menus[1]?.vm.$emit('select', 'log')
    await flush()
    releaseA(json({ items: [delivery({ seq: 1 }), delivery({ seq: 2 })], nextCursor: 'c' }))
    await flush()
    const rows = view.findAll('[data-delivery-row]').map((r) => squeeze(r.text()))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toContain('99')
    expect(view.find('[data-older-deliveries]').exists()).toBe(false)
  })

  it('deletes after asking, and keeps the row when refused', async () => {
    let refuse = true
    const { view, statuses } = mountSection(() =>
      refuse
        ? json({ error: 'forbidden', message: 'no' }, 403)
        : new Response(null, { status: 204 }),
    )
    await flush()
    view.findComponent(RowActionsMenu).vm.$emit('select', 'delete')
    await flush()
    await button(view, 'Delete webhook').trigger('click')
    await flush()
    expect(view.text()).toContain('The webhook was not deleted. Your role does not allow this.')
    expect(view.findAll('[data-webhook-row]')).toHaveLength(1)
    refuse = false
    await button(view, 'Delete webhook').trigger('click')
    await flush()
    expect(view.findAll('[data-webhook-row]')).toHaveLength(0)
    expect(statuses.at(-1)).toEqual(['Deleted the webhook for hooks.example.com/16bit.', true])
  })

  it('shows the delivery log, newest first, with older pages on demand', async () => {
    const { view, calls } = mountSection((call) =>
      call.path.includes('cursor=')
        ? json({ items: [delivery({ seq: 7 })], nextCursor: null })
        : json({
            items: [
              delivery({
                seq: 50,
                status: 'pending',
                attempts: 2,
                responseStatus: 503,
                deliveredAt: null,
                nextAttemptAt: '2026-12-01T11:00:00.000Z',
              }),
              delivery({ seq: 42 }),
            ],
            nextCursor: 'c2',
          }),
    )
    await flush()
    view.findComponent(RowActionsMenu).vm.$emit('select', 'log')
    await flush()
    const rows = () => view.findAll('[data-delivery-row]').map((r) => squeeze(r.text()))
    expect(rows()).toHaveLength(2)
    expect(rows()[0]).toContain('Retrying')
    expect(rows()[0]).toContain('503')
    expect(rows()[0]).toContain('Next try')
    expect(rows()[1]).toContain('Delivered')
    await view.get('[data-older-deliveries]').trigger('click')
    await flush()
    expect(rows()).toHaveLength(3)
    expect(calls.at(-1)?.path).toContain('cursor=c2')
    expect(view.find('[data-older-deliveries]').exists()).toBe(false)
  })

  it('says when the log is empty', async () => {
    const { view } = mountSection(() => json({ items: [], nextCursor: null }))
    await flush()
    view.findComponent(RowActionsMenu).vm.$emit('select', 'log')
    await flush()
    expect(view.text()).toContain('No deliveries yet')
  })
})

describe('ExportSection', () => {
  function mountExport(answer: ExportHubResult, hubRole: 'hub_admin' | 'editor' = 'hub_admin') {
    const saved: [Blob, string][] = []
    const statuses: unknown[][] = []
    const view = mountIn(ExportSection, {
      workspaceId: 'w1',
      viewer,
      description: description(hubRole),
      exportFile: () => Promise.resolve(answer),
      download: (file: Blob, name: string) => saved.push([file, name]),
      onStatus: (...args: unknown[]) => statuses.push(args),
    })
    return { view, saved, statuses }
  }

  it('downloads the export and says what it holds', async () => {
    const file = new Blob(['x'])
    const counts = { items: 3, links: 0, revisions: 5, comments: 1, principals: 2 }
    const { view, saved, statuses } = mountExport({
      ok: true,
      file,
      fileName: 'bld-export.ndjson',
      counts,
    })
    await view.get('[data-export-hub]').trigger('click')
    await flush()
    expect(saved).toEqual([[file, 'bld-export.ndjson']])
    expect(statuses).toEqual([
      ['Exported Build as bld-export.ndjson: 3 items, 0 links, 5 revisions, 1 comment.', false],
    ])
  })

  it('says why it failed', async () => {
    const { view, saved } = mountExport({ ok: false, message: 'The export stopped.' })
    await view.get('[data-export-hub]').trigger('click')
    await flush()
    expect(view.get('[data-export-hub-error]').text()).toContain('The export stopped.')
    expect(saved).toEqual([])
  })

  it('is for hub admins only', () => {
    const { view } = mountExport({ ok: false, message: '' }, 'editor')
    expect(view.find('[data-export-hub]').exists()).toBe(false)
    expect(view.text()).toContain('Only hub admins can export the whole hub.')
  })
})
