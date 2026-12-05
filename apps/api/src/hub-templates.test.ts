import {
  createdAgentKeySchema,
  hubDescriptionSchema,
  hubListEntrySchema,
  hubTemplateSchema,
  hubTemplateBytes,
  MAX_HUB_TEMPLATE_BYTES,
  MAX_TEMPLATE_FOLDERS,
  MAX_VIEW_BYTES,
  parseViewTree,
  viewSchema,
  viewTreeBytes,
  type BlockInput,
  type HubTemplate,
  type ViewTreeInput,
} from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely, type KyselyPlugin } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createSession, DEFAULT_SESSION_POLICY, SESSION_COOKIE } from './auth/session.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'
import { DEV_OWNER } from './dev-accounts.ts'
import { IMPORT_BODY_LIMIT, viewBytesAtLeast } from './hub-templates.ts'
import { applyProjectSeed, PARCEL_HUB, seedProjectWorkspace } from './project-seed.ts'

// Hub template export and import (D71, #211) against a real Postgres, through the API's role
// under row-level security. Contracts: packages/core/src/hub-template.ts.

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

/** 2xx or a failed expectation naming the body. */
async function ok(who: string, method: Method, url: string, payload?: unknown) {
  const res = await as(who, method, url, payload)
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300)
  return res
}

/**
 * w1 with people: own owner, adm admin, mem member, vw viewer (workspace roles). `own` creates
 * hub h1 (hub admin) and grants mem editor and vw viewer on it. adm holds no grant on h1.
 */
async function people(): Promise<void> {
  await db.insertInto('workspace').values({ id: WS, name: 'Alpha' }).execute()
  const roles = { own: 'owner', adm: 'admin', mem: 'member', vw: 'viewer' } as const
  await db
    .insertInto('principal')
    .values(
      Object.entries(roles).map(([id, workspace_role]) => ({
        workspace_id: WS,
        id,
        kind: 'user' as const,
        name: id,
        workspace_role,
      })),
    )
    .execute()
  for (const who of Object.keys(roles)) {
    headers.set(who, { cookie: (await sessionCookie(db, who)).cookie })
  }
}

const options = (...ids: string[]) => ({ options: ids.map((id) => ({ id, label: id })) })

/** Source hub h1, built through the API: nested and views-only folders, views on two folders. */
async function sourceHub(): Promise<void> {
  await ok('own', 'POST', '/hubs', { id: 'h1', name: 'Source', color: 'blue', idPrefix: 'SRC' })
  await ok('own', 'PUT', '/hubs/h1/grants/mem', { hubRole: 'editor' })
  await ok('own', 'PUT', '/hubs/h1/grants/vw', { hubRole: 'viewer' })
  const attributes = [
    { id: 'title', name: 'Title', type: 'text' },
    { id: 'stage', name: 'Stage', type: 'select', indexed: true, config: options('todo', 'done') },
    { id: 'points', name: 'Points', type: 'number', indexed: true },
    { id: 'start', name: 'Start', type: 'date', indexed: true },
    { id: 'end', name: 'End', type: 'date', indexed: true },
    {
      id: 'parent',
      name: 'Parent',
      type: 'relation',
      indexed: true,
      config: { targetHubId: 'h1', multiple: false },
    },
    { id: 'owner', name: 'Owner', type: 'actor', indexed: true },
    { id: 'num', name: 'Number', type: 'auto_id', indexed: true },
    { id: 'details', name: 'Details', type: 'rich_text' },
  ]
  for (const a of attributes) await ok('own', 'POST', '/hubs/h1/attributes', { config: {}, ...a })
  await ok('own', 'POST', '/hubs/h1/folders', {
    id: 'tasks',
    parentId: 'h1',
    name: 'Tasks',
    color: 'green',
  })
  await ok('own', 'POST', '/hubs/h1/folders', {
    id: 'archive',
    parentId: 'tasks',
    name: 'Archive',
    color: 'grey',
  })
  await ok('own', 'POST', '/hubs/h1/folders', {
    id: 'home',
    parentId: 'h1',
    name: 'Home',
    color: 'violet',
    viewsOnly: true,
  })
  const all = attributes.map((a) => ({ attributeId: a.id, required: a.id === 'title' }))
  await ok('own', 'PUT', '/folders/tasks/attributes', { version: 0, attributes: all })
  await ok('own', 'PUT', '/folders/archive/attributes', {
    version: 0,
    attributes: [{ attributeId: 'title' }],
  })
  await ok('own', 'PUT', '/folders/h1/attributes', {
    version: 0,
    attributes: [{ attributeId: 'title' }, { attributeId: 'stage' }],
  })
  await ok('own', 'PATCH', '/hubs/h1', {
    version: 1,
    titleAttributeId: 'title',
    descriptionAttributeId: 'details',
    opensOnFolderId: 'home',
  })
  await ok('own', 'PUT', '/folders/tasks/view', { version: 0, tree: tasksTree })
  await ok('own', 'PUT', '/folders/home/view', { version: 0, tree: homeTree })
}

