import type { SearchResult, Subject } from '@16bit/core'
import { sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { checkHub } from './access.ts'
import type { Database } from './db/database.ts'
import { workspaceSeq } from './db/scope.ts'
import { decodeCursor, encodeCursor, HttpError, sqlState } from './http.ts'
import { toItem } from './mappers.ts'

// Search (D70, #210; D102, M6-07): `GET /hubs/:hubId/search`. Items of the hub, in every folder,
// where `q` is found, ignoring case, in:
// - the title or any other `text` attribute;
// - any `rich_text` attribute, in its text nodes joined in document order with `''`, so a phrase
//   across a bold mark matches. The join can't see block boundaries, so the end of one paragraph
//   runs into the next and can give a false match (accepted, Q10);
// - the `body_text` of one of the item's comments that isn't deleted, read under the caller's
//   row-level security. A comment match is not a title match.
// Ranked title matches first, then newest update, then item ID, all descending, so one row
// comparison continues a page. No index (D70, D102): a hub at D75's size is a few thousand rows,
// read through `item_hub_item_key` (0017), and its comments once, as a hashed set of item IDs;
// search-budget.test.ts holds the timing at 2,000 items with 20,000 comments.

/**
 * Statement timeout of one search, answered as 503 `timeout`. The scan reads every item of the
 * hub and nothing caps hub size, so its cost is bounded here, as aggregates are (D80).
 */
export const SEARCH_TIMEOUT_MS = 3_000

/**
 * `updated_at` in the cursor's microsecond form, and a date that exists: one Postgres can't
 * cast (month 13, February 30) would be a 500, not a 400.
 */
const cursorTimeSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
  .refine((at) => {
    const date = new Date(at)
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 23) === at.slice(0, 23)
  })

/** The last row's rank: title match (1 or 0), `updated_at` in microseconds, item ID. */
const searchCursorSchema = z.tuple([
  z.union([z.literal(0), z.literal(1)]),
  cursorTimeSchema,
  z.string().min(1).max(64),
])

/** `ILIKE` with its wildcards and escape character taken literally, as `contains` does. */
const escapeLike = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`)

type SearchRow = Parameters<typeof toItem>[0] & { title_rank: 0 | 1; cursor_at: string }

/**
 * One page of the hub's items matching `q` (already trimmed and bounded by core's
 * `searchQuerySchema`). A hub the caller can't read, or that doesn't exist, is 404. Run in the
 * caller's snapshot scope, so the page and `seq` agree.
 */
export async function searchHub(
  trx: Transaction<Database>,
  workspaceId: string,
  principal: Subject,
  hubId: string,
  query: { q: string; limit: number; cursor?: string | undefined },
  timeoutMs = SEARCH_TIMEOUT_MS,
): Promise<SearchResult> {
  await checkHub(trx, workspaceId, principal, hubId, 'hub.read', 'Hub')
  const after = query.cursor ? decodeCursor(searchCursorSchema, query.cursor) : null

  const hub = await trx
    .selectFrom('folder')
    .select('title_attribute_id')
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', hubId)
    .where('parent_id', 'is', null)
    .executeTakeFirst()
  const attributes = await trx
    .selectFrom('attribute')
    .select(['id', 'type'])
    .where('workspace_id', '=', workspaceId)
    .where('hub_id', '=', hubId)
    .where('type', 'in', ['text', 'rich_text'])
    .execute()
  const seq = await workspaceSeq(trx, workspaceId)
  const textIds = attributes.filter((a) => a.type === 'text').map((a) => a.id)
  const richIds = attributes.filter((a) => a.type === 'rich_text').map((a) => a.id)

  const pattern = `%${escapeLike(query.q)}%`
  // `checkHub` has answered 404 for a missing hub or a subfolder, so `hub` is the hub row.
  const titleId = hub?.title_attribute_id ?? null
  const titleRank = titleId
    ? sql<number>`CASE WHEN (i.values ->> ${titleId}) ILIKE ${pattern} THEN 1 ELSE 0 END`
    : sql<number>`0`
  // The search's own timeout, for its statement only; the previous value comes back after it.
  const { rows: previous } = await sql<{ timeout: string }>`
    SELECT current_setting('statement_timeout') AS timeout
  `.execute(trx)
  await sql`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true)`.execute(trx)
  let rows: SearchRow[]
  try {
    ;({ rows } = await sql<SearchRow>`
    SELECT q.*,
      to_char(q.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
    FROM (
      SELECT i.*, ${titleRank} AS title_rank
      FROM item i
      WHERE i.workspace_id = ${workspaceId}
        AND i.hub_id = ${hubId}
        AND (
          EXISTS (
            SELECT 1 FROM unnest(${textIds}::text[]) AS a(id)
            WHERE (i.values ->> a.id) ILIKE ${pattern}
          )
          OR EXISTS (
            SELECT 1 FROM unnest(${richIds}::text[]) AS a(id)
            WHERE jsonb_typeof(i.values -> a.id) = 'object'
              AND (
                SELECT string_agg(t.node #>> '{}', '' ORDER BY t.n)
                FROM jsonb_path_query(i.values -> a.id, 'strict $.**.text')
                  WITH ORDINALITY AS t(node, n)
              ) ILIKE ${pattern}
          )
          -- Uncorrelated, so Postgres reads the hub's live comments once into a hashed set.
          OR i.id IN (
            SELECT c.item_id FROM comment c
            WHERE c.workspace_id = ${workspaceId}
              AND c.hub_id = ${hubId}
              AND c.deleted_at IS NULL
              AND c.body_text ILIKE ${pattern}
          )
        )
    ) q
    WHERE ${
      after
        ? sql`(q.title_rank, q.updated_at, q.id) < (${after[0]}::int, ${after[1]}::timestamptz, ${after[2]})`
        : sql`TRUE`
    }
    ORDER BY q.title_rank DESC, q.updated_at DESC, q.id DESC
    LIMIT ${query.limit + 1}
  `.execute(trx))
  } catch (error) {
    if (sqlState(error) === '57014') {
      throw new HttpError('timeout', 'The search took too long; try more specific words')
    }
    throw error
  } finally {
    // A failed statement aborts the transaction, which ends the setting anyway.
    await sql`SELECT set_config('statement_timeout', ${previous[0]?.timeout ?? '0'}, true)`
      .execute(trx)
      .catch(() => undefined)
  }

  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    items: page.map((row) => toItem(row)),
    nextCursor:
      rows.length > query.limit && last
        ? encodeCursor([last.title_rank, last.cursor_at, last.id])
        : null,
    seq,
  }
}
