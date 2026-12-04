import {
  batchResponseSchema,
  conflictErrorSchema,
  itemReadSchema,
  itemWriteResultSchema,
  preconditionFailedErrorSchema,
} from '@16bit/core'
import { byKey, createItem, gapHub } from './support/gap-hub.ts'
import { expect, expectStatus, test, uniqueTitle } from './support/roles.ts'

// M7-09 (BLD-67): batch writes (D65) and upsert by external key (D64, D66) over HTTP, as a
// client outside the app uses them. The rules are in packages/core/src/batch.ts and api.ts
// (`upsertItemSchema`); the routes in apps/api/src/batch.ts and items.ts. Every test builds its
// own hub, so the specs run in any order and on any shard.

test('a batch runs in order, each operation alone: one failure leaves the rest, and relations name keys made earlier', async ({
  as,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'batch')
  const { attr } = hub
  const stale = await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'stale' } })
  const doomed = await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'doomed' } })
  const key = (k: string) => `${k}-${crypto.randomUUID().slice(0, 8)}`
  const [k1, k2, k3] = [key('first'), key('second'), key('third')]

  const res = await owner.post('/items/batch', {
    operations: [
      { op: 'create', folderId: hub.id, externalKey: k1, values: { [attr.title]: 'one' } },
      {
        op: 'create',
        folderId: hub.id,
        externalKey: k2,
        values: { [attr.title]: 'two', [attr.links]: [{ externalKey: k1 }] },
        cause: { note: 'second links to the first by key' },
      },
      // A version nobody holds: this one fails with the item as it is, the next still runs.
      { op: 'patch', id: stale.id, version: 7, values: { [attr.title]: 'never' } },
      { op: 'upsert', hubId: hub.id, key: k3, folderId: hub.id, values: { [attr.title]: 'three' } },
      { op: 'delete', id: doomed.id, version: doomed.version },
      {
        op: 'create',
        folderId: hub.id,
        values: { [attr.title]: 'dangling', [attr.links]: [{ externalKey: key('nobody') }] },
      },
      { op: 'patch', id: stale.id, version: stale.version, values: { [attr.stage]: 'done' } },
    ],
  })
  await expectStatus(res, 200)
  const { results } = batchResponseSchema.parse(await res.json())
  expect(results.map((r) => r.status)).toEqual([201, 201, 409, 201, 204, 422, 200])

  const written = (i: number) => {
    const r = results[i]
    if (!r || !('item' in r)) throw new Error(`Operation ${String(i)} wrote nothing`)
    return r.item
  }
  const one = written(0)
  expect(one.externalKey).toBe(k1)
  expect(written(1).values[attr.links]).toEqual([one.id])
  expect(written(3)).toMatchObject({ externalKey: k3, values: { [attr.title]: 'three' } })
  expect(written(6).values[attr.stage]).toBe('done')
  // Each operation is its own transaction, so each success has its own, rising seq.
  const deleted = results[4]
  if (!deleted || !('seq' in deleted)) throw new Error('The delete answered no seq')
  expect(written(3).seq).toBeLessThan(deleted.seq)
  expect(deleted.seq).toBeLessThan(written(6).seq)
  expect(results[2]).toMatchObject({
    error: { error: 'conflict', current: { id: stale.id, version: 1 } },
  })
  expect(results[5]).toMatchObject({ error: { error: 'invalid_values' } })

  // As written: the deleted item is gone, the failed patch left the title, and the dangling
  // create made nothing.
  await expectStatus(await owner.get(`/items/${doomed.id}`), 404)
  const after = itemReadSchema.parse(await (await owner.get(`/items/${stale.id}`)).json())
  expect(after.values[attr.title]).toBe('stale')
  const listed = await owner.post('/query', { from: hub.id, limit: 50 })
  await expectStatus(listed, 200)
  const titles = ((await listed.json()) as { items: { values: Record<string, unknown> }[] }).items
    .map((i) => i.values[attr.title])
    .sort()
  expect(titles).toEqual(['one', 'stale', 'three', 'two'])
})

