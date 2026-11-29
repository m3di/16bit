import type { SearchResult, Subject } from '@16bit/core'
import { sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { checkHub } from './access.ts'
import type { Database } from './db/database.ts'
import { workspaceSeq } from './db/scope.ts'
import { decodeCursor, encodeCursor } from './http.ts'
import { toItem } from './mappers.ts'

// Basic search (D70, #210): `GET /hubs/:hubId/search`. Items of the hub, in every folder, whose
// title or any other `text` attribute contains `q`, ignoring case. Ranked title matches first,
// then newest update, then item ID, all descending, so one row comparison continues a page.
// No index (D70): a hub at D75's size is a few thousand rows, read through `item_hub_item_key`
// (0017); search-budget.test.ts holds the timing at 2,000 items.

/** The last row's rank: title match (1 or 0), `updated_at` in microseconds, item ID. */
const searchCursorSchema = z.tuple([
  z.union([z.literal(0), z.literal(1)]),
  z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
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
  const textAttributes = await trx
    .selectFrom('attribute')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('hub_id', '=', hubId)
    .where('type', '=', 'text')
    .execute()
  const seq = await workspaceSeq(trx, workspaceId)
  const textIds = textAttributes.map((a) => a.id)
  if (!hub || textIds.length === 0) return { items: [], nextCursor: null, seq }

  const pattern = `%${escapeLike(query.q)}%`
  const titleId = hub.title_attribute_id
  const titleRank = titleId
    ? sql<number>`CASE WHEN (i.values ->> ${titleId}) ILIKE ${pattern} THEN 1 ELSE 0 END`
    : sql<number>`0`
  const { rows } = await sql<SearchRow>`
    SELECT q.*,
      to_char(q.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
    FROM (
      SELECT i.*, ${titleRank} AS title_rank
      FROM item i
      WHERE i.workspace_id = ${workspaceId}
        AND i.hub_id = ${hubId}
        AND EXISTS (
          SELECT 1 FROM unnest(${textIds}::text[]) AS a(id)
          WHERE (i.values ->> a.id) ILIKE ${pattern}
        )
    ) q
    WHERE ${
      after
        ? sql`(q.title_rank, q.updated_at, q.id) < (${after[0]}::int, ${after[1]}::timestamptz, ${after[2]})`
        : sql`TRUE`
    }
    ORDER BY q.title_rank DESC, q.updated_at DESC, q.id DESC
    LIMIT ${query.limit + 1}
  `.execute(trx)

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
