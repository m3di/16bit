import { neighboursSchema, type Neighbours } from '@16bit/core'
import { addAttribute, createItem, gapHub, patchItem, show } from './support/gap-hub.ts'
import { expect, expectStatus, test, type Client } from './support/roles.ts'

// M7-09 (BLD-67): `GET /items/:itemId/neighbours` (D67) over HTTP: an item's local graph,
// bounded, under row-level security. A person with a grant on one hub must never learn the names
// of items in a hub they can't read, only how many there are.

async function neighbours(client: Client, id: string, qs = ''): Promise<Neighbours> {
  const res = await client.get(`/items/${id}/neighbours${qs}`)
  await expectStatus(res, 200)
  return neighboursSchema.parse(await res.json())
}

test('neighbours walk out and in to depth 2, cap the nodes, and count hidden items without naming them', async ({
  as,
  invite,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'neighbours')
  const { attr } = hub
  const make = async (title: string) =>
    createItem(owner, { folderId: hub.id, values: { [attr.title]: title } })
  // a -> b -> c, and d -> a, all in the hub.
  const [a, b, c, d] = [await make('a'), await make('b'), await make('c'), await make('d')]
  await patchItem(owner, a, { values: { [attr.links]: [b.id] } })
  await patchItem(owner, b, { values: { [attr.links]: [c.id] } })
  await patchItem(owner, d, { values: { [attr.links]: [a.id] } })

  // A second hub, which the person below can't read, links into the first: x -> a.
  const secret = await gapHub(owner, 'neighbours secret')
  const into = await addAttribute(owner, secret.id, {
    name: 'Depends on',
    type: 'relation',
    config: { targetHubId: hub.id, crossHub: true, multiple: true },
  })
  await show(owner, secret.id, secret.id, [secret.attr.title, into.id])
  const x = await createItem(owner, {
    folderId: secret.id,
    values: { [secret.attr.title]: 'secret x', [into.id]: [a.id] },
  })

  const person = await invite('member')
  await expectStatus(
    await owner.put(`/hubs/${hub.id}/grants/${person.principalId}`, { hubRole: 'editor' }),
    200,
  )
  const name = new Map<string, unknown>([
    ...[a, b, c, d].map((i): [string, unknown] => [i.id, i.values[attr.title]]),
    [x.id, 'secret x'],
  ])
  const nodes = (n: Neighbours) =>
    n.nodes.map((node) => `${String(node.depth)}:${String(name.get(node.item.id))}`).sort()
  const edges = (n: Neighbours) =>
    n.edges.map((e) => `${String(name.get(e.from))}>${String(name.get(e.to))}`).sort()

  // Depth 1, both ways (the default): b out, d in; x is hidden, counted once, never named.
  const near = await neighbours(person.client, a.id)
  expect(near.nodes[0]?.item.id).toBe(a.id)
  expect(nodes(near)).toEqual(['0:a', '1:b', '1:d'])
  expect(edges(near)).toEqual(['a>b', 'd>a'])
  expect(near.hidden).toBe(1)
  expect(near.truncated).toBe(false)
  expect(JSON.stringify(near)).not.toContain(x.id)

  // The owner reads both hubs, so x is a neighbour like any other.
  const all = await neighbours(owner, a.id)
  expect(nodes(all)).toEqual(['0:a', '1:b', '1:d', '1:secret x'])
  expect(all.hidden).toBe(0)

  // Out to depth 2: a -> b -> c, nothing that links in.
  const out = await neighbours(person.client, a.id, '?depth=2&direction=out')
  expect(nodes(out)).toEqual(['0:a', '1:b', '2:c'])
  expect(edges(out)).toEqual(['a>b', 'b>c'])
  expect(out.hidden).toBe(0)

  // In only: d, and the hidden x.
  const incoming = await neighbours(person.client, a.id, '?direction=in')
  expect(nodes(incoming)).toEqual(['0:a', '1:d'])
  expect(incoming.hidden).toBe(1)

  // One neighbour at most: cut, and said so; every edge still has both ends listed.
  const capped = await neighbours(person.client, a.id, '?depth=2&limit=1')
  expect(capped.nodes).toHaveLength(2)
  expect(capped.truncated).toBe(true)
  const listed = new Set(capped.nodes.map((n) => n.item.id))
  expect(capped.edges.every((e) => listed.has(e.from) && listed.has(e.to))).toBe(true)

  // Filtered to the Links attribute: the same graph here, since it is the hub's only relation.
  const filtered = await neighbours(person.client, a.id, `?attributes=${attr.links}`)
  expect(nodes(filtered)).toEqual(['0:a', '1:b', '1:d'])

  // An attribute the person can't read and one that is no relation are refused alike; a
  // hidden item and a missing one alike too; and the query is checked.
  await expectStatus(
    await person.client.get(`/items/${a.id}/neighbours?attributes=${into.id}`),
    400,
  )
  await expectStatus(
    await person.client.get(`/items/${a.id}/neighbours?attributes=${attr.title}`),
    400,
  )
  await expectStatus(await person.client.get(`/items/${x.id}/neighbours`), 404)
  await expectStatus(await person.client.get(`/items/nothing-here/neighbours`), 404)
  for (const qs of ['?depth=3', '?depth=0', '?direction=up', '?limit=501', '?limit=0']) {
    await expectStatus(await person.client.get(`/items/${a.id}/neighbours${qs}`), 400)
  }
})

test('an item with no links is its own graph, and a link removed is gone from the next read', async ({
  as,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'neighbours alone')
  const { attr } = hub
  const lone = await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'lone' } })
  const alone = await neighbours(owner, lone.id)
  expect(alone.nodes.map((n) => n.item.id)).toEqual([lone.id])
  expect(alone.edges).toEqual([])

  const friend = await createItem(owner, {
    folderId: hub.id,
    values: { [attr.title]: 'friend', [attr.links]: [lone.id] },
  })
  const linked = await neighbours(owner, lone.id)
  expect(linked.nodes.map((n) => n.item.id)).toEqual([lone.id, friend.id])
  expect(linked.seq).toBeGreaterThanOrEqual(friend.seq)

  await patchItem(owner, friend, { values: { [attr.links]: [] } })
  expect((await neighbours(owner, lone.id)).nodes.map((n) => n.item.id)).toEqual([lone.id])
  // A deleted neighbour is skipped, not counted as hidden.
  const again = await createItem(owner, {
    folderId: hub.id,
    values: { [attr.title]: 'again', [attr.links]: [lone.id] },
  })
  await expectStatus(await owner.delete(`/items/${again.id}?version=1`), 204)
  const after = await neighbours(owner, lone.id)
  expect(after.nodes.map((n) => n.item.id)).toEqual([lone.id])
  expect(after.hidden).toBe(0)
})
