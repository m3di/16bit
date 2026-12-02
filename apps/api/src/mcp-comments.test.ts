import { randomUUID } from 'node:crypto'
import {
  activityPageSchema,
  commentPageSchema,
  commentWriteResultSchema,
  createdAgentKeySchema,
  mentionsPageSchema,
} from '@16bit/core'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'

// The comment MCP tools (M6-06, D88, D103) through the SDK's own client against a real
// Postgres. Hub h has a title, a stage (select) and a claim ("Claimed by", "Claimed at" with
// `freshFor`). Three agent keys on h: an editor, a commenter and a viewer. Each tool runs its
// HTTP route by `inject`, so the answers are the route's.

const HOST = 'mcp.test:3000'
const WS = 'w1'

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
let owner: { cookie: string }
const ids: Record<'ed' | 'cm' | 'vw', string> = { ed: '', cm: '', vw: '' }
const clients = {} as Record<'ed' | 'cm' | 'vw', Client>

const send = (method: 'POST' | 'PUT' | 'PATCH', url: string, payload: object) =>
  app.inject({ method, url: `/v1/workspaces/${WS}${url}`, payload, headers: owner })

/** The client transport's fetch, served by `app.inject`. */
async function viaInject(url: string | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(url, init)
  const headers: Record<string, string> = { host: HOST }
  request.headers.forEach((value, name) => {
    headers[name] = value
  })
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined
  const res = await app.inject({
    method: request.method as 'POST',
    url: new URL(request.url).pathname,
    headers,
    ...(body && { payload: body }),
  })
  const out = new Headers()
  for (const [name, value] of Object.entries(res.headers)) {
    if (value !== undefined) out.set(name, Array.isArray(value) ? value.join(', ') : String(value))
  }
  return new Response(res.rawPayload.length > 0 ? res.rawPayload : null, {
    status: res.statusCode,
    headers: out,
  })
}

async function connect(key: string): Promise<Client> {
  const client = new Client(
    { name: 'mcp-comments-test', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  )
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://${HOST}/mcp`), {
      fetch: viaInject,
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  )
  return client
}

async function call(who: 'ed' | 'cm' | 'vw', name: string, args: Record<string, unknown>) {
  const result = await clients[who].callTool({ name, arguments: args })
  return {
    isError: result.isError === true,
    status: (result._meta as { httpStatus?: number } | undefined)?.httpStatus,
    body: (result.structuredContent ?? {}) as Record<string, unknown>,
  }
}

beforeAll(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await db.insertInto('workspace').values({ id: WS, name: 'Alpha' }).execute()
  await db
    .insertInto('principal')
    .values({ workspace_id: WS, id: 'own', kind: 'user', name: 'Own', workspace_role: 'owner' })
    .execute()
  await db
    .insertInto('folder')
    .values({
      workspace_id: WS,
      id: 'h',
      hub_id: 'h',
      parent_id: null,
      name: 'H',
      color: 'blue',
      id_prefix: 'H',
    })
    .execute()
  await db
    .insertInto('hub_grant')
    .values({ workspace_id: WS, hub_id: 'h', principal_id: 'own', hub_role: 'hub_admin' })
    .execute()
  owner = await sessionCookie(db, 'own')
  app = buildApp({ db: appDb, mcp: { allowedHosts: [HOST] } })

  const attributes = [
    { id: 'title', name: 'Title', type: 'text', indexed: true, config: {} },
    {
      id: 'stage',
      name: 'Stage',
      type: 'select',
      indexed: true,
      config: {
        options: [
          { id: 'todo', label: 'To do' },
          { id: 'review', label: 'Review' },
        ],
      },
    },
    { id: 'by', name: 'Claimed by', type: 'actor', indexed: false, config: { multiple: false } },
    {
      id: 'at',
      name: 'Claimed at',
      type: 'date',
      indexed: false,
      config: { includeTime: true, freshFor: 'PT2H' },
    },
  ]
  for (const attribute of attributes) {
    const res = await send('POST', '/hubs/h/attributes', attribute)
    expect(res.statusCode, res.body).toBe(201)
  }
  const attached = await send('PUT', '/folders/h/attributes', {
    version: 0,
    attributes: attributes.map((x) => ({ attributeId: x.id })),
  })
  expect(attached.statusCode, attached.body).toBe(200)

  for (const [name, hubRole] of [
    ['ed', 'editor'],
    ['cm', 'commenter'],
    ['vw', 'viewer'],
  ] as const) {
    const res = await send('POST', '/hubs/h/agent-keys', { name: `agent-${name}`, hubRole })
    expect(res.statusCode, res.body).toBe(201)
    const created = createdAgentKeySchema.parse(res.json())
    ids[name] = created.key.id
    clients[name] = await connect(created.secret)
  }
}, 180_000)

