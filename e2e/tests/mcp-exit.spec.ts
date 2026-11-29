import {
  attributeSchema,
  digestSchema,
  hubDescriptionSchema,
  hubListEntrySchema,
  type Item,
} from '@16bit/core'
import { Client as McpClient, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { APIResponse, Page } from '@playwright/test'
import {
  type Client,
  expect,
  expectStatus,
  hubPath,
  itemsTable,
  test,
  uniqueHubName,
  uniquePrefix,
  uniqueTitle,
} from './support/roles.ts'

// The M5 exit loop (issue 322): two agents work one hub over MCP with the official SDK client,
// as an agent outside the app would. Both read the hub and its ready tasks, both claim the same
// task and exactly one wins (the other gets 412), the winner moves the task's stage with a
// cause, `digest` shows the task as Done, the winner releases the claim, and a person watching
// the folder sees the new stage within two seconds, without a reload (M3's check, D57 to D60).
//
// `/mcp` is on the API, not behind the web dev server's `/v1` proxy, and answers only the
// `Host` values in `MCP_ALLOWED_HOSTS`, by default the API's loopback addresses on its port.
// Against an app running elsewhere, set `E2E_MCP_URL`.

/** Where `/mcp` is: `E2E_MCP_URL`, or the API the suite starts or reuses on this machine. */
function mcpUrl(): string {
  const set = process.env['E2E_MCP_URL']
  if (set) return set
  if (process.env['E2E_BASE_URL']) {
    throw new Error(
      'E2E_BASE_URL points the suite at an app elsewhere, but /mcp is served by its API, not ' +
        'through the web origin: set E2E_MCP_URL to that API\'s /mcp (for example ' +
        'http://127.0.0.1:3000/mcp), with a host its MCP_ALLOWED_HOSTS lists.',
    )
  }
  return `http://${process.env['HOST'] ?? '127.0.0.1'}:${process.env['PORT'] ?? '3000'}/mcp`
}

/** How soon after a write the browser must show it. */
const AGREE_MS = 2_000

// The measured numbers, in the CI log as well as on the report.
// eslint-disable-next-line no-empty-pattern -- Playwright reads the fixtures from the pattern
test.afterEach(({}, testInfo) => {
  const lines = testInfo.annotations
    .filter((a) => a.description)
    .map((a) => `  ${a.type}: ${a.description ?? ''}`)
  console.log([`[measured] ${testInfo.title}`, ...lines].join('\n'))
})

async function created<T>(res: Promise<APIResponse>, schema: { parse(v: unknown): T }) {
  const r = await res
  await expectStatus(r, 201)
  return schema.parse(await r.json())
}

async function hubVersion(owner: Client, hubId: string) {
  const res = await owner.get(`/hubs/${hubId}`)
  await expectStatus(res, 200)
  return hubDescriptionSchema.parse(await res.json()).hub.version
}

/**
 * A hub of this test's own: Title, Stage (Ready, In progress, Done), and the two claim
 * attributes D91 asks for, "Claimed by" (one actor) and "Claimed at" (a date with time and a
 * `freshFor`).
 */
async function buildHub(owner: Client) {
  const name = uniqueHubName('mcp exit')
  const prefix = uniquePrefix()
  const hub = await created(
    owner.post('/hubs', { name, color: 'teal', idPrefix: prefix }),
    hubListEntrySchema,
  )
  const attr = (body: Record<string, unknown>) =>
    created(owner.post(`/hubs/${hub.id}/attributes`, body), attributeSchema)
  const title = await attr({ name: 'Title', type: 'text', config: {} })
  const stage = await attr({
    name: 'Stage',
    type: 'select',
    indexed: true,
    config: {
      options: [
        { id: 'ready', label: 'Ready', color: 'blue' },
        { id: 'doing', label: 'In progress', color: 'amber' },
        { id: 'done', label: 'Done', color: 'green' },
      ],
    },
  })
  const claimedBy = await attr({ name: 'Claimed by', type: 'actor', config: { multiple: false } })
  const claimedAt = await attr({
    name: 'Claimed at',
    type: 'date',
    config: { includeTime: true, freshFor: 'PT2H' },
  })
  await expectStatus(
    await owner.put(`/folders/${hub.id}/attributes`, {
      version: await hubVersion(owner, hub.id),
      attributes: [title, stage, claimedBy, claimedAt].map((a) => ({ attributeId: a.id })),
    }),
    200,
  )
  await expectStatus(
    await owner.patch(`/hubs/${hub.id}`, {
      version: await hubVersion(owner, hub.id),
      titleAttributeId: title.id,
    }),
    200,
  )
  return {
    id: hub.id,
    name,
    prefix,
    attr: { title: title.id, stage: stage.id, by: claimedBy.id, at: claimedAt.id },
  }
}

/** An MCP client signed in with an agent key, over Streamable HTTP. */
async function connect(url: string, secret: string): Promise<McpClient> {
  const client = new McpClient({ name: 'e2e-mcp-exit', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${secret}` } },
  })
  await client.connect(transport)
  return client
}

interface Answer {
  status: number | undefined
  isError: boolean
  body: Record<string, unknown>
}

/** One tool call: the HTTP status the route answered, and its JSON body. */
async function call(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  const answer: Answer = {
    status: (result._meta as { httpStatus?: number } | undefined)?.httpStatus,
    isError: result.isError === true,
    body: (result.structuredContent ?? {}) as Record<string, unknown>,
  }
  return answer
}

/** A call that must answer `status`; the body is in the message when it doesn't. */
async function expectCall<T = Record<string, unknown>>(
  client: McpClient,
  name: string,
  args: Record<string, unknown>,
  status = 200,
): Promise<T> {
  const answer = await call(client, name, args)
  expect(answer.status, `${name}: ${JSON.stringify(answer.body)}`).toBe(status)
  expect(answer.isError).toBe(status >= 400)
  return answer.body as T
}

/** Resolves once the page's feed has answered its first subscribe, so it is live. */
function feedLive(page: Page): Promise<void> {
  return new Promise((resolve) => {
    page.on('websocket', (ws) => {
      if (!ws.url().endsWith('/feed')) return
      ws.on('framereceived', (frame) => {
        if (String(frame.payload).includes('"type":"changes"')) resolve()
      })
    })
  })
}

test('two agents race for a task over MCP, the winner moves it, and the browser shows it live', async ({
  as,
  invite,
  agentKey,
  pageWithSession,
}) => {
  // Before anything is made, so a run pointed elsewhere fails with the reason up front.
  const url = mcpUrl()
  const owner = as('owner')
  const hub = await buildHub(owner)
  const { attr } = hub

  // Two ready tasks and one done, so "ready" is a filter that has something to leave out.
  const task = uniqueTitle('mcp task')
  const first = await owner.createItem(hub.id, { [attr.title]: task, [attr.stage]: 'ready' })
  const second = await owner.createItem(hub.id, {
    [attr.title]: uniqueTitle('mcp other'),
    [attr.stage]: 'ready',
  })
  await owner.createItem(hub.id, { [attr.title]: uniqueTitle('mcp done'), [attr.stage]: 'done' })

  const [keyA, keyB] = await Promise.all([
    agentKey({ hubId: hub.id, hubRole: 'editor' }),
    agentKey({ hubId: hub.id, hubRole: 'editor' }),
  ])

  // A person watching the folder, with a session of their own: the feed allows 10 sockets per
  // session, and the rest of the suite shares the owner's.
  const person = await invite('member')
  await expectStatus(
    await owner.put(`/hubs/${hub.id}/grants/${person.principalId}`, { hubRole: 'viewer' }),
    200,
  )
  const page = await pageWithSession(person.sid)
  const live = feedLive(page)
  await page.goto(hubPath(hub.id))
  const row = itemsTable(page, hub.name).getByRole('row').filter({ hasText: task })
  await expect(row.getByRole('cell', { name: 'Ready', exact: true })).toBeVisible()
  await live
  let reloaded = false
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) reloaded = true
  })

  const a = await connect(url, keyA.secret)
  const b = await connect(url, keyB.secret)
  try {
    // 1. describe_hub: the hub, its attributes by ID, the claim pair among them.
    for (const agent of [a, b]) {
      const described = hubDescriptionSchema.parse(await expectCall(agent, 'describe_hub', {}))
      expect(described.hub.id).toBe(hub.id)
      expect(described.attributes.find((x) => x.id === attr.by)).toMatchObject({
        type: 'actor',
        config: { multiple: false },
      })
      expect(described.attributes.find((x) => x.id === attr.at)).toMatchObject({
        type: 'date',
        config: { includeTime: true, freshFor: 'PT2H' },
      })
    }

    // 2. query_items: the ready tasks, and only those.
    const ready = await expectCall<{ items: Item[] }>(a, 'query_items', {
      from: hub.id,
      where: { attribute: attr.stage, op: 'eq', value: 'ready' },
      limit: 10,
    })
    expect(ready.items.map((i) => i.id).sort()).toEqual([first.id, second.id].sort())

    // 3. Both claim the same task at once: exactly one wins, the other gets 412.
    const claim = {
      itemId: first.id,
      actorAttributeId: attr.by,
      atAttributeId: attr.at,
    }
    const race = await Promise.all([call(a, 'claim_item', claim), call(b, 'claim_item', claim)])
    const statuses = race.map((r) => r.status)
    expect([...statuses].sort(), JSON.stringify(race.map((r) => r.body))).toEqual([200, 412])
    const winnerAt = statuses.indexOf(200)
    const winner = winnerAt === 0 ? a : b
    const winnerKey = winnerAt === 0 ? keyA : keyB
    const won = race[winnerAt]?.body as unknown as Item
    const lost = race[1 - winnerAt]
    expect(lost?.isError).toBe(true)
    expect(lost?.body).toMatchObject({
      error: 'precondition_failed',
      current: { id: first.id, values: { [attr.by]: [winnerKey.key.id] } },
    })
    expect(won.values[attr.by]).toEqual([winnerKey.key.id])
    expect(typeof won.values[attr.at]).toBe('string')

    // 4. The winner moves the stage, saying why, and the browser shows it within 2 s.
    const note = 'Done over MCP by the exit spec'
    const patched = await expectCall<Item>(winner, 'patch_item', {
      itemId: first.id,
      version: won.version,
      values: { [attr.stage]: 'done' },
      cause: { note, evidence: ['https://example.com/mcp-exit'] },
    })
    const wrote = Date.now()
    expect(patched.values[attr.stage]).toBe('done')
    await expect(row.getByRole('cell', { name: 'Done', exact: true })).toBeVisible({
      timeout: AGREE_MS,
    })
    test.info().annotations.push({
      type: 'shown live',
      description: `${String(Date.now() - wrote)} ms after patch_item`,
    })
    await expect(row.getByRole('cell', { name: 'Ready', exact: true })).toHaveCount(0)
    expect(reloaded).toBe(false)

    // 5. digest: the hub's root folder as text shows the task as Done. The root has no stored
    // view, so this is the default table: one line per row, key and title first.
    const digest = digestSchema.parse(await expectCall(winner, 'digest', { folderId: hub.id }))
    expect(digest.truncated).toBe(false)
    const line = digest.markdown
      .split('\n')
      .find((l) => l.startsWith(`- ${hub.prefix}-${String(first.seqId)} ${task} `))
    expect(line, digest.markdown).toBeDefined()
    expect(line?.split(' · ')).toContain('Stage: Done')

    // 6. The winner releases the claim; the loser could not have.
    const released = await expectCall<Item>(winner, 'release_claim', claim)
    expect(released.values[attr.by] ?? null).toBeNull()
    expect(released.values[attr.at] ?? null).toBeNull()
    expect(released.values[attr.stage]).toBe('done')

    // The cause the patch carried is kept, and the task is no longer among the ready ones.
    const revisions = await owner.get(`/items/${encodeURIComponent(first.id)}/revisions`)
    await expectStatus(revisions, 200)
    const entries = ((await revisions.json()) as { items: { cause?: unknown }[] }).items
    expect(entries.map((e) => e.cause)).toContainEqual({
      note,
      evidence: ['https://example.com/mcp-exit'],
    })
    const after = await expectCall<{ items: Item[] }>(b, 'query_items', {
      from: hub.id,
      where: { attribute: attr.stage, op: 'eq', value: 'ready' },
      limit: 10,
    })
    expect(after.items.map((i) => i.id)).toEqual([second.id])
  } finally {
    await Promise.all([a.close(), b.close()])
  }
})
