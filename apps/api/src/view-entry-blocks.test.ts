import {
  digestSchema,
  parseViewTree,
  MAX_VIEW_DATA_ITEMS,
  VIEW_DATA_DEADLINE_MS,
  viewDataSchema,
  viewSchema,
  type BlockStatus,
  type ViewData,
} from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'
import { cutMarkdown } from './digest.ts'
import { rewriteTree } from './hub-templates.ts'

// The document, comments and activity blocks (M6-09, D101) in view data and the digest, against
// a real Postgres under row-level security.
//
// Workspace w1, hub h: Title (indexed text) and Description (rich text) on the hub folder, and a
// views-only folder `page` whose root view holds the blocks. own is hub admin of h, vw a viewer.

const WS = 'w1'

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
const cookies = new Map<string, { cookie: string }>()

type Who = 'own' | 'vw'

const as = (
  who: Who,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  body?: object,
  on = app,
) =>
  on.inject({
    method,
    url: `/v1/workspaces/${WS}${url}`,
    headers: cookies.get(who),
    ...(body && { payload: body }),
  })

beforeAll(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await db.insertInto('workspace').values({ id: WS, name: 'Alpha' }).execute()
  await db
    .insertInto('principal')
    .values(
      (
        [
          ['own', 'Owner', 'owner'],
          ['vw', 'Vera Viewer', 'member'],
        ] as const
      ).map(([id, name, role]) => ({
        workspace_id: WS,
        id,
        kind: 'user' as const,
        name,
        workspace_role: role,
      })),
    )
    .execute()
  await db
    .insertInto('folder')
    .values({
      workspace_id: WS,
      id: 'h',
      hub_id: 'h',
      parent_id: null,
      name: 'Tasks',
      color: 'blue' as const,
      id_prefix: 'T',
    })
    .execute()
  await db
    .insertInto('folder')
    .values({
      workspace_id: WS,
      id: 'page',
      hub_id: 'h',
      parent_id: 'h',
      name: 'Task page',
      color: 'blue' as const,
      id_prefix: 'T',
      views_only: true,
    })
    .execute()
  await db
    .insertInto('attribute')
    .values([
      {
        workspace_id: WS,
        id: 'title',
        hub_id: 'h',
        name: 'Title',
        type: 'text',
        config: {},
        indexed: true,
      },
      {
        workspace_id: WS,
        id: 'desc',
        hub_id: 'h',
        name: 'Description',
        type: 'rich_text',
        config: {},
      },
    ])
    .execute()
  await db
    .insertInto('folder_attribute')
    .values(
      ['title', 'desc'].map((attribute_id, position) => ({
        workspace_id: WS,
        hub_id: 'h',
        folder_id: 'h',
        attribute_id,
        position,
      })),
    )
    .execute()
  await db
    .updateTable('folder')
    .set({ title_attribute_id: 'title' })
    .where('id', '=', 'h')
    .execute()
  await db
    .insertInto('hub_grant')
    .values(
      (
        [
          ['own', 'hub_admin'],
          ['vw', 'viewer'],
        ] as const
      ).map(([principal_id, hub_role]) => ({
        workspace_id: WS,
        hub_id: 'h',
        principal_id,
        hub_role,
      })),
    )
    .execute()
  for (const p of ['own', 'vw'] as const) cookies.set(p, await sessionCookie(db, p))
  app = buildApp({ db: appDb })
}, 180_000)

afterAll(async () => {
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

const DESCRIPTION = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Plan' }] },
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Ship ' },
        { type: 'text', text: 'it', marks: [{ type: 'bold' }] },
        { type: 'text', text: '.' },
      ],
    },
  ],
}

interface Ref {
  id: string
  version: number
}

