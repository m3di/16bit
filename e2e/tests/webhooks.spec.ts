import {
  commentWriteResultSchema,
  createdWebhookSchema,
  folderSchema,
  WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
  webhookDeliveryPageSchema,
  webhookEventSchema,
  webhookPageSchema,
  webhookSchema,
  MAX_WEBHOOKS_PER_HUB,
  type Webhook,
  type WebhookDelivery,
  type WebhookEvent,
} from '@16bit/core'
import type { Page } from '@playwright/test'
import { createItem, gapHub, patchItem } from './support/gap-hub.ts'
import { WS, type Client } from './support/roles.ts'
import {
  expect,
  expectStatus,
  it,
  signedAt,
  signedWith,
  type Receiver,
  type Received,
} from './support/webhooks.ts'

// M7-09 wave 2 (BLD-67) and M7-06's QA (BLD-65): webhooks deliver signed, in order, and safely
// (M7 exit), and hub admins manage them in hub settings. Every test builds its own hub, webhooks
// and receivers; support/webhooks.ts explains the second API they run against.

/** Long enough for a few passes of the delivery loop (2 s when idle) on a busy runner. */
const DELIVERED = { timeout: 30_000 }
const PHONE = { width: 390, height: 844 }

const settings = (hubId: string, section: 'webhooks' | 'general') =>
  `/w/${WS}/hubs/${hubId}/settings/${section}`

const events = (r: Receiver): WebhookEvent[] =>
  r.received.map((x) => webhookEventSchema.parse(JSON.parse(x.body)))

/** Waits until the receiver has had `n` requests. */
async function receivedCount(r: Receiver, n: number) {
  await expect.poll(() => r.received.length, DELIVERED).toBeGreaterThanOrEqual(n)
}

/** Every request: signed with these secrets, recent, its headers agreeing with its body. */
function expectSigned(requests: Received[], webhook: Webhook, secrets: string[]) {
  for (const r of requests) {
    expect(signedWith(r, secrets), r.headers['16bit-signature'] as string).toBe(true)
    expect(Math.abs(Date.now() / 1000 - signedAt(r))).toBeLessThan(
      WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
    )
    const body = webhookEventSchema.parse(JSON.parse(r.body))
    expect(r.headers['16bit-webhook-id']).toBe(webhook.id)
    expect(r.headers['16bit-seq']).toBe(String(body.seq))
    expect(r.headers['content-type']).toContain('application/json')
    expect(body).toMatchObject({ webhookId: webhook.id, hubId: webhook.hubId, workspaceId: WS })
  }
}

async function deliveries(client: Client, webhookId: string): Promise<WebhookDelivery[]> {
  const res = await client.get(`/webhooks/${webhookId}/deliveries?limit=200`)
  await expectStatus(res, 200)
  return webhookDeliveryPageSchema.parse(await res.json()).items
}

async function readWebhook(client: Client, id: string): Promise<Webhook> {
  const res = await client.get(`/webhooks/${id}`)
  await expectStatus(res, 200)
  return webhookSchema.parse(await res.json())
}

async function setStatus(client: Client, w: Webhook, status: 'paused' | 'active') {
  const res = await client.patch(`/webhooks/${w.id}`, { version: w.version, status })
  await expectStatus(res, 200)
  return webhookSchema.parse(await res.json())
}

