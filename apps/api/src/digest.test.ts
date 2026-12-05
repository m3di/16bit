import {
  attributeSchema,
  digestSchema,
  MAX_DIGEST_BYTES,
  utf8ByteLength,
  viewDataSchema,
  viewSchema,
  type Digest,
  type Item,
} from '@16bit/core'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createSession, DEFAULT_SESSION_POLICY, SESSION_COOKIE } from './auth/session.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { applySeed } from './demo-seed.ts'
import { DEV_OWNER } from './dev-accounts.ts'
import { loadSubject } from './access.ts'
import { withScope } from './db/scope.ts'
import { bucketStart, capDigest, inGroup, readTargets } from './digest.ts'
import { applyProjectSeed, PARCEL_HUB, projectIds } from './project-seed.ts'

// The digest (#319, D86): the seeded Parcel Tracker hub's views as Markdown, from the view data
// code path. A golden digest of the project home, every block type and status, the 32 KiB cut,
// `tz`, 409 `stale`, the in-flight count it shares with view data, 404 for a hidden folder, and
// the `digest` MCP tool. The hub is seeded for today, so dates come from the seed's own items;
// tests that change data run last.

const WS = PARCEL_HUB.workspaceId
const HUB = PARCEL_HUB.hubId
const { folders: F, attr: A } = projectIds(HUB)
const DEV = DEV_OWNER.id
const HOST = 'mcp.test:3000'

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
let agentKey: string

beforeAll(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await applySeed(db)
  const seeded = await applyProjectSeed(db, { today: new Date() })
  agentKey = seeded.agentKey?.secret ?? ''
  app = buildApp({ db: appDb, mcp: { allowedHosts: [HOST] } })
}, 180_000)