const tasksTree: ViewTreeInput = {
  schemaVersion: 1,
  root: {
    id: 'page',
    type: 'page',
    config: {},
    children: [
      { id: 'intro', type: 'text', config: { text: 'Every task' } },
      {
        id: 'table',
        type: 'table',
        config: {
          binding: {
            folderId: 'tasks',
            where: { attribute: 'stage', op: 'in', value: ['todo'] },
            sort: [{ attribute: 'points', direction: 'desc' }],
            limit: 20,
          },
        },
      },
    ],
  },
}

const homeTree: ViewTreeInput = {
  schemaVersion: 1,
  root: {
    id: 'page',
    type: 'page',
    config: { title: 'Home' },
    children: [
      { id: 'h', type: 'heading', config: { text: 'Mine', level: 1 } },
      {
        id: 'mine',
        type: 'fields',
        config: {
          binding: {
            by: 'rule',
            folderId: 'tasks',
            where: { attribute: 'owner', op: 'in', value: [{ $me: true }] },
            sort: [{ attribute: 'start', direction: 'asc' }],
          },
          fields: ['title', 'start', 'end'],
        },
      },
      {
        id: 'cols',
        type: 'columns',
        config: {},
        children: [
          {
            id: 'days',
            type: 'number',
            config: {
              kind: 'days',
              binding: {
                by: 'rule',
                folderId: 'tasks',
                where: { attribute: 'stage', op: 'eq', value: 'todo' },
              },
              start: 'start',
              end: 'end',
            },
          },
          {
            id: 'done',
            type: 'number',
            config: {
              kind: 'aggregate',
              binding: { folderId: 'tasks' },
              value: {
                fn: 'sum',
                attribute: 'points',
                where: { attribute: 'stage', op: 'eq', value: 'done' },
              },
              total: { fn: 'sum', attribute: 'points' },
            },
          },
        ],
      },
      {
        id: 'children',
        type: 'list',
        config: {
          binding: {
            folderId: 'tasks',
            where: { attribute: 'parent', op: 'in', value: [{ $block: 'mine' }] },
          },
          fields: [{ attribute: 'stage', emptyText: 'No stage' }],
          groupBy: { attribute: 'stage', measures: [{ fn: 'sum', attribute: 'points' }] },
        },
      },
      {
        id: 'board',
        type: 'board',
        config: {
          binding: { folderId: 'tasks' },
          column: { attribute: 'stage', options: [{ option: 'todo' }, { option: 'done' }] },
          fields: [{ attribute: 'points' }],
        },
      },
      {
        id: 'bars',
        type: 'chart',
        config: {
          kind: 'bars',
          binding: { folderId: 'tasks' },
          groupBy: { attribute: 'stage' },
          measures: [{ fn: 'count', where: { attribute: 'points', op: 'gt', value: 1 } }],
        },
      },
      {
        id: 'burn',
        type: 'chart',
        config: {
          kind: 'burndown',
          binding: { folderId: 'tasks' },
          range: { block: 'mine', start: 'start', end: 'end' },
          doneOn: 'end',
          points: 'points',
        },
      },
    ],
  },
}

/** `tree` as it is stored and exported: parsed, defaults filled in. */
function stored(tree: ViewTreeInput) {
  const parsed = parseViewTree(tree)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
  return parsed.tree
}

/** Compact JSON bytes, as export sends a tree. */
const compactBytes = (tree: ViewTreeInput) => Buffer.byteLength(JSON.stringify(stored(tree)))
/** Bytes as Postgres prints `jsonb`, which `MAX_VIEW_BYTES` counts. */
const jsonbBytes = (tree: ViewTreeInput) => viewTreeBytes(stored(tree))

/**
 * A page of `children`, then `pads` text blocks whose text makes `bytes` of the stored tree
 * exactly `target`. Many small blocks, so Postgres's separators add a lot to the size.
 */
