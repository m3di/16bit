import {
  batchResponseSchema,
  changesPageSchema,
  commentWriteResultSchema,
  itemWriteResultSchema,
  neighboursSchema,
  staleErrorSchema,
  viewDataSchema,
  type Item,
} from '@16bit/core'
import { createItem, gapHub, patchItem, type GapHub } from './support/gap-hub.ts'
import { call, connect, expectCall, mcpUrl, type McpClient } from './support/mcp.ts'
import { expect, expectStatus, test } from './support/roles.ts'

// M7-09 (BLD-67): the MCP tools no other spec drives (D88), each over `/mcp` with the official
// SDK client, as an agent outside the app would: create_item, upsert_item, batch_write,
// get_changes, neighbours, read_view, renew_claim and react. A tool runs its HTTP route, so the
// finer rules are in the api-* specs; these check that each tool reaches its route with the
// key's hub filled in, and answers its statuses and refusals as the route does.
//
// `/mcp` and how to reach it elsewhere: support/mcp.ts.

/** Runs `body` with one MCP client per secret, and closes them however it ends. */
async function withAgents(
  secrets: string[],
  body: (clients: McpClient[]) => Promise<void>,
): Promise<void> {
  const url = mcpUrl()
  const clients = await Promise.all(secrets.map((s) => connect(url, s, 'e2e-mcp-tools')))
  try {
    await body(clients)
  } finally {
    await Promise.all(clients.map((c) => c.close()))
  }
}

const claim = (hub: GapHub, itemId: string) => ({
  itemId,
  actorAttributeId: hub.attr.by,
  atAttributeId: hub.attr.at,
})

