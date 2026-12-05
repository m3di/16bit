import { describe, expect, it } from 'vitest'
import { fakeApi, json, type Call } from '../hub/fixtures.test-utils.ts'
import { HUB, WS } from './fixtures.test-utils.ts'
import { useHubWebhooks } from './useHubWebhooks.ts'
import { delivery, NEW_SECRET, SECRET, webhook } from './webhook-fixtures.test-utils.ts'

const ws = `/v1/workspaces/${WS}`
const listPath = `${ws}/hubs/${HUB}/webhooks`

async function storeWith(answer: (call: Call) => Response | Promise<Response>, rows = [webhook()]) {
  const api = fakeApi((call) =>
    call.method === 'GET' && call.path.startsWith(`${listPath}?`)
      ? json({ items: rows, nextCursor: null })
      : answer(call),
  )
  const store = useHubWebhooks(WS, HUB, api.fetchFn)
  await store.load()
  return { store, calls: api.calls }
}

const rowsOf = (store: ReturnType<typeof useHubWebhooks>) =>
  store.webhooks.value.state === 'ready' ? store.webhooks.value.data : []

describe('useHubWebhooks', () => {
  it('lists the hub’s webhooks', async () => {
    const { store, calls } = await storeWith(() => json({}, 500))
    expect(calls[0]?.path).toBe(`${listPath}?limit=200`)
    expect(rowsOf(store).map((w) => w.id)).toEqual(['wh1'])
  })

  it('reports a failed list', async () => {
    const api = fakeApi(() => json({ error: 'forbidden', message: 'no' }, 403))
    const store = useHubWebhooks(WS, HUB, api.fetchFn)
    await store.load()
    expect(store.webhooks.value.state).toBe('error')
  })

  it('creates one, newest first, and hands back the secret', async () => {
    const made = webhook({ id: 'wh2', url: 'https://b.example.com/' })
    const { store, calls } = await storeWith(() => json({ webhook: made, secret: SECRET }, 201))
    const created = await store.create({ url: made.url, events: ['item.created'] })
    expect(created.secret).toBe(SECRET)
    expect(calls.at(-1)).toMatchObject({
      method: 'POST',
      path: listPath,
      body: { url: made.url, events: ['item.created'] },
    })
    expect(rowsOf(store).map((w) => w.id)).toEqual(['wh2', 'wh1'])
  })

  it('pauses at once and keeps the server’s answer', async () => {
    let release: (r: Response) => void = () => undefined
    const { store, calls } = await storeWith(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
    )
    const done = store.setStatus('wh1', 'paused')
    // Optimistic: the row shows paused before the API answers, and the toggle waits.
    expect(rowsOf(store)[0]).toMatchObject({ status: 'paused', pausedReason: 'manual' })
    expect(store.pending.value.has('wh1')).toBe(true)
    release(json(webhook({ status: 'paused', pausedReason: 'manual', version: 2 })))
    expect(await done).toBe(true)
    expect(calls.at(-1)).toMatchObject({
      method: 'PATCH',
      path: `${ws}/webhooks/wh1`,
      body: { version: 1, status: 'paused' },
    })
    expect(rowsOf(store)[0]?.version).toBe(2)
    expect(store.pending.value.size).toBe(0)
  })

  it('rolls a refused resume back, with a notice', async () => {
    const paused = webhook({
      status: 'paused',
      pausedReason: 'failing',
      pausedAt: '2026-12-02T10:00:00.000Z',
    })
    const { store } = await storeWith(
      () => json({ error: 'forbidden', message: 'no' }, 403),
      [paused],
    )
    expect(await store.setStatus('wh1', 'active')).toBe(false)
    expect(rowsOf(store)[0]).toMatchObject({ status: 'paused', pausedReason: 'failing' })
    expect(store.notice.value).toBe('The webhook was not resumed. Your role does not allow this.')
    store.dismissNotice()
    expect(store.notice.value).toBeNull()
  })

  it('shows the webhook as it is now after a conflict', async () => {
    const current = webhook({ url: 'https://moved.example.com/', version: 5 })
    const { store } = await storeWith(() =>
      json({ error: 'conflict', message: 'stale', current }, 409),
    )
    expect(await store.setStatus('wh1', 'paused')).toBe(false)
    expect(rowsOf(store)[0]).toMatchObject({ status: 'active', version: 5 })
    expect(store.notice.value).toContain('Someone changed it')
  })

  it('drops a webhook that is gone', async () => {
    const { store } = await storeWith(() => json({ error: 'not_found', message: 'x' }, 404))
    await store.setStatus('wh1', 'paused')
    expect(rowsOf(store)).toEqual([])
  })

  it('rotates at the row’s version and replaces the row', async () => {
    const after = webhook({ version: 2, previousSecretUntil: '2026-12-06T10:00:00.000Z' })
    const { store, calls } = await storeWith(() => json({ webhook: after, secret: NEW_SECRET }))
    const rotated = await store.rotate(webhook())
    expect(rotated.secret).toBe(NEW_SECRET)
    expect(calls.at(-1)).toMatchObject({
      method: 'POST',
      path: `${ws}/webhooks/wh1/rotate`,
      body: { version: 1 },
    })
    expect(rowsOf(store)[0]?.version).toBe(2)
  })

  it('deletes at the row’s version, and keeps the row when refused', async () => {
    const ok = await storeWith(() => new Response(null, { status: 204 }))
    await ok.store.remove(webhook())
    expect(ok.calls.at(-1)).toMatchObject({
      method: 'DELETE',
      path: `${ws}/webhooks/wh1?version=1`,
    })
    expect(rowsOf(ok.store)).toEqual([])

    const refused = await storeWith(() => json({ error: 'forbidden', message: 'no' }, 403))
    await expect(refused.store.remove(webhook())).rejects.toMatchObject({ status: 403 })
    expect(rowsOf(refused.store)).toHaveLength(1)
  })

  it('reads the delivery log a page at a time', async () => {
    const { store, calls } = await storeWith(() => json({ items: [delivery()], nextCursor: 'c2' }))
    const first = await store.deliveries('wh1')
    expect(first.nextCursor).toBe('c2')
    await store.deliveries('wh1', 'c2')
    expect(calls.slice(-2).map((c) => c.path)).toEqual([
      `${ws}/webhooks/wh1/deliveries?limit=50`,
      `${ws}/webhooks/wh1/deliveries?limit=50&cursor=c2`,
    ])
  })
})