function sizedTree(
  children: BlockInput[],
  pads: number,
  target: number,
  bytes: (tree: ViewTreeInput) => number,
): ViewTreeInput {
  const tree = (chars: number): ViewTreeInput => ({
    schemaVersion: 1,
    root: {
      id: 'page',
      type: 'page',
      config: {},
      children: [
        ...children,
        ...Array.from({ length: pads }, (_, i) => ({
          id: `pad${String(i)}`,
          type: 'text' as const,
          config: { text: 'x'.repeat(Math.floor(chars / pads) + (i < chars % pads ? 1 : 0)) },
        })),
      ],
    },
  })
  // One character per block is the least a text block holds; bytes grow one per character.
  const chars = target - (bytes(tree(pads)) - pads)
  expect(chars).toBeGreaterThanOrEqual(pads)
  const result = tree(chars)
  expect(bytes(result)).toBe(target)
  return result
}

/** Folders v0 to v`n - 1` under h1, each with a view of `bytes` compact JSON bytes. */
async function bigViews(n: number, bytes: number): Promise<void> {
  const tree = sizedTree([], 190, bytes, compactBytes)
  expect(jsonbBytes(tree)).toBeLessThanOrEqual(MAX_VIEW_BYTES)
  for (let i = 0; i < n; i++) {
    const id = `v${String(i)}`
    await ok('own', 'POST', '/hubs/h1/folders', { id, parentId: 'h1', name: id, color: 'blue' })
    await ok('own', 'PUT', `/folders/${id}/view`, { version: 0, tree })
  }
}

const exportOf = async (who: string, hubId: string): Promise<HubTemplate> => {
  const res = await ok(who, 'GET', `/hubs/${hubId}/template`)
  return hubTemplateSchema.parse(res.json())
}

/**
 * `template` with every hub, folder and attribute ID renamed as `ids` says, matching whole JSON
 * string values (not keys). The test data keeps those IDs apart from option and block IDs.
 */
function renamed(template: HubTemplate, ids: ReadonlyMap<string, string>): HubTemplate {
  const text = JSON.stringify(template).replace(/"([A-Za-z0-9_-]+)"(?!:)/g, (whole, id: string) => {
    const to = ids.get(id)
    return to === undefined ? whole : `"${to}"`
  })
  return JSON.parse(text) as HubTemplate
}

/** The IDs of `a` mapped to those of `b`, pairing folders and attributes by position. */
function idPairs(a: HubTemplate, b: HubTemplate): Map<string, string> {
  expect(b.folders.map((f) => f.name)).toEqual(a.folders.map((f) => f.name))
  expect(b.attributes.map((x) => x.name)).toEqual(a.attributes.map((x) => x.name))
  return new Map([
    [a.hub.id, b.hub.id],
    ...a.folders.map((f, i) => [f.id, b.folders[i]?.id ?? ''] as const),
    ...a.attributes.map((x, i) => [x.id, b.attributes[i]?.id ?? ''] as const),
  ])
}

/** Imported, then exported again: the same template under new IDs (and the new prefix). */
async function roundTrip(who: string, source: HubTemplate, idPrefix: string) {
  const res = await as(who, 'POST', '/hubs/import', { template: source, idPrefix })
  expect(res.statusCode, res.body).toBe(201)
  const hub = hubListEntrySchema.parse(res.json())
  if (hub.access !== 'granted') throw new Error('expected a granted hub')
  expect(hub).toMatchObject({ hubRole: 'hub_admin', idPrefix, name: source.hub.name })

  const copy = await exportOf(who, hub.id)
  const ids = idPairs(source, copy)
  const old = new Set(ids.keys())
  for (const id of ids.values()) expect(old.has(id)).toBe(false)
  expect(new Set(ids.values()).size).toBe(ids.size)
  expect(copy).toEqual({ ...renamed(source, ids), hub: { ...renamed(source, ids).hub, idPrefix } })
  // Compact JSON, exactly the bytes checkHubTemplate measures.
  const text = (await ok(who, 'GET', `/hubs/${hub.id}/template`)).body
  expect(text).toBe(JSON.stringify(JSON.parse(text)))
  expect(Buffer.byteLength(text)).toBe(hubTemplateBytes(JSON.parse(text)))
  return { hub, copy, ids }
}