test('create_item, upsert_item and batch_write write as the agent, retry safely, and refuse as their routes do', async ({
  as,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'mcp writes')
  const { attr } = hub
  const editor = await agentKey({ hubId: hub.id, hubRole: 'editor' })
  const viewer = await agentKey({ hubId: hub.id, hubRole: 'viewer' })
  const outsider = await agentKey({
    hubId: (await gapHub(owner, 'mcp other')).id,
    hubRole: 'editor',
  })
  const k1 = `mcp-${crypto.randomUUID().slice(0, 8)}`
  const k2 = `mcp-${crypto.randomUUID().slice(0, 8)}`

  await withAgents([editor.secret, viewer.secret, outsider.secret], async ([a, v, o]) => {
    if (!a || !v || !o) throw new Error('Three clients expected')
    // create_item: 201, the key, the cause, and the agent as the writer.
    const mutation = crypto.randomUUID()
    const args = {
      folderId: hub.id,
      externalKey: k1,
      values: { [attr.title]: 'made over MCP', [attr.stage]: 'todo' },
      clientMutationId: mutation,
      cause: { note: 'mcp-tools spec' },
    }
    const made = itemWriteResultSchema.parse(await expectCall(a, 'create_item', args, 201))
    expect(made).toMatchObject({ externalKey: k1, updatedBy: editor.key.id })
    // The same call again is a retry: the same item, nothing new.
    const retried = itemWriteResultSchema.parse(await expectCall(a, 'create_item', args, 201))
    expect(retried.id).toBe(made.id)
    // A new mutation with a key in use is 409 key_taken.
    const taken = await call(a, 'create_item', { ...args, clientMutationId: crypto.randomUUID() })
    expect(taken).toMatchObject({ status: 409, isError: true, body: { error: 'key_taken' } })
    // A viewer's key can't write, and another hub's key finds no such folder.
    const plain = { folderId: hub.id, values: args.values }
    expect(await call(v, 'create_item', plain)).toMatchObject({ status: 403, isError: true })
    expect(await call(o, 'create_item', plain)).toMatchObject({ status: 404, isError: true })
    // Arguments the contract refuses never reach the route: no status, an SDK error.
    const malformed = await call(a, 'create_item', { values: {} })
    expect(malformed.isError).toBe(true)
    expect(malformed.status).toBeUndefined()

    // upsert_item: creates, then patches the same item; a stale version and a failed condition
    // are 409 and 412 with the item.
    const up = { key: k2, folderId: hub.id, values: { [attr.title]: 'upserted' } }
    const created = itemWriteResultSchema.parse(await expectCall(a, 'upsert_item', up, 201))
    const patched = itemWriteResultSchema.parse(
      await expectCall(a, 'upsert_item', { ...up, values: { [attr.stage]: 'doing' } }),
    )
    expect(patched).toMatchObject({ id: created.id, version: 2 })
    const stale = await call(a, 'upsert_item', { ...up, version: 1 })
    expect(stale).toMatchObject({
      status: 409,
      body: { error: 'conflict', current: { version: 2 } },
    })
    const held = await call(a, 'upsert_item', {
      ...up,
      condition: { attribute: attr.stage, op: 'eq', value: 'done' },
    })
    expect(held).toMatchObject({
      status: 412,
      body: { error: 'precondition_failed', current: { id: created.id } },
    })

    // batch_write: in order, each alone; an upsert with no hubId (the key's hub is filled in),
    // a relation by key, a failing patch that doesn't stop the delete after it.
    const doomed = await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'doomed' } })
    const batch = batchResponseSchema.parse(
      await expectCall(a, 'batch_write', {
        operations: [
          {
            op: 'create',
            folderId: hub.id,
            values: { [attr.title]: 'links by key', [attr.links]: [{ externalKey: k1 }] },
          },
          { op: 'upsert', key: k2, folderId: hub.id, values: { [attr.stage]: 'done' } },
          { op: 'patch', id: made.id, version: 9, values: { [attr.title]: 'never' } },
          { op: 'delete', id: doomed.id, version: doomed.version },
        ],
      }),
    )
    expect(batch.results.map((r) => r.status)).toEqual([201, 200, 409, 204])
    const linker = batch.results[0]
    expect(linker && 'item' in linker ? linker.item.values[attr.links] : null).toEqual([made.id])
    await expectStatus(await owner.get(`/items/${doomed.id}`), 404)
    // A malformed operation fails the whole call, and nothing runs.
    const bad = await call(a, 'batch_write', {
      operations: [
        { op: 'create', folderId: hub.id, values: { [attr.title]: 'not written' } },
        { op: 'patch', id: made.id, version: 1, values: {} },
      ],
    })
    expect(bad.isError).toBe(true)
    // Refused by the contract, so no route ran and there is no status.
    expect(bad.status).toBeUndefined()
    const titles = await owner.post('/query', {
      from: hub.id,
      where: { attribute: attr.stage, op: 'is_empty' },
      limit: 50,
    })
    await expectStatus(titles, 200)
    const names = ((await titles.json()) as { items: Item[] }).items.map(
      (i) => i.values[attr.title],
    )
    expect(names).not.toContain('not written')
  })
})