afterAll(async () => {
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

const sessions = new Map<string, string>()
async function cookie(who: string): Promise<{ cookie: string }> {
  const known = sessions.get(who)
  if (known) return { cookie: known }
  const row = await db
    .selectFrom('principal')
    .select('account_id')
    .where('workspace_id', '=', WS)
    .where('id', '=', who)
    .executeTakeFirstOrThrow()
  const token = await createSession(db, row.account_id ?? '', DEFAULT_SESSION_POLICY)
  sessions.set(who, `${SESSION_COOKIE}=${token}`)
  return { cookie: `${SESSION_COOKIE}=${token}` }
}

const call = async (
  who: string,
  url: string,
  method = 'GET',
  payload?: object,
  on: FastifyInstance = app,
) =>
  on.inject({
    method: method as 'GET',
    url: `/v1/workspaces/${WS}${url}`,
    headers: await cookie(who),
    ...(payload !== undefined && { payload }),
  })

async function digest(who: string, folderId: string, query = '', on = app): Promise<Digest> {
  const res = await call(who, `/folders/${folderId}/view/digest${query}`, 'GET', undefined, on)
  expect(res.statusCode, res.body).toBe(200)
  return digestSchema.parse(res.json())
}

async function versionOf(folderId: string): Promise<number> {
  const res = await call(DEV, `/folders/${folderId}/view`)
  expect(res.statusCode, res.body).toBe(200)
  return viewSchema.parse(res.json()).version
}

async function viewData(who: string, folderId: string, query = '') {
  const version = await versionOf(folderId)
  const res = await call(who, `/folders/${folderId}/view/data?version=${String(version)}${query}`)
  expect(res.statusCode, res.body).toBe(200)
  return viewDataSchema.parse(res.json())
}

async function itemId(title: string): Promise<string> {
  const row = await db
    .selectFrom('item')
    .select('id')
    .where('workspace_id', '=', WS)
    .where(sql<boolean>`values ->> ${A.title} = ${title}`)
    .executeTakeFirstOrThrow()
  return row.id
}

async function putView(folderId: string, children: object[], title?: string) {
  const res = await call(DEV, `/folders/${folderId}/view`, 'PUT', {
    version: await versionOf(folderId),
    tree: {
      schemaVersion: 1,
      root: { id: 'page', type: 'page', config: title ? { title } : {}, children },
    },
  })
  expect(res.statusCode, res.body).toBe(200)
}

/** The sprint's dates and the burndown's days, as view data answers them for `tz`. */
async function sprintDates(tz = 'UTC') {
  const home = await viewData('sara', F.home, `&tz=${tz}`)
  const sprint = home.blocks['sprint']
  const burndown = home.blocks['burndown']
  if (sprint?.status !== 'ok' || sprint.data.kind !== 'item' || !sprint.data.item) {
    throw new Error('no sprint')
  }
  if (burndown?.status !== 'ok' || burndown.data.kind !== 'burndown') throw new Error('burndown')
  const values = sprint.data.item.values
  return {
    start: values[A.start] as string,
    end: values[A.end] as string,
    today: burndown.data.today,
    days: burndown.data.days.map((d) => d.date),
  }
}

describe('the seeded project home', () => {
  it('renders the golden digest, block by block, as the page shows it', async () => {
    const { start, end, today, days } = await sprintDates()
    const remaining = ['34', '26', '23', '23', '18', '18', '—', '—', '—', '—']
    const burndown = days.map((d, i) => `| ${d} | ${remaining[i] ?? ''} |`).join('\n')
    const home = await digest('sara', F.home)
    expect(home.truncated).toBe(false)
    expect(home.version).toBe(await versionOf(F.home))
    expect(home.markdown).toBe(`# Parcel Tracker v2

Title: Sprint 24 · Start: ${start} · End: ${end}

Sprint day: 6 of 10

Points done: 16 of 34

In review or QA: 2

Open bugs: 7

**Sprint burndown**

Total 34, ${start} to ${end}, today ${today}.

| Day | Remaining |
|---|---|
${burndown}

## Current work

- PT-216 Review the live map PR · Stage: To do · Owner: sara
- PT-214 Delivery window picker · Stage: In progress · Owner: sara
- PT-215 Live map on tracking page · Stage: In review · Owner: tomas
- PT-217 Push notification on status change · Stage: In QA · Owner: sara
- PT-218 Courier handoff API · Stage: Done · Owner: kofi
- PT-219 Address autocomplete · Stage: Done · Owner: priya
- PT-220 Fix duplicate scan events · Stage: Done · Owner: lena

## Team

### sara · 10 points
- PT-217 Push notification on status change · Points: 5
- PT-216 Review the live map PR · Points: ?
- PT-214 Delivery window picker · Points: 5

### tomas · 8 points
- PT-215 Live map on tracking page · Points: 8

## Release 2.0

**Items done per epic**

| Epic | Value |
|---|---|
| Courier tools | 11 of 13 |
| Tracking page | 9 of 14 |
| Notifications | 4 of 9 |
| No epic | 0 of 4 |
`)
    // The same snapshot's numbers as view data: one seq for the page (D58).
    const data = await viewData('sara', F.home)
    expect(home.seq).toBe(data.seq)
  })

  it('renders a board one list per column, empty ones included, and grouped lists with measures', async () => {
    const work = await digest('sara', F.work)
    expect(work.markdown).toContain(`## This sprint

### To do (1)
- PT-216 Review the live map PR · Points: ?

### In progress (1)
- PT-214 Delivery window picker · Points: 5

### In review (0)
Nothing of yours is in review.

### In QA (1)
- PT-217 Push notification on status change · Points: 5`)
    expect(work.markdown).toContain(
      '### Later · 13 points · 1 without points\n- PT-230 Courier ratings · Type: Story · Epic: Courier tools · Points: ?',
    )
    // `$me` is the reader: Tomas's board is his.
    expect((await digest('tomas', F.work)).markdown).toContain(
      '### In review (1)\n- PT-215 Live map on tracking page · Points: 8',
    )
  })

  it("renders a folder's default table with its columns, relation titles and +N more", async () => {
    const backlog = await digest('sara', F.backlog)
    expect(backlog.version).toBe(0)
    const rows = backlog.markdown.split('\n').filter((l) => l.startsWith('- '))
    // The default table shows 50 rows; the folder holds 40 items.
    expect(rows).toHaveLength(40)
    expect(rows).toContain(
      '- PT-215 Live map on tracking page · Type: Story · Stage: In review · Owner: tomas · Reviewer: kofi · Points: 8 · Sprint: Sprint 24 · Epic: Tracking page',
    )
    expect(backlog.markdown).not.toContain('more')
  })
})

describe('the route', () => {
  it('answers 409 stale only when a version is sent and moved; 404 hidden; 422 for a zone', async () => {
    const version = await versionOf(F.home)
    expect((await digest('sara', F.home, `?version=${String(version)}`)).version).toBe(version)
    const stale = await call(
      'sara',
      `/folders/${F.home}/view/digest?version=${String(version + 1)}`,
    )
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toEqual({
      error: 'stale',
      message: expect.any(String) as string,
      version,
    })
    // Leo holds no grant on the hub: its folders don't exist for him (D45).
    expect((await call('leo', `/folders/${F.home}/view/digest`)).statusCode).toBe(404)
    expect((await call('sara', '/folders/nope/view/digest')).statusCode).toBe(404)
    const zone = await call('sara', `/folders/${F.home}/view/digest?tz=Mars/Base`)
    expect(zone.statusCode).toBe(422)
    expect(zone.json()).toMatchObject({ error: 'invalid_time_zone' })
    expect((await call('sara', `/folders/${F.home}/view/digest?blocks=sprint`)).statusCode).toBe(
      400,
    )
    expect((await call('sara', `/folders/${F.home}/view/digest?version=-1`)).statusCode).toBe(400)
    // A viewer reads the same page.
    expect((await digest('ivy', F.home)).markdown).toContain('Open bugs: 7')
  })

  it("dates the page in the reader's zone, as view data does", async () => {
    // 25 hours apart: their calendar days always differ.
    const east = await digest('sara', F.home, '?tz=Pacific/Kiritimati')
    const west = await digest('sara', F.home, '?tz=Pacific/Pago_Pago')
    const todayIn = (d: Digest) => /today (\d{4}-\d{2}-\d{2})\./.exec(d.markdown)?.[1]
    expect(todayIn(east)).toBe((await sprintDates('Pacific/Kiritimati')).today)
    expect(todayIn(west)).toBe((await sprintDates('Pacific/Pago_Pago')).today)
    expect(todayIn(east)).not.toBe(todayIn(west))
  })

  it('cuts the whole digest at a block boundary past 32 KiB of UTF-8', async () => {
    // 3 bytes a character: by UTF-16 length about 21 of these would fit, by bytes only 7.
    const text = '€'.repeat(1500)
    const blocks = Array.from({ length: 12 }, (_, i) => ({
      id: `t${String(i)}`,
      type: 'text',
      config: { text },
    }))
    await putView(F.epics, blocks, 'Wide')
    const wide = await digest('sara', F.epics)
    expect(wide.truncated).toBe(true)
    expect(utf8ByteLength(wide.markdown)).toBeLessThanOrEqual(MAX_DIGEST_BYTES)
    const shown = wide.markdown.split('\n\n')
    expect(shown[0]).toBe('# Wide')
    // Only whole blocks, as many as fit, then the line saying it was cut.
    expect(shown.at(-1)).toBe('… (cut at 32 KiB)\n')
    const blocksShown = shown.slice(1, -1)
    expect(blocksShown.every((b) => b === text)).toBe(true)
    expect(blocksShown).toHaveLength(7)
    // One more block would pass the cap.
    expect(utf8ByteLength(`${wide.markdown}\n${text}\n`)).toBeGreaterThan(MAX_DIGEST_BYTES)
  })

  it('caps exactly at the byte limit, never past it, and says where it cut', () => {
    const a = 'a'.repeat(500)
    const b = 'b'.repeat(600)
    // Fits to the byte: 1,023 characters and the last newline.
    expect(capDigest(['a'.repeat(1023)], 1024)).toEqual({
      markdown: `${'a'.repeat(1023)}\n`,
      truncated: false,
    })
    // Cut: the whole blocks that leave room for the cut line, then the cut line.
    const cut = capDigest([a, b], 1024)
    expect(cut).toEqual({ markdown: `${a}\n\n… (cut at 1 KiB)\n`, truncated: true })
    expect(utf8ByteLength(cut.markdown)).toBeLessThanOrEqual(1024)
    // A first block too big for the cap leaves only the cut line.
    expect(capDigest(['a'.repeat(1024)], 1024)).toEqual({
      markdown: '… (cut at 1 KiB)\n',
      truncated: true,
    })
    // Bytes, not characters: 'é' is 2 bytes.
    expect(capDigest(['é'.repeat(511)], 1024).truncated).toBe(false)
    expect(capDigest(['é'.repeat(512)], 1024).truncated).toBe(true)
  })

  it('shares the in-flight count with view data and aggregates (D83)', async () => {
    const one = buildApp({ db: appDb, viewRequestsInFlight: 1 })
    const version = await versionOf(F.home)
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let locked: () => void = () => undefined
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve
    })
    // Hold the view table, so a request waits inside its slot.
    const lock = db.transaction().execute(async (trx) => {
      await sql`LOCK TABLE view IN ACCESS EXCLUSIVE MODE`.execute(trx)
      locked()
      await held
    })
    try {
      await isLocked
      const headers = await cookie('sara')
      const waitForLock = async () => {
        for (let i = 0; i < 50; i++) {
          const { rows } = await sql<{ n: number }>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND datname = current_database()
          `.execute(db)
          if ((rows[0]?.n ?? 0) >= 1) return
          await new Promise((r) => setTimeout(r, 50))
        }
      }
      // View data holds Sara's one slot: the digest is 429.
      const data = one.inject({
        method: 'GET',
        url: `/v1/workspaces/${WS}/folders/${F.home}/view/data?version=${String(version)}`,
        headers,
      })
      await waitForLock()
      const refused = await call('sara', `/folders/${F.home}/view/digest`, 'GET', undefined, one)
      expect(refused.statusCode).toBe(429)
      expect(refused.json()).toMatchObject({ error: 'rate_limited' })
      release()
      await lock
      expect((await data).statusCode).toBe(200)
    } finally {
      release()
      await lock
    }

    // And the other way: a digest holds the slot, view data and aggregates are 429.
    let release2: () => void = () => undefined
    const held2 = new Promise<void>((resolve) => {
      release2 = resolve
    })
    let locked2: () => void = () => undefined
    const isLocked2 = new Promise<void>((resolve) => {
      locked2 = resolve
    })
    const lock2 = db.transaction().execute(async (trx) => {
      await sql`LOCK TABLE view IN ACCESS EXCLUSIVE MODE`.execute(trx)
      locked2()
      await held2
    })
    try {
      await isLocked2
      const pending = call('sara', `/folders/${F.home}/view/digest`, 'GET', undefined, one)
      for (let i = 0; i < 50; i++) {
        const { rows } = await sql<{ n: number }>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND datname = current_database()
        `.execute(db)
        if ((rows[0]?.n ?? 0) >= 1) break
        await new Promise((r) => setTimeout(r, 50))
      }
      const data = await call(
        'sara',
        `/folders/${F.home}/view/data?version=${String(version)}`,
        'GET',
        undefined,
        one,
      )
      expect(data.statusCode).toBe(429)
      const aggregate = await call(
        'sara',
        '/aggregate',
        'POST',
        { from: F.backlog, measures: [{ fn: 'count' }] },
        one,
      )
      expect(aggregate.statusCode).toBe(429)
      release2()
      await lock2
      expect((await pending).statusCode).toBe(200)
      // The slot is free again.
      expect(
        (await call('sara', `/folders/${F.home}/view/digest`, 'GET', undefined, one)).statusCode,
      ).toBe(200)
    } finally {
      release2()
      await lock2
      await one.close()
    }
  }, 30_000)

  it('reads its names under the deadline too: none left is 503 timeout', async () => {
    const late = buildApp({ db: appDb, viewDataDeadlineMs: 0 })
    try {
      const res = await call('sara', `/folders/${F.home}/view/digest`, 'GET', undefined, late)
      expect(res.statusCode).toBe(503)
      expect(res.json()).toMatchObject({ error: 'timeout' })
    } finally {
      await late.close()
    }
  })

  it('says when blocks ran out of time, within the one deadline', async () => {
    const short = buildApp({ db: appDb, viewDataDeadlineMs: 400 })
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let locked: () => void = () => undefined
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve
    })
    // Every block reads items and waits on this; the names don't read items, so they are read.
    const lock = db.transaction().execute(async (trx) => {
      await sql`LOCK TABLE item IN ACCESS EXCLUSIVE MODE`.execute(trx)
      locked()
      await held
    })
    try {
      await isLocked
      const started = performance.now()
      const timedOut = (await digest('sara', F.home, '', short)).markdown
      expect(performance.now() - started).toBeLessThan(1_500)
      expect(timedOut).toContain('# Parcel Tracker v2')
      expect(timedOut).toContain('Sprint day: could not load in time.')
      expect(timedOut).toContain('List "current-work-list": could not load in time.')
      expect(timedOut).toContain('Items done per epic: could not load in time.')
    } finally {
      release()
      await lock
      await short.close()
    }
  }, 30_000)

  it('names relation targets in what is left of the deadline, else falls back to IDs', async () => {
    const pt232 = await itemId('Courier app loses the session on rotate')
    const sara = async (trx: Kysely<Database>) => {
      const subject = await loadSubject(trx, WS, 'sara')
      if (!subject) throw new Error('no sara')
      return subject
    }
    const read = (deadline: () => number) =>
      withScope(
        appDb,
        { workspaceId: WS, principalId: 'sara' },
        async (trx) =>
          readTargets(trx, WS, await sara(trx), { ids: [pt232], hubs: new Set() }, deadline()),
        { snapshot: true },
      )
    expect((await read(() => performance.now() + 5_000))?.targets.get(pt232)).toBe(
      'Courier app loses the session on rotate',
    )
    // No time left: no read at all.
    expect(await read(() => performance.now() - 1)).toBeNull()
    // The read runs out of time while it waits: null, and the snapshot is still usable.
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let locked: () => void = () => undefined
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve
    })
    const lock = db.transaction().execute(async (trx) => {
      await sql`LOCK TABLE item IN ACCESS EXCLUSIVE MODE`.execute(trx)
      locked()
      await held
    })
    try {
      await isLocked
      const outOfTime = await withScope(
        appDb,
        { workspaceId: WS, principalId: 'sara' },
        async (trx) => {
          const named = await readTargets(
            trx,
            WS,
            await sara(trx),
            { ids: [pt232], hubs: new Set() },
            performance.now() + 200,
          )
          const { rows } = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(trx)
          return { named, ok: rows[0]?.ok }
        },
        { snapshot: true },
      )
      expect(outOfTime).toEqual({ named: null, ok: 1 })
    } finally {
      release()
      await lock
    }
  }, 30_000)

  it('says when blocks ran past the item cap', async () => {
    const capped = buildApp({ db: appDb, viewDataMaxItems: 3 })
    try {
      const full = (await digest('sara', F.home, '', capped)).markdown
      expect(full).toContain(
        'List "current-work-list": could not load; the page holds too many items.',
      )
      expect(full).toContain('Points done: 16 of 34')
    } finally {
      await capped.close()
    }
  })
})