describe('export', () => {
  beforeEach(async () => {
    await people()
    await sourceHub()
  })

  it('exports folders parents first, attributes, folder attributes, title, opens-on and views', async () => {
    const res = await ok('own', 'GET', '/hubs/h1/template')
    expect(res.headers['content-type']).toMatch(/^application\/json/)
    const t = hubTemplateSchema.parse(res.json())
    expect(t).toMatchObject({
      format: '16bit.hub-template',
      version: 1,
      hub: {
        id: 'h1',
        name: 'Source',
        color: 'blue',
        idPrefix: 'SRC',
        titleAttributeId: 'title',
        descriptionAttributeId: 'details',
        opensOnFolderId: 'home',
        attributes: [
          { attributeId: 'title', required: false },
          { attributeId: 'stage', required: false },
        ],
      },
    })
    // Breadth first: the hub's children by name, then theirs.
    expect(t.folders.map((f) => [f.id, f.parentId])).toEqual([
      ['home', 'h1'],
      ['tasks', 'h1'],
      ['archive', 'tasks'],
    ])
    expect(t.folders[0]).toMatchObject({ viewsOnly: true, attributes: [] })
    expect(t.folders[1]).not.toHaveProperty('viewsOnly')
    expect(t.folders[1]?.attributes[0]).toEqual({ attributeId: 'title', required: true })
    expect(t.attributes.find((a) => a.id === 'parent')).toEqual({
      id: 'parent',
      name: 'Parent',
      type: 'relation',
      indexed: true,
      config: { targetHubId: 'h1', crossHub: false, multiple: false },
    })
    expect(t.views.map((v) => v.folderId)).toEqual(['home', 'tasks'])
    const stored = viewSchema.parse((await ok('own', 'GET', '/folders/home/view')).json())
    expect(t.views[0]?.tree).toEqual(stored.tree)
    // Items are never part of a template.
    expect(JSON.stringify(t)).not.toMatch(/"items"/)
  })

  it('answers hub.read: viewers and a viewer key read it; no grant is 404, signed out 401', async () => {
    await exportOf('vw', 'h1')
    await exportOf('mem', 'h1')
    const key = createdAgentKeySchema.parse(
      (await ok('own', 'POST', '/hubs/h1/agent-keys', { name: 'bot', hubRole: 'viewer' })).json(),
    )
    const byKey = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${WS}/hubs/h1/template`,
      headers: { authorization: `Bearer ${key.secret}` },
    })
    expect(byKey.statusCode).toBe(200)
    // Owners and admins see nothing inside a hub without a grant (D45).
    expect((await as('adm', 'GET', '/hubs/h1/template')).statusCode).toBe(404)
    await ok('own', 'DELETE', '/hubs/h1/grants/vw')
    const hidden = await as('vw', 'GET', '/hubs/h1/template')
    const missing = await as('own', 'GET', '/hubs/nope/template')
    expect(hidden.statusCode).toBe(404)
    expect(missing.statusCode).toBe(404)
    expect(hidden.json()).toEqual(missing.json())
    expect((await as(null, 'GET', '/hubs/h1/template')).statusCode).toBe(401)
  })

  it('refuses with 422 a hub a template cannot represent, naming the problem', async () => {
    // A view naming an item by ID (it points at nothing in a new hub).
    const item = await ok('own', 'POST', '/items', {
      folderId: 'tasks',
      values: { title: 'One' },
    })
    const itemId = item.json<{ id: string }>().id
    await ok('own', 'PUT', '/folders/archive/view', {
      version: 0,
      tree: {
        schemaVersion: 1,
        root: {
          id: 'page',
          type: 'page',
          config: {},
          children: [
            {
              id: 'one',
              type: 'fields',
              config: { binding: { by: 'item', folderId: 'tasks', itemId }, fields: ['title'] },
            },
          ],
        },
      },
    })
    const res = await as('own', 'GET', '/hubs/h1/template')
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({
      error: 'invalid_template',
      // Views follow the folders: home, tasks, then archive.
      errors: [{ path: 'views.2.tree.root.children.0.config.binding' }],
    })
  })

  it('refuses a hub with a relation into another hub', async () => {
    await ok('own', 'POST', '/hubs', { id: 'h2', name: 'Other', color: 'red', idPrefix: 'OTH' })
    await ok('own', 'POST', '/hubs/h1/attributes', {
      id: 'elsewhere',
      name: 'Elsewhere',
      type: 'relation',
      config: { targetHubId: 'h2', crossHub: true },
    })
    const res = await as('own', 'GET', '/hubs/h1/template')
    expect(res.statusCode).toBe(422)
    const { errors } = res.json<{ errors: { path: string; message: string }[] }>()
    expect(errors).toHaveLength(1)
    expect(errors[0]?.path).toMatch(/^attributes\.\d+\.config$/)
    expect(errors[0]?.message).toMatch(/own hub/)
  })

  it(`refuses a hub over ${String(MAX_TEMPLATE_FOLDERS)} folders`, async () => {
    await db
      .insertInto('folder')
      .values(
        Array.from({ length: MAX_TEMPLATE_FOLDERS }, (_, i) => ({
          workspace_id: WS,
          id: `bulk${String(i)}`,
          hub_id: 'h1',
          parent_id: 'h1',
          name: `Bulk ${String(i)}`,
          color: 'blue',
          id_prefix: 'SRC',
        })),
      )
      .execute()
    const res = await as('own', 'GET', '/hubs/h1/template')
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ errors: [{ path: 'folders' }] })
  })

  it('refuses a hub whose views are over 1 MiB before reading them into the API', async () => {
    // Nine views of 120 KiB: over 1 MiB together, though each is within its own cap.
    await bigViews(9, 120 * 1024)
    let read = 0
    const spy: KyselyPlugin = {
      transformQuery: (args) => args.node,
      transformResult: (args) => {
        read += Buffer.byteLength(JSON.stringify(args.result.rows))
        return Promise.resolve(args.result)
      },
    }
    const spied = buildApp({ db: appDb.withPlugin(spy) })
    try {
      const res = await spied.inject({
        method: 'GET',
        url: `/v1/workspaces/${WS}/hubs/h1/template`,
        headers: headers.get('vw'),
      })
      expect(res.statusCode).toBe(422)
      const body = res.json<{ error: string; errors: unknown[] }>()
      expect(body.error).toBe('invalid_template')
      expect(body.errors).toEqual([{ path: '', message: 'A template is at most 1 MiB' }])
    } finally {
      await spied.close()
    }
    // The session, the hub, its folders and attributes, and one sum: no view tree.
    expect(read).toBeLessThan(64 * 1024)
  })

  it('exports a hub just under 1 MiB, though Postgres prints its views over 1 MiB', async () => {
    await bigViews(8, 120 * 1024)
    const sized = (target: number) => sizedTree([], 190, target, compactBytes)
    await ok('own', 'POST', '/hubs/h1/folders', {
      id: 'last',
      parentId: 'h1',
      name: 'last',
      color: 'blue',
    })
    // Measured once, then sized so the whole template is 16 bytes under the cap.
    const first = 40 * 1024
    const put = await ok('own', 'PUT', '/folders/last/view', { version: 0, tree: sized(first) })
    const measured = Buffer.byteLength((await ok('own', 'GET', '/hubs/h1/template')).body)
    const tree = sized(first + MAX_HUB_TEMPLATE_BYTES - 16 - measured)
    const { version } = viewSchema.parse(put.json())
    await ok('own', 'PUT', '/folders/last/view', { version, tree })

    const res = await ok('vw', 'GET', '/hubs/h1/template')
    expect(Buffer.byteLength(res.body)).toBe(MAX_HUB_TEMPLATE_BYTES - 16)
    const { views } = hubTemplateSchema.parse(res.json())
    // A sum of the trees as Postgres prints them would have refused this hub.
    const printed = views.reduce((sum, v) => sum + viewTreeBytes(v.tree), 0)
    expect(printed).toBeGreaterThan(MAX_HUB_TEMPLATE_BYTES)
    const sent = views.reduce((sum, v) => sum + Buffer.byteLength(JSON.stringify(v.tree)), 0)
    // Exact here but for numbers, each counted as 1 byte: no string holds `": ` or `, `.
    const excess = views.reduce((sum, v) => sum + numberExcess(v.tree), 0)
    expect(await viewBytesAtLeast(db, WS, 'h1')).toBe(sent - excess)
  })

  it('exports a hub whose views hold numbers Postgres prints long, over 1 MiB as printed', async () => {
    // 1e300 is 6 bytes in JavaScript (1e+300) and 301 digits as Postgres prints it. 17 tables
    // of 20 conditions keep each view under the 128 KiB `view_tree_size` CHECK, which counts
    // the long form.
    const tree: ViewTreeInput = {
      schemaVersion: 1,
      root: {
        id: 'page',
        type: 'page',
        config: {},
        children: Array.from({ length: 17 }, (_, i) => ({
          id: `big${String(i)}`,
          type: 'table' as const,
          config: {
            binding: {
              folderId: 'tasks',
              where: {
                or: Array.from({ length: 20 }, () => ({
                  attribute: 'points',
                  op: 'eq' as const,
                  value: 1e300,
                })),
              },
            },
          },
        })),
      },
    }
    for (let i = 0; i < 10; i++) {
      const id = `n${String(i)}`
      await ok('own', 'POST', '/hubs/h1/folders', { id, parentId: 'h1', name: id, color: 'blue' })
      await ok('own', 'PUT', `/folders/${id}/view`, { version: 0, tree })
    }
    const { printed } = await db
      .selectFrom('view')
      .select(sql<string>`sum(octet_length(tree::text))`.as('printed'))
      .where('workspace_id', '=', WS)
      .where('hub_id', '=', 'h1')
      .executeTakeFirstOrThrow()
    expect(Number(printed)).toBeGreaterThan(MAX_HUB_TEMPLATE_BYTES)

    const res = await ok('vw', 'GET', '/hubs/h1/template')
    expect(Buffer.byteLength(res.body)).toBeLessThan(MAX_HUB_TEMPLATE_BYTES / 4)
    const { views } = hubTemplateSchema.parse(res.json())
    const big = views.filter((v) => v.folderId.startsWith('n'))
    expect(big).toHaveLength(10)
    expect(JSON.stringify(big[0]?.tree)).toContain('1e+300')
    const sent = views.reduce((sum, v) => sum + Buffer.byteLength(JSON.stringify(v.tree)), 0)
    expect(await viewBytesAtLeast(db, WS, 'h1')).toBeLessThanOrEqual(sent)
  })
})