test('get_changes, neighbours and read_view read the agent’s own hub only, in one snapshot each', async ({
  as,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'mcp reads')
  const other = await gapHub(owner, 'mcp reads elsewhere')
  const { attr } = hub
  const key = await agentKey({ hubId: hub.id, hubRole: 'editor' })

  const start = await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'start' } })
  const c = await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'c' } })
  const b = await createItem(owner, {
    folderId: hub.id,
    values: { [attr.title]: 'b', [attr.links]: [c.id], [attr.stage]: 'doing' },
  })
  await createItem(owner, { folderId: other.id, values: { [other.attr.title]: 'not yours' } })

  // A root view: the items in progress, and the items claimed by whoever reads it ($me).
  const put = await owner.put(`/folders/${hub.id}/view`, {
    version: 0,
    tree: {
      schemaVersion: 1,
      root: {
        id: 'page',
        type: 'page',
        config: { title: 'Agent view' },
        children: [
          {
            id: 'doing',
            type: 'table',
            config: {
              binding: {
                folderId: hub.id,
                where: { attribute: attr.stage, op: 'eq', value: 'doing' },
              },
            },
          },
          {
            id: 'mine',
            type: 'table',
            config: {
              binding: {
                folderId: hub.id,
                where: { attribute: attr.by, op: 'in', value: [{ $me: true }] },
              },
            },
          },
        ],
      },
    },
  })
  await expectStatus(put, 200)

  await withAgents([key.secret], async ([a]) => {
    if (!a) throw new Error('A client expected')
    // The agent writes too: a create with its own mutation ID, and a claim.
    const mutation = crypto.randomUUID()
    const own = itemWriteResultSchema.parse(
      await expectCall(
        a,
        'create_item',
        {
          folderId: hub.id,
          values: { [attr.title]: 'by the agent', [attr.links]: [start.id] },
          clientMutationId: mutation,
        },
        201,
      ),
    )
    // get_changes: this hub only, oldest first; its own mutation ID comes back to it.
    const before = changesPageSchema.parse(
      await expectCall(a, 'get_changes', { after: start.seq - 1, limit: 1000 }),
    )
    expect(before.changes.at(-1)).toMatchObject({ itemId: own.id, clientMutationId: mutation })

    // Each item is collapsed to its latest change: after the claim, the claim's, which was
    // sent without a mutation ID.
    await expectCall(a, 'claim_item', claim(hub, own.id))
    const changes = changesPageSchema.parse(
      await expectCall(a, 'get_changes', { after: start.seq - 1, limit: 1000 }),
    )
    expect(changes.changes.every((ch) => ch.hubId === hub.id)).toBe(true)
    expect(changes.changes.map((ch) => ch.itemId)).toEqual([start.id, c.id, b.id, own.id])
    const latest = changes.changes.at(-1)
    expect(latest).toMatchObject({ item: { version: 2, values: { [attr.by]: [key.key.id] } } })
    expect(latest?.clientMutationId).toBeUndefined()
    expect(changes.more).toBe(false)
    // Paged one at a time, from the answer's seq.
    const one = changesPageSchema.parse(
      await expectCall(a, 'get_changes', { after: start.seq - 1, limit: 1 }),
    )
    expect(one.changes.map((ch) => ch.itemId)).toEqual([start.id])
    expect(one.more).toBe(true)
    const next = changesPageSchema.parse(await expectCall(a, 'get_changes', { after: one.seq }))
    expect(next.changes[0]?.itemId).toBe(c.id)
    expect((await call(a, 'get_changes', { after: -1 })).isError).toBe(true)

    // neighbours: b's graph, even at depth 2, is b and c only; start's one incoming
    // neighbour is the agent's own item.
    const graph = neighboursSchema.parse(
      await expectCall(a, 'neighbours', { itemId: b.id, depth: 2, direction: 'both' }),
    )
    expect(graph.nodes.map((n) => n.item.id)).toEqual([b.id, c.id])
    expect(graph.edges).toEqual([{ from: b.id, attributeId: attr.links, to: c.id }])
    const fromOwn = neighboursSchema.parse(
      await expectCall(a, 'neighbours', { itemId: start.id, direction: 'in' }),
    )
    expect(fromOwn.nodes.map((n) => n.item.id)).toEqual([start.id, own.id])
    expect(await call(a, 'neighbours', { itemId: b.id, depth: 3 })).toMatchObject({
      isError: true,
    })
    // An item of another hub is not there for this key.
    const elsewhere = await createItem(owner, { folderId: other.id, values: {} })
    expect(await call(a, 'neighbours', { itemId: elsewhere.id })).toMatchObject({ status: 404 })

    // read_view: version 0 is stale against the stored view, and the 409 says which to send.
    const stale = await call(a, 'read_view', { folderId: hub.id, version: 0 })
    expect(stale.status).toBe(409)
    const { version } = staleErrorSchema.parse(stale.body)
    const data = viewDataSchema.parse(
      await expectCall(a, 'read_view', { folderId: hub.id, version, tz: 'Europe/Berlin' }),
    )
    const rows = (block: string) => {
      const status = data.blocks[block]
      if (status?.status !== 'ok' || status.data.kind !== 'items') {
        throw new Error(`${block}: ${JSON.stringify(status)}`)
      }
      return status.data.items.map((i) => i.id)
    }
    expect(rows('doing')).toEqual([b.id])
    // `$me` is the agent: its claimed item.
    expect(rows('mine')).toEqual([own.id])
    expect(data.seq).toBeGreaterThanOrEqual(changes.seq)
    // One block only, by ID.
    const partial = viewDataSchema.parse(
      await expectCall(a, 'read_view', { folderId: hub.id, version, blocks: ['mine'] }),
    )
    expect(Object.keys(partial.blocks)).toEqual(['mine'])
    expect(await call(a, 'read_view', { folderId: other.id, version: 0 })).toMatchObject({
      status: 404,
    })
    expect(
      await call(a, 'read_view', { folderId: hub.id, version, tz: 'Mars/Olympus_Mons' }),
    ).toMatchObject({ isError: true })
  })
})