it('deliveries are signed, in seq order, one per change, and filtered by kind and folder', async ({
  as,
  hooks,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'webhooks order')
  const subRes = await owner.post(`/hubs/${hub.id}/folders`, {
    parentId: hub.id,
    name: 'Sub',
    color: 'blue',
  })
  await expectStatus(subRes, 201)
  const sub = folderSchema.parse(await subRes.json())
  // A subfolder's attributes go at its own version, not the hub's.
  await expectStatus(
    await owner.put(`/folders/${sub.id}/attributes`, {
      version: sub.version,
      attributes: [{ attributeId: hub.attr.title }],
    }),
    200,
  )
  const everything = await hooks.receiver()
  const filtered = await hooks.receiver()
  const hookOwner = hooks.as('owner')

  // A change made before the webhook exists is never sent.
  await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'before' } })

  const all = await hooks.create(hookOwner, hub.id, {
    url: everything.url(),
    events: [
      'item.created',
      'item.changed',
      'item.deleted',
      'comment.created',
      'comment.changed',
      'comment.deleted',
    ],
  })
  const some = await hooks.create(hookOwner, hub.id, {
    url: filtered.url('/only/sub?x=1'),
    events: ['item.created', 'comment.created'],
    folderIds: [sub.id],
  })
  expect(all.webhook).toMatchObject({ status: 'active', folderIds: [], deliversAs: 'dev-owner' })
  expect(some.webhook.url).toBe(filtered.url('/only/sub?x=1'))
  expect(all.secret).not.toBe(some.secret)
  // The secret is shown once: no read returns it.
  for (const path of [`/hubs/${hub.id}/webhooks`, `/webhooks/${all.webhook.id}`]) {
    const res = await hookOwner.get(path)
    await expectStatus(res, 200)
    const text = await res.text()
    expect(text).not.toContain(all.secret)
    expect(text).not.toContain('secret"')
  }
  const listed = webhookPageSchema.parse(
    await (await hookOwner.get(`/hubs/${hub.id}/webhooks`)).json(),
  )
  expect(listed.items.map((w) => w.id)).toEqual([some.webhook.id, all.webhook.id])

  // One change of each kind; comment changes collapse until sent, so each waits for the last.
  const a = await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'A' } })
  const a2 = await patchItem(owner, a, { values: { [hub.attr.stage]: 'doing' } })
  const b = await createItem(owner, { folderId: sub.id, values: { [hub.attr.title]: 'B' } })
  const c1Res = await owner.post(`/items/${a.id}/comments`, { body: 'first' })
  await expectStatus(c1Res, 201)
  const c1 = commentWriteResultSchema.parse(await c1Res.json())
  await receivedCount(everything, 4)
  const c2Res = await owner.patch(`/comments/${c1.comment.id}`, { body: 'edited' })
  await expectStatus(c2Res, 200)
  const c2 = commentWriteResultSchema.parse(await c2Res.json())
  await receivedCount(everything, 5)
  const c3Res = await owner.delete(`/comments/${c1.comment.id}`)
  await expectStatus(c3Res, 204)
  await receivedCount(everything, 6)
  await expectStatus(await owner.delete(`/items/${a2.id}?version=${String(a2.version)}`), 204)
  // A last item in Sub: once it arrives at the filtered receiver, everything before it has been
  // read for that webhook too, since deliveries go in seq order.
  const last = await createItem(owner, { folderId: sub.id, values: { [hub.attr.title]: 'C' } })
  await receivedCount(everything, 8)
  await receivedCount(filtered, 2)

  const sent = events(everything)
  expect(sent.map((e) => e.event)).toEqual([
    'item.created',
    'item.changed',
    'item.created',
    'comment.created',
    'comment.changed',
    'comment.deleted',
    'item.deleted',
    'item.created',
  ])
  const seqs = sent.map((e) => e.seq)
  expect([...seqs].sort((x, y) => x - y)).toEqual(seqs)
  expect(new Set(seqs).size).toBe(seqs.length)
  expect(seqs.slice(0, 5)).toEqual([a.seq, a2.seq, b.seq, c1.seq, c2.seq])
  expect(seqs.at(-1)).toBe(last.seq)
  expectSigned(everything.received, all.webhook, [all.secret])
  // The body is the change as `/changes` gives it.
  expect(sent[0]).toMatchObject({ change: { itemId: a.id } })
  expect(sent[3]).toMatchObject({ change: { commentId: c1.comment.id } })

  // The filtered one: only item and comment creations directly in Sub, to its own path.
  const narrow = events(filtered)
  expect(narrow.map((e) => [e.event, e.seq])).toEqual([
    ['item.created', b.seq],
    ['item.created', last.seq],
  ])
  expectSigned(filtered.received, some.webhook, [some.secret])
  expect(signedWith(filtered.received[0] as Received, [all.secret])).toBe(false)

  // The log agrees: newest first, all delivered with the receiver's 200.
  const log = await deliveries(hookOwner, all.webhook.id)
  expect(log.map((d) => d.seq)).toEqual([...seqs].reverse())
  for (const d of log) {
    expect(d).toMatchObject({ status: 'delivered', attempts: 1, responseStatus: 200, error: null })
  }
})