afterAll(async () => {
  await Promise.all(Object.values(clients).map((c) => c.close()))
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

async function newItem(): Promise<{ id: string; version: number }> {
  const res = await send('POST', '/items', {
    folderId: 'h',
    values: { title: 'Task', stage: 'todo' },
  })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

describe('comment MCP tools (D103)', () => {
  it('serves the eight comment tools with their contract annotations', async () => {
    const { tools } = await clients.cm.listTools()
    const byName = new Map(tools.map((t) => [t.name, t]))
    for (const name of [
      'list_comments',
      'add_comment',
      'edit_comment',
      'delete_comment',
      'react',
      'unreact',
      'get_activity',
      'list_mentions',
    ]) {
      expect(byName.has(name), name).toBe(true)
    }
    expect(byName.get('list_mentions')?.annotations?.readOnlyHint).toBe(true)
    expect(byName.get('delete_comment')?.annotations?.destructiveHint).toBe(true)
  })

  it('an agent comments with a <@id> string and reads back the markdown', async () => {
    const item = await newItem()
    const text = `Over to you <@${ids.ed}>.\n\nSee **this** as typed.`
    const res = await call('cm', 'add_comment', { itemId: item.id, body: text })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const written = commentWriteResultSchema.parse(res.body)
    expect(written.comment.author).toBe(ids.cm)
    expect(written.comment.body?.content[0]).toMatchObject({
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Over to you ' },
        { type: 'mention', attrs: { id: ids.ed } },
        { type: 'text', text: '.' },
      ],
    })
    expect(written.comment.markdown).toContain(`<@${ids.ed}>`)
    expect(written.principals.map((p) => p.id).sort()).toEqual([ids.cm, ids.ed].sort())

    const listed = await call('ed', 'list_comments', { itemId: item.id })
    expect(listed.status).toBe(200)
    const page = commentPageSchema.parse(listed.body)
    expect(page.items.map((c) => c.markdown)).toEqual([written.comment.markdown])
    expect(page.principals.find((p) => p.id === ids.cm)).toMatchObject({
      name: 'agent-cm',
      kind: 'agent',
    })
  })

  it('refuses add_comment to a viewer key and allows a commenter key', async () => {
    const item = await newItem()
    const refused = await call('vw', 'add_comment', { itemId: item.id, body: 'hi' })
    expect(refused.isError).toBe(true)
    expect(refused.status).toBe(403)
    expect(refused.body).toMatchObject({ error: 'forbidden' })
    const allowed = await call('cm', 'add_comment', { itemId: item.id, body: 'hi' })
    expect(allowed.isError).toBe(false)
    expect(allowed.status).toBe(201)
    // The viewer still reads it.
    const page = commentPageSchema.parse(
      (await call('vw', 'list_comments', { itemId: item.id })).body,
    )
    expect(page.items).toHaveLength(1)
  })

  it('answers an unknown mention, a missing item and an invalid body as the route does', async () => {
    const item = await newItem()
    const unknown = await call('cm', 'add_comment', { itemId: item.id, body: 'Hey <@nobody>' })
    expect(unknown.status).toBe(422)
    expect(unknown.body).toMatchObject({ error: 'invalid_mention', ids: ['nobody'] })
    const missing = await call('cm', 'add_comment', { itemId: 'nope', body: 'hi' })
    expect(missing.status).toBe(404)
    const blank = await call('cm', 'add_comment', { itemId: item.id, body: '   ' })
    expect(blank.status).toBe(400)
    const doc = await call('cm', 'add_comment', {
      itemId: item.id,
      body: { type: 'doc', content: [{ type: 'script' }] },
    })
    expect(doc.status).toBe(400)
  })

  it('makes a retry of add_comment with the same clientMutationId safe', async () => {
    const item = await newItem()
    const args = { itemId: item.id, body: 'once', clientMutationId: randomUUID() }
    const first = commentWriteResultSchema.parse((await call('cm', 'add_comment', args)).body)
    const again = commentWriteResultSchema.parse((await call('cm', 'add_comment', args)).body)
    expect(again.comment.id).toBe(first.comment.id)
    const page = commentPageSchema.parse(
      (await call('cm', 'list_comments', { itemId: item.id })).body,
    )
    expect(page.items).toHaveLength(1)
  })

  it('edits, reacts, unreacts and deletes through the tools', async () => {
    const item = await newItem()
    const { comment } = commentWriteResultSchema.parse(
      (await call('cm', 'add_comment', { itemId: item.id, body: 'draft' })).body,
    )
    const edited = await call('cm', 'edit_comment', { commentId: comment.id, body: 'final' })
    expect(edited.status).toBe(200)
    const editedComment = commentWriteResultSchema.parse(edited.body).comment
    expect(editedComment.markdown).toBe('final')
    expect(editedComment.editedAt).toBeTypeOf('string')
    const notMine = await call('ed', 'edit_comment', { commentId: comment.id, body: 'mine' })
    expect(notMine.status).toBe(403)

    for (let i = 0; i < 2; i++) {
      const res = await call('ed', 'react', { commentId: comment.id, kind: 'agree' })
      expect(res.status).toBe(200)
      expect(commentWriteResultSchema.parse(res.body).comment.reactions).toEqual([
        { kind: 'agree', by: [ids.ed] },
      ])
    }
    const viewerReact = await call('vw', 'react', { commentId: comment.id, kind: 'seen' })
    expect(viewerReact.status).toBe(403)
    for (let i = 0; i < 2; i++) {
      const res = await call('ed', 'unreact', { commentId: comment.id, kind: 'agree' })
      expect(res.status).toBe(200)
      expect(commentWriteResultSchema.parse(res.body).comment.reactions).toEqual([])
    }

    const othersDelete = await call('ed', 'delete_comment', { commentId: comment.id })
    expect(othersDelete.status).toBe(403)
    const del = await call('cm', 'delete_comment', {
      commentId: comment.id,
      cause: { note: 'Wrong task' },
    })
    expect(del.status).toBe(204)
    expect(del.isError).toBe(false)
    const row = await db
      .selectFrom('comment')
      .select(['deleted_cause', 'deleted_by'])
      .where('workspace_id', '=', WS)
      .where('id', '=', comment.id)
      .executeTakeFirstOrThrow()
    expect(row).toMatchObject({ deleted_by: ids.cm, deleted_cause: { note: 'Wrong task' } })
    const twice = await call('cm', 'delete_comment', { commentId: comment.id })
    expect(twice.status).toBe(409)
    expect(twice.body).toMatchObject({ error: 'deleted' })
    const reactDeleted = await call('ed', 'react', { commentId: comment.id, kind: 'seen' })
    expect(reactDeleted.status).toBe(409)
  })

  it('get_activity interleaves a claim, a stage move and two comments in seq order', async () => {
    const item = await newItem()
    const claim = await call('ed', 'claim_item', {
      itemId: item.id,
      actorAttributeId: 'by',
      atAttributeId: 'at',
      cause: { note: 'Taking it' },
    })
    expect(claim.status, JSON.stringify(claim.body)).toBe(200)
    expect((await call('cm', 'add_comment', { itemId: item.id, body: 'first' })).status).toBe(201)
    const move = await call('ed', 'patch_item', {
      itemId: item.id,
      version: claim.body['version'],
      values: { stage: 'review' },
      cause: { note: 'Ready for review' },
    })
    expect(move.status, JSON.stringify(move.body)).toBe(200)
    expect((await call('cm', 'add_comment', { itemId: item.id, body: 'second' })).status).toBe(201)

    const res = await call('vw', 'get_activity', { itemId: item.id })
    expect(res.status).toBe(200)
    const page = activityPageSchema.parse(res.body)
    const summary = page.items.map((e) =>
      e.kind === 'comment'
        ? `comment:${e.comment.markdown ?? ''}`
        : `${e.op}:${e.actor}:${e.cause?.note ?? ''}`,
    )
    expect(summary).toEqual([
      'comment:second',
      `update:${ids.ed}:Ready for review`,
      'comment:first',
      `update:${ids.ed}:Taking it`,
      'create:own:',
    ])
    const seqs = page.items.map((e) => (e.kind === 'revision' ? e.seq : e.comment.seq))
    expect(seqs).toEqual([...seqs].sort((x, y) => y - x))
    expect(page.principals.map((p) => p.id).sort()).toEqual([ids.cm, ids.ed, 'own'].sort())

    const comments = activityPageSchema.parse(
      (await call('ed', 'get_activity', { itemId: item.id, include: ['comments'], limit: 1 })).body,
    )
    expect(comments.items).toHaveLength(1)
    expect(comments.nextCursor).not.toBeNull()
    const next = activityPageSchema.parse(
      (
        await call('ed', 'get_activity', {
          itemId: item.id,
          include: ['comments'],
          limit: 1,
          cursor: comments.nextCursor,
        })
      ).body,
    )
    expect(next.items.map((e) => e.kind === 'comment' && e.comment.markdown)).toEqual(['first'])
    expect(next.nextCursor).toBeNull()
  })

  it('list_mentions pages through the caller own mentions', async () => {
    const start = mentionsPageSchema.parse(
      (await call('ed', 'list_mentions', { after: 0, limit: 200 })).body,
    )
    // Page from the high-water mark, so earlier tests' mentions don't count.
    let after = start.seq
    const item = await newItem()
    for (const word of ['one', 'two', 'three']) {
      const res = await call('cm', 'add_comment', { itemId: item.id, body: `${word} <@${ids.ed}>` })
      expect(res.status).toBe(201)
    }
    // Not a mention of ed: never in ed's inbox.
    await call('cm', 'add_comment', { itemId: item.id, body: `to <@${ids.vw}>` })

    const seen: string[] = []
    const pages: boolean[] = []
    for (let i = 0; i < 5; i++) {
      const res = await call('ed', 'list_mentions', { after, limit: 2 })
      expect(res.status).toBe(200)
      const page = mentionsPageSchema.parse(res.body)
      seen.push(...page.mentions.map((m) => m.comment.markdown ?? ''))
      pages.push(page.more)
      expect(page.seq).toBeGreaterThanOrEqual(after)
      after = page.seq
      if (!page.more) break
    }
    expect(seen).toEqual([`one <@${ids.ed}>`, `two <@${ids.ed}>`, `three <@${ids.ed}>`])
    expect(pages).toEqual([true, false])
    const empty = mentionsPageSchema.parse(
      (await call('ed', 'list_mentions', { after, limit: 2 })).body,
    )
    expect(empty).toMatchObject({ mentions: [], more: false })
  })
})
