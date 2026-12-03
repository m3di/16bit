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

/** The large seed's hub at 2,000 items, plus a notes paragraph in every item and an editor. */
async function seedHub(): Promise<void> {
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
  `.execute(db)
}

type Page = { items: unknown[]; nextCursor: string | null }

/** Times searches as the editor: `best` is the fastest of three after a warm-up. */
async function searcher() {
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
    return { ms, body: res.json<Page>() }
  }
  const best = async (q: string, extra = '') => {
    await run(q, extra)
    const runs = [await run(q, extra), await run(q, extra), await run(q, extra)]
    return Math.min(...runs.map((r) => r.ms))
  }
  /** Pages through `q` and times its last page; `pages` is how many there were. */
  const lastPage = async (q: string) => {
    let cursor: string | null = null
    let pages = 0
    for (;;) {
      const page: { body: Page } = await run(q, cursor ? `&cursor=${cursor}` : '')
      pages++
      if (!page.body.nextCursor) break
      cursor = page.body.nextCursor
    }
    return { pages, ms: await best(q, `&cursor=${cursor ?? ''}`) }
  }
  return { run, best, lastPage }
}

function report(label: string, timings: Record<string, number>) {
  console.info(
    `${label}: ` +
      Object.entries(timings)
        .map(([k, ms]) => `${k} ${ms.toFixed(1)} ms`)
        .join(', '),
  )
  for (const [k, ms] of Object.entries(timings)) expect(ms, k).toBeLessThan(BUDGET_MS)
}

describe('search budget', () => {
  it(`searches a 2,000-item hub with two text attributes in under ${String(BUDGET_MS)} ms (D70, D75)`, async () => {
    await seedHub()
    await sql`ANALYZE`.execute(db)
    const { best, lastPage } = await searcher()

    // No match: every item's text is read. Every item matches in notes: all 2,000 are ranked
    // for the first page. A title word: most rank first. And the last page, by cursor.
    const none = await best('no such words')
    const all = await best('depot')
    const title = await best('Review')
    const last = await lastPage('depot')
    expect(last.pages).toBe(40)
    report('search, 2,000 items', { none, all, title, last: last.ms })
  }, 120_000)

  it(`searches it with 20,000 comments and 200 rich text values of 8 KiB in under ${String(BUDGET_MS)} ms (D102, Q10)`, async () => {
    await seedHub()
    const ws = sql.lit(LARGE_WORKSPACE.id)
    const hubId = sql.lit(LARGE_HUB.id)
    // A rich text attribute set on every tenth item: 25 paragraphs of three text nodes, one
    // bold, about 8 KiB each. Ten comments on every item, numbered past the revisions so far,
    // and the workspace counter moved past them (D58).
    await sql`
      INSERT INTO attribute (workspace_id, id, hub_id, name, type, config, indexed)
        VALUES (${ws}, 'search-body', ${hubId}, 'Description', 'rich_text', '{}', false);
      UPDATE item SET values = values || jsonb_build_object('search-body', jsonb_build_object(
        'type', 'doc',
        'content', (
          SELECT jsonb_agg(jsonb_build_object('type', 'paragraph', 'content', jsonb_build_array(
            jsonb_build_object('type', 'text', 'text', 'Paragraph ' || p || ' of the handover: '),
            jsonb_build_object('type', 'text', 'text', 'the manifest',
              'marks', '[{"type":"bold"}]'::jsonb),
            jsonb_build_object('type', 'text',
              'text', repeat(' was checked against the pallet list', 4) || '.')
          )) ORDER BY p)
          FROM generate_series(1, 25) p
        )))
        WHERE workspace_id = ${ws} AND seq_id % 10 = 0;
      INSERT INTO comment (workspace_id, id, hub_id, item_id, seq, changed_seq, author, body,
          body_text)
        SELECT ${ws}, 'search-c-' || i.seq_id || '-' || n, i.hub_id, i.id,
          w.next_revision_seq + (i.seq_id - 1) * 10 + n,
          w.next_revision_seq + (i.seq_id - 1) * 10 + n,
          'search-editor',
          jsonb_build_object('type', 'doc', 'content', jsonb_build_array(
            jsonb_build_object('type', 'paragraph', 'content', jsonb_build_array(
              jsonb_build_object('type', 'text', 'text', t.text))))),
          t.text
        FROM item i
        CROSS JOIN generate_series(0, 9) n
        CROSS JOIN workspace w
        CROSS JOIN LATERAL (SELECT 'Comment ' || n || ' on item ' || i.seq_id
          || ': the driver phoned about the ledger, then the customer asked again.' AS text) t
        WHERE i.workspace_id = ${ws} AND w.id = ${ws};
      UPDATE workspace SET next_revision_seq = next_revision_seq + 20010 WHERE id = ${ws};
      ANALYZE;
    `.execute(db)
    const counts = await sql<{ comments: number; rich: number; bytes: number }>`
      SELECT (SELECT count(*)::int FROM comment WHERE workspace_id = ${ws}) AS comments,
        (SELECT count(*)::int FROM item WHERE workspace_id = ${ws} AND values ? 'search-body')
          AS rich,
        (SELECT min(octet_length((values -> 'search-body')::text))::int FROM item
          WHERE workspace_id = ${ws} AND values ? 'search-body') AS bytes
    `.execute(db)
    expect(counts.rows[0]?.comments).toBe(20_000)
    expect(counts.rows[0]?.rich).toBe(200)
    expect(counts.rows[0]?.bytes).toBeGreaterThanOrEqual(8 * 1024)
    const { run, best, lastPage } = await searcher()

    // No match: every text, rich text and comment is read. A word in every item's comments:
    // all 2,000 are ranked. A phrase across the bold mark: the 200 rich text items. A title
    // word. And the last page of the comment matches, by cursor.
    const none = await best('no such words')
    const comments = await best('phoned about the ledger')
    const rich = await best('the manifest was checked')
    const title = await best('Review')
    const last = await lastPage('phoned about the ledger')
    expect(last.pages).toBe(40)
    let richCount = 0
    let cursor: string | null = null
    for (;;) {
      const page: { body: Page } = await run(
        'the manifest was checked',
        cursor ? `&cursor=${cursor}` : '',
      )
      richCount += page.body.items.length
      if (!page.body.nextCursor) break
      cursor = page.body.nextCursor
    }
    expect(richCount).toBe(200)
    report('search, 2,000 items, 20,000 comments, 200 rich text values', {
      none,
      comments,
      rich,
      title,
      last: last.ms,
    })
  }, 180_000)
})