it('a failing receiver holds its webhook back, the log says why, and a resume sends the rest in order', async ({
  as,
  hooks,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'webhooks failing')
  const r = await hooks.receiver()
  r.answer(500)
  const hookOwner = hooks.as('owner')
  const { webhook, secret } = await hooks.create(hookOwner, hub.id, {
    url: r.url(),
    events: ['item.created'],
  })

  const x = await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'X' } })
  await receivedCount(r, 1)
  const y = await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'Y' } })
  // Y is queued behind X, which waits for its retry (30 s at first): Y is not sent meanwhile.
  await expect
    .poll(async () => (await deliveries(hookOwner, webhook.id)).map((d) => d.seq), DELIVERED)
    .toEqual([y.seq, x.seq])
  const [queued, failed] = await deliveries(hookOwner, webhook.id)
  expect(failed).toMatchObject({ status: 'pending', attempts: 1, responseStatus: 500 })
  expect(failed?.nextAttemptAt).not.toBeNull()
  expect(queued).toMatchObject({ status: 'pending', attempts: 0, responseStatus: null })
  expect(r.received).toHaveLength(1)

  // A stale version is refused with the webhook as it is now.
  const stale = await hookOwner.patch(`/webhooks/${webhook.id}`, {
    version: webhook.version + 5,
    status: 'paused',
  })
  await expectStatus(stale, 409)
  expect(await stale.json()).toMatchObject({ error: 'conflict', current: { id: webhook.id } })

  // The receiver is fixed; pausing and resuming retries now, X first, then Y.
  r.answer(200)
  const paused = await setStatus(hookOwner, webhook, 'paused')
  expect(paused).toMatchObject({ status: 'paused', pausedReason: 'manual' })
  const resumed = await setStatus(hookOwner, paused, 'active')
  expect(resumed).toMatchObject({ status: 'active', pausedReason: null, pausedAt: null })
  await receivedCount(r, 3)
  expect(events(r).map((e) => e.seq)).toEqual([x.seq, x.seq, y.seq])
  // A retry sends the same body.
  expect(r.received[1]?.body).toBe(r.received[0]?.body)
  expectSigned(r.received, webhook, [secret])
  await expect
    .poll(async () => (await deliveries(hookOwner, webhook.id)).map((d) => d.status), DELIVERED)
    .toEqual(['delivered', 'delivered'])
  const log = await deliveries(hookOwner, webhook.id)
  // The resume queued X again: its attempt record starts over, so the log counts the one that
  // succeeded (routes.ts), though the receiver saw two.
  expect(log[1]).toMatchObject({ seq: x.seq, attempts: 1, responseStatus: 200, error: null })
})

it('after a rotation the previous secret signs beside the new one, and a second rotation drops it', async ({
  as,
  hooks,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'webhooks rotate')
  const r = await hooks.receiver()
  const hookOwner = hooks.as('owner')
  const first = await hooks.create(hookOwner, hub.id, { url: r.url(), events: ['item.created'] })

  const rotate = async (w: Webhook) => {
    const res = await hookOwner.post(`/webhooks/${w.id}/rotate`, { version: w.version })
    await expectStatus(res, 200)
    return createdWebhookSchema.parse(await res.json())
  }
  const second = await rotate(first.webhook)
  expect(second.secret).not.toBe(first.secret)
  const until = Date.parse(second.webhook.previousSecretUntil ?? '')
  expect(until - Date.now()).toBeGreaterThan(23 * 3600_000)
  // A stale rotate is refused and changes nothing.
  await expectStatus(
    await hookOwner.post(`/webhooks/${first.webhook.id}/rotate`, {
      version: first.webhook.version,
    }),
    409,
  )

  await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'after one' } })
  await receivedCount(r, 1)
  expectSigned(r.received, second.webhook, [second.secret, first.secret])

  const third = await rotate(second.webhook)
  await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'after two' } })
  await receivedCount(r, 2)
  expectSigned(r.received.slice(1), third.webhook, [third.secret, second.secret])
  expect(signedWith(r.received[1] as Received, [first.secret])).toBe(false)
})

