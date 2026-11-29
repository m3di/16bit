import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'
import { applyLargeSeed, LARGE_HUB, LARGE_WORKSPACE } from './large-seed.ts'

// Search's timing budget at D75's size, which decides whether search needs an index (D70). A
// wall-clock bound, so it is not part of `pnpm test`: CI runs it alone with `pnpm test:budgets`
// (#293). Never run it locally. Behaviour is in search.test.ts.

const BUDGET_MS = 100

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance | undefined

beforeEach(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
}, 60_000)

afterEach(async () => {
  await app?.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

describe('search budget', () => {
  it(`searches a 2,000-item hub with two text attributes in under ${String(BUDGET_MS)} ms (D70, D75)`, async () => {
    await applyLargeSeed(db, { items: 2_000 })
    // A second, unindexed text attribute with a paragraph in every item, so each search reads
    // more than titles.
    await sql`
      INSERT INTO attribute (workspace_id, id, hub_id, name, type, config, indexed)
        VALUES (${sql.lit(LARGE_WORKSPACE.id)}, 'search-notes', ${sql.lit(LARGE_HUB.id)}, 'Notes', 'text', '{}', false);
      UPDATE item SET values = values || jsonb_build_object('search-notes',
        'Notes for item ' || seq_id || ': ' || repeat('the courier left it at the depot. ', 12))
        WHERE workspace_id = ${sql.lit(LARGE_WORKSPACE.id)};
      INSERT INTO principal (workspace_id, id, kind, name, workspace_role)
        VALUES (${sql.lit(LARGE_WORKSPACE.id)}, 'search-editor', 'user', 'Editor', 'member');
      INSERT INTO hub_grant (workspace_id, hub_id, principal_id, hub_role)
        VALUES (${sql.lit(LARGE_WORKSPACE.id)}, ${sql.lit(LARGE_HUB.id)}, 'search-editor', 'editor');
      ANALYZE;
    `.execute(db)
    const server = buildApp({ db: appDb })
    app = server
    const headers = { cookie: (await sessionCookie(db, 'search-editor')).cookie }
    const url = (q: string, extra = '') =>
      `/v1/workspaces/${LARGE_WORKSPACE.id}/hubs/${LARGE_HUB.id}/search?q=${encodeURIComponent(q)}&limit=50${extra}`

    const run = async (q: string, extra = '') => {
      const started = performance.now()
      const res = await server.inject({ method: 'GET', url: url(q, extra), headers })
      const ms = performance.now() - started
      expect(res.statusCode, res.body).toBe(200)
      return { ms, body: res.json<{ items: unknown[]; nextCursor: string | null }>() }
    }
    const best = async (q: string, extra = '') => {
      await run(q, extra)
      const runs = [await run(q, extra), await run(q, extra), await run(q, extra)]
      return Math.min(...runs.map((r) => r.ms))
    }

    // No match: every item's text is read. Every item matches in notes: all 2,000 are ranked
    // for the first page. A title word: most rank first. And the last page, by cursor.
    const none = await best('no such words')
    const all = await best('depot')
    const title = await best('Review')
    let cursor: string | null = null
    let pages = 0
    for (;;) {
      const page: { body: { nextCursor: string | null } } = await run(
        'depot',
        cursor ? `&cursor=${cursor}` : '',
      )
      pages++
      if (!page.body.nextCursor) break
      cursor = page.body.nextCursor
    }
    expect(pages).toBe(40)
    const last = await best('depot', `&cursor=${cursor ?? ''}`)

    const timings = { none, all, title, last }
    console.info(
      'search, 2,000 items: ' +
        Object.entries(timings)
          .map(([k, ms]) => `${k} ${ms.toFixed(1)} ms`)
          .join(', '),
    )
    for (const [k, ms] of Object.entries(timings)) expect(ms, k).toBeLessThan(BUDGET_MS)
  }, 120_000)
})
