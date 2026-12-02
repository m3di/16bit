import { commentBodyInputSchema, type Subject } from '@16bit/core'
import { sql, type Kysely, type Transaction } from 'kysely'
import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createComment } from './comments.ts'
import { createDb, migrateToLatest, type Database } from './db/database.ts'
import { withScope } from './db/scope.ts'
import { createTestDatabase } from './db/test-database.ts'
import { HttpError } from './http.ts'
import { createItem, deleteItem } from './items.ts'

// The comment writes' lock order (D98, the comment at the top of comments.ts) against an item
// delete, on a real Postgres under row-level security, modelled on access-locks.test.ts. A comment
// write takes its grant FOR SHARE, the item FOR KEY SHARE, then the workspace row; an item delete
// locks the item, its comments through the cascade, the hub's folder row, then the workspace
// row. A comment write that took the workspace row before the item would deadlock with it (40P01,
// a 500). Each test holds one side with a gate, an uncommitted row of the tables' owner, runs the
// other until it waits on a lock, then opens the gate.

let db: Kysely<Database>
/** The API's role, under row-level security (#44). `db` is the owner, for fixtures. */
let appDb: Kysely<Database>
let ownerUrl: string
let drop: () => Promise<void>

const ed: Subject = { id: 'ed', kind: 'user', workspaceRole: 'member' }
const body = commentBodyInputSchema.parse('On it')

beforeEach(async () => {
  const test = await createTestDatabase()
  drop = test.drop
  ownerUrl = test.url
  db = createDb(test.url)
  appDb = createDb(test.appUrl)
  await migrateToLatest(db)
  await seed()
})

afterEach(async () => {
  await appDb.destroy()
  await db.destroy()
  await drop()
})

/** w1, hub `build` with attribute `title` and items b1, b2; own hub admin, ed editor. */
async function seed(): Promise<void> {
  await db.insertInto('workspace').values({ id: 'w1', name: 'Alpha' }).execute()
  await db
    .insertInto('principal')
    .values(
      (
        [
          ['own', 'owner'],
          ['ed', 'member'],
        ] as const
      ).map(([id, workspace_role]) => ({
        workspace_id: 'w1',
        id,
        kind: 'user' as const,
        name: id,
        workspace_role,
      })),
    )
    .execute()
  await db
    .insertInto('folder')
    .values({
      workspace_id: 'w1',
      id: 'build',
      hub_id: 'build',
      parent_id: null,
      name: 'Build',
      color: 'blue',
      id_prefix: 'B',
    })
    .execute()
  await db
    .insertInto('attribute')
    .values({
      workspace_id: 'w1',
      id: 'title',
      hub_id: 'build',
      name: 'Title',
      type: 'text',
      config: {},
    })
    .execute()
  await db
    .insertInto('folder_attribute')
    .values({
      workspace_id: 'w1',
      hub_id: 'build',
      folder_id: 'build',
      attribute_id: 'title',
      position: 0,
      required: false,
    })
    .execute()
  await db
    .insertInto('hub_grant')
    .values([
      { workspace_id: 'w1', hub_id: 'build', principal_id: 'own', hub_role: 'hub_admin' },
      { workspace_id: 'w1', hub_id: 'build', principal_id: 'ed', hub_role: 'editor' },
    ])
    .execute()
  await createItem(db, 'w1', 'own', { id: 'b1', folderId: 'build', values: { title: 'Bug' } })
  await createItem(db, 'w1', 'own', { id: 'b2', folderId: 'build', values: { title: 'Task' } })
}

/** An uncommitted statement of the owner's, undone by `open`. */
async function openGate(statement: string): Promise<{ open: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: ownerUrl })
  await client.connect()
  await client.query('BEGIN')
  await client.query(statement)
  let opened = false
  return {
    open: async () => {
      if (opened) return
      opened = true
      await client.query('ROLLBACK')
      await client.end()
    },
  }
}

type Trx = Transaction<Database>

interface Run {
  /** Settles with the transaction. Never rejects, so a deadlock shows up in the assertion. */
  done: Promise<{ ok: true } | { ok: false; error: unknown }>
  pid: Promise<number>
}

/** Runs `fn` as `principalId` in its own scoped transaction (its own connection). */
function run(principalId: string, fn: (trx: Trx) => Promise<unknown>): Run {
  let setPid!: (pid: number) => void
  const pid = new Promise<number>((resolve) => (setPid = resolve))
  const done = withScope(appDb, { workspaceId: 'w1', principalId }, async (trx) => {
    const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(trx)
    const [row] = rows
    if (!row) throw new Error('no backend pid')
    setPid(row.pid)
    await fn(trx)
  }).then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  return { done, pid }
}

