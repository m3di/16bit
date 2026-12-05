import { sql, type Kysely, type Transaction } from 'kysely'
import { Migrator } from 'kysely/migration'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, migrateToLatest, type Database } from './database.ts'
import { migrations } from './migrations/index.ts'
import { createTestDatabase } from './test-database.ts'

// Migration 0020 (M6-01, D93 to D101, D106): comments, mentions and reactions with their
// row-level security, comment_guard, set_reaction, principal_refs, commenters taking the revision
// counter, and the description attribute. Statements run as the table owner or as the API's
// role with the caller set the way the API sets it.

const DENIED = '42501'
const BODY = JSON.stringify({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }],
})

/**
 * w1: hub h1 (folder f1, items i1 and i9, attributes `title` text and `desc` rich text) and hub
 * h2 (item i2). On h1: own (owner) and ha are hub admins, ed editor, cm commenter, vw viewer,
 * capped (a workspace viewer) holds editor, ag is an agent commenter, agv an agent viewer.
 * out is editor of h2 only; adm an admin with no grant; gone a removed member.
 * w2 reuses the IDs h1, i1 and cm, so a call in one workspace that reached the other would show.
 */
const FIXTURES = sql`
  INSERT INTO workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two');
  INSERT INTO principal (workspace_id, id, kind, name, workspace_role) VALUES
    ('w1', 'own', 'user', 'Owner', 'owner'),
    ('w1', 'adm', 'user', 'Admin', 'admin'),
    ('w1', 'ha', 'user', 'Hub admin', 'member'),
    ('w1', 'ed', 'user', 'Editor', 'member'),
    ('w1', 'cm', 'user', 'Commenter', 'member'),
    ('w1', 'vw', 'user', 'Viewer', 'member'),
    ('w1', 'capped', 'user', 'Capped', 'viewer'),
    ('w1', 'ag', 'agent', 'qa-agent', 'member'),
    ('w1', 'agv', 'agent', 'reader-agent', 'member'),
    ('w1', 'out', 'user', 'Outsider', 'member'),
    ('w2', 'own2', 'user', 'Owner 2', 'owner'),
    ('w2', 'cm', 'user', 'Commenter 2', 'member');
  INSERT INTO principal (workspace_id, id, kind, name, workspace_role, removed_at)
    VALUES ('w1', 'gone', 'user', 'Gone', 'member', now());
  INSERT INTO folder (workspace_id, id, hub_id, parent_id, name, color, id_prefix) VALUES
    ('w1', 'h1', 'h1', NULL, 'Hub 1', 'blue', 'A'),
    ('w1', 'h2', 'h2', NULL, 'Hub 2', 'red', 'B'),
    ('w2', 'h1', 'h1', NULL, 'Other', 'green', 'C');
  INSERT INTO folder (workspace_id, id, hub_id, parent_id, name, color, id_prefix)
    VALUES ('w1', 'f1', 'h1', 'h1', 'Tasks', 'blue', 'A');
  INSERT INTO attribute (workspace_id, id, hub_id, name, type) VALUES
    ('w1', 'title', 'h1', 'Title', 'text'),
    ('w1', 'desc', 'h1', 'Description', 'rich_text'),
    ('w1', 'desc2', 'h2', 'Description', 'rich_text');
  INSERT INTO item (workspace_id, id, hub_id, folder_id, seq_id, values, updated_by) VALUES
    ('w1', 'i1', 'h1', 'f1', 1, '{}', 'own'),
    ('w1', 'i9', 'h1', 'f1', 2, '{}', 'own'),
    ('w1', 'i2', 'h2', 'h2', 1, '{}', 'own'),
    ('w2', 'i1', 'h1', 'h1', 1, '{}', 'own2');
  UPDATE workspace SET next_revision_seq = 100 WHERE id = 'w1';
  UPDATE workspace SET next_revision_seq = 500 WHERE id = 'w2';
  INSERT INTO hub_grant (workspace_id, hub_id, principal_id, hub_role) VALUES
    ('w1', 'h1', 'own', 'hub_admin'), ('w1', 'h1', 'ha', 'hub_admin'),
    ('w1', 'h1', 'ed', 'editor'), ('w1', 'h1', 'cm', 'commenter'),
    ('w1', 'h1', 'vw', 'viewer'), ('w1', 'h1', 'capped', 'editor'),
    ('w1', 'h2', 'out', 'editor'),
    ('w2', 'h1', 'own2', 'hub_admin'), ('w2', 'h1', 'cm', 'commenter');
  INSERT INTO hub_grant (workspace_id, hub_id, principal_id, principal_kind, hub_role) VALUES
    ('w1', 'h1', 'ag', 'agent', 'commenter'), ('w1', 'h1', 'agv', 'agent', 'viewer');
`