test('a malformed batch runs nothing and names the operation; a retry with mutation IDs answers as the first attempt', async ({
  as,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'batch retry')
  const { attr } = hub
  const k = `retry-${crypto.randomUUID().slice(0, 8)}`

  // The fourth operation is malformed: nothing runs, not even the three before it.
  const bad = await owner.post('/items/batch', {
    operations: [
      { op: 'create', folderId: hub.id, externalKey: k, values: { [attr.title]: 'a' } },
      { op: 'create', folderId: hub.id, values: { [attr.title]: 'b' } },
      { op: 'create', folderId: hub.id, values: { [attr.title]: 'c' } },
      { op: 'patch', id: 'x', version: 0, values: {} },
    ],
  })
  await expectStatus(bad, 400)
  expect(await bad.text()).toContain('operations.3')
  await expectStatus(await owner.get(byKey(hub.id, k)), 404)

  // Empty, too long, and two operations sharing one mutation ID are refused whole as well.
  await expectStatus(await owner.post('/items/batch', { operations: [] }), 400)
  const many = Array.from({ length: 101 }, () => ({ op: 'create', folderId: hub.id, values: {} }))
  await expectStatus(await owner.post('/items/batch', { operations: many }), 400)
  const shared = crypto.randomUUID()
  const twice = await owner.post('/items/batch', {
    operations: [
      { op: 'create', folderId: hub.id, values: {}, clientMutationId: shared },
      { op: 'create', folderId: hub.id, values: {}, clientMutationId: shared },
    ],
  })
  await expectStatus(twice, 400)
  expect(await twice.text()).toContain('operations.1.clientMutationId')

  // A retry of a whole batch, each operation with its own mutation ID, answers the first
  // attempt's results and writes nothing more.
  const body = {
    operations: [
      {
        op: 'create',
        folderId: hub.id,
        values: { [attr.title]: uniqueTitle('retry') },
        clientMutationId: crypto.randomUUID(),
      },
      {
        op: 'upsert',
        hubId: hub.id,
        key: k,
        folderId: hub.id,
        values: { [attr.title]: 'by key' },
        clientMutationId: crypto.randomUUID(),
      },
    ],
  }
  const first = batchResponseSchema.parse(await (await owner.post('/items/batch', body)).json())
  const again = batchResponseSchema.parse(await (await owner.post('/items/batch', body)).json())
  expect(first.results.map((r) => r.status)).toEqual([201, 201])
  expect(again.results.map((r) => r.status)).toEqual([201, 201])
  const ids = (r: typeof first) => r.results.map((x) => ('item' in x ? x.item.id : null))
  expect(ids(again)).toEqual(ids(first))
  const count = await owner.post('/query', { from: hub.id, limit: 10, count: true })
  expect(((await count.json()) as { total: number }).total).toBe(2)

  // A viewer's key may send a batch; each write in it is refused on its own.
  const viewer = await agentKey({ hubId: hub.id, hubRole: 'viewer' })
  const refused = await viewer.client.post('/items/batch', {
    operations: [{ op: 'create', folderId: hub.id, values: { [attr.title]: 'no' } }],
  })
  await expectStatus(refused, 200)
  expect(batchResponseSchema.parse(await refused.json()).results[0]?.status).toBe(403)
})