it('only hub admins manage webhooks; a bad address, a foreign folder and a full hub are refused', async ({
  as,
  hooks,
  playwright,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'webhooks access')
  const other = await gapHub(owner, 'webhooks other')
  const r = await hooks.receiver()
  const hookOwner = hooks.as('owner')
  const { webhook } = await hooks.create(hookOwner, hub.id, {
    url: r.url(),
    events: ['item.created'],
  })

  // Leo has no grant: the hub and its webhook are missing. As an editor: refused.
  const leo = hooks.as('leo')
  await expectStatus(await leo.get(`/hubs/${hub.id}/webhooks`), 404)
  await expectStatus(await leo.get(`/webhooks/${webhook.id}`), 404)
  await expectStatus(await owner.put(`/hubs/${hub.id}/grants/leo`, { hubRole: 'editor' }), 200)
  try {
    await expectStatus(await leo.get(`/hubs/${hub.id}/webhooks`), 403)
    await expectStatus(
      await leo.post(`/hubs/${hub.id}/webhooks`, { url: r.url(), events: ['item.created'] }),
      403,
    )
    await expectStatus(
      await leo.patch(`/webhooks/${webhook.id}`, { version: webhook.version, status: 'paused' }),
      404,
    )
  } finally {
    await expectStatus(await owner.delete(`/hubs/${hub.id}/grants/leo`), 204)
  }

  // An agent key, whatever its role, is refused before anything is read (D28).
  const key = await agentKey({ hubId: hub.id, hubRole: 'editor' })
  const agentClient = await playwright.request.newContext({
    baseURL: hooks.apiUrl,
    extraHTTPHeaders: { Authorization: `Bearer ${key.secret}` },
    storageState: { cookies: [], origins: [] },
  })
  try {
    const res = await agentClient.get(`/v1/workspaces/${WS}/hubs/${hub.id}/webhooks`)
    expect(res.status()).toBe(403)
  } finally {
    await agentClient.dispose()
  }

  // Addresses: https only, no credentials or fragment, a host that resolves.
  const refused = async (url: string, status: number, error?: string) => {
    const res = await hookOwner.post(`/hubs/${hub.id}/webhooks`, { url, events: ['item.created'] })
    await expectStatus(res, status)
    if (error) expect(await res.json()).toMatchObject({ error })
  }
  await refused('http://127.0.0.1:9/hook', 400)
  await refused('https://user:pass@127.0.0.1:9/hook', 400)
  await refused('https://127.0.0.1:9/hook#part', 400)
  await refused('not a url', 400)
  await refused('https://no-such-host.invalid/hook', 422, 'invalid_webhook_url')
  // Events: at least one, each once. Folders: the hub's own.
  await expectStatus(
    await hookOwner.post(`/hubs/${hub.id}/webhooks`, { url: r.url(), events: [] }),
    400,
  )
  await expectStatus(
    await hookOwner.post(`/hubs/${hub.id}/webhooks`, {
      url: r.url(),
      events: ['item.created', 'item.created'],
    }),
    400,
  )
  await expectStatus(
    await hookOwner.post(`/hubs/${hub.id}/webhooks`, {
      url: r.url(),
      events: ['item.created'],
      folderIds: [other.id],
    }),
    400,
  )

  // A hub holds at most 20; the 21st is refused.
  for (let i = 1; i < MAX_WEBHOOKS_PER_HUB; i++) {
    await hooks.create(hookOwner, hub.id, {
      url: r.url(`/n${String(i)}`),
      events: ['item.deleted'],
    })
  }
  const full = await hookOwner.post(`/hubs/${hub.id}/webhooks`, {
    url: r.url('/one-too-many'),
    events: ['item.deleted'],
  })
  await expectStatus(full, 409)
  expect(await full.json()).toMatchObject({ error: 'limit_reached' })

  // Deleting needs the current version; then it is gone.
  await expectStatus(await hookOwner.delete(`/webhooks/${webhook.id}?version=99`), 409)
  await expectStatus(
    await hookOwner.delete(`/webhooks/${webhook.id}?version=${String(webhook.version)}`),
    204,
  )
  await expectStatus(await hookOwner.get(`/webhooks/${webhook.id}`), 404)
})