/** Resolves once `r` waits on a lock, or has finished. */
async function untilBlocked(r: Run): Promise<void> {
  const pid = await r.pid
  const state = { finished: false }
  void r.done.then(() => (state.finished = true))
  for (let i = 0; i < 500 && !state.finished; i++) {
    const { rows } = await sql<{ waiting: boolean }>`
      SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = ${pid} AND NOT granted) AS waiting
    `.execute(db)
    if (rows[0]?.waiting) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  if (!state.finished) throw new Error(`backend ${String(pid)} never waited on a lock`)
}

/** Holds `first` at the gate, runs `second` until it waits, opens the gate. Returns both. */
async function interleave(gate: string, first: () => Run, second: () => Run) {
  const { open } = await openGate(gate)
  try {
    const a = first()
    await untilBlocked(a)
    const b = second()
    await untilBlocked(b)
    await open()
    return await Promise.all([a.done, b.done])
  } finally {
    await open()
  }
}

/** `createComment` as ed, in the run's own transaction. */
const commentOn = (itemId: string, clientMutationId?: string) =>
  run('ed', (trx) =>
    createComment({ run: (fn) => fn(trx), workspaceId: 'w1', principal: ed }, itemId, {
      body,
      clientMutationId,
    }),
  )

const deleteB1 = () => run('own', (trx) => deleteItem(trx, 'w1', 'own', 'b1', 1))

async function nextSeq(): Promise<number> {
  const { next } = await db
    .selectFrom('workspace')
    .select('next_revision_seq as next')
    .where('id', '=', 'w1')
    .executeTakeFirstOrThrow()
  return next
}

const deleteRevisions = () =>
  db
    .selectFrom('revision')
    .select('item_id')
    .where('workspace_id', '=', 'w1')
    .where(sql<boolean>`patch->>'op' = 'delete'`)
    .execute()

describe('a comment create racing an item delete (D98)', () => {
  it('waits for a delete that holds the item, then answers 404, with no deadlock', async () => {
    // The delete is held at its folder count, after locking b1 and before the workspace row: a
    // comment write that took the workspace row first would now hold it while waiting for b1.
    const [deleted, commented] = await interleave(
      `SELECT 1 FROM folder WHERE workspace_id = 'w1' AND id = 'build' FOR NO KEY UPDATE`,
      deleteB1,
      () => commentOn('b1'),
    )
    expect(deleted).toEqual({ ok: true })
    expect(commented.ok).toBe(false)
    if (!commented.ok) {
      expect(commented.error).toBeInstanceOf(HttpError)
      expect((commented.error as HttpError).status).toBe(404)
    }
    expect(await db.selectFrom('comment').select('id').execute()).toEqual([])
    expect(await deleteRevisions()).toEqual([{ item_id: 'b1' }])
  })

  it('makes a delete wait for a create that holds the item, then deletes its comment', async () => {
    // The create is held at its insert, after locking b1 and the workspace row, by a comment of
    // ed's on b2 with the same mutation ID, whose unique index entry it waits on.
    const mutationId = '6f1c1f4e-5656-4a4a-8b8b-000000000001'
    const before = await nextSeq()
    const [commented, deleted] = await interleave(
      `INSERT INTO comment (workspace_id, id, hub_id, item_id, seq, changed_seq, author, body,
         body_text, client_mutation_id)
       VALUES ('w1', 'gate-56', 'build', 'b2', 1000000, 1000000, 'ed',
         '{"type":"doc","content":[]}', 'gate', '${mutationId}')`,
      () => commentOn('b1', mutationId),
      deleteB1,
    )
    expect(commented).toEqual({ ok: true })
    expect(deleted).toEqual({ ok: true })
    // The comment committed first, so the delete's cascade took it with b1.
    expect(await db.selectFrom('comment').select('id').execute()).toEqual([])
    // The create took its number first, the delete the next one.
    const revision = await db
      .selectFrom('revision')
      .select('seq')
      .where('workspace_id', '=', 'w1')
      .where('item_id', '=', 'b1')
      .where(sql<boolean>`patch->>'op' = 'delete'`)
      .executeTakeFirstOrThrow()
    expect(revision.seq).toBe(before + 1)
    expect(await nextSeq()).toBe(before + 2)
    expect(await deleteRevisions()).toEqual([{ item_id: 'b1' }])
  })
})
