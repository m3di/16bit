import { batchResponseSchema, type BatchOperation, type HubRole } from '@16bit/core'
import type { FastifyInstance } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { createTestDatabase } from './db/test-database.ts'
import { sessionCookie } from './db/test-session.ts'

// Batch writes' timing budget at D75's load: 100 operations while 15 readers poll. A wall-clock
// bound, so it is not part of `pnpm test`: next to the rest of the suite it measured the runner
// (5 to 10.5 s on the same commit, BLD-32). CI runs it alone with `pnpm test:budgets` (#293).
// Never run it locally. Behaviour is in batch.test.ts.

const WS = 'w1'

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>
let app: FastifyInstance
const cookies = new Map<string, string>()

beforeEach(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await seed()
  for (const p of ['ed', 'vw']) cookies.set(p, (await sessionCookie(db, p)).cookie)
  app = buildApp({ db: appDb })
}, 60_000)

afterEach(async () => {
  await app.close()
  await appDb.destroy()
  await db.destroy()
  await drop()
})

/** Hub h1 (folder f1) shows `t` (text, indexed) and `n` (number, indexed); `ed` edits, `vw` views. */
async function seed(): Promise<void> {
  await sql`
    INSERT INTO workspace (id, name) VALUES ('w1', 'W');
    INSERT INTO principal (workspace_id, id, kind, name, workspace_role) VALUES
      ('w1', 'ed', 'user', 'ed', 'member'), ('w1', 'vw', 'user', 'vw', 'member');
    INSERT INTO folder (workspace_id, id, hub_id, parent_id, name, color, id_prefix)
      VALUES ('w1', 'h1', 'h1', NULL, 'h1', 'blue', 'ONE');
    INSERT INTO folder (workspace_id, id, hub_id, parent_id, name, color, id_prefix)
      VALUES ('w1', 'f1', 'h1', 'h1', 'f1', 'blue', 'ONE');
    INSERT INTO attribute (workspace_id, id, hub_id, name, type, config, indexed) VALUES
      ('w1', 't', 'h1', 'T', 'text', '{}', true),
      ('w1', 'n', 'h1', 'N', 'number', '{}', true);
    INSERT INTO folder_attribute (workspace_id, hub_id, folder_id, attribute_id, position) VALUES
      ('w1', 'h1', 'f1', 't', 0), ('w1', 'h1', 'f1', 'n', 1);
  `.execute(db)
  const grant = (principal: string, role: HubRole) => ({
    workspace_id: WS,
    hub_id: 'h1',
    principal_id: principal,
    hub_role: role,
  })
  await db
    .insertInto('hub_grant')
    .values([grant('ed', 'editor'), grant('vw', 'viewer')])
    .execute()
}

const as = (who: string, method: string, url: string, payload?: object) =>
  app.inject({
    method: method as 'GET',
    url: `/v1/workspaces/${WS}${url}`,
    headers: { cookie: cookies.get(who) ?? '' },
    ...(payload !== undefined && { payload }),
  })

describe('batch budget (D75)', () => {
  it('writes 100 operations while 15 readers poll, without starving them', async () => {
    const operations: BatchOperation[] = Array.from({ length: 100 }, (_, i) =>
      i % 2 === 0
        ? { op: 'create', folderId: 'f1', values: { t: `Item ${String(i)}`, n: i } }
        : { op: 'upsert', hubId: 'h1', key: `k${String(i)}`, folderId: 'f1', values: { n: i } },
    )
    let done = false
    const polls = Array.from({ length: 15 }, () => 0)
    // Each reader's longest wait for one answer while the batch ran.
    const longest = Array.from({ length: 15 }, () => 0)
    const readers = polls.map(async (_, r) => {
      while (!done) {
        const asked = performance.now()
        const res = await as('vw', 'POST', '/query', { from: 'f1', limit: 50, order: 'number' })
        longest[r] = Math.max(longest[r] ?? 0, performance.now() - asked)
        expect(res.statusCode).toBe(200)
        polls[r] = (polls[r] ?? 0) + 1
      }
    })
    const started = performance.now()
    const res = await as('ed', 'POST', '/items/batch', { operations })
    const elapsed = performance.now() - started
    done = true
    await Promise.all(readers)

    expect(res.statusCode, res.body).toBe(200)
    const results = batchResponseSchema.parse(res.json()).results
    expect(results.every((r) => r.status === 201)).toBe(true)
    const rows = await db.selectFrom('item').select('id').where('workspace_id', '=', WS).execute()
    expect(rows.length).toBe(100)
    // Every reader kept being answered while the batch ran: no read waits for the batch, since
    // each operation commits on its own and reads never wait for writes. The bound is a small
    // part of the batch's own time, with room for a slow runner.
    const worst = Math.max(...longest)
    console.info(
      `batch of 100 with 15 readers: ${elapsed.toFixed(0)} ms, polls per reader ${String(Math.min(...polls))}–${String(Math.max(...polls))}, longest wait ${worst.toFixed(0)} ms`,
    )
    expect(Math.min(...polls)).toBeGreaterThan(0)
    expect(worst).toBeLessThan(500)
    expect(elapsed).toBeLessThan(10_000)
  }, 60_000)
})