let db: Kysely<Database>
let appDb: Kysely<Database>
let drop: () => Promise<void>

type Trx = Transaction<Database>

async function as<T>(principalId: string, fn: (trx: Trx) => Promise<T>, ws = 'w1'): Promise<T> {
  return appDb.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.workspace_id', ${ws}, true),
                     set_config('app.principal_id', ${principalId}, true)`.execute(trx)
    return fn(trx)
  })
}

/** SQLSTATE of what `fn` raised as `principalId`, or 'ok'. */
async function code(principalId: string, fn: (trx: Trx) => Promise<unknown>, ws = 'w1') {
  try {
    await as(principalId, fn, ws)
    return 'ok'
  } catch (error) {
    return String((error as { code?: unknown }).code)
  }
}

/** The next revision number, taken as comment and item writes take it; undefined if refused. */
async function takeSeq(trx: Trx): Promise<number | undefined> {
  const { rows } = await sql<{ seq: number }>`
    UPDATE workspace SET next_revision_seq = next_revision_seq + 1 WHERE id = rls_workspace()
    RETURNING next_revision_seq - 1 AS seq
  `.execute(trx)
  return rows[0]?.seq
}

const counter = async (ws = 'w1') =>
  (await db.selectFrom('workspace').select('next_revision_seq').where('id', '=', ws).execute())[0]
    ?.next_revision_seq

const insertComment = (
  trx: Trx,
  id: string,
  seq: number,
  o: { item?: string; hub?: string; author?: string; changedSeq?: number; deleted?: boolean } = {},
) =>
  sql`INSERT INTO comment (workspace_id, id, hub_id, item_id, seq, changed_seq, author, body,
                           body_text, deleted_at, deleted_by)
      VALUES (rls_workspace(), ${id}, ${o.hub ?? 'h1'}, ${o.item ?? 'i1'}, ${seq},
              ${o.changedSeq ?? seq}, coalesce(${o.author ?? null}::text, rls_principal()),
              ${o.deleted ? null : BODY}::jsonb, ${o.deleted ? null : 'Hi'},
              ${o.deleted ? sql`now()` : null}, ${o.deleted ? sql`rls_principal()` : null})`.execute(
    trx,
  )

/** A comment by `author`, written as the API writes one: a new seq, then the row. */
async function comment(author: string, id: string, item = 'i1', hub = 'h1', ws = 'w1') {
  return as(
    author,
    async (trx) => {
      const seq = await takeSeq(trx)
      if (seq === undefined) throw new Error(`${author} took no seq`)
      await insertComment(trx, id, seq, { item, hub })
      return seq
    },
    ws,
  )
}

/** Fields of a comment, as the owner reads it. */
const row = async (id: string, ws = 'w1') =>
  db
    .selectFrom('comment')
    .selectAll()
    .where('workspace_id', '=', ws)
    .where('id', '=', id)
    .executeTakeFirst()

/** An edit by `by`: a new changed_seq and whatever else `set` says. */
const update = (by: string, id: string, set: ReturnType<typeof sql>) =>
  code(by, async (trx) => {
    const seq = await takeSeq(trx)
    const res = await sql`UPDATE comment SET changed_seq = ${seq ?? 0}, ${set}
                          WHERE workspace_id = 'w1' AND id = ${id}`.execute(trx)
    if (Number(res.numAffectedRows ?? 0) !== 1) throw Object.assign(new Error(), { code: 'none' })
  })

const tombstone = (by: string, deletedBy = by) =>
  sql`body = NULL, body_text = NULL, deleted_at = now(), deleted_by = ${deletedBy}`

const react = (trx: Trx, id: string, kind: string, on: boolean) =>
  sql<{ seq: number | null }>`SELECT set_reaction(${id}, ${kind}, ${on}) AS seq`
    .execute(trx)
    .then((r) => r.rows[0]?.seq ?? null)

describe('0020_comments up, down and up again', () => {
  it('applies to a database migrated to 0019 with data, restores 0008 and 0016 on down', async () => {
    const test = await createTestDatabase()
    const owner = createDb(test.url)
    try {
      const migrator = new Migrator({
        db: owner,
        provider: { getMigrations: () => Promise.resolve(migrations) },
      })
      expect((await migrator.migrateTo('0019_hidden_neighbours')).error).toBeUndefined()
      await FIXTURES.execute(owner)
      const fn = async (name: string) =>
        (
          await sql<{ def: string }>`SELECT pg_get_functiondef(${name}::regproc) AS def`.execute(
            owner,
          )
        ).rows[0]?.def
      const policy = async () =>
        (
          await sql<{ qual: string }>`
            SELECT qual FROM pg_policies WHERE tablename = 'workspace'
              AND policyname = 'workspace_update'`.execute(owner)
        ).rows[0]?.qual
      const tables = async () =>
        (
          await sql<{ name: string }>`
            SELECT table_name AS name FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name LIKE 'comment%' ORDER BY 1`.execute(owner)
        ).rows.map((r) => r.name)
      const before = {
        workspace: await fn('workspace_guard'),
        folder: await fn('folder_guard'),
        policy: await policy(),
      }

      expect(await migrateToLatest(owner)).toEqual([
        '0020_comments',
        '0021_active_principals',
        '0022_rate_limits_webhooks',
        '0023_revision_steps',
        '0024_webhook_rotate',
        '0025_rate_limit_sweep_after',
      ])
      expect(await tables()).toEqual(['comment', 'comment_mention', 'comment_reaction'])
      expect(await fn('workspace_guard')).not.toEqual(before.workspace)
      expect(await fn('folder_guard')).not.toEqual(before.folder)
      expect(await policy()).not.toEqual(before.policy)
      await sql`INSERT INTO comment (workspace_id, id, hub_id, item_id, seq, changed_seq, author,
                                     body, body_text)
                VALUES ('w1', 'c1', 'h1', 'i1', 100, 100, 'cm', ${BODY}::jsonb, 'Hi')`.execute(
        owner,
      )
      await sql`UPDATE folder SET description_attribute_id = 'desc'
                WHERE workspace_id = 'w1' AND id = 'h1'`.execute(owner)

      expect((await migrator.migrateTo('0019_hidden_neighbours')).error).toBeUndefined()
      expect(await tables()).toEqual([])
      expect(await fn('workspace_guard')).toEqual(before.workspace)
      expect(await fn('folder_guard')).toEqual(before.folder)
      expect(await policy()).toEqual(before.policy)
      const { rows } = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_name = 'folder' AND column_name = 'description_attribute_id'`.execute(owner)
      expect(rows[0]?.n).toBe(0)
      const fns = await sql<{ name: string }>`
        SELECT proname AS name FROM pg_proc
        WHERE proname IN ('set_reaction', 'principal_refs', 'comment_guard',
                          'folder_description_check', 'attribute_description_type_check')`.execute(
        owner,
      )
      expect(fns.rows).toEqual([])

      expect(await migrateToLatest(owner)).toEqual([
        '0020_comments',
        '0021_active_principals',
        '0022_rate_limits_webhooks',
        '0023_revision_steps',
        '0024_webhook_rotate',
        '0025_rate_limit_sweep_after',
      ])
      expect(await tables()).toEqual(['comment', 'comment_mention', 'comment_reaction'])
    } finally {
      await owner.destroy()
      await test.drop()
    }
  })
})