test('renew_claim keeps only the holder’s claim fresh; react adds a reaction once and refuses a deleted comment', async ({
  as,
  agentKey,
}) => {
  const owner = as('owner')
  const hub = await gapHub(owner, 'mcp claims')
  const { attr } = hub
  const [keyA, keyB] = await Promise.all([
    agentKey({ hubId: hub.id, hubRole: 'editor' }),
    agentKey({ hubId: hub.id, hubRole: 'editor' }),
  ])
  const task = await createItem(owner, { folderId: hub.id, values: { [attr.title]: 'task' } })

  await withAgents([keyA.secret, keyB.secret], async ([a, b]) => {
    if (!a || !b) throw new Error('Two clients expected')
    // Nobody holds it yet: there is nothing to renew.
    expect(await call(a, 'renew_claim', claim(hub, task.id))).toMatchObject({ status: 412 })

    const claimed = await expectCall<Item>(a, 'claim_item', claim(hub, task.id))
    const firstAt = claimed.values[attr.at] as string

    // B can't renew A's claim: 412 with the item, and nothing written.
    const refused = await call(b, 'renew_claim', claim(hub, task.id))
    expect(refused).toMatchObject({
      status: 412,
      isError: true,
      body: { error: 'precondition_failed', current: { version: claimed.version } },
    })

    // A renews: the claim is A's still, at a time no earlier, as a new version with its cause.
    const renewed = await expectCall<Item>(a, 'renew_claim', {
      ...claim(hub, task.id),
      cause: { note: 'still on it' },
    })
    expect(renewed.version).toBe(claimed.version + 1)
    expect(renewed.values[attr.by]).toEqual([keyA.key.id])
    expect(Date.parse(renewed.values[attr.at] as string)).toBeGreaterThanOrEqual(
      Date.parse(firstAt),
    )
    const history = await owner.get(`/items/${task.id}/revisions`)
    await expectStatus(history, 200)
    const causes = ((await history.json()) as { items: { cause?: { note: string } }[] }).items
    expect(causes[0]?.cause).toEqual({ note: 'still on it' })
    // A person moving the item on in between doesn't stop the holder renewing.
    const moved = await patchItem(owner, renewed, { values: { [attr.stage]: 'doing' } })
    expect((await expectCall<Item>(a, 'renew_claim', claim(hub, task.id))).version).toBe(
      moved.version + 1,
    )

    // react: A comments, B agrees twice and is listed once; A marks it seen.
    const posted = commentWriteResultSchema.parse(
      await expectCall(a, 'add_comment', { itemId: task.id, body: 'Picking this up.' }, 201),
    )
    const commentId = posted.comment.id
    const agree = { commentId, kind: 'agree' }
    commentWriteResultSchema.parse(await expectCall(b, 'react', agree))
    const twice = commentWriteResultSchema.parse(await expectCall(b, 'react', agree))
    expect(twice.comment.reactions).toEqual([{ kind: 'agree', by: [keyB.key.id] }])
    const seen = commentWriteResultSchema.parse(
      await expectCall(a, 'react', { commentId, kind: 'seen' }),
    )
    expect(seen.comment.reactions).toEqual([
      { kind: 'agree', by: [keyB.key.id] },
      { kind: 'seen', by: [keyA.key.id] },
    ])
    // A kind the contract doesn't know never reaches the route.
    const unknown = await call(b, 'react', { commentId, kind: 'like' })
    expect(unknown.isError).toBe(true)
    expect(unknown.status).toBeUndefined()
    // Once deleted, a comment takes no reactions: 409 deleted.
    await expectCall(a, 'delete_comment', { commentId }, 204)
    expect(await call(b, 'react', { commentId, kind: 'seen' })).toMatchObject({
      status: 409,
      body: { error: 'deleted' },
    })
  })
})