test('upsert by key creates once, then patches the same item; version and condition guard it', async ({
  as,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'upsert')
  const { attr } = hub
  // A slash and non-ASCII letters: the key travels as one URL-encoded path segment.
  const key = `src/äpp-${crypto.randomUUID().slice(0, 8)}.ts`
  const path = byKey(hub.id, key)

  // No item holds the key: a version names an item the client has seen, so nothing is made.
  await expectStatus(await owner.put(path, { folderId: hub.id, version: 1, values: {} }), 404)
  // A condition that fails against no item is 412 with `current: null`.
  const noItem = await owner.put(path, {
    folderId: hub.id,
    values: { [attr.title]: 'x' },
    condition: { attribute: attr.title, op: 'is_not_empty' },
  })
  await expectStatus(noItem, 412)
  expect(preconditionFailedErrorSchema.parse(await noItem.json()).current).toBeNull()

  // `is_empty` holds against no item, so this creates it.
  const made = await owner.put(path, {
    folderId: hub.id,
    values: { [attr.title]: 'first', [attr.stage]: 'todo' },
    condition: { attribute: attr.stage, op: 'is_empty' },
    cause: { note: 'imported from a file' },
  })
  await expectStatus(made, 201)
  const item = itemWriteResultSchema.parse(await made.json())
  expect(item).toMatchObject({ externalKey: key, version: 1 })

  const read = await owner.get(path)
  await expectStatus(read, 200)
  expect(itemReadSchema.parse(await read.json())).toMatchObject({ id: item.id, version: 1 })

  // Again without a version: last write wins on the values sent, on the same item.
  const patched = await owner.put(path, { folderId: hub.id, values: { [attr.stage]: 'doing' } })
  await expectStatus(patched, 200)
  expect(itemWriteResultSchema.parse(await patched.json())).toMatchObject({
    id: item.id,
    version: 2,
    values: { [attr.title]: 'first', [attr.stage]: 'doing' },
  })

  // A stale version is 409 with the item as it is now.
  const stale = await owner.put(path, {
    folderId: hub.id,
    version: 1,
    values: { [attr.notes]: 'n' },
  })
  await expectStatus(stale, 409)
  expect(conflictErrorSchema.parse(await stale.json()).current).toMatchObject({ version: 2 })
  // A condition that fails on the item is 412 with it.
  const held = await owner.put(path, {
    folderId: hub.id,
    values: { [attr.stage]: 'done' },
    condition: { attribute: attr.stage, op: 'eq', value: 'todo' },
  })
  await expectStatus(held, 412)
  expect(preconditionFailedErrorSchema.parse(await held.json()).current).toMatchObject({
    id: item.id,
    values: { [attr.stage]: 'doing' },
  })

  // Empty values write nothing and answer the item as it is.
  const noop = await owner.put(path, { folderId: hub.id, values: {} })
  await expectStatus(noop, 200)
  expect(itemWriteResultSchema.parse(await noop.json()).version).toBe(2)

  // A key another item holds is refused on create and on patch.
  const taken = await owner.post('/items', { folderId: hub.id, externalKey: key, values: {} })
  await expectStatus(taken, 409)
  expect(await taken.json()).toMatchObject({ error: 'key_taken' })
  const other = await createItem(owner, { folderId: hub.id, values: {} })
  const rekey = await owner.patch(`/items/${other.id}`, { version: 1, externalKey: key })
  await expectStatus(rekey, 409)
  expect(await rekey.json()).toMatchObject({ error: 'key_taken' })

  // A folder outside the hub, and malformed keys, are refused before anything is written.
  await expectStatus(await owner.put(path, { folderId: 'design', values: {} }), 404)
  await expectStatus(await owner.put(byKey(hub.id, 'trailing '), { folderId: hub.id }), 400)
  await expectStatus(await owner.put(byKey(hub.id, 'k'.repeat(201)), { folderId: hub.id }), 400)
  await expectStatus(await owner.put(byKey(hub.id, 'k'.repeat(200)), { folderId: hub.id }), 201)
  // A hub the caller can't see answers like a missing key.
  await expectStatus(await as('ivy').get(path), 404)
})

test('two writers upsert one new key at once: one creates, the other patches the same item', async ({
  as,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'upsert race')
  const { attr } = hub
  const agent = await agentKey({ hubId: hub.id, hubRole: 'editor' })
  const path = byKey(hub.id, `race-${crypto.randomUUID().slice(0, 8)}`)

  // Sent together, but nothing forces them to overlap on the server: if they run one after the
  // other the outcome is the same. This checks the contract's outcome, not that the race path ran.
  const [a, b] = await Promise.all([
    owner.put(path, { folderId: hub.id, values: { [attr.title]: 'from the owner' } }),
    agent.client.put(path, { folderId: hub.id, values: { [attr.notes]: 'from the agent' } }),
  ])
  expect([a.status(), b.status()].sort(), `${await a.text()} ${await b.text()}`).toEqual([200, 201])
  const [ia, ib] = [
    itemWriteResultSchema.parse(await a.json()),
    itemWriteResultSchema.parse(await b.json()),
  ]
  expect(ia.id).toBe(ib.id)

  // Both writes are on the one item, in two revisions.
  const now = itemReadSchema.parse(await (await owner.get(path)).json())
  expect(now).toMatchObject({
    version: 2,
    values: { [attr.title]: 'from the owner', [attr.notes]: 'from the agent' },
  })
  const count = await owner.post('/query', { from: hub.id, limit: 10, count: true })
  expect(((await count.json()) as { total: number }).total).toBe(1)
})