describe('0020_comments', () => {
  beforeAll(async () => {
    const test = await createTestDatabase()
    drop = test.drop
    db = createDb(test.url)
    appDb = createDb(test.appUrl)
    await migrateToLatest(db)
    await FIXTURES.execute(db)
  }, 60_000)

  afterAll(async () => {
    await appDb.destroy()
    await db.destroy()
    await drop()
  })

  describe('the revision counter (D95)', () => {
    it('a commenter takes a seq, and a viewer cannot', async () => {
      const start = await counter()
      for (const p of ['cm', 'ag']) {
        expect(await as(p, takeSeq), p).toBeTypeOf('number')
      }
      // Viewers, a viewer-capped editor and an agent viewer never reach the row.
      for (const p of ['vw', 'capped', 'agv', 'gone']) {
        expect(await as(p, takeSeq), p).toBeUndefined()
      }
      expect(await counter()).toBe((start ?? 0) + 2)
    })

    it('still moves one step at a time, and only for commenters and up', async () => {
      expect(
        await code('cm', (trx) =>
          sql`UPDATE workspace SET next_revision_seq = next_revision_seq + 2
              WHERE id = 'w1'`.execute(trx),
        ),
      ).toBe(DENIED)
      // An admin passes workspace_update for the access counter, but with no grant holds no
      // hub where it may comment, so workspace_guard refuses the revision counter.
      expect(await code('adm', (trx) => takeSeq(trx))).toBe(DENIED)
    })
  })

  describe('comments by hub role (D95)', () => {
    it('everyone with a grant reads them; nobody else does', async () => {
      await comment('cm', 'c-read')
      const readers = ['own', 'ha', 'ed', 'cm', 'vw', 'capped', 'ag', 'agv']
      for (const p of readers) {
        const seen = await as(p, (trx) =>
          trx.selectFrom('comment').select('id').where('id', '=', 'c-read').execute(),
        )
        expect(seen, p).toHaveLength(1)
      }
      for (const p of ['out', 'adm', 'gone']) {
        const seen = await as(p, (trx) => trx.selectFrom('comment').select('id').execute())
        expect(seen, p).toEqual([])
      }
    })

    it('commenters and up insert as themselves; viewers, capped people and agent viewers cannot', async () => {
      for (const p of ['own', 'ha', 'ed', 'cm', 'ag']) {
        expect(await code(p, (trx) => comment(p, `c-by-${p}`).then(() => trx)), p).toBe('ok')
      }
      for (const p of ['vw', 'capped', 'agv']) {
        expect(await code(p, (trx) => insertComment(trx, `c-by-${p}`, 9_000)), p).toBe(DENIED)
      }
    })

    it('a comment is inserted fresh, as its own author', async () => {
      expect(
        await code('cm', (trx) => insertComment(trx, 'c-as-ed', 9_001, { author: 'ed' })),
      ).toBe(DENIED)
      expect(
        await code('cm', (trx) => insertComment(trx, 'c-moved', 9_002, { changedSeq: 9_003 })),
      ).toBe(DENIED)
      expect(
        await code('cm', (trx) => insertComment(trx, 'c-dead', 9_004, { deleted: true })),
      ).toBe(DENIED)
    })

    it('a comment on an item in a hidden hub is invisible and cannot be inserted', async () => {
      await comment('out', 'c-h2', 'i2', 'h2')
      for (const p of ['own', 'cm', 'ed']) {
        const seen = await as(p, (trx) =>
          trx.selectFrom('comment').select('id').where('id', '=', 'c-h2').execute(),
        )
        expect(seen, p).toEqual([])
      }
      expect(
        await code('cm', (trx) =>
          insertComment(trx, 'c-into-h2', 9_005, { item: 'i2', hub: 'h2' }),
        ),
      ).toBe(DENIED)
      // In a hub it can comment on, but on another hub's item: the foreign key to item refuses.
      expect(
        await code('cm', async (trx) => {
          const seq = await takeSeq(trx)
          await insertComment(trx, 'c-cross', seq ?? 0, { item: 'i2', hub: 'h1' })
        }),
      ).toBe('23503')
    })

    it('a mutation ID is unique per author', async () => {
      const id = '6f1c2a5e-8a8d-4f8e-9b8a-2b6a1c3d4e5f'
      const withId = (cid: string) => async (trx: Trx) => {
        const seq = await takeSeq(trx)
        await sql`INSERT INTO comment (workspace_id, id, hub_id, item_id, seq, changed_seq, author,
                                       body, body_text, client_mutation_id)
                  VALUES ('w1', ${cid}, 'h1', 'i1', ${seq ?? 0}, ${seq ?? 0}, rls_principal(),
                          ${BODY}::jsonb, 'Hi', ${id})`.execute(trx)
      }
      expect(await code('cm', withId('c-m1'))).toBe('ok')
      expect(await code('cm', withId('c-m2'))).toBe('23505')
      expect(await code('ed', withId('c-m3'))).toBe('ok')
    })
  })

  describe('comment_guard (D94)', () => {
    it("the author can't change a comment's fixed columns", async () => {
      await comment('cm', 'c-fixed')
      for (const set of [
        sql`seq = seq + 1`,
        sql`author = 'ed'`,
        sql`item_id = 'i9'`,
        sql`hub_id = 'h2'`,
        sql`created_at = now() - interval '1 day'`,
      ]) {
        expect(await update('cm', 'c-fixed', set)).toBe(DENIED)
      }
      // Only the granted columns at all: no grant, no guard needed.
      expect(await update('cm', 'c-fixed', sql`client_mutation_id = gen_random_uuid()`)).toBe(
        DENIED,
      )
      expect(await update('cm', 'c-fixed', sql`body_text = 'Edited', edited_at = now()`)).toBe('ok')
    })

    it('changed_seq only goes up, by a new number', async () => {
      await comment('cm', 'c-seq')
      expect(await update('cm', 'c-seq', sql`edited_at = now()`)).toBe('ok')
      const now = await row('c-seq')
      const back = (to: number) =>
        code('cm', (trx) =>
          sql`UPDATE comment SET changed_seq = ${to}, edited_at = now()
              WHERE workspace_id = 'w1' AND id = 'c-seq'`.execute(trx),
        )
      expect(await back(now?.changed_seq ?? 0)).toBe(DENIED)
      expect(await back(now?.seq ?? 0)).toBe(DENIED)
    })

    it("a hub admin tombstones another's comment, naming itself, and can't rewrite it", async () => {
      await comment('cm', 'c-mod')
      expect(await update('ha', 'c-mod', sql`body_text = 'Rewritten'`)).toBe(DENIED)
      expect(await update('ha', 'c-mod', tombstone('ha', 'cm'))).toBe(DENIED)
      expect(await update('ha', 'c-mod', tombstone('ha'))).toBe('ok')
      expect(await row('c-mod')).toMatchObject({ body: null, deleted_by: 'ha' })
    })

    it('an author deletes their own, and a tombstone is final', async () => {
      await comment('cm', 'c-own')
      expect(await update('cm', 'c-own', tombstone('cm'))).toBe('ok')
      expect(await update('cm', 'c-own', sql`deleted_at = NULL, deleted_by = NULL`)).toBe(DENIED)
      expect(await update('ha', 'c-own', tombstone('ha'))).toBe(DENIED)
    })

    it("nobody below hub admin touches another's comment, not even to lock it", async () => {
      await comment('cm', 'c-other')
      for (const p of ['ed', 'ag', 'vw']) {
        expect(await update(p, 'c-other', tombstone(p)), p).toBe('none')
      }
    })

    it('a commenter who became a viewer no longer edits their own comment', async () => {
      await comment('ag', 'c-agent')
      await sql`UPDATE hub_grant SET hub_role = 'viewer'
                WHERE workspace_id = 'w1' AND principal_id = 'ag'`.execute(db)
      try {
        expect(await update('ag', 'c-agent', sql`edited_at = now()`)).not.toBe('ok')
      } finally {
        await sql`UPDATE hub_grant SET hub_role = 'commenter'
                  WHERE workspace_id = 'w1' AND principal_id = 'ag'`.execute(db)
      }
    })

    it('keeps a tombstone without a body, and a reason only on a tombstone', async () => {
      await comment('cm', 'c-checks')
      expect(await update('cm', 'c-checks', sql`body = NULL`)).toBe('23514')
      expect(await update('cm', 'c-checks', sql`deleted_cause = '{"note":"x"}'`)).toBe('23514')
      expect(
        await update('cm', 'c-checks', sql`${tombstone('cm')}, deleted_cause = '{"bad":1}'`),
      ).toBe('23514')
      expect(
        await update('cm', 'c-checks', sql`${tombstone('cm')}, deleted_cause = '{"note":"spam"}'`),
      ).toBe('ok')
    })
  })

  describe('set_reaction (D98)', () => {
    it("a commenter reacts to another's comment; a repeat changes nothing and takes no seq", async () => {
      await comment('ed', 'c-r')
      const first = await as('cm', (trx) => react(trx, 'c-r', 'agree', true))
      expect(first).toBeTypeOf('number')
      expect((await row('c-r'))?.changed_seq).toBe(first)
      const at = await counter()
      expect(await as('cm', (trx) => react(trx, 'c-r', 'agree', true))).toBeNull()
      expect(await counter()).toBe(at)
      // Another kind, and another principal, are their own reactions.
      expect(await as('cm', (trx) => react(trx, 'c-r', 'seen', true))).toBeTypeOf('number')
      expect(await as('ag', (trx) => react(trx, 'c-r', 'agree', true))).toBeTypeOf('number')
      const seen = await as('vw', (trx) =>
        trx
          .selectFrom('comment_reaction')
          .select(['kind', 'principal_id'])
          .where('comment_id', '=', 'c-r')
          .orderBy('kind')
          .orderBy('principal_id')
          .execute(),
      )
      expect(seen).toEqual([
        { kind: 'agree', principal_id: 'ag' },
        { kind: 'agree', principal_id: 'cm' },
        { kind: 'seen', principal_id: 'cm' },
      ])
      // Off once, then off again changes nothing.
      expect(await as('cm', (trx) => react(trx, 'c-r', 'seen', false))).toBeTypeOf('number')
      expect(await as('cm', (trx) => react(trx, 'c-r', 'seen', false))).toBeNull()
    })

    it('refuses viewers, hidden or missing comments, deleted ones and unknown kinds', async () => {
      await comment('ed', 'c-r2')
      for (const p of ['vw', 'agv', 'capped']) {
        expect(await code(p, (trx) => react(trx, 'c-r2', 'agree', true)), p).toBe(DENIED)
      }
      await comment('out', 'c-r-h2', 'i2', 'h2')
      expect(await code('cm', (trx) => react(trx, 'c-r-h2', 'agree', true))).toBe('16B09')
      expect(await code('cm', (trx) => react(trx, 'nope', 'agree', true))).toBe('16B09')
      expect(await code('gone', (trx) => react(trx, 'c-r2', 'agree', true))).toBe('16B09')
      expect(await code('cm', (trx) => react(trx, 'c-r2', 'heart', true))).toBe('22023')
      expect(await update('ed', 'c-r2', tombstone('ed'))).toBe('ok')
      expect(await code('cm', (trx) => react(trx, 'c-r2', 'agree', true))).toBe('16B10')
    })

    it('never reads, reacts to or bumps a comment of another workspace with the same IDs', async () => {
      await comment('cm', 'c-shared')
      await comment('cm', 'c-shared', 'i1', 'h1', 'w2')
      const w2Before = { row: await row('c-shared', 'w2'), counter: await counter('w2') }
      const w1Counter = await counter('w1')

      const seq = await as('cm', (trx) => react(trx, 'c-shared', 'agree', true))
      expect(seq).toBe(w1Counter)
      expect((await row('c-shared', 'w1'))?.changed_seq).toBe(seq)
      expect(await row('c-shared', 'w2')).toEqual(w2Before.row)
      expect(await counter('w2')).toBe(w2Before.counter)
      const w2Reactions = await db
        .selectFrom('comment_reaction')
        .selectAll()
        .where('workspace_id', '=', 'w2')
        .execute()
      expect(w2Reactions).toEqual([])
      // A principal of w2 only, pointing at w1, is no member there.
      expect(await code('own2', (trx) => react(trx, 'c-shared', 'agree', true))).toBe('16B09')
    })
  })

  describe('the link tables (D95, D97)', () => {
    const mention = (trx: Trx, commentId: string, principal: string, seq: number, hub = 'h1') =>
      sql`INSERT INTO comment_mention (workspace_id, principal_id, seq, comment_id, hub_id)
          VALUES ('w1', ${principal}, ${seq}, ${commentId}, ${hub})`.execute(trx)
    const deleteMentions = (trx: Trx, commentId: string) =>
      sql`DELETE FROM comment_mention WHERE workspace_id = 'w1' AND comment_id = ${commentId}`
        .execute(trx)
        .then((r) => Number(r.numAffectedRows ?? 0))
    const deleteReactions = (trx: Trx, commentId: string) =>
      sql`DELETE FROM comment_reaction WHERE workspace_id = 'w1' AND comment_id = ${commentId}`
        .execute(trx)
        .then((r) => Number(r.numAffectedRows ?? 0))

    it('nobody inserts a reaction directly', async () => {
      await comment('ed', 'c-direct')
      for (const p of ['cm', 'ed', 'own']) {
        expect(
          await code(p, (trx) =>
            sql`INSERT INTO comment_reaction (workspace_id, comment_id, kind, principal_id)
                VALUES ('w1', 'c-direct', 'agree', ${p})`.execute(trx),
          ),
          p,
        ).toBe(DENIED)
      }
    })

    it("mentions are written on one's own live comment, at its changed_seq, in its hub", async () => {
      const seq = await comment('ed', 'c-m')
      expect(await code('ed', (trx) => mention(trx, 'c-m', 'ag', seq))).toBe('ok')
      expect(await code('ed', (trx) => mention(trx, 'c-m', 'cm', seq + 1))).toBe(DENIED)
      expect(await code('cm', (trx) => mention(trx, 'c-m', 'cm', seq))).toBe(DENIED)
      expect(await code('ha', (trx) => mention(trx, 'c-m', 'ha', seq))).toBe(DENIED)
      // Its comment's hub only, whoever writes it (the reviewer's note 1 on #360).
      expect(await code('ed', () => mention(db as unknown as Trx, 'c-m', 'out', seq, 'h2'))).toBe(
        '23503',
      )
      // Someone else can't take it out of the comment either.
      expect(await as('cm', (trx) => deleteMentions(trx, 'c-m'))).toBe(0)
      expect(await as('ha', (trx) => deleteMentions(trx, 'c-m'))).toBe(0)
      // An agent sees its mention, as every reader of the hub does.
      const mine = await as('ag', (trx) =>
        trx
          .selectFrom('comment_mention')
          .select('comment_id')
          .where('principal_id', '=', 'ag')
          .execute(),
      )
      expect(mine).toEqual([{ comment_id: 'c-m' }])
      // The author takes it out again, as an edit that removes the mention does.
      expect(await as('ed', (trx) => deleteMentions(trx, 'c-m'))).toBe(1)
    })

    it("a deleted comment's mentions and reactions can be cleared; a live comment's reactions can't", async () => {
      const seq = await comment('ed', 'c-clear')
      await as('ed', (trx) => mention(trx, 'c-clear', 'cm', seq))
      await as('cm', (trx) => react(trx, 'c-clear', 'agree', true))
      for (const p of ['ed', 'cm', 'ha']) {
        expect(await as(p, (trx) => deleteReactions(trx, 'c-clear')), p).toBe(0)
      }
      expect(await update('ha', 'c-clear', tombstone('ha'))).toBe('ok')
      // Viewers clear nothing; the hub admin who deleted it clears both, in its transaction.
      expect(await as('vw', (trx) => deleteMentions(trx, 'c-clear'))).toBe(0)
      expect(await as('vw', (trx) => deleteReactions(trx, 'c-clear'))).toBe(0)
      expect(await as('ha', (trx) => deleteMentions(trx, 'c-clear'))).toBe(1)
      expect(await as('ha', (trx) => deleteReactions(trx, 'c-clear'))).toBe(1)
    })

    it("an item's delete takes its comments, mentions and reactions with it", async () => {
      await sql`INSERT INTO item (workspace_id, id, hub_id, folder_id, seq_id, values, updated_by)
                VALUES ('w1', 'i-gone', 'h1', 'f1', 50, '{}', 'own')`.execute(db)
      const seq = await comment('cm', 'c-cascade', 'i-gone')
      await as('cm', (trx) => mention(trx, 'c-cascade', 'ed', seq))
      await as('ed', (trx) => react(trx, 'c-cascade', 'seen', true))
      // An editor deletes the item, under row-level security; the cascade runs as the owner.
      await as('ed', (trx) =>
        trx
          .deleteFrom('item')
          .where('workspace_id', '=', 'w1')
          .where('id', '=', 'i-gone')
          .execute(),
      )
      const left = await sql<{ n: number }>`
        SELECT (SELECT count(*) FROM comment WHERE id = 'c-cascade')
             + (SELECT count(*) FROM comment_mention WHERE comment_id = 'c-cascade')
             + (SELECT count(*) FROM comment_reaction WHERE comment_id = 'c-cascade') AS n
      `.execute(db)
      expect(Number(left.rows[0]?.n)).toBe(0)
    })
  })

  describe('principal_refs (D106)', () => {
    const refs = (p: string, ids: string[], ws = 'w1') =>
      as(
        p,
        (trx) =>
          sql<{ id: string; name: string; kind: string }>`SELECT * FROM principal_refs(${ids})`
            .execute(trx)
            .then((r) => r.rows),
        ws,
      )

    it('names people, agents and removed members to a member, agents included', async () => {
      // An agent can't read the member list.
      expect(await as('ag', (trx) => trx.selectFrom('principal').select('id').execute())).toEqual([
        { id: 'ag' },
      ])
      expect(await refs('ag', ['own', 'gone', 'ag', 'nobody', 'own2'])).toEqual([
        { id: 'ag', name: 'qa-agent', kind: 'agent' },
        { id: 'gone', name: 'Gone', kind: 'user' },
        { id: 'own', name: 'Owner', kind: 'user' },
      ])
    })

    it('names nobody to a non-member, and takes at most 1,000 IDs', async () => {
      expect(await refs('gone', ['own'])).toEqual([])
      expect(await refs('own', ['own'], 'w2')).toEqual([])
      const many = Array.from({ length: 1001 }, (_, i) => `p${String(i)}`)
      expect(
        await code('own', (trx) => sql`SELECT * FROM principal_refs(${many})`.execute(trx)),
      ).toBe('22023')
    })
  })

  describe('the description attribute (D101)', () => {
    const setDescription = (by: string, value: string | null, folder = 'h1') =>
      code(by, (trx) =>
        sql`UPDATE folder SET description_attribute_id = ${value}, version = version + 1
            WHERE workspace_id = 'w1' AND id = ${folder}`
          .execute(trx)
          .then((r) => {
            if (Number(r.numAffectedRows ?? 0) !== 1)
              throw Object.assign(new Error(), { code: 'none' })
          }),
      )

    it('is set by a hub admin, to a rich text attribute of the hub, on the hub row only', async () => {
      expect(await setDescription('ed', 'desc')).toBe(DENIED)
      expect(await setDescription('ha', 'title')).toBe('23514')
      // Another hub's: folder_description_check refuses before the foreign key would.
      expect(await setDescription('ha', 'desc2')).toBe('23514')
      expect(await setDescription('ha', 'desc', 'f1')).toBe('23514')
      expect(await setDescription('ha', 'desc')).toBe('ok')
      expect(
        await code('own', () =>
          sql`UPDATE attribute SET type = 'text' WHERE workspace_id = 'w1' AND id = 'desc'`.execute(
            db,
          ),
        ),
      ).toBe('23514')
    })

    it('is cleared when its attribute is deleted', async () => {
      await sql`INSERT INTO attribute (workspace_id, id, hub_id, name, type)
                VALUES ('w1', 'desc3', 'h1', 'Notes', 'rich_text')`.execute(db)
      expect(await setDescription('ha', 'desc3')).toBe('ok')
      await sql`DELETE FROM attribute WHERE workspace_id = 'w1' AND id = 'desc3'`.execute(db)
      const hub = await db
        .selectFrom('folder')
        .select('description_attribute_id')
        .where('workspace_id', '=', 'w1')
        .where('id', '=', 'h1')
        .executeTakeFirst()
      expect(hub?.description_attribute_id).toBeNull()
    })
  })
})