/** Bytes JavaScript writes for the numbers in `value`, beyond 1 byte each. */
function numberExcess(value: unknown): number {
  if (typeof value === 'number') return JSON.stringify(value).length - 1
  if (value === null || typeof value !== 'object') return 0
  return Object.values(value).reduce((sum: number, v) => sum + numberExcess(v), 0)
}

describe('import', () => {
  beforeEach(async () => {
    await people()
    await sourceHub()
  })

  it('round-trips: a new hub with new hub, folder and attribute IDs, option and block IDs kept', async () => {
    const source = await exportOf('own', 'h1')
    const { hub, copy, ids } = await roundTrip('own', source, 'CPY')
    const newId = (id: string) => ids.get(id) ?? ''
    // References rewritten: relation target, title, opens-on, bindings, filters, fields.
    expect(copy.attributes.find((a) => a.name === 'Parent')?.config).toMatchObject({
      targetHubId: hub.id,
    })
    expect(copy.hub).toMatchObject({
      titleAttributeId: newId('title'),
      descriptionAttributeId: newId('details'),
      opensOnFolderId: newId('home'),
    })
    const home = viewSchema.parse((await ok('own', 'GET', `/folders/${newId('home')}/view`)).json())
    expect(home).toMatchObject({ stored: true, hubId: hub.id, updatedBy: 'own' })
    expect(JSON.stringify(home.tree)).toContain('"$block":"mine"')
    expect(JSON.stringify(home.tree)).toContain('"option":"todo"')
    // The new hub is a normal hub: described, with its creator as hub admin and nothing else.
    const described = hubDescriptionSchema.parse((await ok('own', 'GET', `/hubs/${hub.id}`)).json())
    expect(described).toMatchObject({ hubRole: 'hub_admin', hub: { version: 0, itemCount: 0 } })
    expect(described.folders).toHaveLength(3)
    const grants = await db
      .selectFrom('hub_grant')
      .select(['principal_id', 'hub_role'])
      .where('hub_id', '=', hub.id)
      .execute()
    expect(grants).toEqual([{ principal_id: 'own', hub_role: 'hub_admin' }])
    // And it holds items like any other.
    const item = await as('own', 'POST', '/items', {
      folderId: newId('tasks'),
      values: { [newId('title')]: 'First', [newId('stage')]: 'todo' },
    })
    expect(item.statusCode, item.body).toBe(201)
    const data = await as(
      'own',
      'GET',
      `/folders/${newId('home')}/view/data?version=${String(home.version)}`,
    )
    expect(data.statusCode, data.body).toBe(200)
  })

  it('takes name and color from the body, and admins import too', async () => {
    const source = await exportOf('own', 'h1')
    const res = await as('adm', 'POST', '/hubs/import', {
      template: source,
      name: 'Copy',
      color: 'teal',
      idPrefix: 'ADM',
    })
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json()).toMatchObject({
      access: 'granted',
      hubRole: 'hub_admin',
      name: 'Copy',
      color: 'teal',
      idPrefix: 'ADM',
    })
    const log = await db
      .selectFrom('access_log')
      .select(['actor', 'action'])
      .where('actor', '=', 'adm')
      .execute()
    expect(log).toEqual([{ actor: 'adm', action: 'grant.set' }])
  })

  it('round-trips the Parcel Tracker project hub, every block type it uses included', async () => {
    await seedProjectWorkspace(db, PARCEL_HUB)
    await applyProjectSeed(db, { tasks: [], today: new Date('2026-11-16T12:00:00Z') })
    const row = await db
      .selectFrom('principal')
      .select('account_id')
      .where('workspace_id', '=', PARCEL_HUB.workspaceId)
      .where('id', '=', DEV_OWNER.id)
      .executeTakeFirstOrThrow()
    const token = await createSession(db, row.account_id ?? '', DEFAULT_SESSION_POLICY)
    const cookie = { cookie: `${SESSION_COOKIE}=${token}` }
    const url = (path: string) => `/v1/workspaces/${PARCEL_HUB.workspaceId}${path}`
    const exported = await app.inject({
      method: 'GET',
      url: url(`/hubs/${PARCEL_HUB.hubId}/template`),
      headers: cookie,
    })
    expect(exported.statusCode, exported.body).toBe(200)
    const source = hubTemplateSchema.parse(exported.json())
    expect(source.views.length).toBeGreaterThanOrEqual(2)
    const imported = await app.inject({
      method: 'POST',
      url: url('/hubs/import'),
      headers: cookie,
      payload: { template: source, idPrefix: 'PT2' },
    })
    expect(imported.statusCode, imported.body).toBe(201)
    const hubId = imported.json<{ id: string }>().id
    const again = await app.inject({
      method: 'GET',
      url: url(`/hubs/${hubId}/template`),
      headers: cookie,
    })
    const copy = hubTemplateSchema.parse(again.json())
    const ids = idPairs(source, copy)
    expect(copy).toEqual({
      ...renamed(source, ids),
      hub: { ...renamed(source, ids).hub, idPrefix: 'PT2' },
    })
  }, 60_000)

  it('refuses an unknown format or version with 422, writing nothing', async () => {
    const source = await exportOf('own', 'h1')
    const v2 = await as('own', 'POST', '/hubs/import', {
      template: { ...source, version: 2 },
      idPrefix: 'NEW',
    })
    expect(v2.statusCode).toBe(422)
    expect(v2.json()).toMatchObject({
      error: 'invalid_template',
      errors: [{ path: 'version', message: 'Only version 1 templates can be read' }],
    })
    const format = await as('own', 'POST', '/hubs/import', {
      template: { ...source, format: 'other' },
      idPrefix: 'NEW',
    })
    expect(format.statusCode).toBe(422)
    expect(format.json()).toMatchObject({ errors: [{ path: 'format' }] })
    // No template at all is a malformed body.
    const missing = await as('own', 'POST', '/hubs/import', { idPrefix: 'NEW' })
    expect(missing.statusCode).toBe(400)
    expect(await hubCount()).toBe(1)
  })

  it('refuses a template whose relation targets a hub outside it', async () => {
    const source = await exportOf('own', 'h1')
    await ok('own', 'POST', '/hubs', { id: 'h2', name: 'Other', color: 'red', idPrefix: 'OTH' })
    const attributes = source.attributes.map((a) =>
      a.type === 'relation'
        ? { ...a, config: { ...a.config, targetHubId: 'h2', crossHub: true } }
        : a,
    )
    const res = await as('own', 'POST', '/hubs/import', {
      template: { ...source, attributes },
      idPrefix: 'NEW',
    })
    expect(res.statusCode).toBe(422)
    const { errors } = res.json<{ errors: { path: string }[] }>()
    expect(errors.map((e) => e.path)).toEqual([
      `attributes.${String(attributes.findIndex((a) => a.type === 'relation'))}.config`,
    ])
    expect(await hubCount()).toBe(2)
  })

  it('refuses a template naming folders and attributes it does not hold', async () => {
    const source = await exportOf('own', 'h1')
    const res = await as('own', 'POST', '/hubs/import', {
      template: {
        ...source,
        folders: [{ ...source.folders[0], parentId: 'nowhere' }, ...source.folders.slice(1)],
        hub: { ...source.hub, titleAttributeId: 'stage' },
      },
      idPrefix: 'NEW',
    })
    expect(res.statusCode).toBe(422)
    const paths = res.json<{ errors: { path: string }[] }>().errors.map((e) => e.path)
    expect(paths).toContain('folders.0.parentId')
    expect(paths).toContain('hub.titleAttributeId')
  })

  it('answers 409 prefix_taken for a prefix in use and writes nothing', async () => {
    const source = await exportOf('own', 'h1')
    const res = await as('own', 'POST', '/hubs/import', { template: source })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'prefix_taken' })
    expect(await hubCount()).toBe(1)
    const attributes = await db.selectFrom('attribute').select('id').execute()
    expect(attributes).toHaveLength(9)
  })

  it('is for owners and admins only: members, viewers and agent keys get 403', async () => {
    const source = await exportOf('own', 'h1')
    const body = { template: source, idPrefix: 'NEW' }
    // mem holds an editor grant on h1, but members create no hubs (docs/ROLES.md).
    expect((await as('mem', 'POST', '/hubs/import', body)).statusCode).toBe(403)
    expect((await as('vw', 'POST', '/hubs/import', body)).statusCode).toBe(403)
    const key = createdAgentKeySchema.parse(
      (await ok('own', 'POST', '/hubs/h1/agent-keys', { name: 'bot', hubRole: 'editor' })).json(),
    )
    const byKey = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/hubs/import`,
      headers: { authorization: `Bearer ${key.secret}` },
      payload: body,
    })
    expect(byKey.statusCode).toBe(403)
    // Refused before the template is read: a broken one is 403 too, not 422.
    const broken = await as('mem', 'POST', '/hubs/import', { template: { version: 9 } })
    expect(broken.statusCode).toBe(403)
    expect((await as(null, 'POST', '/hubs/import', body)).statusCode).toBe(401)
    expect(await hubCount()).toBe(1)
  })

  it('takes a body of 1 MiB plus 4 KiB: a template over 1 MiB is 422, a bigger body 413', async () => {
    // Over the template's limit but inside the route's: checkHubTemplate answers.
    const pad = 'x'.repeat(MAX_HUB_TEMPLATE_BYTES)
    const big = await as('own', 'POST', '/hubs/import', { template: { pad } })
    expect(big.statusCode).toBe(422)
    expect(big.json()).toMatchObject({
      error: 'invalid_template',
      errors: [{ path: '', message: 'A template is at most 1 MiB' }],
    })
    const huge = await as('own', 'POST', '/hubs/import', {
      template: { pad: 'x'.repeat(IMPORT_BODY_LIMIT) },
    })
    expect(huge.statusCode).toBe(413)
  })

  it('refuses a view the new, longer IDs push over 128 KiB, naming it, and writes nothing', async () => {
    const source = await exportOf('own', 'h1')
    // Each table names a folder and two attributes, which grow from a few characters to 36.
    const tables: BlockInput[] = Array.from({ length: 20 }, (_, i) => ({
      id: `table${String(i)}`,
      type: 'table',
      config: {
        binding: {
          folderId: 'tasks',
          where: { attribute: 'stage', op: 'in', value: ['todo'] },
          sort: [{ attribute: 'points', direction: 'desc' }],
        },
      },
    }))
    const tree = sizedTree(tables, 30, MAX_VIEW_BYTES - 200, jsonbBytes)
    const index = source.views.findIndex((v) => v.folderId === 'tasks')
    const views = source.views.map((v, i) => (i === index ? { ...v, tree: stored(tree) } : v))
    const res = await as('own', 'POST', '/hubs/import', {
      template: { ...source, views },
      idPrefix: 'NEW',
    })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({
      error: 'invalid_template',
      errors: [
        {
          path: `views.${String(index)}.tree`,
          message: "With the new hub's IDs this view is over 128 KiB",
        },
      ],
    })
    expect(await hubCount()).toBe(1)
  })

  it('refuses a view under 128 KiB in JavaScript but over it as Postgres prints it, naming it', async () => {
    // 1e300 is 6 bytes in JavaScript (1e+300) and 301 digits as Postgres prints `jsonb`, which
    // the `view_tree_size` CHECK counts (BLD-71). 20 tables of 20 conditions pass core's count
    // and fail the CHECK.
    const source = await exportOf('own', 'h1')
    const tables: BlockInput[] = Array.from({ length: 20 }, (_, i) => ({
      id: `long${String(i)}`,
      type: 'table',
      config: {
        binding: {
          folderId: 'tasks',
          where: {
            or: Array.from({ length: 20 }, () => ({
              attribute: 'points',
              op: 'eq' as const,
              value: 1e300,
            })),
          },
        },
      },
    }))
    const tree = stored({
      schemaVersion: 1,
      root: { id: 'page', type: 'page', config: {}, children: tables },
    })
    expect(viewTreeBytes(tree)).toBeLessThan(MAX_VIEW_BYTES / 2)
    const index = source.views.findIndex((v) => v.folderId === 'tasks')
    const views = source.views.map((v, i) => (i === index ? { ...v, tree } : v))
    const res = await as('own', 'POST', '/hubs/import', {
      template: { ...source, views },
      idPrefix: 'NEW',
    })
    expect(res.statusCode, res.body).toBe(422)
    expect(res.json()).toMatchObject({
      error: 'invalid_template',
      errors: [{ path: `views.${String(index)}.tree`, message: 'A view is at most 128 KiB' }],
    })
    expect(await hubCount()).toBe(1)
  })

  it('refuses unknown body fields with 400', async () => {
    const source = await exportOf('own', 'h1')
    const res = await as('own', 'POST', '/hubs/import', { template: source, id: 'mine' })
    expect(res.statusCode).toBe(400)
  })
})

/** Hubs in w1. */
async function hubCount(): Promise<number> {
  const rows = await db
    .selectFrom('folder')
    .select('id')
    .where('workspace_id', '=', WS)
    .where('parent_id', 'is', null)
    .execute()
  return rows.length
}