async function newItem(values: Record<string, unknown>): Promise<Ref> {
  const res = await as('own', 'POST', '/items', { folderId: 'h', values })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

async function comment(itemId: string, body: string): Promise<string> {
  const res = await as('own', 'POST', `/items/${itemId}/comments`, { body })
  expect(res.statusCode, res.body).toBe(201)
  return res.json<{ comment: { id: string } }>().comment.id
}

async function rename(item: Ref, title: string, note?: string) {
  const res = await as('own', 'PATCH', `/items/${item.id}`, {
    version: item.version,
    values: { title },
    ...(note && { cause: { note } }),
  })
  expect(res.statusCode, res.body).toBe(200)
  item.version = res.json<Ref>().version
}

const fixed = (itemId: string) => ({ by: 'item', folderId: 'h', itemId })
const page = (...children: object[]) => ({
  schemaVersion: 1,
  root: { id: 'page', type: 'page', config: { title: 'Task' }, children },
})

async function versionOf(folderId = 'page'): Promise<number> {
  const res = await as('own', 'GET', `/folders/${folderId}/view`)
  expect(res.statusCode, res.body).toBe(200)
  return viewSchema.parse(res.json()).version
}

async function putView(tree: object) {
  return as('own', 'PUT', '/folders/page/view', { version: await versionOf(), tree })
}

async function viewData(who: Who = 'own', on = app): Promise<ViewData> {
  const res = await as(
    who,
    'GET',
    `/folders/page/view/data?version=${String(await versionOf())}`,
    undefined,
    on,
  )
  expect(res.statusCode, res.body).toBe(200)
  return viewDataSchema.parse(res.json())
}

async function digestOf(who: Who = 'own'): Promise<string> {
  const res = await as(who, 'GET', '/folders/page/view/digest')
  expect(res.statusCode, res.body).toBe(200)
  return digestSchema.parse(res.json()).markdown
}

/** Dates as `<at>`, since entries carry the server's clock. */
const undated = (markdown: string) => markdown.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, '<at>')

function ok(status: BlockStatus | undefined) {
  if (status?.status !== 'ok') throw new Error(`not ok: ${JSON.stringify(status)}`)
  return status.data
}