it('a webhook pauses itself when the hub admin it delivers as loses the role; another resumes it as themselves', async ({
  as,
  hooks,
  invite,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'webhooks access lost')
  const person = await invite('member')
  await expectStatus(
    await owner.put(`/hubs/${hub.id}/grants/${person.principalId}`, { hubRole: 'hub_admin' }),
    200,
  )
  const theirs = await hooks.session(person.sid)
  const r = await hooks.receiver()
  const { webhook, secret } = await hooks.create(theirs, hub.id, {
    url: r.url(),
    events: ['item.created'],
  })
  expect(webhook.deliversAs).toBe(person.principalId)
  await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'while admin' } })
  await receivedCount(r, 1)

  // Another hub admin takes the role away; the next change pauses the webhook unsent.
  await expectStatus(
    await owner.put(`/hubs/${hub.id}/grants/${person.principalId}`, { hubRole: 'editor' }),
    200,
  )
  const unsent = await createItem(owner, {
    folderId: hub.id,
    values: { [hub.attr.title]: 'after the demotion' },
  })
  const hookOwner = hooks.as('owner')
  await expect
    .poll(async () => (await readWebhook(hookOwner, webhook.id)).pausedReason, DELIVERED)
    .toBe('access_lost')
  expect(r.received).toHaveLength(1)
  // They can no longer read it at all: below hub admin, a webhook reads as missing.
  await expectStatus(await theirs.get(`/webhooks/${webhook.id}`), 404)

  const resumed = await setStatus(hookOwner, await readWebhook(hookOwner, webhook.id), 'active')
  expect(resumed).toMatchObject({ status: 'active', deliversAs: 'dev-owner' })
  await receivedCount(r, 2)
  expect(
    events(r)
      .map((e) => e.seq)
      .at(-1),
  ).toBe(unsent.seq)
  expectSigned(r.received, webhook, [secret])
})

/** A row of the webhooks table, by its address as shown (no scheme). */
const row = (page: Page, r: Receiver, path = '/hook') =>
  page
    .locator('[data-webhook-row]')
    .filter({ has: page.getByRole('rowheader', { name: r.url(path).replace('https://', '') }) })

async function rowAction(page: Page, r: Receiver, action: string) {
  await page
    .getByRole('button', { name: `Actions for ${r.url().replace('https://', '')}`, exact: true })
    .click()
  await page.getByRole('menuitem', { name: action }).click()
}