describe('the digest tool (D88)', () => {
  function viaInject(target: FastifyInstance) {
    return async (url: string | URL, init?: RequestInit): Promise<Response> => {
      const request = new Request(url, init)
      const headers: Record<string, string> = { host: HOST }
      request.headers.forEach((value, name) => {
        headers[name] = value
      })
      const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined
      const res = await target.inject({
        method: request.method as 'POST',
        url: new URL(request.url).pathname,
        headers,
        ...(body && { payload: body }),
      })
      const out = new Headers()
      for (const [name, value] of Object.entries(res.headers)) {
        if (value !== undefined) {
          out.set(name, Array.isArray(value) ? value.join(', ') : String(value))
        }
      }
      return new Response(res.rawPayload.length > 0 ? res.rawPayload : null, {
        status: res.statusCode,
        headers: out,
      })
    }
  }

  it("answers the HTTP digest for the key's hub, and 409 stale as an error", async () => {
    const client = new Client(
      { name: 'digest-test', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    )
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://${HOST}/mcp`), {
        fetch: viaInject(app),
        requestInit: { headers: { authorization: `Bearer ${agentKey}` } },
      }),
    )
    try {
      const result = await client.callTool({ name: 'digest', arguments: { folderId: F.home } })
      expect(result.isError).not.toBe(true)
      const body = digestSchema.parse(result.structuredContent)
      // No block of the home reads `$me`: the agent sees the page Sara sees.
      expect(body.markdown).toBe((await digest('sara', F.home)).markdown)
      const version = await versionOf(F.home)
      const stale = await client.callTool({
        name: 'digest',
        arguments: { folderId: F.home, version: version + 1, tz: 'Asia/Tehran' },
      })
      expect(stale.isError).toBe(true)
      expect(stale.structuredContent).toMatchObject({ error: 'stale', version })
      expect((stale._meta as { httpStatus?: number }).httpStatus).toBe(409)
    } finally {
      await client.close()
    }
  })
})

