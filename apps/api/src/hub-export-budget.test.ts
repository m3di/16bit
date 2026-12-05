import { hubExportLineSchema, type HubExportLine } from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'

// The full hub export's bound (#214, D110): a 2,000-item hub, the size of the M4 project hub,
// with two revisions per item, a link per item and a comment per ten, exports whole within the
// budget. A wall-clock bound, so CI runs it alone with `pnpm test:budgets`; never run it
// locally. Behaviour is in hub-export.test.ts.

const WS = 'w1'
const ITEMS = 2000
const BUDGET_MS = 5000

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
let cookie = ''

beforeEach(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await seed()
  cookie = (await sessionCookie(db, 'ha')).cookie
  app = buildApp({ db: appDb })
}, 60_000)

afterEach(async () => {
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

/** Hub h1 with a `tasks` folder of `ITEMS` items; ha is its hub admin. */
async function seed(): Promise<void> {
  await sql`
    INSERT INTO workspace (id, name) VALUES ('w1', 'W');
    INSERT INTO principal (workspace_id, id, kind, name, workspace_role) VALUES
      ('w1', 'ha', 'user', 'ha', 'member');
    INSERT INTO folder (workspace_id, id, hub_id, parent_id, name, color, id_prefix)
      VALUES ('w1', 'h1', 'h1', NULL, 'h1', 'blue', 'ONE');
    INSERT INTO folder (workspace_id, id, hub_id, parent_id, name, color, id_prefix)
      VALUES ('w1', 'tasks', 'h1', 'h1', 'Tasks', 'blue', 'ONE');
    INSERT INTO attribute (workspace_id, id, hub_id, name, type, config, indexed) VALUES
      ('w1', 't', 'h1', 'T', 'text', '{}', true),
      ('w1', 'rel', 'h1', 'Rel', 'relation', '{"targetHubId":"h1"}', true);
    INSERT INTO folder_attribute (workspace_id, hub_id, folder_id, attribute_id, position) VALUES
      ('w1', 'h1', 'tasks', 't', 0), ('w1', 'h1', 'tasks', 'rel', 1);
    INSERT INTO hub_grant (workspace_id, hub_id, principal_id, hub_role)
      VALUES ('w1', 'h1', 'ha', 'hub_admin');

    INSERT INTO item (workspace_id, id, hub_id, folder_id, seq_id, values, version, updated_by)
    SELECT 'w1', 'i' || n, 'h1', 'tasks', n,
           jsonb_build_object('t', 'Task ' || n, 'rel', jsonb_build_array('i' || (n % ${sql.lit(ITEMS)} + 1))),
           2, 'ha'
    FROM generate_series(1, ${sql.lit(ITEMS)}) n;
    INSERT INTO link (workspace_id, from_item, attribute_id, to_item)
    SELECT 'w1', 'i' || n, 'rel', 'i' || (n % ${sql.lit(ITEMS)} + 1) FROM generate_series(1, ${sql.lit(ITEMS)}) n;
    INSERT INTO revision (workspace_id, seq, item_id, hub_id, version, patch, actor, cause)
    SELECT 'w1', 2 * n - 2 + v, 'i' || n, 'h1', v,
           CASE WHEN v = 1
             THEN jsonb_build_object('op', 'create', 'folderId', 'tasks',
                                     'values', jsonb_build_object('t', 'Task'))
             ELSE jsonb_build_object('op', 'update', 'values', jsonb_build_object('t', 'Task ' || n))
           END,
           'ha', jsonb_build_object('note', 'seeded')
    FROM generate_series(1, ${sql.lit(ITEMS)}) n, generate_series(1, 2) v;
    INSERT INTO comment (workspace_id, id, hub_id, item_id, seq, changed_seq, author, body,
                         body_text)
    SELECT 'w1', 'c' || n, 'h1', 'i' || n, 100000 + n, 100000 + n, 'ha',
           '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"note"}]}]}',
           'note'
    FROM generate_series(1, ${sql.lit(ITEMS)}, 10) n;
    UPDATE workspace SET next_revision_seq = 200000 WHERE id = 'w1';
    ANALYZE;
  `.execute(db)
}

describe('hub export budget (#214)', () => {
  it(`exports a ${String(ITEMS)}-item hub whole within ${String(BUDGET_MS)} ms`, async () => {
    const started = performance.now()
    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${WS}/hubs/h1/export`,
      headers: { cookie },
    })
    const elapsed = performance.now() - started
    expect(res.statusCode, res.body.slice(0, 500)).toBe(200)

    const lines: HubExportLine[] = res.body
      .slice(0, -1)
      .split('\n')
      .map((line) => hubExportLineSchema.parse(JSON.parse(line)))
    const end = lines.at(-1)
    expect(end?.type).toBe('end')
    expect(end?.type === 'end' && end.counts).toEqual({
      items: ITEMS,
      links: ITEMS,
      revisions: 2 * ITEMS,
      comments: ITEMS / 10,
      principals: 1,
    })
    expect(lines).toHaveLength(2 + ITEMS + ITEMS + 2 * ITEMS + ITEMS / 10 + 1 + 1)
    console.info(
      `hub export of ${String(ITEMS)} items, ${String(lines.length)} lines, ${String(res.body.length)} bytes: ${elapsed.toFixed(0)} ms`,
    )
    expect(elapsed).toBeLessThan(BUDGET_MS)
  }, 60_000)
})