it('a hub admin creates a webhook in settings, sees its secret once, reads its log, pauses, rotates and deletes it', async ({
  as,
  hooks,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'webhooks ui')
  const r = await hooks.receiver()
  const page = await hooks.page('owner')
  await page.goto(settings(hub.id, 'webhooks'))
  await expect(page.getByRole('heading', { level: 1, name: hub.name })).toBeVisible()
  await expect(page.getByText('No webhooks yet')).toBeVisible()

  await page.getByRole('button', { name: 'New webhook' }).click()
  const form = page.getByRole('dialog', { name: 'New webhook' })
  const address = form.getByRole('textbox', { name: 'Address' })
  const submit = form.getByRole('button', { name: 'Create webhook' })
  // Empty, not HTTPS, and a host that doesn't resolve: each says why, under the address.
  await submit.click()
  await expect(form.getByText('Enter the address that receives the webhook.')).toBeVisible()
  await address.fill('http://127.0.0.1/hook')
  await submit.click()
  await expect(form.getByText('Webhooks are sent over HTTPS only.')).toBeVisible()
  await address.fill('https://no-such-host.invalid/hook')
  await submit.click()
  await expect(form.getByText(/This address cannot receive webhooks\./)).toBeVisible()
  // No kind of change ticked.
  await address.fill(r.url())
  for (const label of [
    'Item created',
    'Item changed',
    'Item deleted',
    'Comment created',
    'Comment edited or reacted to',
    'Comment deleted',
  ]) {
    await form.getByRole('checkbox', { name: label }).uncheck()
  }
  await submit.click()
  await expect(form.getByText('Choose at least one kind of change.')).toBeVisible()
  await form.getByRole('checkbox', { name: 'Item created' }).check()
  await submit.click()

  // The secret, once: Escape doesn't close it, only Done does.
  const secretDialog = page.getByRole('dialog', { name: 'Webhook signing secret' })
  const secretField = secretDialog.getByRole('textbox', { name: 'Signing secret' })
  await expect(secretField).toHaveValue(/^whsec_[A-Za-z0-9_-]{43}$/)
  const secret = await secretField.inputValue()
  await page.keyboard.press('Escape')
  await expect(secretDialog).toBeVisible()
  await secretDialog.getByRole('button', { name: 'Done' }).click()
  await expect(secretDialog).toBeHidden()
  await expect(
    page.getByText(`Created a webhook for ${r.url().replace('https://', '')}.`),
  ).toBeVisible()
  const listed = row(page, r)
  await expect(listed).toContainText('Item created')
  await expect(listed).toContainText('All folders')
  await expect(listed).toContainText('Active')
  await expect(listed).toContainText('Dev Owner')
  // Opening the form again shows an empty one, never the secret.
  await page.getByRole('button', { name: 'New webhook' }).click()
  await expect(form.getByRole('textbox', { name: 'Address' })).toHaveValue('')
  await expect(page.getByText(secret)).toHaveCount(0)
  await form.getByRole('button', { name: 'Cancel' }).click()

  // A change arrives signed with the secret the page showed, and the log says so.
  const first = await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'one' } })
  await receivedCount(r, 1)
  const webhook = webhookSchema.parse(
    webhookPageSchema.parse(await (await hooks.as('owner').get(`/hubs/${hub.id}/webhooks`)).json())
      .items[0],
  )
  expectSigned(r.received, webhook, [secret])
  await rowAction(page, r, 'Delivery log')
  const log = page.getByRole('dialog', { name: 'Delivery log' })
  const entry = log.locator('[data-delivery-row]')
  await expect(entry).toHaveCount(1)
  await expect(entry).toContainText(String(first.seq))
  await expect(entry).toContainText('Item created')
  await expect(entry).toContainText('Delivered')
  await expect(entry).toContainText('200')
  await log.getByRole('button', { name: 'Close' }).click()
  await expect(log).toBeHidden()

  // Paused, a change waits; resumed, it arrives.
  await rowAction(page, r, 'Pause')
  await expect(listed).toContainText('Paused')
  await expect(listed).toContainText('Paused by a hub admin.')
  await expect(page.getByText(/^Paused the webhook for/)).toBeVisible()
  const held = await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'two' } })
  await rowAction(page, r, 'Delivery log')
  await expect(log.getByText('This webhook is paused. Paused by a hub admin.')).toBeVisible()
  await log.getByRole('button', { name: 'Close' }).click()
  expect(r.received).toHaveLength(1)
  await rowAction(page, r, 'Resume')
  await expect(listed).toContainText('Active')
  await receivedCount(r, 2)
  expect(events(r).at(-1)?.seq).toBe(held.seq)

  // Rotate asks first, then shows the new secret once; both sign from then on.
  await rowAction(page, r, 'Rotate secret')
  const ask = page.getByRole('dialog', { name: 'Rotate signing secret?' })
  await ask.getByRole('button', { name: 'Rotate secret' }).click()
  const fresh = page.getByRole('dialog', { name: 'New signing secret' })
  const newSecret = await fresh.getByRole('textbox', { name: 'Signing secret' }).inputValue()
  expect(newSecret).toMatch(/^whsec_/)
  expect(newSecret).not.toBe(secret)
  await page.keyboard.press('Escape')
  await expect(fresh).toBeVisible()
  await fresh.getByRole('button', { name: 'Done' }).click()
  await expect(fresh).toBeHidden()
  await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'three' } })
  await receivedCount(r, 3)
  expectSigned(r.received.slice(2), webhook, [newSecret, secret])

  // Delete asks, then the row goes.
  await rowAction(page, r, 'Delete')
  const confirm = page.getByRole('dialog', {
    name: `Delete the webhook for ${r.url().replace('https://', '')}?`,
  })
  await confirm.getByRole('button', { name: 'Delete webhook' }).click()
  await expect(confirm).toBeHidden()
  await expect(listed).toHaveCount(0)
  await expect(page.getByText('No webhooks yet')).toBeVisible()
  await expectStatus(await hooks.as('owner').get(`/webhooks/${webhook.id}`), 404)
})