describe('every block type and status (these tests change data)', () => {
  it('renders layout, content, data blocks and each status as one line', async () => {
    const epic = await itemId('Courier tools')
    const sprint24 = await itemId('Sprint 24')
    const nomatch = {
      by: 'rule',
      folderId: F.sprints,
      where: { attribute: A.start, op: 'eq', value: '1999-01-01' },
    }
    await putView(
      F.sprints,
      [
        {
          id: 's',
          type: 'section',
          config: { title: 'Section' },
          children: [
            { id: 'h', type: 'heading', config: { text: 'Deep heading', level: 3 } },
            { id: 't', type: 'text', config: { text: 'First line\nSecond line' } },
          ],
        },
        { id: 'h1', type: 'heading', config: { text: 'Top', level: 1 } },
        {
          id: 'c',
          type: 'columns',
          config: {},
          children: [
            { id: 'tbl', type: 'table', config: { binding: { folderId: F.epics, limit: 2 } } },
            {
              id: 'lst',
              type: 'list',
              config: {
                binding: {
                  folderId: F.backlog,
                  where: { attribute: A.type, op: 'eq', value: 'chore' },
                  sort: [{ attribute: A.rank }],
                  limit: 1,
                },
                fields: [
                  { attribute: A.epic, emptyText: 'No epic' },
                  { attribute: A.sprint },
                  { attribute: A.reviewer },
                ],
              },
            },
          ],
        },
        {
          id: 'fx',
          type: 'fields',
          config: { binding: { by: 'item', folderId: F.epics, itemId: epic }, fields: [A.title] },
        },
        {
          id: 'n-count',
          type: 'number',
          config: { kind: 'aggregate', binding: { folderId: F.epics }, value: { fn: 'count' } },
        },
        {
          id: 'n-null',
          type: 'number',
          config: {
            kind: 'aggregate',
            binding: { folderId: F.backlog, where: { attribute: A.points, op: 'is_empty' } },
            value: { fn: 'sum', attribute: A.points },
          },
        },
        {
          id: 'bars',
          type: 'chart',
          config: {
            kind: 'bars',
            binding: { folderId: F.backlog },
            groupBy: { attribute: A.type },
            measures: [{ fn: 'count' }],
          },
        },
        {
          id: 'brd',
          type: 'board',
          config: {
            binding: {
              folderId: F.backlog,
              where: { attribute: A.type, op: 'eq', value: 'chore' },
            },
            column: { attribute: A.stage, options: [{ option: 'to-do' }, { option: 'done' }] },
          },
        },
        {
          id: 'gone',
          type: 'fields',
          config: { binding: { by: 'item', folderId: F.epics, itemId: 'gone' }, fields: [A.title] },
        },
        { id: 'nomatch', type: 'fields', config: { binding: nomatch, fields: [A.title] } },
        {
          id: 'dep',
          type: 'list',
          config: {
            binding: {
              folderId: F.backlog,
              where: { attribute: A.sprint, op: 'in', value: [{ $block: 'nomatch' }] },
            },
          },
        },
        {
          id: 'days',
          type: 'number',
          config: {
            kind: 'days',
            binding: { by: 'item', folderId: F.sprints, itemId: sprint24 },
            start: A.start,
            end: A.start,
            days: 'calendar',
          },
        },
      ],
      'Every block',
    )
    // A block PUT would refuse, as a removed folder leaves one stored (D79).
    await sql`
      UPDATE view SET tree = jsonb_set(tree, '{root,children}', tree #> '{root,children}' ||
        ${JSON.stringify([{ id: 'broken', type: 'table', config: { binding: { folderId: 'nope' } } }])}::jsonb)
      WHERE workspace_id = ${WS} AND folder_id = ${F.sprints}
    `.execute(db)

    const { start } = await sprintDates()
    const today = new Date().toISOString().slice(0, 10)
    const days = (await digest('sara', F.sprints)).markdown
    expect(days).toBe(`# Every block

## Section

### Deep heading

First line
Second line

## Top

- PT-183 Notifications
- PT-182 Tracking page
+1 more

- PT-228 Rate limit the public API · Epic: No epic
+1 more

- Title: Courier tools

Items: 3

Points: no value

| Type | Value |
|---|---|
| Bug | 8 |
| Story | 30 |
| Chore | 2 |

## To do (2)
- PT-228 Rate limit the public API
- PT-216 Review the live map PR

## Done (0)
Nothing here.

Fields "gone": the item is not available.

Fields "nomatch": no item matches.

List "dep": nothing to show yet; it depends on "nomatch", which found no item.

Day: ${start === today ? '1 of 1' : 'outside its dates'}

Table "broken": needs fixing (Folder "nope" is not a folder of this hub).
`)
  })

  it('shows a relation into a hub the reader has no grant on as No access, and nothing of it', async () => {
    // An item of the Product hub, where Sara holds no grant.
    const hidden = await db
      .selectFrom('item')
      .select(['id', 'values'])
      .where('workspace_id', '=', WS)
      .where('hub_id', '=', 'product')
      .orderBy('id')
      .executeTakeFirstOrThrow()
    const title = (hidden.values as Record<string, unknown>)['product-title']
    expect(typeof title).toBe('string')
    expect((await call('sara', `/items/${hidden.id}`)).statusCode).toBe(404)
    // A cross-hub relation on the Backlog (D11), and one task pointing into Product.
    await db
      .insertInto('attribute')
      .values({
        workspace_id: WS,
        id: 'parcel-product',
        hub_id: HUB,
        name: 'Product item',
        type: 'relation',
        config: JSON.stringify({ targetHubId: 'product', crossHub: true, multiple: false }),
      })
      .execute()
    await db
      .insertInto('folder_attribute')
      .values({
        workspace_id: WS,
        hub_id: HUB,
        folder_id: F.backlog,
        attribute_id: 'parcel-product',
        position: 98,
      })
      .execute()
    const pt232 = await itemId('Courier app loses the session on rotate')
    await sql`
      UPDATE item SET values = values || jsonb_build_object('parcel-product', jsonb_build_array(${hidden.id}::text))
      WHERE workspace_id = ${WS} AND id = ${pt232}
    `.execute(db)
    const backlog = (await digest('sara', F.backlog)).markdown
    const row = backlog.split('\n').find((l) => l.startsWith('- PT-232 '))
    expect(row).toContain('· Product item: No access')
    expect(backlog).not.toContain(String(title))
    expect(backlog).not.toContain(hidden.id)
    // Ivy views both hubs: she gets its title.
    expect((await digest('ivy', F.backlog)).markdown).toContain(`Product item: ${String(title)}`)
  })

  it('keeps authored names and labels on one line, starting no Markdown structure', async () => {
    // A hub admin's names: line breaks, a table pipe and leading markers.
    await sql`
      UPDATE attribute SET name = ${'Ty|pe\n## Fake'},
        config = jsonb_set(config, '{options,2,label}', to_jsonb(${'Chore\n- forged row'}::text))
      WHERE workspace_id = ${WS} AND id = ${A.type}
    `.execute(db)
    await putView(
      F.epics,
      [
        {
          id: 'n',
          type: 'number',
          config: {
            kind: 'aggregate',
            label: '# Chores',
            binding: {
              folderId: F.backlog,
              where: { attribute: A.type, op: 'eq', value: 'chore' },
            },
            value: { fn: 'count' },
          },
        },
        {
          id: 'bars',
          type: 'chart',
          config: {
            kind: 'bars',
            binding: {
              folderId: F.backlog,
              where: { attribute: A.type, op: 'eq', value: 'chore' },
            },
            groupBy: { attribute: A.type },
            measures: [{ fn: 'count' }],
          },
        },
        {
          id: 'lst',
          type: 'list',
          config: {
            binding: {
              folderId: F.backlog,
              where: { attribute: A.type, op: 'eq', value: 'chore' },
              sort: [{ attribute: A.rank }],
            },
            fields: [{ attribute: A.type }, { attribute: A.points, emptyText: '?\n# x' }],
          },
        },
        {
          id: 'brd',
          type: 'board',
          config: {
            binding: {
              folderId: F.backlog,
              where: { attribute: A.type, op: 'eq', value: 'chore' },
            },
            column: {
              attribute: A.stage,
              options: [{ option: 'in-qa', emptyText: '> Nothing\nhere' }],
            },
          },
        },
        {
          id: 't',
          type: 'text',
          config: { text: '# not a heading\n- not a list\n1. not ordered' },
        },
      ],
      'Labels',
    )
    const md = (await digest('sara', F.epics)).markdown
    expect(md).toBe(`# Labels

\\# Chores: 2

| Ty\\|pe ## Fake | Value |
|---|---|
| Chore - forged row | 2 |

- PT-228 Rate limit the public API · Ty|pe ## Fake: Chore - forged row · Points: 3
- PT-216 Review the live map PR · Ty|pe ## Fake: Chore - forged row · Points: ? # x

## In QA (0)
\\> Nothing here

\\# not a heading
\\- not a list
1\\. not ordered
`)
    // No line the names wrote starts a heading, a list item or a table row of its own.
    for (const line of md.split('\n')) {
      expect(line.startsWith('## Fake')).toBe(false)
      expect(line.startsWith('- forged')).toBe(false)
    }
  })

  it('marks dates past freshFor stale, and shows times in the reader zone', async () => {
    const sprint24 = await itemId('Sprint 24')
    // A date with time on the Sprints folder, an hour fresh, checked long ago.
    await db
      .insertInto('attribute')
      .values({
        workspace_id: WS,
        id: 'parcel-checked',
        hub_id: HUB,
        name: 'Checked',
        type: 'date',
        config: JSON.stringify({ includeTime: true, freshFor: 'PT1H' }),
      })
      .execute()
    await db
      .insertInto('folder_attribute')
      .values({
        workspace_id: WS,
        hub_id: HUB,
        folder_id: F.sprints,
        attribute_id: 'parcel-checked',
        position: 99,
      })
      .execute()
    await sql`
      UPDATE item SET values = values || jsonb_build_object('parcel-checked', '2026-01-02T03:04:00Z')
      WHERE workspace_id = ${WS} AND id = ${sprint24}
    `.execute(db)
    const start = await db
      .selectFrom('attribute')
      .select('version')
      .where('workspace_id', '=', WS)
      .where('id', '=', A.start)
      .executeTakeFirstOrThrow()
    const patched = await call(DEV, `/attributes/${A.start}`, 'PATCH', {
      version: start.version,
      freshFor: 'P1D',
    })
    expect(patched.statusCode, patched.body).toBe(200)
    await putView(F.sprints, [
      {
        id: 'fx',
        type: 'fields',
        config: {
          binding: { by: 'item', folderId: F.sprints, itemId: sprint24 },
          fields: [A.title, A.start, A.end, 'parcel-checked'],
          layout: 'inline',
        },
      },
    ])
    const dates = await sprintDates()
    // The sprint started days ago (stale past a day); it ends in the future (fresh).
    expect((await digest('sara', F.sprints)).markdown).toBe(
      `# Sprints\n\nTitle: Sprint 24 · Start: ${dates.start} (stale) · End: ${dates.end} · Checked: 2026-01-02 03:04 (stale)\n`,
    )
    expect((await digest('sara', F.sprints, '?tz=Asia/Tehran')).markdown).toContain(
      'Checked: 2026-01-02 06:34 (stale)',
    )
    // The home's sprint line gets it too.
    expect((await digest('sara', F.home)).markdown).toContain(`Start: ${dates.start} (stale)`)
  })

  it('groups a date with time on its day in the reader zone, as /aggregate does (D81)', async () => {
    const created = await call(DEV, `/hubs/${HUB}/attributes`, 'POST', {
      id: 'parcel-done-at',
      name: 'Done at',
      type: 'date',
      indexed: true,
      config: { includeTime: true },
    })
    expect(created.statusCode, created.body).toBe(201)
    const doneAt = attributeSchema.parse(created.json())
    const folder = await db
      .selectFrom('folder')
      .select('version')
      .where('workspace_id', '=', WS)
      .where('id', '=', F.sprints)
      .executeTakeFirstOrThrow()
    const attached = await db
      .selectFrom('folder_attribute')
      .select(['attribute_id', 'required'])
      .where('workspace_id', '=', WS)
      .where('folder_id', '=', F.sprints)
      .orderBy('position')
      .orderBy('attribute_id')
      .execute()
    const put = await call(DEV, `/folders/${F.sprints}/attributes`, 'PUT', {
      version: folder.version,
      attributes: [
        ...attached.map((a) => ({ attributeId: a.attribute_id, required: a.required })),
        { attributeId: doneAt.id },
      ],
    })
    expect(put.statusCode, put.body).toBe(200)
    // Sunday 2026-01-04: 21:00 UTC is Monday 00:30 in Tehran (+03:30) and Sunday 10:00 in
    // Pago Pago (-11:00); 10:00 UTC is Sunday in Tehran and Saturday in Pago Pago.
    const late = '2026-01-04T21:00:00.000Z'
    const early = '2026-01-04T10:00:00.000Z'
    const setDoneAt = async (title: string, at: string) => {
      const id = await itemId(title)
      const { version } = await db
        .selectFrom('item')
        .select('version')
        .where('workspace_id', '=', WS)
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
      const res = await call(DEV, `/items/${id}`, 'PATCH', { version, values: { [doneAt.id]: at } })
      expect(res.statusCode, res.body).toBe(200)
    }
    await setDoneAt('Sprint 24', late)
    await setDoneAt('Sprint 25', early)
    const list = (bucket?: 'day' | 'week') => ({
      id: 'by-done',
      type: 'list',
      config: {
        binding: {
          folderId: F.sprints,
          where: { attribute: doneAt.id, op: 'is_not_empty' },
          sort: [{ attribute: doneAt.id }],
        },
        fields: [],
        groupBy: { attribute: doneAt.id, ...(bucket && { bucket }) },
      },
    })

    // Item keys depend on the seed's order; the groups and their rows are what matter.
    const grouped = async (tz = '') =>
      (await digest('sara', F.sprints, tz)).markdown.replace(/PT-[0-9]+ /g, '')

    // The digest's groups and their rows follow /aggregate's keys in every zone.
    await putView(F.sprints, [list('day')])
    expect(await grouped()).toBe('# Sprints\n\n## 2026-01-04 · 2 items\n- Sprint 25\n- Sprint 24\n')
    expect(await grouped('?tz=Asia/Tehran')).toBe(
      '# Sprints\n\n## 2026-01-04 · 1 item\n- Sprint 25\n\n## 2026-01-05 · 1 item\n- Sprint 24\n',
    )
    expect(await grouped('?tz=Pacific/Pago_Pago')).toBe(
      '# Sprints\n\n## 2026-01-03 · 1 item\n- Sprint 25\n\n## 2026-01-04 · 1 item\n- Sprint 24\n',
    )

    // The week is taken from the local day: Monday in Tehran starts the next week.
    await putView(F.sprints, [list('week')])
    expect(await grouped()).toBe('# Sprints\n\n## 2025-12-29 · 2 items\n- Sprint 25\n- Sprint 24\n')
    expect(await grouped('?tz=Asia/Tehran')).toBe(
      '# Sprints\n\n## 2025-12-29 · 1 item\n- Sprint 25\n\n## 2026-01-05 · 1 item\n- Sprint 24\n',
    )

    // Summer time (BLD-60): 22:30 UTC on July 15 is 00:30 on the 16th in Paris (+02:00), for
    // /aggregate's groups and the rows Intl places alike. `CET` is refused: Postgres reads it as
    // the fixed +01:00 abbreviation (the 15th), Intl with summer time (the 16th).
    await setDoneAt('Sprint 24', '2026-07-15T22:30:00.000Z')
    await putView(F.sprints, [list('day')])
    expect(await grouped('?tz=Europe/Paris')).toBe(
      '# Sprints\n\n## 2026-01-04 · 1 item\n- Sprint 25\n\n## 2026-07-16 · 1 item\n- Sprint 24\n',
    )
    expect(await grouped()).toBe(
      '# Sprints\n\n## 2026-01-04 · 1 item\n- Sprint 25\n\n## 2026-07-15 · 1 item\n- Sprint 24\n',
    )
    const cet = await call('sara', `/folders/${F.sprints}/view/digest?tz=CET`)
    expect(cet.statusCode).toBe(422)
    expect(cet.json()).toMatchObject({ error: 'invalid_time_zone' })

    // A date group with no bucket is refused when the view is saved, so no digest holds one.
    const refused = await call(DEV, `/folders/${F.sprints}/view`, 'PUT', {
      version: await versionOf(F.sprints),
      tree: {
        schemaVersion: 1,
        root: { id: 'page', type: 'page', config: {}, children: [list()] },
      },
    })
    expect(refused.statusCode).toBe(422)
    expect(refused.body).toContain('A date group needs a bucket: day, week or month')
    // Were one to reach the rows, it groups by day, as /aggregate's `date_trunc(bucket ?? 'day')`.
    const row = { values: { [doneAt.id]: late } } as unknown as Item
    const key = (value: string) => ({ kind: 'value' as const, value })
    expect(inGroup(row, key('2026-01-05'), doneAt, undefined, 'Asia/Tehran')).toBe(true)
    expect(inGroup(row, key('2026-01-04'), doneAt, undefined, 'UTC')).toBe(true)
    expect(inGroup(row, key('2026-01-04'), doneAt, undefined, 'Asia/Tehran')).toBe(false)
  })
})

describe('bucketStart', () => {
  it('puts an instant on its day in the zone, a calendar date on its own, else UTC', () => {
    expect(bucketStart('2026-01-04T21:00:00.000Z', 'day', 'Asia/Tehran')).toBe('2026-01-05')
    expect(bucketStart('2026-01-04T21:00:00.000Z', 'week', 'Asia/Tehran')).toBe('2026-01-05')
    expect(bucketStart('2026-01-04T21:00:00.000Z', 'week')).toBe('2025-12-29')
    expect(bucketStart('2026-01-31T22:00:00.000Z', 'month', 'Asia/Tehran')).toBe('2026-02-01')
    expect(bucketStart('2026-01-04', 'day', 'Pacific/Pago_Pago')).toBe('2026-01-04')
    // A zone Postgres knows but Intl does not falls back to the stored (UTC) day.
    expect(bucketStart('2026-01-04T21:00:00.000Z', 'day', 'Not/AZone')).toBe('2026-01-04')
  })
})
