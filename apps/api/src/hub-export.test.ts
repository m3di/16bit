import {
  commentPageSchema,
  commentWriteResultSchema,
  createdAgentKeySchema,
  HUB_EXPORT_LINE_ORDER,
  hubExportLineSchema,
  MAX_TEMPLATE_FOLDERS,
  revisionPageSchema,
  type HubExportLine,
} from '@16bit/core'
import { get, type ClientRequest, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadSubject } from './access.ts'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { withScope } from './db/scope.ts'
import { createTestDatabase } from './db/test-database.ts'
import { itemOf } from './db/test-responses.ts'
import { sessionCookie } from './db/test-session.ts'
import {
  EXPORT_COMMENT_PAGE,
  EXPORT_ITEM_PAGE,
  EXPORT_ROW_PAGE,
  writeHubExport,
} from './hub-export.ts'

// Full hub export (D110, M7-05) against a real Postgres, through the API's role under row-level
// security. Contracts: packages/core/src/hub-export.ts. The 2,000-item bound is in
// hub-export-budget.test.ts (CI only).

const WS = 'w1'
let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
const headers = new Map<string, Record<string, string>>()

beforeEach(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  app = buildApp({ db: appDb })
  await people()
})

afterEach(async () => {
  await app.close()
  headers.clear()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

const as = (who: string | null, method: Method, url: string, payload?: unknown) =>
  app.inject({
    method,
    url: `/v1/workspaces/${WS}${url}`,
    ...(payload !== undefined && { payload: payload as object }),
    ...(who !== null && { headers: headers.get(who) }),
  })

async function ok(who: string, method: Method, url: string, payload?: unknown) {
  const res = await as(who, method, url, payload)
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300)
  return res
}

/**
 * w1: own (owner) creates hubs h1, h2 and h3, so is hub admin of each. ha is hub admin of h1 and
 * viewer of h3, with no grant on h2. ed edits h1, vw views it.
 */
async function people(): Promise<void> {
  await db.insertInto('workspace').values({ id: WS, name: 'Alpha' }).execute()
  const roles = { own: 'owner', ha: 'member', ed: 'member', vw: 'member' } as const
  await db
    .insertInto('principal')
    .values(
      Object.entries(roles).map(([id, workspace_role]) => ({
        workspace_id: WS,
        id,
        kind: 'user' as const,
        name: `Person ${id}`,
        workspace_role,
      })),
    )
    .execute()
  for (const who of Object.keys(roles)) {
    headers.set(who, { cookie: (await sessionCookie(db, who)).cookie })
  }
  for (const [id, idPrefix] of [
    ['h1', 'ONE'],
    ['h2', 'TWO'],
    ['h3', 'TRI'],
  ] as const) {
    await ok('own', 'POST', '/hubs', { id, name: id, color: 'blue', idPrefix })
    await ok('own', 'POST', `/hubs/${id}/attributes`, {
      id: `${id}-t`,
      name: 'T',
      type: 'text',
      config: {},
    })
    await ok('own', 'PUT', `/folders/${id}/attributes`, {
      version: 0,
      attributes: [{ attributeId: `${id}-t` }],
    })
  }
  await ok('own', 'PUT', '/hubs/h1/grants/ha', { hubRole: 'hub_admin' })
  await ok('own', 'PUT', '/hubs/h3/grants/ha', { hubRole: 'viewer' })
  await ok('own', 'PUT', '/hubs/h1/grants/ed', { hubRole: 'editor' })
  await ok('own', 'PUT', '/hubs/h1/grants/vw', { hubRole: 'viewer' })
}

/**
 * h1: a `tasks` folder, an actor attribute, a relation inside h1 and a cross-hub one; items in
 * the hub root and in `tasks`, one updated, one deleted; links to h1, h2 and h3; a live comment
 * with a mention and a reaction, and a deleted one.
 */
async function sourceHub(): Promise<void> {
  await ok('own', 'POST', '/hubs/h1/attributes', {
    id: 'who',
    name: 'Who',
    type: 'actor',
    config: {},
  })
  await ok('own', 'POST', '/hubs/h1/attributes', {
    id: 'parent',
    name: 'Parent',
    type: 'relation',
    config: { targetHubId: 'h1' },
  })
  await ok('own', 'POST', '/hubs/h1/attributes', {
    id: 'ext',
    name: 'Elsewhere',
    type: 'relation',
    config: { targetHubId: 'h2', crossHub: true },
  })
  await ok('own', 'POST', '/hubs/h1/attributes', {
    id: 'seen',
    name: 'Seen',
    type: 'relation',
    config: { targetHubId: 'h3', crossHub: true },
  })
  await ok('own', 'POST', '/hubs/h1/folders', {
    id: 'tasks',
    parentId: 'h1',
    name: 'Tasks',
    color: 'green',
  })
  await ok('own', 'PUT', '/folders/tasks/attributes', {
    version: 0,
    attributes: ['h1-t', 'who', 'parent', 'ext', 'seen'].map((attributeId) => ({ attributeId })),
  })
  await ok('own', 'PUT', '/folders/h1/attributes', {
    version: 1,
    attributes: ['h1-t', 'who'].map((attributeId) => ({ attributeId })),
  })
  await ok('own', 'POST', '/items', {
    id: 'secret',
    folderId: 'h2',
    values: { 'h2-t': 'SECRET-H2-VALUE' },
  })
  await ok('own', 'POST', '/items', { id: 'open', folderId: 'h3', values: { 'h3-t': 'open' } })

  await ok('own', 'POST', '/items', { id: 'a', folderId: 'tasks', values: { 'h1-t': 'A' } })
  await ok('own', 'POST', '/items', {
    id: 'root',
    folderId: 'h1',
    externalKey: 'key-root',
    values: { 'h1-t': 'Root', who: ['vw'] },
    cause: { note: 'made for the export test' },
  })
  await ok('own', 'POST', '/items', {
    id: 'b',
    folderId: 'tasks',
    values: { 'h1-t': 'B', parent: ['a'], ext: ['secret'], seen: ['open'] },
  })
  await ok('ed', 'PATCH', '/items/a', { version: 1, values: { 'h1-t': 'A2' } })
  await ok('own', 'POST', '/items', { id: 'gone', folderId: 'tasks', values: { 'h1-t': 'G' } })
  await ok('own', 'DELETE', '/items/gone?version=1')

  const commentId = async (body: string) =>
    commentWriteResultSchema.parse((await ok('ed', 'POST', '/items/b/comments', { body })).json())
      .comment.id
  const first = await commentId('Look <@own>')
  await ok('ed', 'PUT', `/comments/${first}/reactions/seen`)
  await ok('ed', 'DELETE', `/comments/${await commentId('Oops')}`)
}

/** The export's lines, each checked against the contract, after checking the response. */
async function exportOf(who: string, hubId = 'h1'): Promise<HubExportLine[]> {
  const res = await as(who, 'GET', `/hubs/${hubId}/export`)
  expect(res.statusCode, res.body).toBe(200)
  expect(res.headers['content-type']).toMatch(/^application\/x-ndjson/)
  expect(res.headers['content-disposition']).toMatch(
    new RegExp(`^attachment; filename="${hubId}-\\d+\\.ndjson"$`),
  )
  expect(res.body.endsWith('\n')).toBe(true)
  return res.body
    .slice(0, -1)
    .split('\n')
    .map((line) => hubExportLineSchema.parse(JSON.parse(line)))
}

const ofType = <T extends HubExportLine['type']>(lines: HubExportLine[], type: T) =>
  lines.filter((l): l is Extract<HubExportLine, { type: T }> => l.type === type)

describe('GET /hubs/:hubId/export', () => {
  it('exports the whole hub in order: template, items, links, history, comments, principals', async () => {
    await sourceHub()
    const lines = await exportOf('ha')

    // Every line in HUB_EXPORT_LINE_ORDER, from one header to one end.
    const rank = lines.map((l) => HUB_EXPORT_LINE_ORDER.indexOf(l.type))
    expect(rank).toEqual([...rank].sort((x, y) => x - y))
    expect(lines[0]?.type).toBe('header')
    expect(lines.at(-1)?.type).toBe('end')
    expect(ofType(lines, 'header')).toHaveLength(1)
    expect(ofType(lines, 'template')).toHaveLength(1)

    const [header] = ofType(lines, 'header')
    const seq = (
      await db.selectFrom('workspace').select('next_revision_seq').executeTakeFirstOrThrow()
    ).next_revision_seq
    expect(header).toMatchObject({
      format: '16bit.hub-export',
      version: 1,
      workspaceId: WS,
      hubId: 'h1',
      seq: seq - 1,
      exportedBy: 'ha',
    })

    // The template keeps the cross-hub relations a template export would refuse.
    const t = ofType(lines, 'template')[0]?.template
    expect(t?.hub.id).toBe('h1')
    expect(t?.folders.map((f) => f.id)).toEqual(['tasks'])
    expect(t?.attributes.find((a) => a.id === 'ext')?.config).toMatchObject({
      targetHubId: 'h2',
      crossHub: true,
    })
    expect((await as('ha', 'GET', '/hubs/h1/template')).statusCode).toBe(422)

    // Items: the hub's root first, then `tasks`, each by number; each as GET /items reads it.
    const items = ofType(lines, 'item').map((l) => l.item)
    expect(items.map((i) => i.id)).toEqual(['root', 'a', 'b'])
    for (const item of items) {
      expect(item).toEqual(itemOf((await ok('ha', 'GET', `/items/${item.id}`)).json()))
    }
    expect(items[0]?.externalKey).toBe('key-root')

    // Links by source, then attribute: the hidden h2 target by ID only, the readable h3 one
    // with its hub. Nothing of h2's item is in the file.
    expect(ofType(lines, 'link')).toEqual([
      { type: 'link', attributeId: 'ext', sourceId: 'b', targetId: 'secret', targetHubId: null },
      { type: 'link', attributeId: 'parent', sourceId: 'b', targetId: 'a', targetHubId: 'h1' },
      { type: 'link', attributeId: 'seen', sourceId: 'b', targetId: 'open', targetHubId: 'h3' },
    ])
    expect(lines.map((l) => JSON.stringify(l)).join('\n')).not.toContain('SECRET-H2-VALUE')

    // History by item then seq, causes included, as GET /items/:id/revisions reads it (newest
    // first there). The deleted item's history goes with it, as that route answers 404.
    const revisions = ofType(lines, 'revision')
    expect(revisions.map((r) => r.itemId)).toEqual(['root', 'a', 'a', 'b'])
    for (const id of ['root', 'a', 'b']) {
      const page = revisionPageSchema.parse(
        (await ok('ha', 'GET', `/items/${id}/revisions`)).json(),
      )
      expect(revisions.filter((r) => r.itemId === id).map((r) => r.revision)).toEqual(
        [...page.items].reverse(),
      )
    }
    expect(revisions[0]?.revision.cause).toEqual({ note: 'made for the export test' })

    // Comments by item then seq, the tombstone in place, the reaction on the live one.
    const comments = ofType(lines, 'comment').map((l) => l.comment)
    const listed = commentPageSchema.parse((await ok('ha', 'GET', '/items/b/comments')).json())
    expect(comments).toEqual(listed.items)
    expect(comments).toHaveLength(2)
    expect(comments[0]?.reactions).toEqual([{ kind: 'seen', by: ['ed'] }])
    expect(comments[1]?.deletedAt).toBeDefined()

    // Every principal named: updaters, actor values, revision actors, comment authors,
    // mentions, reactors, deleters and the exporter, by ID, once each.
    expect(ofType(lines, 'principal').map((l) => l.principal)).toEqual([
      { id: 'ed', name: 'Person ed', kind: 'user' },
      { id: 'ha', name: 'Person ha', kind: 'user' },
      { id: 'own', name: 'Person own', kind: 'user' },
      { id: 'vw', name: 'Person vw', kind: 'user' },
    ])

    expect(ofType(lines, 'end')[0]?.counts).toEqual({
      items: 3,
      links: 3,
      revisions: 4,
      comments: 2,
      principals: 4,
    })
  })

  it('exports an empty hub as header, template and end', async () => {
    const lines = await exportOf('own', 'h2')
    expect(lines.map((l) => l.type)).toEqual(['header', 'template', 'principal', 'end'])
    expect(ofType(lines, 'end')[0]?.counts).toEqual({
      items: 0,
      links: 0,
      revisions: 0,
      comments: 0,
      principals: 1,
    })
  })

  it('is for hub admins only: editors, viewers and agent keys get 403, no grant 404', async () => {
    expect((await as('ed', 'GET', '/hubs/h1/export')).json()).toMatchObject({ error: 'forbidden' })
    expect((await as('vw', 'GET', '/hubs/h1/export')).statusCode).toBe(403)
    const key = createdAgentKeySchema.parse(
      (await ok('own', 'POST', '/hubs/h1/agent-keys', { name: 'bot', hubRole: 'editor' })).json(),
    )
    const byKey = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${WS}/hubs/h1/export`,
      headers: { authorization: `Bearer ${key.secret}` },
    })
    expect(byKey.statusCode).toBe(403)
    // No grant on h2: hidden exactly like a hub that doesn't exist.
    const hidden = await as('ha', 'GET', '/hubs/h2/export')
    const missing = await as('ha', 'GET', '/hubs/nope/export')
    expect(hidden.statusCode).toBe(404)
    expect(hidden.json()).toEqual(missing.json())
    expect((await as(null, 'GET', '/hubs/h1/export')).statusCode).toBe(401)
    expect((await as('ha', 'GET', '/hubs/BAD%20ID/export')).statusCode).toBe(400)
  })

  it('refuses a hub over the template caps with 422 before sending anything', async () => {
    await db
      .insertInto('folder')
      .values(
        Array.from({ length: MAX_TEMPLATE_FOLDERS + 1 }, (_, i) => ({
          workspace_id: WS,
          id: `f${String(i)}`,
          hub_id: 'h1',
          parent_id: 'h1',
          name: `F${String(i)}`,
          color: 'blue',
          id_prefix: 'ONE',
        })),
      )
      .execute()
    const res = await as('ha', 'GET', '/hubs/h1/export')
    expect(res.statusCode).toBe(422)
    expect(res.headers['content-type']).toMatch(/^application\/json/)
    expect(res.json()).toMatchObject({ error: 'invalid_template', errors: [{ path: 'folders' }] })
  })

  it('pages every section without losing or repeating a row', async () => {
    // Past each page size: items, links (11 sources with 100 targets each), comments.
    const items = EXPORT_ITEM_PAGE + 50
    const linked = Math.ceil((EXPORT_ROW_PAGE + 1) / 100)
    const comments = EXPORT_COMMENT_PAGE + 10
    await ok('own', 'POST', '/hubs/h1/attributes', {
      id: 'rel',
      name: 'Rel',
      type: 'relation',
      config: { targetHubId: 'h1' },
    })
    await sql`
      INSERT INTO item (workspace_id, id, hub_id, folder_id, seq_id, values, updated_by)
      SELECT 'w1', 'i' || lpad(n::text, 4, '0'), 'h1', 'h1', n,
             CASE WHEN n <= ${sql.lit(linked)} THEN jsonb_build_object('rel', (
               SELECT jsonb_agg('i' || lpad(m::text, 4, '0') ORDER BY m)
               FROM generate_series(${sql.lit(linked)} + 1, ${sql.lit(linked)} + 100) m))
             ELSE '{}'::jsonb END,
             'own'
      FROM generate_series(1, ${sql.lit(items)}) n;
      INSERT INTO link (workspace_id, from_item, attribute_id, to_item)
      SELECT 'w1', 'i' || lpad(n::text, 4, '0'), 'rel', 'i' || lpad(m::text, 4, '0')
      FROM generate_series(1, ${sql.lit(linked)}) n, generate_series(${sql.lit(linked)} + 1, ${sql.lit(linked)} + 100) m;
      INSERT INTO revision (workspace_id, seq, item_id, hub_id, version, patch, actor)
      SELECT 'w1', 1000 + n, 'i' || lpad(n::text, 4, '0'), 'h1', 1,
             jsonb_build_object('op', 'create', 'folderId', 'h1', 'values', '{}'::jsonb), 'own'
      FROM generate_series(1, ${sql.lit(items)}) n;
      INSERT INTO comment (workspace_id, id, hub_id, item_id, seq, changed_seq, author, body,
                           body_text)
      SELECT 'w1', 'c' || lpad(n::text, 4, '0'), 'h1', 'i0001', 5000 + n, 5000 + n, 'ed',
             '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x"}]}]}',
             'x'
      FROM generate_series(1, ${sql.lit(comments)}) n;
      UPDATE workspace SET next_revision_seq = 10000 WHERE id = 'w1';
    `.execute(db)

    const lines = await exportOf('ha')
    const ids = ofType(lines, 'item').map((l) => l.item.id)
    expect(ids).toHaveLength(items)
    expect(ids).toEqual([...ids].sort())
    const links = ofType(lines, 'link')
    expect(links).toHaveLength(linked * 100)
    expect(new Set(links.map((l) => `${l.sourceId}>${l.targetId}`)).size).toBe(linked * 100)
    expect(links.map((l) => `${l.sourceId}>${l.targetId}`)).toEqual(
      links.map((l) => `${l.sourceId}>${l.targetId}`).sort(),
    )
    expect(ofType(lines, 'revision').map((r) => r.itemId)).toEqual(ids)
    const seqs = ofType(lines, 'comment').map((l) => l.comment.seq)
    expect(seqs).toEqual(Array.from({ length: comments }, (_, i) => 5001 + i))
    expect(ofType(lines, 'end')[0]?.counts).toMatchObject({
      items,
      links: linked * 100,
      revisions: items,
      comments,
    })
  })

  it('is one snapshot: a write made while it streams is not in the file', async () => {
    await sourceHub()
    const me = await loadSubject(db, WS, 'ha')
    if (!me) throw new Error('no subject')
    const lines: HubExportLine[] = []
    let wrote = false
    await withScope(
      appDb,
      { workspaceId: WS, principalId: 'ha' },
      (trx) =>
        writeHubExport(trx, WS, me, 'h1', {
          start: () => undefined,
          write: async (line) => {
            lines.push(line)
            // Once the first item is out, write to an item still to come, on another connection.
            if (line.type === 'item' && !wrote) {
              wrote = true
              await ok('ed', 'PATCH', '/items/b', { version: 1, values: { 'h1-t': 'B2' } })
            }
          },
        }),
      { snapshot: true },
    )
    expect(wrote).toBe(true)
    const b = ofType(lines, 'item').find((l) => l.item.id === 'b')?.item
    expect(b).toMatchObject({ version: 1, values: { 'h1-t': 'B' } })
    expect(ofType(lines, 'revision').filter((r) => r.itemId === 'b')).toHaveLength(1)
    const header = ofType(lines, 'header')[0]
    const after = ofType(await exportOf('ha'), 'header')[0]
    expect(after?.seq).toBe((header?.seq ?? 0) + 1)
  })
})

/**
 * Connections of the API's role to this test database that are not idle: one still in its
 * export transaction shows as `active` or `idle in transaction`. Read as the owner (a superuser
 * in the test Postgres, so it sees every session's state).
 */
async function busyAppConnections(): Promise<number> {
  const { rows } = await sql<{ n: number }>`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND usename <> current_user AND state <> 'idle'
  `.execute(db)
  return rows[0]?.n ?? 0
}

/** Polls `busyAppConnections` until it is 0, for up to `ms`; answers the last count. */
async function settled(ms = 5000): Promise<number> {
  const until = Date.now() + ms
  for (;;) {
    const busy = await busyAppConnections()
    if (busy === 0 || Date.now() > until) return busy
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** h1 with 3,000 items of 8 KB each: about 24 MB of export, far past any socket buffer. */
async function bigHub(): Promise<void> {
  await sql`
    INSERT INTO item (workspace_id, id, hub_id, folder_id, seq_id, values, updated_by)
    SELECT 'w1', 'big' || n, 'h1', 'h1', n, jsonb_build_object('h1-t', repeat('x', 8000)), 'own'
    FROM generate_series(1, 3000) n
  `.execute(db)
}

/**
 * Starts the app on a real port and GETs h1's export as ha. Answers once the first chunk has
 * arrived, with the response paused: nothing more is read until the test says so.
 */
async function firstChunk(
  server: FastifyInstance,
): Promise<{ req: ClientRequest; status: number }> {
  await server.listen({ port: 0, host: '127.0.0.1' })
  const { port } = server.server.address() as AddressInfo
  return new Promise((resolve, reject) => {
    const req = get(
      {
        host: '127.0.0.1',
        port,
        path: `/v1/workspaces/${WS}/hubs/h1/export`,
        headers: headers.get('ha'),
      },
      (res: IncomingMessage) => {
        // The connection ends under it, one way or the other.
        res.on('error', () => undefined)
        res.once('data', () => {
          res.pause()
          resolve({ req, status: res.statusCode ?? 0 })
        })
      },
    )
    req.on('error', (error: NodeJS.ErrnoException) => {
      // Our own destroy, after the first chunk.
      if (error.code !== 'ECONNRESET') reject(error)
    })
  })
}

describe('a hub export that breaks off', () => {
  it('rejects when its output fails, writes no end line, and releases the transaction', async () => {
    await sourceHub()
    const me = await loadSubject(db, WS, 'ha')
    if (!me) throw new Error('no subject')
    const lines: HubExportLine[] = []
    const run = withScope(
      appDb,
      { workspaceId: WS, principalId: 'ha' },
      (trx) =>
        writeHubExport(trx, WS, me, 'h1', {
          start: () => undefined,
          write: (line) => {
            if (line.type === 'item') return Promise.reject(new Error('output failed'))
            lines.push(line)
            return Promise.resolve()
          },
        }),
      { snapshot: true },
    )
    await expect(run).rejects.toThrow('output failed')
    expect(lines.map((l) => l.type)).toEqual(['header', 'template'])
    expect(await busyAppConnections()).toBe(0)
    // The pool still answers, and the export after it is whole.
    expect(ofType(await exportOf('ha'), 'end')).toHaveLength(1)
  })

  it('leaves its transaction when the client disconnects after the first chunk', async () => {
    await bigHub()
    const server = buildApp({ db: appDb })
    try {
      const { req, status } = await firstChunk(server)
      expect(status).toBe(200)
      // Mid-export: the snapshot is still open.
      expect(await busyAppConnections()).toBe(1)
      req.destroy()
      expect(await settled()).toBe(0)
    } finally {
      await server.close()
    }
  })

  it('leaves its transaction when the client stops reading', async () => {
    await bigHub()
    const server = buildApp({ db: appDb, exportStallMs: 1000 })
    let held: ClientRequest | undefined
    try {
      const { req, status } = await firstChunk(server)
      held = req
      expect(status).toBe(200)
      expect(await busyAppConnections()).toBe(1)
      // Connected, never reading again and never closing: only the stall timeout can end it.
      expect(await settled()).toBe(0)
    } finally {
      held?.destroy()
      await server.close()
    }
  })
})