it('a pause refused because someone else changed the webhook shows it as it is now', async ({
  as,
  hooks,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'webhooks second writer')
  const r = await hooks.receiver()
  const hookOwner = hooks.as('owner')
  const { webhook } = await hooks.create(hookOwner, hub.id, {
    url: r.url(),
    events: ['item.created'],
  })
  const page = await hooks.page('owner')
  await page.goto(settings(hub.id, 'webhooks'))
  const listed = row(page, r)
  await expect(listed).toContainText('Active')

  // Someone else pauses it behind the page's back; this page then tries to pause it too.
  await setStatus(hookOwner, webhook, 'paused')
  await rowAction(page, r, 'Pause')
  await expect(page.locator('[data-webhook-notice]')).toContainText(
    'Someone changed it meanwhile; it shows as it is now.',
  )
  await expect(listed).toContainText('Paused')
  await page.getByRole('button', { name: 'Dismiss' }).click()
  await expect(page.locator('[data-webhook-notice]')).toHaveCount(0)
  // Resuming from the page now works on the version it was shown.
  await rowAction(page, r, 'Resume')
  await expect(listed).toContainText('Active')
  await expect.poll(async () => (await readWebhook(hookOwner, webhook.id)).status).toBe('active')
})

it('on a phone the webhooks section, its form and its log fit the screen', async ({
  as,
  hooks,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'webhooks phone')
  const r = await hooks.receiver()
  await hooks.create(hooks.as('owner'), hub.id, { url: r.url(), events: ['item.created'] })
  await createItem(owner, { folderId: hub.id, values: { [hub.attr.title]: 'on a phone' } })
  await receivedCount(r, 1)

  const page = await hooks.page('owner', PHONE)
  await page.goto(settings(hub.id, 'webhooks'))
  await expect(row(page, r)).toContainText('Active')
  const overflow = () =>
    page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(await overflow()).toBeLessThanOrEqual(0)
  // The row's menu is reachable (the table scrolls in its own box).
  await rowAction(page, r, 'Delivery log')
  const log = page.getByRole('dialog', { name: 'Delivery log' })
  await expect(log.locator('[data-delivery-row]')).toContainText('Delivered')
  const logBox = await log.boundingBox()
  expect(logBox?.width ?? Infinity).toBeLessThanOrEqual(PHONE.width)
  await log.getByRole('button', { name: 'Close' }).click()

  await page.getByRole('button', { name: 'New webhook' }).click()
  const form = page.getByRole('dialog', { name: 'New webhook' })
  await expect(form.getByRole('button', { name: 'Create webhook' })).toBeVisible()
  const formBox = await form.boundingBox()
  expect(formBox?.width ?? Infinity).toBeLessThanOrEqual(PHONE.width)
  expect(await overflow()).toBeLessThanOrEqual(0)
})

it('below hub admin the webhooks section says why and asks the API nothing', async ({
  as,
  pageAs,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'webhooks editor')
  await expectStatus(await owner.put(`/hubs/${hub.id}/grants/leo`, { hubRole: 'editor' }), 200)
  try {
    const page = await pageAs('leo')
    const asked: string[] = []
    page.on('request', (req) => {
      if (req.url().includes('/webhooks')) asked.push(req.url())
    })
    await page.goto(settings(hub.id, 'webhooks'))
    await expect(page.getByText('You cannot see this hub’s webhooks')).toBeVisible()
    await expect(
      page.getByText('Only hub admins see and manage this hub’s webhooks.'),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: 'New webhook' })).toHaveCount(0)
    expect(asked.filter((u) => u.includes('/v1/'))).toEqual([])
  } finally {
    await expectStatus(await owner.delete(`/hubs/${hub.id}/grants/leo`), 204)
  }
})