describe('the M6 blocks in view data and the digest (D101)', () => {
  let task: Ref
  let gone: Ref

  beforeAll(async () => {
    // r1, c:First, r2 (renamed, with a cause), c:Second (mentions vw), c:deleted
    task = await newItem({ title: 'Fix the map', desc: DESCRIPTION })
    await comment(task.id, 'First')
    await rename(task, 'Fix the live map', 'Renamed after review')
    await comment(task.id, 'Second, for <@vw>')
    const third = await comment(task.id, 'Third')
    const del = await as('own', 'DELETE', `/comments/${third}`)
    expect(del.statusCode, del.body).toBe(204)
    gone = await newItem({ title: 'Gone' })
    const put = await putView(
      page(
        {
          id: 'description',
          type: 'document',
          config: { binding: fixed(task.id), attribute: 'desc' },
        },
        { id: 'talk', type: 'comments', config: { binding: fixed(task.id), limit: 5 } },
        {
          id: 'history',
          type: 'activity',
          config: { binding: fixed(task.id), include: ['revisions'], limit: 5 },
        },
        { id: 'all', type: 'activity', config: { binding: fixed(task.id), limit: 5 } },
        {
          id: 'nothing',
          type: 'comments',
          config: {
            binding: {
              by: 'rule',
              folderId: 'h',
              where: { attribute: 'title', op: 'eq', value: 'Nope' },
            },
          },
        },
        { id: 'missing', type: 'document', config: { binding: fixed(gone.id), attribute: 'desc' } },
      ),
    )
    expect(put.statusCode, put.body).toBe(200)
    const del2 = await as('own', 'DELETE', `/items/${gone.id}?version=${String(gone.version)}`)
    expect(del2.statusCode, del2.body).toBe(204)
  })

  it("resolves each block's item and carries its comments and entries, with their names", async () => {
    const data = await viewData('vw')
    const doc = ok(data.blocks['description'])
    expect(doc.kind === 'item' && doc.item?.values['desc']).toEqual(DESCRIPTION)

    const talk = ok(data.blocks['talk'])
    if (talk.kind !== 'comments') throw new Error(talk.kind)
    expect(talk.item?.id).toBe(task.id)
    // Oldest first, the tombstone in place.
    expect(talk.comments.map((c) => c.markdown)).toEqual(['First', 'Second, for <@vw>', null])
    expect(talk.more).toBe(false)
    expect(talk.principals).toEqual([
      { id: 'own', name: 'Owner', kind: 'user' },
      { id: 'vw', name: 'Vera Viewer', kind: 'user' },
    ])

    const history = ok(data.blocks['history'])
    if (history.kind !== 'activity') throw new Error(history.kind)
    expect(history.entries.map((e) => (e.kind === 'revision' ? e.version : e.kind))).toEqual([2, 1])
    expect(history.more).toBe(false)
    const all = ok(data.blocks['all'])
    if (all.kind !== 'activity') throw new Error(all.kind)
    // Newest first: all five.
    expect(all.entries.map((e) => (e.kind === 'revision' ? `r${String(e.version)}` : 'c'))).toEqual(
      ['c', 'c', 'r2', 'c', 'r1'],
    )
    expect(all.more).toBe(false)

    expect(ok(data.blocks['nothing'])).toEqual({
      kind: 'comments',
      item: null,
      comments: [],
      more: false,
      principals: [],
    })
    expect(data.blocks['missing']).toEqual({ status: 'not_found' })
  })

  it('renders the golden digest of the three blocks from that view data', async () => {
    expect(undated(await digestOf('vw'))).toBe(
      [
        '# Task',
        '',
        '## Plan',
        '',
        'Ship **it**.',
        '',
        '- Owner, <at>: First',
        '- Owner, <at>: Second, for <@vw>',
        '- Owner, <at>: Comment deleted',
        '',
        '- Owner, <at>: Updated Title: Fix the live map · Renamed after review',
        '- Owner, <at>: Created Description: Plan Ship it.; Title: Fix the map',
        '',
        '- Owner, <at>: Comment deleted',
        '- Owner, <at>: Second, for <@vw>',
        '- Owner, <at>: Updated Title: Fix the live map · Renamed after review',
        '- Owner, <at>: First',
        '- Owner, <at>: Created Description: Plan Ship it.; Title: Fix the map',
        '',
        'Comments "nothing": no item matches.',
        '',
        'Document "missing": the item is not available.',
        '',
      ].join('\n'),
    )
  })

  it('shows only the newest `limit` and says older ones exist', async () => {
    const busy = await newItem({ title: 'Busy' })
    for (let i = 1; i <= 6; i++) await comment(busy.id, `Note ${String(i)}`)
    const put = await putView(
      page(
        { id: 'talk', type: 'comments', config: { binding: fixed(busy.id), limit: 5 } },
        { id: 'log', type: 'activity', config: { binding: fixed(busy.id), limit: 5 } },
        { id: 'empty', type: 'document', config: { binding: fixed(busy.id), attribute: 'desc' } },
      ),
    )
    expect(put.statusCode, put.body).toBe(200)
    const data = await viewData()
    const talk = ok(data.blocks['talk'])
    if (talk.kind !== 'comments') throw new Error(talk.kind)
    expect(talk.comments.map((c) => c.markdown)).toEqual([
      'Note 2',
      'Note 3',
      'Note 4',
      'Note 5',
      'Note 6',
    ])
    expect(talk.more).toBe(true)
    const log = ok(data.blocks['log'])
    expect(log.kind === 'activity' && log.more).toBe(true)
    expect(undated(await digestOf())).toBe(
      [
        '# Task',
        '',
        'Older comments are not shown.',
        ...[2, 3, 4, 5, 6].map((n) => `- Owner, <at>: Note ${String(n)}`),
        '',
        ...[6, 5, 4, 3, 2].map((n) => `- Owner, <at>: Note ${String(n)}`),
        'Older activity is not shown.',
        '',
        'Empty.',
        '',
      ].join('\n'),
    )
  })

  it('refuses a document attribute that is not rich text, and makes a stored one invalid when removed', async () => {
    const wrong = await putView(
      page({ id: 'd', type: 'document', config: { binding: fixed(task.id), attribute: 'title' } }),
    )
    expect(wrong.statusCode).toBe(422)
    expect(wrong.json()).toMatchObject({
      error: 'invalid_view',
      errors: [
        {
          path: 'root.children.0.config.attribute',
          message: 'Attribute "title" is a text attribute, not rich_text',
        },
      ],
    })
    const put = await putView(
      page(
        { id: 'd', type: 'document', config: { binding: fixed(task.id), attribute: 'desc' } },
        { id: 'c', type: 'comments', config: { binding: fixed(task.id) } },
      ),
    )
    expect(put.statusCode, put.body).toBe(200)
    // Description leaves the folder: only the document block breaks.
    await db
      .deleteFrom('folder_attribute')
      .where('workspace_id', '=', WS)
      .where('folder_id', '=', 'h')
      .where('attribute_id', '=', 'desc')
      .execute()
    try {
      const data = await viewData()
      expect(data.blocks['d']).toEqual({
        status: 'invalid',
        errors: [
          {
            path: 'root.children.0.config.attribute',
            message: 'Attribute "desc" is not an attribute of this folder',
          },
        ],
      })
      expect(data.blocks['c']?.status).toBe('ok')
      expect(undated(await digestOf()).split('\n\n')[1]).toBe(
        'Document "d": needs fixing (Attribute "desc" is not an attribute of this folder).',
      )
    } finally {
      await db
        .insertInto('folder_attribute')
        .values({
          workspace_id: WS,
          hub_id: 'h',
          folder_id: 'h',
          attribute_id: 'desc',
          position: 1,
        })
        .execute()
    }
  })

  it('counts them against the 20 data blocks of a view', async () => {
    const blocks = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `b${String(i)}`,
        type: ['document', 'comments', 'activity'][i % 3],
        config:
          i % 3 === 0
            ? { binding: fixed(task.id), attribute: 'desc' }
            : { binding: fixed(task.id) },
      }))
    const over = await putView(page(...blocks(21)))
    expect(over.statusCode).toBe(422)
    expect(over.json()).toMatchObject({
      errors: [{ path: 'root', message: 'A view has at most 20 data blocks' }],
    })
    expect((await putView(page(...blocks(20)))).statusCode).toBe(200)
  })

  it('serves 20 full activity blocks within the deadline, their entries counted toward 1,000 (D83)', async () => {
    // 50 changes and 10 comments: every block shows 50 entries, plus its item.
    const long = await newItem({ title: 'Long' })
    for (let i = 0; i < 49; i++) await rename(long, `Long ${String(i)}`)
    for (let i = 0; i < 10; i++) await comment(long.id, `C${String(i)}`)
    const put = await putView(
      page(
        ...Array.from({ length: 20 }, (_, i) => ({
          id: `a${String(i)}`,
          type: 'activity',
          config: { binding: fixed(long.id), limit: 50 },
        })),
      ),
    )
    expect(put.statusCode, put.body).toBe(200)
    const started = performance.now()
    const data = await viewData()
    expect(performance.now() - started).toBeLessThan(VIEW_DATA_DEADLINE_MS)
    const statuses = Array.from({ length: 20 }, (_, i) => data.blocks[`a${String(i)}`])
    // 51 each: 19 blocks fit in 1,000 (969); the 20th would pass it.
    expect(Math.floor(MAX_VIEW_DATA_ITEMS / 51)).toBe(19)
    for (const s of statuses.slice(0, 19)) {
      const d = ok(s)
      expect(d.kind === 'activity' && d.entries.length).toBe(50)
      expect(d.kind === 'activity' && d.more).toBe(true)
    }
    expect(statuses[19]).toEqual({ status: 'error', error: 'item_cap' })
  }, 60_000)

  it('renders the empty cases in a golden digest', async () => {
    const quiet = await newItem({ title: 'Quiet' })
    const put = await putView(
      page(
        { id: 'talk', type: 'comments', config: { binding: fixed(quiet.id) } },
        {
          id: 'said',
          type: 'activity',
          config: { binding: fixed(quiet.id), include: ['comments'] },
        },
        { id: 'doc', type: 'document', config: { binding: fixed(quiet.id), attribute: 'desc' } },
      ),
    )
    expect(put.statusCode, put.body).toBe(200)
    expect(await digestOf('vw')).toBe(
      ['# Task', '', 'No comments yet.', '', 'No activity yet.', '', 'Empty.', ''].join('\n'),
    )
  })

  it('counts comments toward the cap too', async () => {
    const capped = buildApp({ db: appDb, viewDataMaxItems: 4 })
    try {
      const put = await putView(
        page(
          { id: 'talk', type: 'comments', config: { binding: fixed(task.id), limit: 5 } },
          { id: 'doc', type: 'document', config: { binding: fixed(task.id), attribute: 'desc' } },
        ),
      )
      expect(put.statusCode, put.body).toBe(200)
      const data = await viewData('own', capped)
      // The item and its 3 comments are 4; the document's item would be the fifth.
      expect(data.blocks['talk']?.status).toBe('ok')
      expect(data.blocks['doc']).toEqual({ status: 'error', error: 'item_cap' })
    } finally {
      await capped.close()
    }
  })
})

