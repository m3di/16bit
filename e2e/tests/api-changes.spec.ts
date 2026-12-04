import { changesPageSchema, type Change, type ChangesPage } from '@16bit/core'
import { createItem, gapHub, patchItem } from './support/gap-hub.ts'
import { expect, expectStatus, test, type Client } from './support/roles.ts'

// M7-09 (BLD-67): `GET /changes` (D57, D58, D59, D63) over HTTP, as a client that keeps up with
// a hub by polling. Other specs write to the same workspace at the same time, so a person's
// pages are filtered to this test's hubs; an agent key sees its own hub only, so its pages are
// exact.

async function page(client: Client, after: number, limit = 1000): Promise<ChangesPage> {
  const res = await client.get(`/changes?after=${String(after)}&limit=${String(limit)}`)
  await expectStatus(res, 200)
  return changesPageSchema.parse(await res.json())
}

/** Every change after `after`, following `seq` until nothing more is waiting. */
async function allChanges(client: Client, after: number, limit = 1000): Promise<Change[]> {
  const all: Change[] = []
  let from = after
  for (;;) {
    const p = await page(client, from, limit)
    all.push(...p.changes)
    expect(p.seq).toBeGreaterThanOrEqual(from)
    from = p.seq
    if (!p.more) return all
  }
}

test('changes collapse to each item as it is now, with its cause; the mutation ID goes to its writer only', async ({
  as,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'changes')
  const other = await gapHub(owner, 'changes elsewhere')
  const { attr } = hub
  const reader = await agentKey({ hubId: hub.id, hubRole: 'viewer' })

  const start = await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'before' } })
  const after = start.seq

  // After `after`: one item patched twice, one created with a mutation ID and a cause, one
  // created and deleted, and one write in another hub.
  const twice = await patchItem(owner, start, { values: { [attr.stage]: 'doing' } })
  await patchItem(owner, twice, {
    values: { [attr.stage]: 'done' },
    cause: { note: 'finished', evidence: ['https://example.com/pr/1'] },
  })
  const mutationId = crypto.randomUUID()
  const tagged = await createItem(owner, {
    folderId: hub.id,
    values: { [attr.title]: 'tagged' },
    clientMutationId: mutationId,
    cause: { note: 'made by the changes spec' },
  })
  const gone = await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'gone' } })
  await expectStatus(await owner.delete(`/items/${gone.id}?version=1`), 204)
  await createItem(owner, { folderId: other.id, values: { [other.attr.title]: 'elsewhere' } })

  // The owner reads every hub; this test looks at its own two.
  const mine = (await allChanges(owner, after)).filter(
    (c) => c.hubId === hub.id || c.hubId === other.id,
  )
  const byItem = new Map(mine.map((c) => [c.itemId, c]))
  // One entry per item, in seq order.
  expect(mine).toHaveLength(4)
  expect(mine.map((c) => c.seq)).toEqual([...mine.map((c) => c.seq)].sort((a, b) => a - b))
  expect(byItem.get(start.id)).toMatchObject({
    hubId: hub.id,
    item: { version: 3, values: { [attr.stage]: 'done' } },
    cause: { note: 'finished', evidence: ['https://example.com/pr/1'] },
  })
  expect(byItem.get(tagged.id)).toMatchObject({
    clientMutationId: mutationId,
    cause: { note: 'made by the changes spec' },
  })
  expect(byItem.get(gone.id)?.item).toBeNull()

  // The agent sees its own hub only, the same changes, the cause too, but not the owner's
  // mutation ID.
  const seen = await allChanges(reader.client, after)
  expect(seen.map((c) => c.itemId)).toEqual(
    mine.filter((c) => c.hubId === hub.id).map((c) => c.itemId),
  )
  expect(seen.every((c) => c.hubId === hub.id)).toBe(true)
  const theirs = seen.find((c) => c.itemId === tagged.id)
  expect(theirs?.cause).toEqual({ note: 'made by the changes spec' })
  expect(theirs?.clientMutationId).toBeUndefined()

  // Caught up: from the last page's seq there is nothing for the agent.
  const last = await page(reader.client, after)
  expect(last.more).toBe(false)
  const caughtUp = await page(reader.client, last.seq)
  expect(caughtUp.changes).toEqual([])
})

test('changes page by limit: each page ends at its last change, `more` until caught up, nothing twice', async ({
  as,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'changes paging')
  const { attr } = hub
  const reader = await agentKey({ hubId: hub.id, hubRole: 'viewer' })
  const first = await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'item 0' } })
  for (let i = 1; i <= 4; i++) {
    await createItem(owner, { folderId: hub.id, values: { [attr.title]: `item ${String(i)}` } })
  }

  const pages: ChangesPage[] = []
  let from = first.seq - 1
  for (;;) {
    const p = await page(reader.client, from, 2)
    pages.push(p)
    from = p.seq
    if (!p.more) break
  }
  const items = pages.flatMap((p) => p.changes.map((c) => c.item?.values[attr.title]))
  expect(items).toEqual(['item 0', 'item 1', 'item 2', 'item 3', 'item 4'])
  for (const p of pages.filter((x) => x.more)) {
    expect(p.changes).toHaveLength(2)
    expect(p.seq).toBe(p.changes.at(-1)?.seq)
  }

  // The query is checked: no `after`, an empty one, a negative one, a limit out of range.
  for (const qs of [
    '',
    '?after=',
    '?after=-1',
    '?after=1.5',
    '?after=0&limit=0',
    '?after=0&limit=1001',
  ]) {
    await expectStatus(await reader.client.get(`/changes${qs}`), 400)
  }
})

test('changes need a signed-in reader, and a removed person stops seeing the hub', async ({
  as,
  anonymous,
  invite,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'changes access')
  const { attr } = hub
  const start = await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'start' } })
  await expectStatus(await anonymous.get(`/changes?after=${String(start.seq)}`), 401)

  const person = await invite('member')
  await expectStatus(
    await owner.put(`/hubs/${hub.id}/grants/${person.principalId}`, { hubRole: 'viewer' }),
    200,
  )
  const visible = await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'seen' } })
  const seen = (await allChanges(person.client, start.seq)).filter((c) => c.hubId === hub.id)
  expect(seen.map((c) => c.itemId)).toEqual([visible.id])

  // Without the grant the hub's changes, old and new, are not theirs to read.
  await expectStatus(await owner.delete(`/hubs/${hub.id}/grants/${person.principalId}`), 204)
  await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'hidden' } })
  const later = (await allChanges(person.client, start.seq)).filter((c) => c.hubId === hub.id)
  expect(later).toEqual([])
})