describe('cutMarkdown (D101: a document is cut to 2 KiB)', () => {
  it('keeps a document under the cap whole', () => {
    expect(cutMarkdown('a\nb', 64)).toBe('a\nb')
  })

  it('cuts after the last whole line that fits, and says so', () => {
    const cut = cutMarkdown(['x'.repeat(30), 'y'.repeat(30), 'z'.repeat(30)].join('\n'), 64)
    expect(cut).toBe(`${'x'.repeat(30)}\n… (cut at 0.0625 KiB)`)
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(64)
  })

  it('closes a code fence the cut leaves open', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((x) => x.repeat(20))
    const cut = cutMarkdown(['```', a, b, c, '```'].join('\n'), 60)
    expect(cut.split('\n').slice(0, -1)).toEqual(['```', a, '```'])
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(60)
  })

  it('cuts inside a first line longer than the cap', () => {
    const cut = cutMarkdown('é'.repeat(100), 64)
    expect(cut.endsWith('… (cut at 0.0625 KiB)')).toBe(true)
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(64)
    expect(cut.startsWith('éé')).toBe(true)
  })

  it('cuts a 60,000-character first line in linear time, within 2 KiB', () => {
    const line = 'x'.repeat(60_000)
    const started = performance.now()
    const cut = cutMarkdown(line)
    expect(performance.now() - started).toBeLessThan(500)
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(2048)
    expect(Buffer.byteLength(cut)).toBeGreaterThan(2000)
    // Many short lines are linear too.
    const many = Array.from({ length: 60_000 }, () => 'y').join('\n')
    const at = performance.now()
    expect(Buffer.byteLength(cutMarkdown(many))).toBeLessThanOrEqual(2048)
    expect(performance.now() - at).toBeLessThan(500)
  })

  it('never splits a surrogate pair', () => {
    const cut = cutMarkdown('😀'.repeat(100), 64)
    const kept = cut.split('\n')[0] ?? ''
    expect(kept.endsWith('😀…')).toBe(true)
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(64)
    expect(Buffer.from(cut).toString()).toBe(cut)
  })

  it('closes an indented fence in a list item at its indent', () => {
    const code = Array.from({ length: 200 }, (_, i) => `  code line ${String(i)}`)
    const markdown = ['- Steps', '', '  ```', ...code, '  ```', '', 'After.'].join('\n')
    const cut = cutMarkdown(markdown, 1024)
    const lines = cut.split('\n')
    expect(lines.at(-1)).toBe('… (cut at 1 KiB)')
    expect(lines.at(-2)).toBe('  ```')
    expect(lines.slice(0, 3)).toEqual(['- Steps', '', '  ```'])
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(1024)
    // A fence closed before the cut is not closed again.
    const closed = cutMarkdown(['  ```', 'a', '  ```', ...code].join('\n'), 256)
    expect(closed.split('\n').filter((l) => l.trim() === '```')).toHaveLength(2)
  })
})

describe('templates carry the M6 blocks (D71)', () => {
  it("renames their binding's folder and a document's attribute", () => {
    const parsed = parseViewTree(
      page(
        { id: 'd', type: 'document', config: { binding: fixed('i1'), attribute: 'desc' } },
        {
          id: 'c',
          type: 'comments',
          config: {
            binding: {
              by: 'rule',
              folderId: 'h',
              where: { attribute: 'title', op: 'eq', value: 'x' },
            },
          },
        },
        { id: 'a', type: 'activity', config: { binding: fixed('i1'), include: ['comments'] } },
      ),
    )
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
    const out = rewriteTree(
      parsed.tree,
      (id) => `F-${id}`,
      (id) => `A-${id}`,
    )
    expect(out.root.children?.map((b) => b.config)).toEqual([
      { binding: { by: 'item', folderId: 'F-h', itemId: 'i1' }, attribute: 'A-desc' },
      {
        binding: {
          by: 'rule',
          folderId: 'F-h',
          where: { attribute: 'A-title', op: 'eq', value: 'x' },
          sort: [],
        },
        composer: true,
        limit: 20,
      },
      { binding: { by: 'item', folderId: 'F-h', itemId: 'i1' }, include: ['comments'], limit: 20 },
    ])
  })
})
